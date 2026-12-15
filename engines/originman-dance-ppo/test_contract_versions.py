import contextlib
import io
import math
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
import torch

from adapter import environment_for_contract, policy_metadata
from body import physics_substeps
from calibrated_motions import MESH_SCENE
from choreography_reference import JOINT_NAMES, ReferenceControl
from dance_env import ConfigurableChoreography
from dance_env_v2 import ExplicitAlternationChoreography
from train import resolve_training_device, train


class ContractVersionTests(unittest.TestCase):
    def test_50hz_clock_uses_the_scene_timestep_and_preserves_untagged_replay(self):
        self.assertEqual(physics_substeps(0.002), 10)
        self.assertEqual(physics_substeps(0.001), 20)
        self.assertEqual(physics_substeps(0.002, legacy_timing=True), 20)
        with self.assertRaisesRegex(ValueError, 'does not divide'):
            physics_substeps(0.003)

    def test_reference_policy_export_uses_the_same_phase_and_joint_order_as_training(self):
        reference = ReferenceControl([
            {"type": "weight-shift", "beats": 8, "intensity": .5},
            {"type": "squat-rise", "beats": 8, "intensity": .6},
        ], JOINT_NAMES)
        observations = np.zeros((8, 78), dtype=np.float32)
        residuals = np.tile(np.linspace(-1.2, 1.2, 18, dtype=np.float32), (8, 1))
        for i, phase in enumerate((0., .24, .5, .99999) * 2):
            observations[i, 65 + i // 4] = 1.
            observations[i, 73:75] = [math.sin(math.tau * phase), math.cos(math.tau * phase)]
        expected = np.asarray([reference.command(obs, action) for obs, action in zip(observations, residuals)])
        exported = reference(torch.from_numpy(observations), torch.from_numpy(residuals)).detach().numpy()
        np.testing.assert_allclose(exported, expected, atol=2e-6)

    def test_reference_policy_onnx_opset17_is_finite_at_zero_phase_and_cardinal_points(self):
        try:
            import onnxruntime as ort
        except ImportError:
            self.skipTest('onnxruntime not installed')
        import io as _io

        reference = ReferenceControl([
            {"type": "alternating-arms", "beats": 4, "intensity": .5},
        ], JOINT_NAMES)
        reference.eval()

        class _ExportActor(torch.nn.Module):
            def __init__(self, ref):
                super().__init__()
                self.ref = ref

            def forward(self, obs):
                return self.ref(obs, torch.zeros((obs.shape[0], 18), dtype=obs.dtype))

        buf = _io.BytesIO()
        torch.onnx.export(
            _ExportActor(reference),
            torch.zeros((1, 78), dtype=torch.float32),
            buf,
            input_names=['observation'],
            output_names=['action'],
            opset_version=17,
        )
        session = ort.InferenceSession(buf.getvalue(), providers=['CPUExecutionProvider'])
        for sin_v, cos_v in ((0.0, 0.0), (0.0, 1.0), (1.0, 0.0), (0.0, -1.0), (-1.0, 0.0)):
            obs = np.zeros((1, 78), dtype=np.float32)
            obs[0, 2] = 1.0
            obs[0, 65] = 1.0
            obs[0, 73] = sin_v
            obs[0, 74] = cos_v
            act = session.run(['action'], {'observation': obs})[0]
            self.assertEqual(act.shape, (1, 18))
            self.assertTrue(np.isfinite(act).all(), f'non-finite action for ({sin_v}, {cos_v})')
            expected = reference.command(obs[0], np.zeros(18, dtype=np.float32))
            np.testing.assert_allclose(act[0], expected, atol=2e-5)

    def test_knee_feedback_is_applied_only_to_its_segment_and_preserved_on_export(self):
        reference = ReferenceControl([
            {"type": "alternating-arms", "beats": 8, "intensity": .35},
            {"type": "alternating-knee-lift", "beats": 8, "intensity": .3},
        ], JOINT_NAMES, mesh_scene=True)
        observations = np.zeros((4, 78), dtype=np.float32)
        observations[:, 73:75] = [1., 0.]
        observations[:2, 65] = observations[2:, 66] = 1.
        observations[[1, 3], 0] = .2
        residuals = np.zeros((4, 18), dtype=np.float32)
        expected = np.asarray([reference.command(obs, action) for obs, action in zip(observations, residuals)])
        np.testing.assert_array_equal(expected[0], expected[1])
        self.assertGreater(float(np.max(np.abs(expected[2] - expected[3]))), .05)
        actual = reference(torch.from_numpy(observations), torch.from_numpy(residuals)).detach().numpy()
        np.testing.assert_allclose(actual, expected, atol=2e-6)

    def test_section_entry_measurements_are_opted_in_by_policy_metadata(self):
        contract = 'custom-policy-originman-dance-v2'
        ordinary = policy_metadata(contract, MESH_SCENE, JOINT_NAMES)
        self.assertNotIn('rdk.metrics.frame', ordinary)
        patched = policy_metadata(contract, MESH_SCENE, JOINT_NAMES, section_frame=True)
        self.assertEqual(patched['rdk.metrics.frame'], 'section-entry-v1')

    def test_old_models_keep_their_original_observation_semantics(self):
        self.assertIs(environment_for_contract({'id': 'custom-policy-originman-dance-v1'}), ConfigurableChoreography)

    def test_v2_models_explicitly_select_alternation_phase(self):
        self.assertIs(environment_for_contract({'id': 'custom-policy-originman-dance-v2'}), ExplicitAlternationChoreography)

    def test_unknown_or_missing_versions_do_not_silently_use_v1(self):
        for contract in ({}, {'id': 'custom-policy-originman-dance-v99'}):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                environment_for_contract(contract)

    def test_device_auto_prefers_cuda_and_falls_back_to_cpu(self):
        with patch('train.torch.cuda.is_available', return_value=True):
            self.assertEqual(resolve_training_device('auto'), 'cuda')
            self.assertEqual(resolve_training_device('cpu'), 'cpu')
        with patch('train.torch.cuda.is_available', return_value=False):
            self.assertEqual(resolve_training_device('auto'), 'cpu')
            with self.assertRaisesRegex(ValueError, 'CUDA was requested'):
                resolve_training_device('cuda')

    def test_quick_check_constructs_two_4096_step_rollouts_at_64_environments(self):
        class StopBeforeLearning(Exception):
            pass

        environment = Mock(names=[], observation_space=Mock(shape=(78,)), action_space=Mock(shape=(18,)),
                           model=Mock(opt=Mock(timestep=0.001)), substeps=20)
        with patch('train.SubprocVecEnv') as vector, patch('train.PPO', side_effect=StopBeforeLearning) as ppo:
            with self.assertRaises(StopBeforeLearning):
                train(bundle=Path('.'), output=Path('.'),
                      dance_config={'trainingSteps': 8192, 'seed': 7, 'bpm': 100}, num_envs=64,
                      environment_class=lambda *_args, **_kwargs: environment, device='cpu',
                      scene_sha='unverified-scene')
        self.assertEqual(len(vector.call_args.args[0]), 64)
        self.assertEqual(ppo.call_args.kwargs['n_steps'] * 64, 4096)
        vector.return_value.close.assert_called_once()
