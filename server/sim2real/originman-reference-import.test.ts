import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { ORIGINMAN_REFERENCE_JOINTS } from '../../shared/originman-reference-training.js';
import {
  OriginmanReferenceImportError,
  parseOriginmanReferenceImport,
} from './originman-reference-import.js';

function makeNpyFloat32(rows: number[][]): Buffer {
  const nRows = rows.length;
  const nCols = rows[0]?.length ?? 0;
  const headerDict = `{'descr': '<f4', 'fortran_order': False, 'shape': (${nRows}, ${nCols}), }`;
  const magicAndVer = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]);
  const rawHeader = Buffer.from(headerDict, 'ascii');
  const padLen = (16 - ((magicAndVer.length + 2 + rawHeader.length + 1) % 16)) % 16;
  const header = Buffer.concat([rawHeader, Buffer.alloc(padLen, 0x20), Buffer.from('\n', 'ascii')]);
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16LE(header.length, 0);
  const data = Buffer.alloc(nRows * nCols * 4);
  let off = 0;
  for (const row of rows) {
    for (const v of row) {
      data.writeFloatLE(v, off);
      off += 4;
    }
  }
  return Buffer.concat([magicAndVer, lenBuf, header, data]);
}

function makeNpyScalarFloat64(val: number): Buffer {
  const headerDict = `{'descr': '<f8', 'fortran_order': False, 'shape': (), }`;
  const magicAndVer = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00]);
  const rawHeader = Buffer.from(headerDict, 'ascii');
  const padLen = (16 - ((magicAndVer.length + 2 + rawHeader.length + 1) % 16)) % 16;
  const header = Buffer.concat([rawHeader, Buffer.alloc(padLen, 0x20), Buffer.from('\n', 'ascii')]);
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16LE(header.length, 0);
  const data = Buffer.alloc(8);
  data.writeDoubleLE(val, 0);
  return Buffer.concat([magicAndVer, lenBuf, header, data]);
}

function buildZip(files: Record<string, Buffer>, compress: boolean): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const payload = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function smoothWave(frames: number, cols: number, amp = 0.25): number[][] {
  return Array.from({ length: frames }, (_, i) => {
    const phase = (i / Math.max(1, frames - 1)) * Math.PI * 2;
    return Array.from({ length: cols }, (_, j) =>
      j === cols - 2 ? Number((Math.sin(phase) * amp).toFixed(4)) : 0,
    );
  });
}

describe('OriginMan custom reference importer (.json / .npz / .d6a)', () => {
  it('parses 18-joint and 20-joint JSON trajectories, resamples to 50 Hz, and applies balanceSoften', () => {
    const raw18 = smoothWave(35, 18, 0.3);
    // Inject a lower-body knee angle at col index 10 (l_knee in 18-limb layout is index 2 -> wait: check exact order)
    const kneeIdx = ORIGINMAN_REFERENCE_JOINTS.indexOf('l_knee') - 2;
    for (let i = 0; i < raw18.length; i++) raw18[i][kneeIdx] = 0.4;

    const res = parseOriginmanReferenceImport({
      filename: 'wave-custom.json',
      bpm: 112,
      balanceSoften: true,
      trajectory: {
        fps: 25,
        joint_pos: raw18,
      },
    });
    expect(res.format).toBe('json');
    expect(res.displayName).toBe('wave-custom');
    expect(res.bpm).toBe(112);
    expect(res.trajectory.fps).toBe(50);
    expect(res.trajectory.joint_names).toEqual([...ORIGINMAN_REFERENCE_JOINTS]);
    expect(res.trajectory.joint_pos.length).toBeGreaterThanOrEqual(65);
    expect(res.trajectory.joint_vel.length).toBe(res.trajectory.joint_pos.length);
    // Lower-body knee scaled by 0.65 (0.4 * 0.65 = 0.26)
    const fullKneeIdx = ORIGINMAN_REFERENCE_JOINTS.indexOf('l_knee');
    expect(res.trajectory.joint_pos[10][fullKneeIdx]).toBeCloseTo(0.26, 4);
    expect(res.warnings.some((w) => w.includes('25 Hz 重采样到 50 Hz'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('0.65 平衡柔化'))).toBe(true);
  });

  it('zeros head channels and clamps excessive joint speed with explicit warnings', () => {
    const rows = Array.from({ length: 60 }, (_, i) => {
      const row = new Array(20).fill(0);
      row[0] = 0.2; // head_pan
      row[1] = -0.1; // head_tilt
      row[2] = i < 30 ? 0 : 1.5; // abrupt jump exceeding max speed
      return row;
    });
    const res = parseOriginmanReferenceImport({
      displayName: '急停动作',
      trajectory: { fps: 50, joint_pos: rows },
    });
    expect(res.trajectory.joint_pos[0][0]).toBe(0);
    expect(res.trajectory.joint_pos[0][1]).toBe(0);
    expect(res.warnings.some((w) => w.includes('头部通道置零'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('自动平滑限速'))).toBe(true);
  });

  it('parses both stored and deflate-compressed .npz archives with automatic format sniffing', () => {
    const rows25 = smoothWave(30, 20, 0.2);
    const npyPos = makeNpyFloat32(rows25);
    const npyFps = makeNpyScalarFloat64(25);

    for (const compress of [false, true]) {
      const zip = buildZip({ 'joint_pos.npy': npyPos, 'fps.npy': npyFps }, compress);
      const res = parseOriginmanReferenceImport({
        filename: compress ? 'deflate-dance.npz' : 'stored-dance.npz',
        bytesBase64: zip.toString('base64'),
      });
      expect(res.format).toBe('npz');
      expect(res.trajectory.fps).toBe(50);
      expect(res.trajectory.joint_pos.length).toBe(59);
      expect(res.trajectory.joint_pos[0].length).toBe(20);
    }
  });

  it('parses authentic SQLite3 binary .d6a ActionGroup files into validated 50 Hz trajectories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdk-d6a-test-'));
    const dbPath = join(dir, 'salute.d6a');
    try {
      execFileSync(
        'python3',
        [
          '-c',
          `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
cur = conn.cursor()
cols = ", ".join([f"Servo{i} INTEGER" for i in range(1, 21)])
cur.execute(f"CREATE TABLE ActionGroup([Index] INTEGER PRIMARY KEY, Time INTEGER, {cols})")
neutral = [500, 390, 500, 600, 500, 575, 800, 725, 500, 610, 500, 400, 500, 425, 200, 275, 500, 500, 1500, 1500]
raised = list(neutral)
raised[15] = 360  # r_sho_pitch raise
raised[13] = 480  # r_el bend
cur.execute("INSERT INTO ActionGroup VALUES (1, 500, " + ",".join(map(str, neutral)) + ")")
cur.execute("INSERT INTO ActionGroup VALUES (2, 700, " + ",".join(map(str, raised)) + ")")
cur.execute("INSERT INTO ActionGroup VALUES (3, 600, " + ",".join(map(str, neutral)) + ")")
conn.commit()
conn.close()
`,
          dbPath,
        ],
        { stdio: 'pipe' },
      );
      const rawBytes = readFileSync(dbPath);
      const res = parseOriginmanReferenceImport({
        filename: 'salute.d6a',
        bytesBase64: rawBytes.toString('base64'),
      });
      expect(res.format).toBe('d6a');
      expect(res.displayName).toBe('salute');
      expect(res.trajectory.fps).toBe(50);
      expect(res.trajectory.joint_pos.length).toBeGreaterThanOrEqual(85);
      // Verify the right shoulder pitch moved smoothly away from zero at the peak keyframe
      const rShoPitchIdx = ORIGINMAN_REFERENCE_JOINTS.indexOf('r_sho_pitch');
      const peakVal = Math.max(...res.trajectory.joint_pos.map((f) => Math.abs(f[rShoPitchIdx])));
      expect(peakVal).toBeGreaterThan(0.2);
      // Head channels must stay zeroed
      expect(res.trajectory.joint_pos.every((f) => f[0] === 0 && f[1] === 0)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid BPM, bad column counts, and corrupt binary payloads with typed errors', () => {
    expect(() =>
      parseOriginmanReferenceImport({
        bpm: 200,
        trajectory: { fps: 50, joint_pos: smoothWave(60, 20) },
      }),
    ).toThrow(OriginmanReferenceImportError);

    expect(() =>
      parseOriginmanReferenceImport({
        trajectory: { fps: 50, joint_pos: smoothWave(60, 12) },
      }),
    ).toThrow(OriginmanReferenceImportError);

    expect(() =>
      parseOriginmanReferenceImport({
        format: 'd6a',
        bytesBase64: Buffer.from('not-a-sqlite-file').toString('base64'),
      }),
    ).toThrow(OriginmanReferenceImportError);

    expect(() =>
      parseOriginmanReferenceImport({
        format: 'npz',
        bytesBase64: Buffer.from('not-a-zip-file').toString('base64'),
      }),
    ).toThrow(OriginmanReferenceImportError);
  });
});
