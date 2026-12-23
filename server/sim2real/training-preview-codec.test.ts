import { describe, expect, it } from 'vitest';
import { validateLivePreviewPayload, validateLivePreviewScenePayload } from './training-preview.js';

const base = {
  schemaVersion: 1,
  engine: 'starter-ppo',
  iteration: 3,
  totalIterations: 5,
  timesteps: 120,
  fps: 30,
  maxTiltDeg: 1.5,
  capturedAt: '2026-01-01T00:00:00.000Z',
};

describe('training preview payload codecs (P2-1)', () => {
  it('accepts a valid 20-DOF articulated clip and rejects wrong joint widths/frames', () => {
    const frame = {
      t: 0.5,
      rootPos: [0, 0, 0.4],
      rootQuat: [0, 0, 0, 1],
      joints: Array(20).fill(0.1),
    };
    const clip = validateLivePreviewPayload({ ...base, frames: [frame] });
    expect(clip?.renderKind).toBe('articulated-joints');
    expect(clip?.frames).toHaveLength(1);
    // 19 joints is not the 20-DOF contract.
    expect(
      validateLivePreviewPayload({ ...base, frames: [{ ...frame, joints: Array(19).fill(0) }] }),
    ).toBeNull();
    // 401 frames exceeds the preview bound.
    expect(
      validateLivePreviewPayload({
        ...base,
        frames: Array.from({ length: 401 }, () => frame),
      }),
    ).toBeNull();
  });

  it('checks explicit body byte length and scene snapshot bounds', () => {
    const bodyCount = 3;
    const frameCount = 2;
    const expectedBytes = bodyCount * frameCount * 7 * 4;
    const good = validateLivePreviewPayload({
      ...base,
      bodyCount,
      frameCount,
      bodiesSamples: Buffer.alloc(expectedBytes).toString('base64'),
    });
    expect(good?.renderKind).toBe('mujoco-scene');
    expect(good?.frameCount).toBe(2);
    const truncated = validateLivePreviewPayload({
      ...base,
      bodyCount,
      frameCount,
      bodiesSamples: Buffer.alloc(expectedBytes - 4).toString('base64'),
    });
    expect(truncated).toBeNull();

    const sha = 'a'.repeat(64);
    const scene = validateLivePreviewScenePayload({
      sceneSha256: sha,
      scene: { version: 1, bodyCount: 2, geoms: [], meshes: {} },
    });
    expect(scene?.sceneSha256).toBe(sha);
    expect(
      validateLivePreviewScenePayload({
        sceneSha256: sha,
        scene: { version: 2, bodyCount: 2, geoms: [], meshes: {} },
      }),
    ).toBeNull();
  });
});
