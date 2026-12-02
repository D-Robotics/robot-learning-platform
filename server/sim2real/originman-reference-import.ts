/**
 * Zero-dependency server-side OriginMan custom motion importer.
 *
 * Parses authentic Hiwonder/OriginMan SQLite3 binary `.d6a` ActionGroups,
 * NumPy `.npz` archives (stored or deflate), and JSON trajectory payloads into
 * validated 50 Hz `OriginmanReferenceTrajectory` objects suitable for
 * `originman-reference-ppo` training and RDK X5 CPU deployment.
 */
import { inflateRawSync } from 'node:zlib';
import {
  ORIGINMAN_REFERENCE_JOINTS,
  ORIGINMAN_REFERENCE_MAX_FRAMES,
  originmanReferenceCalibration,
  validateOriginmanReferenceTrajectory,
  type OriginmanReferenceTrajectory,
} from '../../shared/originman-reference-training.js';

const FPS = originmanReferenceCalibration.trajectory.fps;
const MAX_ABS_RAD = originmanReferenceCalibration.trajectory.maxAbsRad;
const MAX_SPEED_RAD_S = originmanReferenceCalibration.trajectory.maxSpeedRadPerS;
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const SQLITE_MAGIC = 'SQLite format 3\0';

const ORIGINMAN_SERVO_MAP: readonly {
  joint: string;
  servo: number;
  pwmZero: number;
  sign: number;
  scale: number;
}[] = [
  { joint: 'head_pan', servo: 19, pwmZero: 1500, sign: -1, scale: 0.00209 },
  { joint: 'head_tilt', servo: 20, pwmZero: 1500, sign: -1, scale: 0.00209 },
  { joint: 'l_ank_roll', servo: 1, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'l_ank_pitch', servo: 2, pwmZero: 390, sign: 1, scale: 0.00418 },
  { joint: 'l_knee', servo: 3, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'l_hip_pitch', servo: 4, pwmZero: 600, sign: -1, scale: 0.00418 },
  { joint: 'l_hip_roll', servo: 5, pwmZero: 500, sign: -1, scale: 0.00418 },
  { joint: 'l_el', servo: 6, pwmZero: 575, sign: 1, scale: 0.00418 },
  { joint: 'l_sho_roll', servo: 7, pwmZero: 800, sign: 1, scale: 0.00418 },
  { joint: 'l_sho_pitch', servo: 8, pwmZero: 725, sign: -1, scale: 0.00418 },
  { joint: 'r_ank_roll', servo: 9, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_ank_pitch', servo: 10, pwmZero: 610, sign: -1, scale: 0.00418 },
  { joint: 'r_knee', servo: 11, pwmZero: 500, sign: -1, scale: 0.00418 },
  { joint: 'r_hip_pitch', servo: 12, pwmZero: 400, sign: 1, scale: 0.00418 },
  { joint: 'r_hip_roll', servo: 13, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_el', servo: 14, pwmZero: 425, sign: 1, scale: 0.00418 },
  { joint: 'r_sho_roll', servo: 15, pwmZero: 200, sign: 1, scale: 0.00418 },
  { joint: 'r_sho_pitch', servo: 16, pwmZero: 275, sign: 1, scale: 0.00418 },
  { joint: 'l_hand', servo: 17, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_hand', servo: 18, pwmZero: 500, sign: 1, scale: 0.00418 },
];

const JOINT_INDEX = new Map<string, number>(
  ORIGINMAN_REFERENCE_JOINTS.map((name, idx) => [name, idx]),
);

const LOWER_BODY_JOINTS = new Set([
  'l_hip_roll',
  'l_hip_pitch',
  'l_knee',
  'l_ank_pitch',
  'l_ank_roll',
  'r_hip_roll',
  'r_hip_pitch',
  'r_knee',
  'r_ank_pitch',
  'r_ank_roll',
]);

export class OriginmanReferenceImportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = 'ORIGINMAN_IMPORT_INVALID') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface OriginmanReferenceImportInput {
  format?: 'json' | 'd6a' | 'npz';
  filename?: string;
  displayName?: string;
  bpm?: number;
  balanceSoften?: boolean;
  trajectory?: unknown;
  bytesBase64?: string;
}

export interface OriginmanReferenceImportResult {
  trajectory: OriginmanReferenceTrajectory;
  format: 'json' | 'd6a' | 'npz';
  displayName: string;
  bpm: number;
  warnings: string[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round6(v: number): number {
  return Number(v.toFixed(6));
}

function computeVelocities(positions: number[][]): number[][] {
  const n = positions.length;
  const cols = ORIGINMAN_REFERENCE_JOINTS.length;
  const velocities: number[][] = Array.from({ length: n }, () => new Array(cols).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 2; j < cols; j++) {
      let vel: number;
      if (i === 0) {
        vel = (positions[Math.min(1, n - 1)][j] - positions[0][j]) * FPS;
      } else if (i === n - 1) {
        vel = (positions[n - 1][j] - positions[Math.max(0, n - 2)][j]) * FPS;
      } else {
        vel = ((positions[i + 1][j] - positions[i - 1][j]) * FPS) / 2;
      }
      velocities[i][j] = round6(clamp(vel, -MAX_SPEED_RAD_S * 0.99, MAX_SPEED_RAD_S * 0.99));
    }
  }
  return velocities;
}

function rateLimitAndSanitizePositions(
  rawPositions: number[][],
  balanceSoften: boolean,
  warnings: string[],
): number[][] {
  const cols = ORIGINMAN_REFERENCE_JOINTS.length;
  const maxStep = (MAX_SPEED_RAD_S * 0.95) / FPS;
  const out: number[][] = [];
  let clampedSpeed = false;
  let zeroedHead = false;
  for (let i = 0; i < rawPositions.length; i++) {
    const src = rawPositions[i];
    const row = new Array(cols).fill(0);
    if ((src[0] ?? 0) !== 0 || (src[1] ?? 0) !== 0) zeroedHead = true;
    for (let j = 2; j < cols; j++) {
      const jointName = ORIGINMAN_REFERENCE_JOINTS[j];
      let val = Number.isFinite(src[j]) ? src[j] : 0;
      if (balanceSoften && LOWER_BODY_JOINTS.has(jointName)) {
        val *= 0.65;
      }
      val = clamp(val, -MAX_ABS_RAD, MAX_ABS_RAD);
      if (i > 0) {
        const prev = out[i - 1][j];
        const delta = val - prev;
        if (Math.abs(delta) > maxStep) {
          val = prev + Math.sign(delta) * maxStep;
          clampedSpeed = true;
        }
      }
      row[j] = round6(val);
    }
    out.push(row);
  }
  if (zeroedHead) warnings.push('参考跟跳策略控制 18 路肢体关节，已自动将 2 路头部通道置零。');
  if (clampedSpeed)
    warnings.push(`部分帧关节角速度超过 ${MAX_SPEED_RAD_S} rad/s 上限，已自动平滑限速。`);
  if (balanceSoften) warnings.push('已对下肢关节幅值应用 0.65 平衡柔化系数，提升残差训练稳定性。');
  return out;
}

function remapJointMatrix(rows: number[][], sourceJointNames: string[] | undefined): number[][] {
  const cols = ORIGINMAN_REFERENCE_JOINTS.length;
  if (!sourceJointNames || sourceJointNames.length === 0) {
    if (rows[0]?.length === cols) return rows;
    if (rows[0]?.length === 18) {
      return rows.map((r) => [0, 0, ...r]);
    }
    throw new OriginmanReferenceImportError(
      `joint_pos 列数须为 20（完整关节）或 18（肢体关节），当前为 ${rows[0]?.length ?? 0}。`,
    );
  }
  const mapping: number[] = sourceJointNames.map(
    (name) => JOINT_INDEX.get(String(name).trim()) ?? -1,
  );
  if (!mapping.some((idx) => idx >= 2)) {
    throw new OriginmanReferenceImportError('joint_names 未包含可识别的 OriginMan 关节名称。');
  }
  return rows.map((r) => {
    const out = new Array(cols).fill(0);
    for (let srcIdx = 0; srcIdx < mapping.length && srcIdx < r.length; srcIdx++) {
      const dstIdx = mapping[srcIdx];
      if (dstIdx >= 0) out[dstIdx] = Number(r[srcIdx] ?? 0);
    }
    return out;
  });
}

function resampleTo50Hz(rows: number[][], sourceFps: number): number[][] {
  if (!Number.isFinite(sourceFps) || sourceFps <= 0 || sourceFps > 500) {
    throw new OriginmanReferenceImportError('采样频率 fps 须在 (0, 500] 之间。');
  }
  if (Math.abs(sourceFps - FPS) < 1e-6) return rows;
  if (rows.length < 2) return rows;
  const durationSec = (rows.length - 1) / sourceFps;
  const targetFrames = Math.max(
    FPS,
    Math.min(ORIGINMAN_REFERENCE_MAX_FRAMES, Math.round(durationSec * FPS) + 1),
  );
  const cols = rows[0].length;
  const out: number[][] = [];
  for (let i = 0; i < targetFrames; i++) {
    const srcPos = (i / FPS) * sourceFps;
    const lo = Math.min(rows.length - 1, Math.floor(srcPos));
    const hi = Math.min(rows.length - 1, lo + 1);
    const t = srcPos - lo;
    const frame = new Array(cols).fill(0);
    for (let j = 0; j < cols; j++) {
      frame[j] = rows[lo][j] * (1 - t) + rows[hi][j] * t;
    }
    out.push(frame);
  }
  return out;
}

// --- Pure-JS SQLite3 B-tree reader for authentic Hiwonder/OriginMan `.d6a` files ---

function readVarint(bytes: Uint8Array, offset: number): { value: number; length: number } {
  let value = 0;
  for (let i = 0; i < 9; i++) {
    const b = bytes[offset + i] ?? 0;
    if (i === 8) {
      value = value * 256 + b;
      return { value, length: 9 };
    }
    value = value * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) return { value, length: i + 1 };
  }
  return { value, length: 9 };
}

function readSignedBE(bytes: Uint8Array, offset: number, size: number): number {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + (bytes[offset + i] ?? 0);
  const signBit = 2 ** (size * 8 - 1);
  if (v >= signBit) v -= 2 ** (size * 8);
  return v;
}

function decodeSqliteRecord(payload: Uint8Array): unknown[] {
  const hdr = readVarint(payload, 0);
  const headerEnd = hdr.value;
  let pos = hdr.length;
  const serialTypes: number[] = [];
  while (pos < headerEnd && pos < payload.length) {
    const st = readVarint(payload, pos);
    serialTypes.push(st.value);
    pos += st.length;
  }
  let dataPos = headerEnd;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const values: unknown[] = [];
  const utf8 = new TextDecoder('utf-8');
  for (const st of serialTypes) {
    if (st === 0) values.push(null);
    else if (st === 1) {
      values.push(readSignedBE(payload, dataPos, 1));
      dataPos += 1;
    } else if (st === 2) {
      values.push(readSignedBE(payload, dataPos, 2));
      dataPos += 2;
    } else if (st === 3) {
      values.push(readSignedBE(payload, dataPos, 3));
      dataPos += 3;
    } else if (st === 4) {
      values.push(readSignedBE(payload, dataPos, 4));
      dataPos += 4;
    } else if (st === 5) {
      values.push(readSignedBE(payload, dataPos, 6));
      dataPos += 6;
    } else if (st === 6) {
      values.push(readSignedBE(payload, dataPos, 8));
      dataPos += 8;
    } else if (st === 7) {
      values.push(view.getFloat64(dataPos, false));
      dataPos += 8;
    } else if (st === 8) values.push(0);
    else if (st === 9) values.push(1);
    else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      values.push(payload.slice(dataPos, dataPos + len));
      dataPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      values.push(utf8.decode(payload.subarray(dataPos, dataPos + len)));
      dataPos += len;
    } else {
      values.push(null);
    }
  }
  return values;
}

function readTableBTree(
  bytes: Uint8Array,
  pageSize: number,
  usableSize: number,
  rootPage: number,
): { rowid: number; values: unknown[] }[] {
  const rows: { rowid: number; values: unknown[] }[] = [];
  const visited = new Set<number>();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function assemblePayload(pageStart: number, cellOffset: number, payloadSize: number): Uint8Array {
    const maxLocal = usableSize - 35;
    if (payloadSize <= maxLocal) {
      return bytes.subarray(pageStart + cellOffset, pageStart + cellOffset + payloadSize);
    }
    const minLocal = Math.floor(((usableSize - 12) * 32) / 255) - 23;
    const k = minLocal + ((payloadSize - minLocal) % (usableSize - 4));
    const localSize = k <= maxLocal ? k : minLocal;
    const out = new Uint8Array(payloadSize);
    out.set(bytes.subarray(pageStart + cellOffset, pageStart + cellOffset + localSize), 0);
    let written = localSize;
    let overflowPage = dv.getUint32(pageStart + cellOffset + localSize, false);
    let hops = 0;
    while (overflowPage > 0 && written < payloadSize && hops < 4096) {
      hops++;
      const ovStart = (overflowPage - 1) * pageSize;
      if (ovStart + 4 > bytes.length) break;
      const nextPage = dv.getUint32(ovStart, false);
      const chunk = Math.min(usableSize - 4, payloadSize - written);
      out.set(bytes.subarray(ovStart + 4, ovStart + 4 + chunk), written);
      written += chunk;
      overflowPage = nextPage;
    }
    return out;
  }

  function walk(pageNumber: number): void {
    if (pageNumber < 1 || visited.has(pageNumber) || visited.size > 4096) return;
    visited.add(pageNumber);
    const pageStart = (pageNumber - 1) * pageSize;
    if (pageStart + 12 > bytes.length) return;
    const headerOffset = pageNumber === 1 ? 100 : 0;
    const pageType = bytes[pageStart + headerOffset];
    const cellCount = dv.getUint16(pageStart + headerOffset + 3, false);
    if (pageType === 0x05) {
      const ptrStart = pageStart + headerOffset + 12;
      for (let i = 0; i < cellCount; i++) {
        const cellOff = dv.getUint16(ptrStart + i * 2, false);
        walk(dv.getUint32(pageStart + cellOff, false));
      }
      walk(dv.getUint32(pageStart + headerOffset + 8, false));
    } else if (pageType === 0x0d) {
      const ptrStart = pageStart + headerOffset + 8;
      for (let i = 0; i < cellCount; i++) {
        const cellOff = dv.getUint16(ptrStart + i * 2, false);
        const sizeVar = readVarint(bytes, pageStart + cellOff);
        const rowIdVar = readVarint(bytes, pageStart + cellOff + sizeVar.length);
        const payloadOff = cellOff + sizeVar.length + rowIdVar.length;
        rows.push({
          rowid: rowIdVar.value,
          values: decodeSqliteRecord(assemblePayload(pageStart, payloadOff, sizeVar.value)),
        });
      }
    }
  }

  walk(rootPage);
  return rows;
}

function parseCreateTableColumns(sql: string): string[] {
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  if (open < 0 || close <= open) return [];
  return sql
    .slice(open + 1, close)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(part))
    .map((part) => part.match(/^["`[]?([A-Za-z0-9_]+)["`\]]?/)?.[1] ?? '')
    .filter(Boolean);
}

function parseD6aBytes(
  bytes: Buffer,
  balanceSoften: boolean,
  warnings: string[],
): OriginmanReferenceTrajectory {
  const arr = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (arr.length < 100 || new TextDecoder('utf-8').decode(arr.subarray(0, 16)) !== SQLITE_MAGIC) {
    throw new OriginmanReferenceImportError('文件不是有效的 SQLite3 .d6a 动作组文件。');
  }
  const dv = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  const rawPageSize = dv.getUint16(16, false);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  const reserved = arr[20] ?? 0;
  const usableSize = pageSize - reserved;
  if (pageSize < 512 || usableSize < 480) {
    throw new OriginmanReferenceImportError('.d6a SQLite 页大小无效。');
  }
  const masterRows = readTableBTree(arr, pageSize, usableSize, 1);
  let targetRoot = 0;
  let columns: string[] = [];
  for (const row of masterRows) {
    const [type, name, , rootPage, sql] = row.values;
    if (type !== 'table' || typeof name !== 'string' || typeof rootPage !== 'number') continue;
    if (name.toLowerCase() === 'actiongroup' || targetRoot === 0) {
      targetRoot = rootPage;
      columns = typeof sql === 'string' ? parseCreateTableColumns(sql) : [];
      if (name.toLowerCase() === 'actiongroup') break;
    }
  }
  if (!targetRoot) {
    throw new OriginmanReferenceImportError('.d6a 文件中未找到 ActionGroup 动作表。');
  }
  const dataRows = readTableBTree(arr, pageSize, usableSize, targetRoot);
  if (!dataRows.length) {
    throw new OriginmanReferenceImportError('.d6a ActionGroup 表为空，无法生成训练轨迹。');
  }
  const colIndex = new Map<string, number>();
  columns.forEach((c, idx) => colIndex.set(c.toLowerCase(), idx));
  const timeIdx = colIndex.get('time') ?? colIndex.get('duration') ?? 1;

  interface Keyframe {
    durationSec: number;
    pose: number[];
  }
  const keyframes: Keyframe[] = [];
  for (const row of dataRows) {
    const vals = row.values;
    const rawMs = Number(vals[timeIdx] ?? 200);
    const durationSec = clamp(Number.isFinite(rawMs) && rawMs > 0 ? rawMs / 1000 : 0.2, 0.04, 10.0);
    const pose = new Array(ORIGINMAN_REFERENCE_JOINTS.length).fill(0);
    for (const entry of ORIGINMAN_SERVO_MAP) {
      const jointIdx = JOINT_INDEX.get(entry.joint);
      if (jointIdx === undefined || jointIdx < 2) continue;
      const cIdx =
        colIndex.get(`servo${entry.servo}`) ??
        colIndex.get(`s${entry.servo}`) ??
        (columns.length >= 20 ? 1 + entry.servo : -1);
      if (cIdx < 0 || cIdx >= vals.length) continue;
      const pwm = Number(vals[cIdx]);
      if (!Number.isFinite(pwm)) continue;
      const rad = (pwm - entry.pwmZero) * entry.sign * entry.scale;
      pose[jointIdx] = clamp(rad, -MAX_ABS_RAD, MAX_ABS_RAD);
    }
    keyframes.push({ durationSec, pose });
  }

  // Build smooth 50 Hz trajectory starting from stance (0) -> keyframes -> return to stance.
  const neutral = new Array(ORIGINMAN_REFERENCE_JOINTS.length).fill(0);
  const rawPositions: number[][] = [];
  const appendSegment = (fromPose: number[], toPose: number[], durationSec: number) => {
    const steps = Math.max(1, Math.round(durationSec * FPS));
    for (let s = 1; s <= steps; s++) {
      const u = s / steps;
      // Smoothstep cosine interpolation avoids infinite jerk at keyframe corners.
      const blend = 0.5 - 0.5 * Math.cos(Math.PI * u);
      const frame = new Array(ORIGINMAN_REFERENCE_JOINTS.length).fill(0);
      for (let j = 2; j < frame.length; j++) {
        frame[j] = fromPose[j] + (toPose[j] - fromPose[j]) * blend;
      }
      rawPositions.push(frame);
      if (rawPositions.length >= ORIGINMAN_REFERENCE_MAX_FRAMES) return;
    }
  };

  let prev = neutral;
  for (const kf of keyframes) {
    appendSegment(prev, kf.pose, kf.durationSec);
    prev = kf.pose;
    if (rawPositions.length >= ORIGINMAN_REFERENCE_MAX_FRAMES) break;
  }
  if (rawPositions.length < ORIGINMAN_REFERENCE_MAX_FRAMES) {
    appendSegment(prev, neutral, 0.5);
  }
  while (rawPositions.length < FPS) {
    rawPositions.push([...(rawPositions[rawPositions.length - 1] ?? neutral)]);
  }
  warnings.push(
    `已从 .d6a 动作组解析 ${keyframes.length} 个关键帧并重采样为 50 Hz 参考轨迹（${rawPositions.length} 帧）。`,
  );
  const joint_pos = rateLimitAndSanitizePositions(rawPositions, balanceSoften, warnings);
  const joint_vel = computeVelocities(joint_pos);
  return validateOriginmanReferenceTrajectory(
    {
      schemaVersion: 1,
      fps: 50,
      joint_names: [...ORIGINMAN_REFERENCE_JOINTS],
      joint_pos,
      joint_vel,
    },
    'training',
  );
}

// --- Pure-JS `.npz` (ZIP + NumPy `.npy`) reader ---

function readZipEntries(bytes: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new OriginmanReferenceImportError('不是有效的 .npz（ZIP）压缩包。');
  const cdCount = bytes.readUInt16LE(eocd + 10);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  let pos = cdOffset;
  let totalUncompressed = 0;
  for (let idx = 0; idx < cdCount && idx < 64; idx++) {
    if (pos + 46 > bytes.length || bytes.readUInt32LE(pos) !== 0x02014b50) {
      throw new OriginmanReferenceImportError('.npz 中央目录损坏。');
    }
    const method = bytes.readUInt16LE(pos + 10);
    const compSize = bytes.readUInt32LE(pos + 20);
    const uncompSize = bytes.readUInt32LE(pos + 24);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localHeaderOffset = bytes.readUInt32LE(pos + 42);
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (uncompSize > 24 * 1024 * 1024) {
      throw new OriginmanReferenceImportError('.npz 内部数组体积超出 24 MiB 上限。');
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > 32 * 1024 * 1024) {
      throw new OriginmanReferenceImportError('.npz 解压后总体积超出 32 MiB 上限。');
    }
    if (
      localHeaderOffset + 30 > bytes.length ||
      bytes.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new OriginmanReferenceImportError('.npz 本地文件头损坏。');
    }
    const lNameLen = bytes.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = bytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      entries.set(name, Buffer.from(raw));
    } else if (method === 8) {
      entries.set(name, inflateRawSync(raw));
    } else {
      throw new OriginmanReferenceImportError(`.npz 使用了不支持的压缩方法 (${method})。`);
    }
  }
  return entries;
}

interface ParsedNpy {
  descr: string;
  shape: number[];
  data: number[] | string[];
}

function parseNpyBuffer(buf: Buffer): ParsedNpy {
  if (buf.length < 10 || buf[0] !== 0x93 || buf.subarray(1, 6).toString('ascii') !== 'NUMPY') {
    throw new OriginmanReferenceImportError('.npy 魔数无效。');
  }
  const major = buf[6];
  const headerLen = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8);
  const dataOffset = (major === 1 ? 10 : 12) + headerLen;
  const headerText = buf.subarray(major === 1 ? 10 : 12, dataOffset).toString('latin1');
  const descrMatch = headerText.match(/'descr'\s*:\s*'([^']+)'/);
  const fortranMatch = headerText.match(/'fortran_order'\s*:\s*(True|False)/);
  const shapeMatch = headerText.match(/'shape'\s*:\s*\(([^)]*)\)/);
  if (!descrMatch || !shapeMatch) {
    throw new OriginmanReferenceImportError('.npy 头信息不完整。');
  }
  if (fortranMatch?.[1] === 'True') {
    throw new OriginmanReferenceImportError('暂不支持 Fortran 列优先存储的 .npy 数组。');
  }
  const descr = descrMatch[1];
  const shape = shapeMatch[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s));
  const count = shape.reduce((acc, dim) => acc * dim, 1);
  const payload = buf.subarray(dataOffset);
  if (/^[<>|]f4$/.test(descr)) {
    const be = descr.startsWith('>');
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++)
      out[i] = be ? payload.readFloatBE(i * 4) : payload.readFloatLE(i * 4);
    return { descr, shape, data: out };
  }
  if (/^[<>|]f8$/.test(descr)) {
    const be = descr.startsWith('>');
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++)
      out[i] = be ? payload.readDoubleBE(i * 8) : payload.readDoubleLE(i * 8);
    return { descr, shape, data: out };
  }
  if (/^[<>|]i4$/.test(descr)) {
    const be = descr.startsWith('>');
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++)
      out[i] = be ? payload.readInt32BE(i * 4) : payload.readInt32LE(i * 4);
    return { descr, shape, data: out };
  }
  if (/^[<>|]i8$/.test(descr)) {
    const be = descr.startsWith('>');
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const val = be ? payload.readBigInt64BE(i * 8) : payload.readBigInt64LE(i * 8);
      out[i] = Number(val);
    }
    return { descr, shape, data: out };
  }
  const unicodeMatch = descr.match(/^([<>|])U(\d+)$/);
  if (unicodeMatch) {
    const be = unicodeMatch[1] === '>';
    const chars = Number(unicodeMatch[2]);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      let s = '';
      for (let c = 0; c < chars; c++) {
        const off = (i * chars + c) * 4;
        const cp = be ? payload.readUInt32BE(off) : payload.readUInt32LE(off);
        if (cp === 0) break;
        s += String.fromCodePoint(cp);
      }
      out.push(s);
    }
    return { descr, shape, data: out };
  }
  const byteStrMatch = descr.match(/^\|S(\d+)$/);
  if (byteStrMatch) {
    const stride = Number(byteStrMatch[1]);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const slice = payload.subarray(i * stride, (i + 1) * stride);
      const nul = slice.indexOf(0);
      out.push(slice.subarray(0, nul >= 0 ? nul : stride).toString('utf8'));
    }
    return { descr, shape, data: out };
  }
  throw new OriginmanReferenceImportError(`暂不支持的 .npy 数据类型 ${descr}。`);
}

function unflatten2d(flat: number[], rows: number, cols: number): number[][] {
  const out: number[][] = new Array(rows);
  for (let r = 0; r < rows; r++) {
    out[r] = flat.slice(r * cols, (r + 1) * cols);
  }
  return out;
}

function parseNpzBytes(
  bytes: Buffer,
  balanceSoften: boolean,
  warnings: string[],
): OriginmanReferenceTrajectory {
  const entries = readZipEntries(bytes);
  const posBuf = entries.get('joint_pos.npy') ?? entries.get('qpos.npy');
  if (!posBuf) {
    throw new OriginmanReferenceImportError('.npz 压缩包须包含 joint_pos.npy（二维浮点数组）。');
  }
  const posNpy = parseNpyBuffer(posBuf);
  if (posNpy.shape.length !== 2) {
    throw new OriginmanReferenceImportError('joint_pos.npy 须为二维矩阵 [帧数, 关节数]。');
  }
  const [nRows, nCols] = posNpy.shape;
  const rawRows = unflatten2d(posNpy.data as number[], nRows, nCols);

  let sourceJointNames: string[] | undefined;
  const namesBuf = entries.get('joint_names.npy');
  if (namesBuf) {
    const namesNpy = parseNpyBuffer(namesBuf);
    sourceJointNames = (namesNpy.data as string[]).map((s) => String(s));
  }
  let sourceFps = FPS;
  const fpsBuf = entries.get('fps.npy');
  if (fpsBuf) {
    const fpsNpy = parseNpyBuffer(fpsBuf);
    const val = Number(fpsNpy.data[0]);
    if (Number.isFinite(val) && val > 0) sourceFps = val;
  }

  let remapped = remapJointMatrix(rawRows, sourceJointNames);
  if (Math.abs(sourceFps - FPS) >= 1e-6) {
    remapped = resampleTo50Hz(remapped, sourceFps);
    warnings.push(`已将 .npz 轨迹从 ${sourceFps} Hz 重采样到 50 Hz（${remapped.length} 帧）。`);
  }
  const joint_pos = rateLimitAndSanitizePositions(remapped, balanceSoften, warnings);

  let joint_vel: number[][] | null = null;
  const velBuf = entries.get('joint_vel.npy');
  if (velBuf && !balanceSoften && Math.abs(sourceFps - FPS) < 1e-6) {
    const velNpy = parseNpyBuffer(velBuf);
    if (velNpy.shape.length === 2 && velNpy.shape[0] === nRows && velNpy.shape[1] === nCols) {
      const remappedVel = remapJointMatrix(
        unflatten2d(velNpy.data as number[], nRows, nCols),
        sourceJointNames,
      );
      joint_vel = remappedVel.map((r) => [
        0,
        0,
        ...r
          .slice(2)
          .map((v) => round6(clamp(Number.isFinite(v) ? v : 0, -MAX_SPEED_RAD_S, MAX_SPEED_RAD_S))),
      ]);
    }
  }
  if (!joint_vel) {
    joint_vel = computeVelocities(joint_pos);
  }
  return validateOriginmanReferenceTrajectory(
    {
      schemaVersion: 1,
      fps: 50,
      joint_names: [...ORIGINMAN_REFERENCE_JOINTS],
      joint_pos,
      joint_vel,
    },
    'training',
  );
}

function parseJsonTrajectory(
  rawObj: unknown,
  balanceSoften: boolean,
  warnings: string[],
): OriginmanReferenceTrajectory {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new OriginmanReferenceImportError('JSON 参考轨迹须为对象，包含 joint_pos 数组。');
  }
  const obj = rawObj as Record<string, unknown>;
  if (!Array.isArray(obj.joint_pos) || !obj.joint_pos.length) {
    throw new OriginmanReferenceImportError('JSON 轨迹缺少非空的 joint_pos 数组。');
  }
  const rawRows = (obj.joint_pos as unknown[]).map((row, idx) => {
    if (!Array.isArray(row)) {
      throw new OriginmanReferenceImportError(`joint_pos 第 ${idx + 1} 帧须为数值数组。`);
    }
    return row.map((v) => Number(v));
  });
  const sourceJointNames = Array.isArray(obj.joint_names)
    ? obj.joint_names.map((v) => String(v))
    : undefined;
  const sourceFps = obj.fps === undefined ? FPS : Number(obj.fps);
  let remapped = remapJointMatrix(rawRows, sourceJointNames);
  if (Math.abs(sourceFps - FPS) >= 1e-6) {
    remapped = resampleTo50Hz(remapped, sourceFps);
    warnings.push(`已将 JSON 轨迹从 ${sourceFps} Hz 重采样到 50 Hz（${remapped.length} 帧）。`);
  }
  const joint_pos = rateLimitAndSanitizePositions(remapped, balanceSoften, warnings);
  let joint_vel: number[][] | null = null;
  if (
    Array.isArray(obj.joint_vel) &&
    obj.joint_vel.length === rawRows.length &&
    !balanceSoften &&
    Math.abs(sourceFps - FPS) < 1e-6
  ) {
    const rawVel = (obj.joint_vel as unknown[]).map((row) =>
      Array.isArray(row) ? row.map((v) => Number(v)) : [],
    );
    const remappedVel = remapJointMatrix(rawVel, sourceJointNames);
    joint_vel = remappedVel.map((r) => [
      0,
      0,
      ...r
        .slice(2)
        .map((v) => round6(clamp(Number.isFinite(v) ? v : 0, -MAX_SPEED_RAD_S, MAX_SPEED_RAD_S))),
    ]);
  }
  if (!joint_vel) joint_vel = computeVelocities(joint_pos);
  return validateOriginmanReferenceTrajectory(
    {
      schemaVersion: 1,
      fps: 50,
      joint_names: [...ORIGINMAN_REFERENCE_JOINTS],
      joint_pos,
      joint_vel,
    },
    'training',
  );
}

function detectFormat(
  input: OriginmanReferenceImportInput,
  bytes?: Buffer,
): 'json' | 'd6a' | 'npz' {
  if (input.format && ['json', 'd6a', 'npz'].includes(input.format)) return input.format;
  const name = String(input.filename ?? '').toLowerCase();
  if (name.endsWith('.d6a')) return 'd6a';
  if (name.endsWith('.npz')) return 'npz';
  if (name.endsWith('.json')) return 'json';
  if (bytes) {
    if (bytes.length >= 16 && bytes.subarray(0, 16).toString('utf8') === SQLITE_MAGIC) return 'd6a';
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return 'npz';
  }
  return 'json';
}

export function parseOriginmanReferenceImport(
  input: OriginmanReferenceImportInput,
): OriginmanReferenceImportResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new OriginmanReferenceImportError('请提供待导入的参考轨迹对象或文件字节。');
  }
  const balanceSoften = Boolean(input.balanceSoften);
  const rawBpm = input.bpm === undefined ? 100 : Number(input.bpm);
  if (!Number.isFinite(rawBpm) || rawBpm < 80 || rawBpm > 140) {
    throw new OriginmanReferenceImportError('bpm 须在 80 到 140 之间。');
  }
  const warnings: string[] = [];
  let bytes: Buffer | undefined;
  if (typeof input.bytesBase64 === 'string' && input.bytesBase64.trim()) {
    const clean = input.bytesBase64.trim();
    if (clean.length > Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 64) {
      throw new OriginmanReferenceImportError('导入文件体积超出 16 MiB 上限。', 413);
    }
    bytes = Buffer.from(clean, 'base64');
    if (!bytes.length || bytes.length > MAX_IMPORT_BYTES) {
      throw new OriginmanReferenceImportError('导入文件为空或超出 16 MiB 上限。');
    }
  }
  const format = detectFormat(input, bytes);
  let trajectory: OriginmanReferenceTrajectory;
  try {
    if (format === 'd6a') {
      if (!bytes) throw new OriginmanReferenceImportError('.d6a 导入须提供 bytesBase64 文件内容。');
      trajectory = parseD6aBytes(bytes, balanceSoften, warnings);
    } else if (format === 'npz') {
      if (!bytes) throw new OriginmanReferenceImportError('.npz 导入须提供 bytesBase64 文件内容。');
      trajectory = parseNpzBytes(bytes, balanceSoften, warnings);
    } else {
      let obj = input.trajectory;
      if (obj === undefined && bytes) {
        obj = JSON.parse(bytes.toString('utf8'));
      }
      trajectory = parseJsonTrajectory(obj, balanceSoften, warnings);
    }
  } catch (err) {
    if (err instanceof OriginmanReferenceImportError) throw err;
    throw new OriginmanReferenceImportError(
      err instanceof Error ? err.message : '导入的参考轨迹校验未通过。',
    );
  }
  const baseName =
    String(input.displayName ?? '').trim() ||
    String(input.filename ?? '')
      .replace(/^.*[/\\]/, '')
      .replace(/\.(?:d6a|npz|json)$/i, '')
      .trim() ||
    `自定义导入动作 (${format.toUpperCase()})`;
  return {
    trajectory,
    format,
    displayName: baseName.slice(0, 80),
    bpm: rawBpm,
    warnings,
  };
}
