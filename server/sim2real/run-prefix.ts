// Only search runs already scoped to the requesting owner. Exact IDs take
// precedence and are resolved by the ledger index before this fallback.
export function matchRunPrefix<T extends { id: string }>(
  wanted: string,
  ownerRuns: readonly T[],
): { run: T | null; ambiguous: boolean } {
  if (!/^[a-f0-9][a-f0-9-]{7,34}$/i.test(wanted)) return { run: null, ambiguous: false };
  const prefix = wanted.toLowerCase();
  let run: T | null = null;
  for (const item of ownerRuns) {
    if (typeof item.id !== 'string' || !item.id.toLowerCase().startsWith(prefix)) continue;
    if (run) return { run: null, ambiguous: true };
    run = item;
  }
  return { run, ambiguous: false };
}
