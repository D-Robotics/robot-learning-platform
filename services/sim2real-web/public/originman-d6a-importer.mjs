/**
 * Zero-dependency OriginMan .d6a ActionGroup importer & physics rejuvenation lab.
 *
 * Parses authentic Hiwonder/OriginMan SQLite3 binary .d6a files directly in the
 * browser (pure JS SQLite3 B-tree & record decoder, zero WASM/CDN deps), plus
 * JSON/CSV fallbacks and built-in authentic .d6a binary fixtures.
 * Converts legacy open-loop servo PWM keyframes into calibrated 50 Hz OriginMan
 * reference trajectories, runs CoM stability risk scanning, and offers 1-click
 * balance softening for residual RL shield training.
 */

import { t as tr } from './i18n/originman-d6a-importer.i18n.mjs';
import {
  clamp,
  compileOriginmanTrajectory,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_ORDER,
  ORIGINMAN_SERVO_MAP,
  softenTrajectoryForBalance,
  zeroJointVector,
} from './originman-kinematics.mjs';

const SQLITE_MAGIC = 'SQLite format 3\0';
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_ENCODER = new TextEncoder();

// --- Pure-JS SQLite3 B-tree reader (handles real .d6a SQLite3 files) ---

function readVarint(bytes, offset) {
  let value = 0;
  for (let i = 0; i < 9; i++) {
    const b = bytes[offset + i];
    if (i === 8) {
      value = value * 256 + b;
      return { value, length: 9 };
    }
    value = value * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) return { value, length: i + 1 };
  }
  return { value, length: 9 };
}

function readSignedBE(bytes, offset, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + bytes[offset + i];
  const signBit = 2 ** (size * 8 - 1);
  if (v >= signBit) v -= 2 ** (size * 8);
  return v;
}

function decodeSqliteRecord(payload) {
  const hdr = readVarint(payload, 0);
  const headerEnd = hdr.value;
  let pos = hdr.length;
  const serialTypes = [];
  while (pos < headerEnd && pos < payload.length) {
    const st = readVarint(payload, pos);
    serialTypes.push(st.value);
    pos += st.length;
  }
  let dataPos = headerEnd;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const values = [];
  for (const st of serialTypes) {
    if (st === 0) {
      values.push(null);
    } else if (st === 1) {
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
    } else if (st === 8) {
      values.push(0);
    } else if (st === 9) {
      values.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      values.push(payload.slice(dataPos, dataPos + len));
      dataPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      values.push(UTF8_DECODER.decode(payload.subarray(dataPos, dataPos + len)));
      dataPos += len;
    } else {
      values.push(null);
    }
  }
  return values;
}

function readTableBTree(bytes, pageSize, usableSize, rootPage) {
  const rows = [];
  const visited = new Set();

  function assemblePayload(pageStart, cellOffset, payloadSize) {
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
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let overflowPage = dv.getUint32(pageStart + cellOffset + localSize, false);
    while (overflowPage > 0 && written < payloadSize) {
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

  function walk(pageNumber) {
    if (pageNumber < 1 || visited.has(pageNumber)) return;
    visited.add(pageNumber);
    const pageStart = (pageNumber - 1) * pageSize;
    if (pageStart + 12 > bytes.length) return;
    const headerOffset = pageNumber === 1 ? 100 : 0;
    const pageType = bytes[pageStart + headerOffset];
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cellCount = dv.getUint16(pageStart + headerOffset + 3, false);

    if (pageType === 0x05) {
      // Interior table B-tree page
      const ptrStart = pageStart + headerOffset + 12;
      for (let i = 0; i < cellCount; i++) {
        const cellOff = dv.getUint16(ptrStart + i * 2, false);
        const leftChild = dv.getUint32(pageStart + cellOff, false);
        walk(leftChild);
      }
      const rightMost = dv.getUint32(pageStart + headerOffset + 8, false);
      walk(rightMost);
    } else if (pageType === 0x0d) {
      // Leaf table B-tree page
      const ptrStart = pageStart + headerOffset + 8;
      for (let i = 0; i < cellCount; i++) {
        const cellOff = dv.getUint16(ptrStart + i * 2, false);
        const sizeVar = readVarint(bytes, pageStart + cellOff);
        const rowIdVar = readVarint(bytes, pageStart + cellOff + sizeVar.length);
        const payloadOff = cellOff + sizeVar.length + rowIdVar.length;
        const payload = assemblePayload(pageStart, payloadOff, sizeVar.value);
        rows.push({ rowid: rowIdVar.value, values: decodeSqliteRecord(payload) });
      }
    }
  }

  walk(rootPage);
  return rows;
}

function parseCreateTableColumns(sql) {
  if (typeof sql !== 'string') return [];
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  if (open < 0 || close <= open) return [];
  return sql
    .slice(open + 1, close)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(part))
    .map((part) => {
      const m = part.match(/^["`[]?([A-Za-z0-9_]+)["`\]]?/);
      return m ? m[1] : '';
    })
    .filter(Boolean);
}

export function isSqliteBuffer(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 100) return false;
  return UTF8_DECODER.decode(bytes.subarray(0, 16)) === SQLITE_MAGIC;
}

/**
 * Read table rows from a raw SQLite3 binary buffer (.d6a).
 */
export function readSqliteActionGroup(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isSqliteBuffer(bytes)) {
    throw new Error(tr('文件不是有效的 SQLite3 (.d6a) 数据库格式。'));
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pageSize = dv.getUint16(16, false);
  if (pageSize === 1) pageSize = 65536;
  const reserved = bytes[20];
  const usableSize = pageSize - reserved;

  const masterRows = readTableBTree(bytes, pageSize, usableSize, 1);
  const tables = masterRows
    .map((r) => ({
      type: String(r.values[0] || ''),
      name: String(r.values[1] || ''),
      tblName: String(r.values[2] || ''),
      rootPage: Number(r.values[3] || 0),
      sql: String(r.values[4] || ''),
    }))
    .filter((t) => t.type === 'table' && t.rootPage >= 1 && !t.name.startsWith('sqlite_'));

  const target =
    tables.find((t) => /^actiongroup$/i.test(t.name)) ||
    tables.find((t) => /servo\d+/i.test(t.sql)) ||
    tables[0];
  if (!target) throw new Error(tr('SQLite 数据库中未找到 ActionGroup 动作表。'));

  const columns = parseCreateTableColumns(target.sql);
  const rawRows = readTableBTree(bytes, pageSize, usableSize, target.rootPage);
  const records = rawRows.map(({ rowid, values }) => {
    const obj = {};
    columns.forEach((col, i) => {
      const val = values[i];
      obj[col] = val === null && /^(index|id)$/i.test(col) ? rowid : val;
    });
    return obj;
  });
  return { tableName: target.name, columns, records };
}

// --- Pure-JS SQLite3 writer for built-in authentic .d6a samples ---

function writeVarint(value) {
  const v = Math.max(0, Math.floor(value));
  if (v < 0x80) return [v];
  const parts = [];
  let rem = v;
  parts.unshift(rem & 0x7f);
  rem = Math.floor(rem / 128);
  while (rem > 0) {
    parts.unshift((rem & 0x7f) | 0x80);
    rem = Math.floor(rem / 128);
  }
  return parts;
}

function encodeSqliteRecord(values) {
  const serialTypes = [];
  const bodies = [];
  for (const val of values) {
    if (val === null || val === undefined) {
      serialTypes.push(0);
    } else if (typeof val === 'number' && Number.isInteger(val)) {
      if (val === 0) {
        serialTypes.push(8);
      } else if (val === 1) {
        serialTypes.push(9);
      } else if (val >= -128 && val <= 127) {
        serialTypes.push(1);
        bodies.push([val & 0xff]);
      } else if (val >= -32768 && val <= 32767) {
        serialTypes.push(2);
        bodies.push([(val >> 8) & 0xff, val & 0xff]);
      } else {
        serialTypes.push(4);
        bodies.push([(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]);
      }
    } else {
      const encoded = UTF8_ENCODER.encode(String(val));
      serialTypes.push(encoded.length * 2 + 13);
      bodies.push(Array.from(encoded));
    }
  }
  const typeBytes = serialTypes.flatMap((st) => writeVarint(st));
  let hdrSize = typeBytes.length + 1;
  if (hdrSize >= 128) hdrSize = typeBytes.length + 2;
  const header = [...writeVarint(hdrSize), ...typeBytes];
  const body = bodies.flat();
  return new Uint8Array([...header, ...body]);
}

function writeLeafTablePage(pageBuf, pageOffset, cells) {
  const pageSize = pageBuf.length;
  const dv = new DataView(pageBuf.buffer, pageBuf.byteOffset, pageSize);
  pageBuf[pageOffset] = 0x0d; // leaf table B-tree
  dv.setUint16(pageOffset + 1, 0, false);
  dv.setUint16(pageOffset + 3, cells.length, false);
  pageBuf[pageOffset + 7] = 0;

  let contentPtr = pageSize;
  const ptrStart = pageOffset + 8;
  cells.forEach((cell, idx) => {
    const rec = cell.record;
    const rawCell = new Uint8Array([
      ...writeVarint(rec.length),
      ...writeVarint(cell.rowid),
      ...rec,
    ]);
    contentPtr -= rawCell.length;
    pageBuf.set(rawCell, contentPtr);
    dv.setUint16(ptrStart + idx * 2, contentPtr, false);
  });
  dv.setUint16(pageOffset + 5, contentPtr, false);
}

/** Build a 100% valid 2-page SQLite3 .d6a binary file from ActionGroup keyframes. */
export function buildD6aSqliteBytes(keyframes) {
  const pageSize = 4096;
  const db = new Uint8Array(pageSize * 2);
  const dv = new DataView(db.buffer);

  // Page 1 header (100 bytes)
  db.set(UTF8_ENCODER.encode(SQLITE_MAGIC), 0);
  dv.setUint16(16, pageSize, false);
  db[18] = 1;
  db[19] = 1;
  db[20] = 0;
  db[21] = 64;
  db[22] = 32;
  db[23] = 32;
  dv.setUint32(24, 1, false); // file change counter
  dv.setUint32(28, 2, false); // db size in pages
  dv.setUint32(40, 1, false); // schema cookie
  dv.setUint32(44, 4, false); // schema format 4
  dv.setUint32(56, 1, false); // UTF-8
  dv.setUint32(92, 1, false);
  dv.setUint32(96, 3045000, false);

  const servoCols = Array.from({ length: 20 }, (_, i) => `Servo${i + 1} INTEGER`).join(', ');
  const createSql = `CREATE TABLE ActionGroup([Index] INTEGER PRIMARY KEY AUTOINCREMENT, Time INT, ${servoCols})`;

  const page1 = db.subarray(0, pageSize);
  writeLeafTablePage(page1, 100, [
    {
      rowid: 1,
      record: encodeSqliteRecord(['table', 'ActionGroup', 'ActionGroup', 2, createSql]),
    },
  ]);

  const page2 = db.subarray(pageSize, pageSize * 2);
  const rowCells = keyframes.map((kf, idx) => {
    const servos = Array.from({ length: 20 }, (_, sIdx) => {
      const servoNum = sIdx + 1;
      const spec = ORIGINMAN_SERVO_MAP.find((m) => m.servo === servoNum);
      const val = kf.servos?.[servoNum] ?? spec?.pwmZero ?? 500;
      return Math.round(val);
    });
    return {
      rowid: idx + 1,
      record: encodeSqliteRecord([null, Math.max(40, Math.round(kf.timeMs || 500)), ...servos]),
    };
  });
  writeLeafTablePage(page2, 0, rowCells);
  return db;
}

// --- Built-in authentic OriginMan legacy .d6a packs ---

function radToServoPwm(jointName, rad) {
  const spec = ORIGINMAN_SERVO_MAP.find((m) => m.joint === jointName);
  if (!spec) return 500;
  return Math.round(spec.pwmZero + (rad / spec.scale) * spec.sign);
}

function poseToServos(pose = {}) {
  const out = {};
  for (const spec of ORIGINMAN_SERVO_MAP) {
    const rad = Number(pose[spec.joint] ?? 0);
    out[spec.servo] = radToServoPwm(spec.joint, rad);
  }
  return out;
}

export const ORIGINMAN_SAMPLE_D6A_PACKS = Object.freeze([
  {
    id: 'new-year-salute',
    name: tr('抱拳拜年（经典 .d6a）'),
    filename: 'originman_baoquan_salute.d6a',
    description: tr('传统开环抱拳拜年动作，含鞠躬重心前倾风险，适合体验物理焕新 + RL 护盾。'),
    keyframes: [
      { timeMs: 360, servos: poseToServos({}) },
      {
        timeMs: 520,
        servos: poseToServos({
          l_sho_pitch: 0.92,
          l_sho_roll: -0.32,
          l_el: 1.25,
          r_sho_pitch: 0.92,
          r_sho_roll: 0.32,
          r_el: -1.25,
          l_hip_pitch: -0.32,
          r_hip_pitch: -0.32,
          l_knee: 0.35,
          r_knee: 0.35,
          head_tilt: 0.22,
        }),
      },
      {
        timeMs: 420,
        servos: poseToServos({
          l_sho_pitch: 1.08,
          l_sho_roll: -0.26,
          l_el: 1.32,
          r_sho_pitch: 1.08,
          r_sho_roll: 0.26,
          r_el: -1.32,
          l_hip_pitch: -0.46,
          r_hip_pitch: -0.46,
          l_knee: 0.28,
          r_knee: 0.28,
          head_tilt: 0.35,
        }),
      },
      {
        timeMs: 500,
        servos: poseToServos({
          l_sho_pitch: 0.82,
          l_sho_roll: -0.36,
          l_el: 1.18,
          r_sho_pitch: 0.82,
          r_sho_roll: 0.36,
          r_el: -1.18,
          l_hip_pitch: -0.18,
          r_hip_pitch: -0.18,
          l_knee: 0.28,
          r_knee: 0.28,
          head_tilt: -0.05,
        }),
      },
      { timeMs: 480, servos: poseToServos({}) },
    ],
  },
  {
    id: 'kungfu-punch',
    name: tr('武术冲拳（易歪开环 .d6a）'),
    filename: 'originman_kungfu_punch.d6a',
    description: tr('高重心侧身冲拳老动作，原版在桌面容易侧歪，物理焕新后自动补偿髋踝平衡。'),
    keyframes: [
      { timeMs: 320, servos: poseToServos({}) },
      {
        timeMs: 460,
        servos: poseToServos({
          l_sho_pitch: 1.35,
          l_sho_roll: -0.2,
          l_el: 0.15,
          r_sho_pitch: -0.4,
          r_sho_roll: 0.45,
          r_el: -1.2,
          l_hip_roll: -0.24,
          r_hip_roll: 0.24,
          l_hip_pitch: -0.35,
          r_hip_pitch: -0.35,
          l_knee: 0.55,
          r_knee: 0.55,
          head_pan: 0.45,
        }),
      },
      {
        timeMs: 460,
        servos: poseToServos({
          l_sho_pitch: -0.4,
          l_sho_roll: -0.45,
          l_el: 1.2,
          r_sho_pitch: 1.35,
          r_sho_roll: 0.2,
          r_el: -0.15,
          l_hip_roll: 0.24,
          r_hip_roll: -0.24,
          l_hip_pitch: -0.35,
          r_hip_pitch: -0.35,
          l_knee: 0.55,
          r_knee: 0.55,
          head_pan: -0.45,
        }),
      },
      { timeMs: 480, servos: poseToServos({}) },
    ],
  },
  {
    id: 'wave-welcome',
    name: tr('展台招手迎宾（.d6a）'),
    filename: 'originman_wave_welcome.d6a',
    description: tr('高举右臂左右招手并配合歪头眼神，适合展台互动与头身协同演示。'),
    keyframes: [
      { timeMs: 320, servos: poseToServos({}) },
      {
        timeMs: 450,
        servos: poseToServos({
          r_sho_pitch: -0.35,
          r_sho_roll: 1.38,
          r_el: -0.65,
          l_sho_roll: -0.25,
          l_hip_roll: 0.08,
          r_hip_roll: -0.08,
          head_pan: -0.28,
          head_tilt: -0.12,
        }),
      },
      {
        timeMs: 320,
        servos: poseToServos({
          r_sho_pitch: -0.35,
          r_sho_roll: 1.48,
          r_el: -0.18,
          l_sho_roll: -0.25,
          head_pan: -0.18,
          head_tilt: -0.16,
        }),
      },
      {
        timeMs: 320,
        servos: poseToServos({
          r_sho_pitch: -0.35,
          r_sho_roll: 1.34,
          r_el: -0.78,
          l_sho_roll: -0.25,
          head_pan: -0.32,
          head_tilt: -0.1,
        }),
      },
      {
        timeMs: 320,
        servos: poseToServos({
          r_sho_pitch: -0.35,
          r_sho_roll: 1.46,
          r_el: -0.2,
          l_sho_roll: -0.25,
          head_pan: -0.15,
          head_tilt: -0.16,
        }),
      },
      { timeMs: 460, servos: poseToServos({}) },
    ],
  },
]);

export function buildSampleD6aBytes(packId = 'new-year-salute') {
  const pack = ORIGINMAN_SAMPLE_D6A_PACKS.find((p) => p.id === packId) || ORIGINMAN_SAMPLE_D6A_PACKS[0];
  return {
    pack,
    bytes: buildD6aSqliteBytes(pack.keyframes),
  };
}

function recordToJointFrame(record) {
  const frame = zeroJointVector();
  for (const spec of ORIGINMAN_SERVO_MAP) {
    const idx = ORIGINMAN_JOINT_ORDER.indexOf(spec.joint);
    if (idx < 0) continue;
    const rawKey = Object.keys(record).find(
      (k) =>
        k.toLowerCase() === `servo${spec.servo}` ||
        k.toLowerCase() === `id${spec.servo}` ||
        k.toLowerCase() === spec.joint.toLowerCase(),
    );
    if (!rawKey) continue;
    const val = Number(record[rawKey]);
    if (!Number.isFinite(val)) continue;
    // Detect whether value is already radians (small magnitude when keyed by joint name) vs PWM
    if (rawKey.toLowerCase() === spec.joint.toLowerCase() && Math.abs(val) <= 3.5) {
      frame[idx] = val;
    } else {
      frame[idx] = (val - spec.pwmZero) * spec.scale * spec.sign;
    }
  }
  return frame;
}

function parseJsonOrCsvActionGroup(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error(tr('动作文件内容为空。'));
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.keyframes)
        ? parsed.keyframes
        : Array.isArray(parsed.ActionGroup)
          ? parsed.ActionGroup
          : [];
    if (!list.length) throw new Error(tr('JSON 动作组未包含有效关键帧数组。'));
    return list;
  }
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) throw new Error(tr('CSV 动作组至少需要表头和一行数据。'));
  const headers = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((c) => Number(c.trim()));
    const row = {};
    headers.forEach((h, i) => {
      row[h] = cols[i];
    });
    return row;
  });
}

/**
 * Import a .d6a (SQLite3 binary) or JSON/CSV action group into a calibrated
 * 50 Hz OriginMan reference trajectory + optional balance-softened rejuvenated version.
 */
export function importD6aActionGroup(
  input,
  { name = 'action.d6a', fps = ORIGINMAN_FPS, speedScale = 1, soften = false } = {},
) {
  let records;
  let format = 'sqlite-d6a';
  if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input.buffer || input);
    if (isSqliteBuffer(bytes)) {
      records = readSqliteActionGroup(bytes).records;
    } else {
      format = 'text';
      records = parseJsonOrCsvActionGroup(UTF8_DECODER.decode(bytes));
    }
  } else if (typeof input === 'string') {
    format = 'text';
    records = parseJsonOrCsvActionGroup(input);
  } else {
    throw new Error(tr('不支持的 .d6a 输入格式。'));
  }

  if (!records.length) throw new Error(tr('未在动作组中解析到关键帧。'));

  const keyframes = records.map((rec) => {
    const timeKey = Object.keys(rec).find((k) => /^(time|timems|duration_ms)$/i.test(k));
    const timeMs = clamp(Number(timeKey ? rec[timeKey] : 450) || 450, 40, 8000);
    return {
      timeMs: timeMs / clamp(Number(speedScale) || 1, 0.35, 2.5),
      joints: recordToJointFrame(rec),
    };
  });

  // Resample variable-duration .d6a keyframes into 50 Hz with cosine easing
  const sampled = [keyframes[0].joints];
  for (let i = 1; i < keyframes.length; i++) {
    const prev = keyframes[i - 1].joints;
    const next = keyframes[i].joints;
    const steps = Math.max(2, Math.round((keyframes[i].timeMs / 1000) * fps));
    for (let s = 1; s <= steps; s++) {
      const u = s / steps;
      const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
      sampled.push(prev.map((v, j) => v * (1 - ease) + next[j] * ease));
    }
  }
  // Ensure minimum duration (>= 1 second)
  const rawCompiled = compileOriginmanTrajectory(sampled, { fps });
  const rejuvenated = soften ? softenTrajectoryForBalance(rawCompiled.trajectory, { strength: 0.72 }) : null;

  return {
    name,
    format,
    keyframeCount: keyframes.length,
    raw: rawCompiled,
    rejuvenated,
    active: rejuvenated || rawCompiled,
    headTrack: rawCompiled.headTrack,
  };
}
