import { describe, expect, it } from 'vitest';
import { defaultOriginmanMuJoCoGl } from './originman-simulator.js';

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
