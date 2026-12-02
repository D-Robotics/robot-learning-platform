import { describe, expect, it } from 'vitest';
import { defaultOriginmanMuJoCoGl, validateSimulationCommand } from './originman-simulator.js';

describe('OriginMan simulator MuJoCo GL backend selection', () => {
  it('defaults to cgl on macOS and egl on Linux when unset', () => {
    expect(defaultOriginmanMuJoCoGl('darwin', undefined)).toBe('cgl');
    expect(defaultOriginmanMuJoCoGl('darwin', '   ')).toBe('cgl');
    expect(defaultOriginmanMuJoCoGl('linux', undefined)).toBe('egl');
  });

  it('honors an explicit RDK_ORIGINMAN_SIM_GL override on every platform', () => {
    expect(defaultOriginmanMuJoCoGl('darwin', 'glfw')).toBe('glfw');
    expect(defaultOriginmanMuJoCoGl('linux', 'osmesa')).toBe('osmesa');
  });
});

describe('OriginMan simulator chaos, head, and directional push commands', () => {
  it('accepts valid 360-degree push, chaos modifiers, and 2-DOF head commands', () => {
    expect(
      validateSimulationCommand({ command: 'push', force: 6.5, angleDeg: 180, duration: 0.2 }),
    ).toEqual({ command: 'push', force: 6.5, angleDeg: 180, duration: 0.2 });

    expect(
      validateSimulationCommand({
        command: 'chaos',
        frictionScale: 0.25,
        payloadKg: 0.45,
        floorTiltDeg: 2.5,
        earthquakeAmpDeg: 3.0,
        earthquakeHz: 1.8,
      }),
    ).toMatchObject({ command: 'chaos', frictionScale: 0.25, payloadKg: 0.45 });

    expect(validateSimulationCommand({ command: 'chaos', reset: true })).toEqual({
      command: 'chaos',
      reset: true,
    });

    expect(validateSimulationCommand({ command: 'head', pan: 0.5, tilt: -0.2 })).toEqual({
      command: 'head',
      pan: 0.5,
      tilt: -0.2,
    });
    expect(validateSimulationCommand({ command: 'head', release: true })).toEqual({
      command: 'head',
      release: true,
    });
  });

  it('rejects out-of-range chaos or head values', () => {
    expect(() => validateSimulationCommand({ command: 'chaos', frictionScale: 0.05 })).toThrow(
      'invalid_command',
    );
    expect(() => validateSimulationCommand({ command: 'chaos', payloadKg: 5.0 })).toThrow(
      'invalid_command',
    );
    expect(() => validateSimulationCommand({ command: 'head', pan: 3.2 })).toThrow(
      'invalid_command',
    );
    expect(() => validateSimulationCommand({ command: 'push', force: 5, duration: 2.0 })).toThrow(
      'invalid_command',
    );
  });
});
