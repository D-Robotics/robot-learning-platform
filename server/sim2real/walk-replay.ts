import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { Sim2RealRunRecord } from '../../shared/sim2real.js';

// Optional local re-simulation for v1 walking reviews. Read only after the
// owner check, never merge into the ledger or overwrite recorded evaluation.
export async function withLocalWalkReplay(
  run: Sim2RealRunRecord,
  ledgerPath: () => string,
): Promise<Sim2RealRunRecord> {
  if (run.taskId !== 'rdkdino-walk' || run.mock !== false || run.status !== 'completed') return run;
  const walk = run.metrics?.dinoWalk;
  if (!walk || walk.tracks || !run.artifact?.sha256 || walk.policySha256 !== run.artifact.sha256)
    return run;
  const name = createHash('sha256').update(run.id).digest('hex') + '.json';
  const file = path.join(path.dirname(ledgerPath()), 'walk-replays', name);
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 100_000) return run;
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const pair = walk.guidance ?? walk.selection;
    if (
      data.runId === run.id &&
      data.policySha256 === walk.policySha256 &&
      data.controllerSha256 === (pair?.controllerSha256 ?? null) &&
      Array.isArray(data.tracks) &&
      data.tracks.length === 3 &&
      data.tracks[0]?.resimulation &&
      data.tracks[2]?.resimulation &&
      !data.tracks[1]?.resimulation
    ) {
      walk.tracks = data.tracks;
    }
  } catch {
    // A missing or damaged optional sidecar cannot invalidate the original run.
  }
  return run;
}
