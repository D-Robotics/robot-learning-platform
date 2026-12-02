import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import { createSim2RealRouter } from '../routes/sim2real-routes.js';
import { buildOriginmanX5CpuBundle } from './originman-cpu-bundle.js';
import { prepareOriginmanMotion } from './originman-motion.js';
import { retainOriginmanReferenceTrajectory } from './originman-reference-store.js';
import { retainPolicyArtifact } from './policy-artifact-store.js';
import {
  createSim2RealComputeResource,
  createSim2RealRun,
  invalidateSim2RealStoreCacheForTest,
} from './sim2real-store.js';

const MESH_SCENE = 'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8';
const originalStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
const originalDeployment = process.env.RDK_SIM2REAL_DEPLOYMENT;
const tempDirs: string[] = [];

afterEach(async () => {
  if (originalStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorage;
  if (originalDeployment === undefined) delete process.env.RDK_SIM2REAL_DEPLOYMENT;
  else process.env.RDK_SIM2REAL_DEPLOYMENT = originalDeployment;
  invalidateSim2RealStoreCacheForTest();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('OriginMan RDK X5 CPU deployment bundle', () => {
  it('packages verified policy.onnx, ref.npz, manifest, joint_map, and act_onnx.py into a valid zip', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'originman-cpu-bundle-'));
    tempDirs.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = root;
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    invalidateSim2RealStoreCacheForTest();

    const prepared = await prepareOriginmanMotion({ presetId: 'example-arms-preset' });
    const onnxBytes = Buffer.from('originman-reference-v2-onnx-fixture');
    const policySha256 = createHash('sha256').update(onnxBytes).digest('hex');
    await retainPolicyArtifact(policySha256, onnxBytes, 'student-1');

    const run = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'completed',
        mock: false,
        taskId: 'originman-reference-track',
        contractId: 'custom-policy-originman-reference-v2',
        externalRunId: 'worker-ref-1',
        summary: 'completed',
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          video: true,
          originmanReferenceComposition: prepared.provenance,
          originmanReferenceSummary: {
            trainingSteps: 65536,
            seed: 7,
            frames: prepared.trajectory.joint_pos.length,
            fps: prepared.trajectory.fps,
            trajectorySha256: prepared.provenance.trajectorySha256,
          },
        },
        artifact: {
          artifactId: 'policy',
          artifactRef: 'artifact://policy.onnx',
          kind: 'compiled',
          format: 'onnx',
          sha256: policySha256,
          deployable: false,
        },
        metrics: {
          engine: 'originman-reference-ppo',
          contractValid: true,
          observationSize: 78,
          actionSize: 18,
          originmanReference: {
            trajectorySha256: prepared.provenance.trajectorySha256,
            sceneSha256: MESH_SCENE,
            referenceLeadFrames: 6,
            qualityGatePassed: true,
          },
        },
      },
      'student-1',
    );

    const bundle = await buildOriginmanX5CpuBundle(run, 'student-1', 'student-1');
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    expect(bundle.policySha256).toBe(policySha256);
    expect(bundle.trajectorySha256).toBe(prepared.provenance.trajectorySha256);
    expect(bundle.filename).toBe(`originman-x5-cpu-${run.id}.zip`);

    const zipPath = path.join(root, bundle.filename);
    await fs.writeFile(zipPath, bundle.bytes);

    // Verify ZIP structure, SHA256SUMS, and .npz/.npy payload parity (stdlib + optional NumPy).
    const py = spawnSync(
      'python3',
      [
        '-c',
        `
import ast, hashlib, io, json, struct, sys, zipfile

def read_npy(raw):
    assert raw[:8] == b"\\x93NUMPY\\x01\\x00", f"bad npy magic: {raw[:8]!r}"
    hlen = struct.unpack("<H", raw[8:10])[0]
    header = ast.literal_eval(raw[10:10+hlen].decode("latin1").strip())
    body = raw[10+hlen:]
    return header, body

with zipfile.ZipFile(sys.argv[1], "r") as zf:
    names = set(zf.namelist())
    expected = {"manifest.json", "policy.onnx", "ref.npz", "reference.json", "joint_map.json", "act_onnx.py", "README.md", "SHA256SUMS.txt"}
    assert names == expected, f"unexpected entries: {names}"
    for line in zf.read("SHA256SUMS.txt").decode("utf-8").strip().splitlines():
        digest, name = line.split("  ", 1)
        assert hashlib.sha256(zf.read(name)).hexdigest() == digest, f"digest mismatch on {name}"
    manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
    assert manifest["runtime"]["provider"] == "CPUExecutionProvider"
    assert manifest["runtime"]["bpuQuantizationRequired"] is False
    assert manifest["referenceLeadFrames"] == 6
    assert len(manifest["stanceRad20"]) == 20
    assert len(manifest["residualScale18"]) == 18
    ref_json = json.loads(zf.read("reference.json").decode("utf-8"))
    npz_bytes = zf.read("ref.npz")
    with zipfile.ZipFile(io.BytesIO(npz_bytes), "r") as npz_zf:
        assert set(npz_zf.namelist()) == {"joint_pos.npy", "joint_vel.npy", "fps.npy"}
        pos_hdr, pos_body = read_npy(npz_zf.read("joint_pos.npy"))
        frames = len(ref_json["joint_pos"])
        assert pos_hdr == {"descr": "<f4", "fortran_order": False, "shape": (frames, 20)}
        vals = struct.unpack(f"<{frames * 20}f", pos_body)
        flat = [float(x) for row in ref_json["joint_pos"] for x in row]
        assert max(abs(a - b) for a, b in zip(vals, flat)) < 1e-6
        fps_hdr, fps_body = read_npy(npz_zf.read("fps.npy"))
        assert fps_hdr == {"descr": "<i4", "fortran_order": False, "shape": (1,)}
        assert struct.unpack("<i", fps_body)[0] == 50
    try:
        import numpy as np
    except ImportError:
        np = None
    if np is not None:
        npz = np.load(io.BytesIO(npz_bytes), allow_pickle=False)
        np.testing.assert_allclose(npz["joint_pos"], np.asarray(ref_json["joint_pos"], dtype=np.float32), atol=1e-6)
        np.testing.assert_allclose(npz["joint_vel"], np.asarray(ref_json["joint_vel"], dtype=np.float32), atol=1e-6)
        assert int(npz["fps"][0]) == 50
print("ZIP_AND_NPZ_OK")
`,
        zipPath,
      ],
      { encoding: 'utf8' },
    );
    expect(py.status, py.stderr).toBe(0);
    expect(py.stdout).toContain('ZIP_AND_NPZ_OK');

    // Cross-account isolation: another student's owner key has no retained policy.
    const otherAccount = await buildOriginmanX5CpuBundle(run, 'student-2', 'student-2');
    expect(otherAccount.ok).toBe(false);
  });

  it('serves GET /api/v1/duck/runs/:id/originman-cpu-bundle and recovers uploaded reference trajectories from Worker', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'originman-cpu-route-'));
    tempDirs.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = root;
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    invalidateSim2RealStoreCacheForTest();

    const prepared = await prepareOriginmanMotion({ presetId: 'example-arms-preset' });
    const referenceBytes = Buffer.from(JSON.stringify(prepared.trajectory), 'utf8');
    const referenceFileSha256 = createHash('sha256').update(referenceBytes).digest('hex');
    const onnxBytes = Buffer.from('originman-uploaded-ref-onnx');
    const policySha256 = createHash('sha256').update(onnxBytes).digest('hex');
    await retainPolicyArtifact(policySha256, onnxBytes, undefined);

    const worker = await createSim2RealComputeResource({
      name: 'Classroom Worker 1',
      runnerUrl: 'http://127.0.0.1:19199/train',
    });

    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      status: 'completed',
      mock: false,
      taskId: 'originman-reference-track',
      contractId: 'custom-policy-originman-reference-v2',
      computeResourceId: worker.id,
      externalRunId: 'worker-upload-ref-1',
      summary: 'completed',
      training: {
        profile: 'smoke',
        engine: 'originman-reference-ppo',
        algorithm: 'ppo',
        video: false,
        originmanReferenceComposition: {
          ...prepared.provenance,
          source: 'upload',
        },
        originmanReferenceSummary: {
          trainingSteps: 65536,
          seed: 7,
          frames: prepared.trajectory.joint_pos.length,
          fps: prepared.trajectory.fps,
          trajectorySha256: prepared.provenance.trajectorySha256,
        },
      },
      artifact: {
        artifactId: 'policy',
        artifactRef: 'artifact://policy.onnx',
        kind: 'compiled',
        format: 'onnx',
        sha256: policySha256,
        deployable: false,
      },
      metrics: {
        engine: 'originman-reference-ppo',
        contractValid: true,
        observationSize: 78,
        actionSize: 18,
        originmanReference: {
          trajectorySha256: prepared.provenance.trajectorySha256,
          referenceSha256: referenceFileSha256,
          sceneSha256: MESH_SCENE,
          referenceLeadFrames: 4,
          qualityGatePassed: true,
        },
      },
    });

    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === '127.0.0.1' && url.port === '19199') {
        if (url.pathname === '/runs/worker-upload-ref-1/reference') {
          return new Response(referenceBytes, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-length': String(referenceBytes.length),
              'x-artifact-sha256': referenceFileSha256,
            },
          });
        }
        return new Response(null, { status: 404 });
      }
      return realFetch(input, init);
    });

    const app = express();
    app.use(createSim2RealRouter({}, { prefix: '/api/v1/duck' }));
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await realFetch(
        `http://127.0.0.1:${port}/api/v1/duck/runs/${run.id}/originman-cpu-bundle`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/zip');
      expect(response.headers.get('x-policy-sha256')).toBe(policySha256);
      expect(response.headers.get('x-trajectory-sha256')).toBe(
        prepared.provenance.trajectorySha256,
      );
      const body = Buffer.from(await response.arrayBuffer());
      expect(createHash('sha256').update(body).digest('hex')).toBe(
        response.headers.get('x-bundle-sha256'),
      );

      // Once backfilled from Worker, subsequent exports must succeed even if Worker goes offline.
      fetchSpy.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === '127.0.0.1' && url.port === '19199') {
          return new Response(null, { status: 502 });
        }
        return realFetch(input, init);
      });
      const offlineExport = await realFetch(
        `http://127.0.0.1:${port}/api/v1/duck/runs/${run.id}/originman-cpu-bundle`,
      );
      expect(offlineExport.status).toBe(200);
      expect(offlineExport.headers.get('x-trajectory-sha256')).toBe(
        prepared.provenance.trajectorySha256,
      );
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('exports uploaded reference trajectories directly from platform archive when Worker is unreachable and enforces owner isolation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'originman-cpu-upload-retained-'));
    tempDirs.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = root;
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    invalidateSim2RealStoreCacheForTest();

    const prepared = await prepareOriginmanMotion({ presetId: 'example-arms-preset' });
    const onnxBytes = Buffer.from('originman-uploaded-offline-onnx');
    const policySha256 = createHash('sha256').update(onnxBytes).digest('hex');
    await retainPolicyArtifact(policySha256, onnxBytes, 'student-upload');
    expect(
      await retainOriginmanReferenceTrajectory(
        prepared.provenance.trajectorySha256,
        prepared.trajectory,
        'student-upload',
      ),
    ).toBe(true);

    const run = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'completed',
        mock: false,
        taskId: 'originman-reference-track',
        contractId: 'custom-policy-originman-reference-v2',
        externalRunId: 'worker-offline-upload-1',
        summary: 'completed',
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          video: false,
          originmanReferenceComposition: {
            ...prepared.provenance,
            source: 'upload',
          },
          originmanReferenceSummary: {
            trainingSteps: 65536,
            seed: 7,
            frames: prepared.trajectory.joint_pos.length,
            fps: prepared.trajectory.fps,
            trajectorySha256: prepared.provenance.trajectorySha256,
          },
        },
        artifact: {
          artifactId: 'policy',
          artifactRef: 'artifact://policy.onnx',
          kind: 'compiled',
          format: 'onnx',
          sha256: policySha256,
          deployable: false,
        },
        metrics: {
          engine: 'originman-reference-ppo',
          contractValid: true,
          observationSize: 78,
          actionSize: 18,
          originmanReference: {
            trajectorySha256: prepared.provenance.trajectorySha256,
            sceneSha256: MESH_SCENE,
            referenceLeadFrames: 4,
            qualityGatePassed: true,
          },
        },
      },
      'student-upload',
    );

    const exported = await buildOriginmanX5CpuBundle(run, 'student-upload', 'student-upload');
    expect(exported.ok).toBe(true);

    // Different owner with retained policy must NOT see student-upload's archived upload trajectory.
    await retainPolicyArtifact(policySha256, onnxBytes, 'student-other');
    const crossOwner = await buildOriginmanX5CpuBundle(run, 'student-other', 'student-other');
    expect(crossOwner.ok).toBe(false);
    if (!crossOwner.ok) expect(crossOwner.code).toBe('ORIGINMAN_CPU_BUNDLE_TRAJECTORY_UNAVAILABLE');
  });

  it('refuses export when qualityGatePassed is false and writes baselineFallback/quickCheck metadata into manifest', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'originman-cpu-guards-'));
    tempDirs.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = root;
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    invalidateSim2RealStoreCacheForTest();

    const prepared = await prepareOriginmanMotion({ presetId: 'example-arms-preset' });
    const onnxBytes = Buffer.from('originman-guard-onnx');
    const policySha256 = createHash('sha256').update(onnxBytes).digest('hex');
    await retainPolicyArtifact(policySha256, onnxBytes, 'student-guard');

    const baseRunInput = {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local' as const,
      status: 'completed' as const,
      mock: false,
      taskId: 'originman-reference-track',
      contractId: 'custom-policy-originman-reference-v2',
      externalRunId: 'worker-guard-1',
      summary: 'completed',
      training: {
        profile: 'standard' as const,
        engine: 'originman-reference-ppo',
        algorithm: 'ppo',
        video: true,
        originmanReferenceComposition: prepared.provenance,
        originmanReferenceSummary: {
          trainingSteps: 503808,
          seed: 7,
          frames: prepared.trajectory.joint_pos.length,
          fps: prepared.trajectory.fps,
          trajectorySha256: prepared.provenance.trajectorySha256,
        },
      },
      artifact: {
        artifactId: 'policy',
        artifactRef: 'artifact://policy.onnx',
        kind: 'compiled' as const,
        format: 'onnx' as const,
        sha256: policySha256,
        deployable: false,
      },
    };

    const failedRun = await createSim2RealRun(
      {
        ...baseRunInput,
        metrics: {
          engine: 'originman-reference-ppo',
          contractValid: true,
          observationSize: 78,
          actionSize: 18,
          trainingSteps: 503808,
          originmanReference: {
            trajectorySha256: prepared.provenance.trajectorySha256,
            sceneSha256: MESH_SCENE,
            qualityGatePassed: false,
          },
        },
      },
      'student-guard',
    );
    const blocked = await buildOriginmanX5CpuBundle(failedRun, 'student-guard', 'student-guard');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.status).toBe(409);
      expect(blocked.code).toBe('ORIGINMAN_CPU_BUNDLE_GATE_FAILED');
    }

    const fallbackRun = await createSim2RealRun(
      {
        ...baseRunInput,
        metrics: {
          engine: 'originman-reference-ppo',
          contractValid: true,
          observationSize: 78,
          actionSize: 18,
          trainingSteps: 503808,
          originmanReference: {
            trajectorySha256: prepared.provenance.trajectorySha256,
            sceneSha256: MESH_SCENE,
            qualityGatePassed: true,
            policySelection: 'reference-baseline',
            trackingRmseRad: 0.031873,
            zeroResidualRmseRad: 0.031873,
          },
        },
      },
      'student-guard',
    );
    const exported = await buildOriginmanX5CpuBundle(fallbackRun, 'student-guard', 'student-guard');
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.baselineFallback).toBe(true);
    expect(exported.policySelection).toBe('reference-baseline');
    expect(exported.quickCheck).toBe(false);
    expect(exported.silentFailure).toBe(true);
    expect(exported.recommendedForBoard).toBe(false);
    expect(exported.recommendedFlags).toEqual({
      safe: '--safe --confirm YES',
      staged: '--alpha 0.6 --speed 1.0 --confirm YES',
      full: '--alpha 1.0 --speed 1.0 --confirm YES',
      lowHzFallback: '--read-period 0.08 --write-hz 20 --confirm YES',
    });
    const zipPath = path.join(root, exported.filename);
    await fs.writeFile(zipPath, exported.bytes);
    const py = spawnSync(
      'python3',
      [
        '-c',
        `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    m = json.loads(zf.read("manifest.json").decode("utf-8"))
    readme = zf.read("README.md").decode("utf-8")
assert m["policySelection"] == "reference-baseline"
assert m["baselineFallback"] is True
assert m["quickCheck"] is False
assert m["silentFailure"] is True
assert m["recommendedForBoard"] is False
assert m["improvementPct"] == 0
assert m["recommendedFlags"]["safe"] == "--safe --confirm YES"
assert m["recommendedFlags"]["full"] == "--alpha 1.0 --speed 1.0 --confirm YES"
assert m["runtime"]["defaultWriteHz"] == 25
assert m["runtime"]["defaultReadPeriodSec"] == 0.06
assert "零残差" in m["deploymentAdvisory"]
assert "--safe --confirm YES" in readme
assert "--alpha 0.3" not in readme
print("MANIFEST_GUARD_OK")`,
        zipPath,
      ],
      { encoding: 'utf8' },
    );
    expect(py.status, py.stderr).toBe(0);
    expect(py.stdout).toContain('MANIFEST_GUARD_OK');
  });
});
