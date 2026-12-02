import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import {
  validateOriginmanReferenceTrajectory,
  type OriginmanReferenceTrajectory,
} from '../../shared/originman-reference-training.js';
import { originmanReferenceDigest } from './originman-reference-digest.js';

const MAX_TRAJECTORY_BYTES = 25 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function checkDirectory(directory: string) {
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.mode & 0o022) !== 0) ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new Error('Unsafe reference trajectory archive directory');
  }
}

async function referenceDirectory(owner?: string) {
  const configuredRoot = (process.env.RDK_SIM2REAL_STORAGE_DIR ?? '').trim();
  if (!configuredRoot) throw new Error('Reference trajectory archive is not configured');
  const base = path.join(await fs.realpath(configuredRoot), 'originman-reference-trajectories');
  const scope = digest(owner === undefined ? 'local-workspace' : `account:${owner}`);
  return { base, directory: path.join(base, scope) };
}

export interface RetainedOriginmanReferenceMeta {
  referenceId: string;
  trajectorySha256: string;
  displayName: string;
  format: 'json' | 'd6a' | 'npz';
  filename?: string;
  bpm: number;
  frames: number;
  durationSeconds: number;
  importedAt: string;
}

const MAX_RETAINED_INDEX_ITEMS = 50;

async function readIndex(directory: string): Promise<RetainedOriginmanReferenceMeta[]> {
  try {
    const raw = await fs.readFile(path.join(directory, 'index.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RetainedOriginmanReferenceMeta[]) : [];
  } catch {
    return [];
  }
}

async function writeIndex(
  directory: string,
  items: RetainedOriginmanReferenceMeta[],
): Promise<void> {
  const trimmed = items.slice(0, MAX_RETAINED_INDEX_ITEMS);
  const temporary = path.join(directory, `.index-${randomUUID()}.tmp`);
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(Buffer.from(JSON.stringify(trimmed, null, 2) + '\n', 'utf8'));
    await file.sync();
  } finally {
    await file.close();
  }
  await fs.rename(temporary, path.join(directory, 'index.json'));
}

/** Persist a validated OriginMan reference trajectory keyed by its canonical trajectorySha256. */
export async function retainOriginmanReferenceTrajectory(
  trajectorySha256: string,
  trajectory: OriginmanReferenceTrajectory,
  owner?: string,
  metadata?: Partial<Omit<RetainedOriginmanReferenceMeta, 'referenceId' | 'trajectorySha256'>>,
): Promise<boolean> {
  if (!SHA256.test(trajectorySha256)) return false;
  if (originmanReferenceDigest(trajectory) !== trajectorySha256) return false;
  const bytes = Buffer.from(JSON.stringify(trajectory) + '\n', 'utf8');
  if (!bytes.length || bytes.length > MAX_TRAJECTORY_BYTES) return false;
  let temporary: string | undefined;
  try {
    const { base, directory } = await referenceDirectory(owner);
    for (const entry of [base, directory]) {
      await fs.mkdir(entry, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await checkDirectory(entry);
    }
    temporary = path.join(directory, `${randomUUID()}.tmp`);
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, path.join(directory, `${trajectorySha256}.json`));
    if (metadata?.displayName) {
      const existing = await readIndex(directory);
      const entry: RetainedOriginmanReferenceMeta = {
        referenceId: trajectorySha256,
        trajectorySha256,
        displayName: String(metadata.displayName).trim().slice(0, 80) || '自定义导入动作',
        format: metadata.format ?? 'json',
        ...(metadata.filename ? { filename: String(metadata.filename).slice(0, 120) } : {}),
        bpm: typeof metadata.bpm === 'number' && Number.isFinite(metadata.bpm) ? metadata.bpm : 100,
        frames: trajectory.joint_pos.length,
        durationSeconds: Number((trajectory.joint_pos.length / trajectory.fps).toFixed(2)),
        importedAt: metadata.importedAt ?? new Date().toISOString(),
      };
      const filtered = existing.filter((item) => item?.trajectorySha256 !== trajectorySha256);
      await writeIndex(directory, [entry, ...filtered]).catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  } finally {
    if (temporary) await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** List owner-scoped imported OriginMan reference trajectories (newest first). */
export async function listRetainedOriginmanReferences(
  owner?: string,
): Promise<RetainedOriginmanReferenceMeta[]> {
  try {
    const { base, directory } = await referenceDirectory(owner);
    await checkDirectory(base);
    await checkDirectory(directory);
    return await readIndex(directory);
  } catch {
    return [];
  }
}

/** Read metadata for one owner-scoped imported OriginMan reference trajectory. */
export async function getRetainedOriginmanReferenceMeta(
  trajectorySha256: string,
  owner?: string,
): Promise<RetainedOriginmanReferenceMeta | null> {
  if (!SHA256.test(trajectorySha256)) return null;
  const list = await listRetainedOriginmanReferences(owner);
  return list.find((item) => item.trajectorySha256 === trajectorySha256) ?? null;
}

/** Read and re-verify an owner-scoped archived OriginMan reference trajectory. */
export async function readRetainedOriginmanReferenceTrajectory(
  trajectorySha256: string,
  owner?: string,
): Promise<OriginmanReferenceTrajectory | null> {
  if (!SHA256.test(trajectorySha256)) return null;
  let handle: fs.FileHandle | undefined;
  try {
    const { base, directory } = await referenceDirectory(owner);
    await checkDirectory(base);
    await checkDirectory(directory);
    const file = path.join(directory, `${trajectorySha256}.json`);
    const before = await fs.lstat(file);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size < 2 ||
      before.size > MAX_TRAJECTORY_BYTES ||
      (process.getuid && before.uid !== process.getuid())
    ) {
      return null;
    }
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) {
      return null;
    }
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const tail = await handle.read(Buffer.alloc(1), 0, 1, bytes.length);
    if (tail.bytesRead !== 0) return null;
    const trajectory = validateOriginmanReferenceTrajectory(
      JSON.parse(bytes.toString('utf8')),
      'training',
    );
    return originmanReferenceDigest(trajectory) === trajectorySha256 ? trajectory : null;
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}
