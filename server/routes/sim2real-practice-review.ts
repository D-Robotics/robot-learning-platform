import { passed } from '../../services/sim2real-web/public/motion-trial.mjs';
import { randomUUID } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { wrapAsync } from '../sim2real/http-helpers.js';

type Owner = (req: Request, res: Response) => string | null | undefined;
type FindRun = (id: string, owner?: string) => Promise<{ id: string } | null | undefined>;
const between = (n: unknown, low: number, high: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= low && n <= high;
const count = (n: unknown, high: number) => Number.isInteger(n) && between(n, 0, high);

// Only typed fields cross into the model context. Never forward client text or URLs.
async function summarize(input: Record<string, unknown>, owner: string | undefined, find: FindRun) {
  const { kind, robot, runId } = input;
  if (
    kind === 'run' &&
    typeof runId === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(runId)
  ) {
    if ((await find(runId, owner))?.id === runId) return { kind, runId };
  }
  if (kind === 'motion' && robot === 'microduck' && input.source === 'physics') {
    const { task, seconds, frames, frame, at, distance, tilt, kick, recovery } = input;
    if (
      (task !== 'walk' && task !== 'ball') ||
      !between(seconds, 7.999999, 8.35) ||
      !count(frames, 450) ||
      Number(frames) < 24 ||
      !count(frame, Number(frames)) ||
      !frame ||
      !between(at, 0, seconds) ||
      !between(distance, 0, 70) ||
      !between(tilt, 0, 180) ||
      typeof kick !== 'boolean' ||
      typeof recovery !== 'boolean'
    )
      return null;
    const measured = { task, seconds, frames, frame, at, distance, tilt, kick, recovery };
    return { kind, robot, source: 'physics', ...measured, passed: passed(measured) };
  }
  if (kind === 'drill' && robot === 'rdkdino') {
    const { source, frames, step, frame, seconds, tilt, event, forward, turn, seq } = input;
    if (
      source !== 'physics' ||
      !count(frames, 100000) ||
      !count(step, 3) ||
      !count(frame, Number(frames)) ||
      !frame ||
      !between(seconds, 0, 3600) ||
      !between(forward, -1, 1) ||
      !between(turn, -1, 1)
    )
      return null;
    const { duration, completedAt, forwardMeters, turnDegrees } = input;
    if (
      !between(duration, seconds, 61) ||
      !between(forwardMeters, -50, 50) ||
      !between(turnDegrees, 0, 180) ||
      (step === 3
        ? !between(completedAt, 0.5, duration + 0.001) ||
          forwardMeters < 0.1 ||
          turnDegrees < 20 ||
          event === 'fallen' ||
          event === 'recovering'
        : completedAt !== null)
    )
      return null;
    const base = {
      kind,
      robot,
      source,
      frames,
      step,
      frame,
      seconds,
      forward,
      turn,
      duration,
      completedAt,
      forwardMeters,
      turnDegrees,
    };
    if (
      (event === 'fallen' || event === 'recovering' || event === 'peak' || event === 'end') &&
      (tilt === null || between(tilt, 0, 180)) &&
      count(seq, Number.MAX_SAFE_INTEGER)
    )
      return { ...base, event, tilt, seq };
  }
  return null;
}

// Both API aliases share one store per application, including in embedded deployments.
type Review = NonNullable<Awaited<ReturnType<typeof summarize>>>;
type Entries = Map<string, { id: string; expiresAt: number; review: Review }>;
const applications = new WeakMap<Request['app'], Entries>();
function forApp(req: Request) {
  let entries = applications.get(req.app);
  if (!entries) {
    entries = new Map();
    applications.set(req.app, entries);
  }
  return entries;
}

export function registerPracticeReview(
  router: Router,
  path: string,
  account: Owner,
  find: FindRun,
  now = Date.now,
) {
  router.use(path, (req, res, next) => {
    const reviews = forApp(req);
    res.set('Cache-Control', 'private, no-store');
    const owner = account(req, res);
    if (owner === null) return;
    res.locals.practiceOwner = owner;
    for (const [key, value] of reviews) if (value.expiresAt <= now()) reviews.delete(key);
    next();
  });
  router
    .route(path)
    .get(
      wrapAsync(async (req, res) => {
        const reviews = forApp(req);
        const owner = res.locals.practiceOwner;
        const entry = reviews.get(owner ?? '');
        if (entry?.review.kind === 'run') {
          const id = entry.review.runId!;
          if (
            (await find(id, owner))?.id !== id ||
            entry !== reviews.get(owner ?? '') ||
            entry.expiresAt <= now()
          ) {
            res.json({ ok: true, review: null });
            return;
          }
        }
        res.json({ ok: true, review: null, ...entry });
      }),
    )
    .post(
      wrapAsync(async (req, res) => {
        const reviews = forApp(req);
        const owner = res.locals.practiceOwner;
        const review = await summarize(req.body ?? {}, owner, find);
        if (!review) {
          res.status(400).json({ ok: false, error: 'INVALID_PRACTICE_REVIEW' });
          return;
        }
        const id = randomUUID();
        const expiresAt = now() + 600000;
        reviews.delete(owner ?? '');
        if (reviews.size >= 512) reviews.delete(reviews.keys().next().value!);
        reviews.set(owner ?? '', { id, expiresAt, review });
        res.json({ ok: true, id, expiresAt, local: owner === undefined });
      }),
    )
    .delete((req, res) => {
      const reviews = forApp(req);
      const key = res.locals.practiceOwner ?? '';
      const removed =
        !!req.query.id && reviews.get(key)?.id === req.query.id && reviews.delete(key);
      res.json({ ok: true, removed });
    });
}
