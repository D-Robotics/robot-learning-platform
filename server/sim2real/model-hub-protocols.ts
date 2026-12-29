// Scoring is tied to a server-owned protocol, never a client-supplied threshold.
const danceActions = [
  'single-arm-wave',
  'squat-rise',
  'alternating-knee-lift',
  'arms-overhead',
  'side-tap',
  'cross-and-open',
  'weight-shift',
  'open-pose',
  'side-lean',
  'alternating-arms',
];
const legged = (robot: string, skills: string[]) =>
  skills.map((skill) => ({
    robot,
    task: robot.toLowerCase() + '-' + skill,
    episodes: 5,
    minimum: 4,
  }));
export const hubChecks = [
  ...[
    ...legged('RDKDino', ['walk', 'stand', 'standup-supine', 'recover', 'kick']),
    ...legged('MicroDuck', ['walk', 'stand', 'recover', 'kick']),
    ...danceActions.map((action) => ({
      robot: 'OriginMan',
      task: 'originman-dance:' + action,
      episodes: 3,
      minimum: 3,
    })),
  ].map((c) => ({ ...c, protocol: 'motion-v1:' + c.task })),
  {
    robot: 'MicroDuck',
    task: 'single-goal-kick',
    protocol: 'football-v1',
    episodes: 20,
    minimum: 16,
  },
];
export type HubCheck = (typeof hubChecks)[number];
export const checkFor = (task: string) => hubChecks.find((c) => c.task === task);
export const validCases = (samples: unknown, check: HubCheck): samples is boolean[] =>
  Array.isArray(samples) &&
  samples.length === check.episodes &&
  samples.every((x) => typeof x === 'boolean');
export const qualifies = (n: number, check: HubCheck) =>
  Number.isInteger(n) && n >= check.minimum && n <= check.episodes;
