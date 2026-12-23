#!/usr/bin/env node
/**
 * Dependency audit gate with explicit, self-expiring exceptions.
 *
 * `npm audit --audit-level=moderate` is all-or-nothing: one advisory nobody
 * can fix upstream keeps the job red and hides every new finding behind it.
 * This gate keeps the moderate threshold and turns each accepted advisory into
 * a named entry. An exception is per advisory, never per package, and an
 * exception whose advisory is no longer reported fails the run until it is
 * removed, so the list cannot outlive the problem.
 *
 * Usage: node scripts/verify-dependency-audit.mjs
 * Env:   RDK_NPM_AUDIT_REGISTRY (default https://registry.npmjs.org)
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUDIT_LEVEL = 'moderate';
export const DEFAULT_AUDIT_REGISTRY = 'https://registry.npmjs.org';

const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

/** Each entry: the GitHub advisory id and the package that carries it. */
export const ACCEPTED_ADVISORIES = Object.freeze([
  // css-what is fixed only in 8.1.0, which is ESM-only. The one path into this
  // repository is rdk-docs-mcp -> node-html-parser@7 -> css-select@5, and
  // css-select@5 loads css-what with require(); the newest node-html-parser
  // (9.x) still pins css-select ^5, so neither an update nor an override can
  // reach the fix without breaking the documentation search at runtime. The
  // parsed input is official documentation HTML fetched from
  // developer.d-robotics.cc, the selectors are constants written by
  // rdk-docs-mcp, and the parsed CSS is never re-emitted.
  { id: 'GHSA-4x64-245j-54h4', package: 'css-what' },
  { id: 'GHSA-2xp8-p559-r942', package: 'css-what' },
  { id: 'GHSA-9j36-46c5-8qff', package: 'css-what' },
]);

export function advisoryId(advisory) {
  const match = /\/advisories\/(GHSA-[0-9a-z-]{4,})/i.exec(String(advisory?.url ?? ''));
  return match ? match[1].toUpperCase() : String(advisory?.url ?? '').toUpperCase();
}

/** Advisories that make `name` vulnerable, following chains through other packages. */
export function rootAdvisories(name, vulnerabilities, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const entry = vulnerabilities[name];
  if (!entry) return [];
  const direct = (entry.via ?? []).filter((item) => item && typeof item === 'object');
  const inherited = (entry.via ?? [])
    .filter((item) => typeof item === 'string')
    .flatMap((parent) => rootAdvisories(parent, vulnerabilities, seen));
  return [...direct, ...inherited];
}

/**
 * Splits an `npm audit --json` report into blocking findings, findings covered
 * by an accepted advisory, and accepted advisories that are no longer reported.
 */
export function classifyAuditReport(
  report,
  { level = AUDIT_LEVEL, accepted = ACCEPTED_ADVISORIES } = {},
) {
  const blocking = [];
  const covered = [];
  const seenIds = new Set();
  const vulnerabilities = report?.vulnerabilities ?? {};
  const floor = SEVERITY_RANK[level] ?? SEVERITY_RANK.moderate;

  for (const [name, entry] of Object.entries(vulnerabilities)) {
    const roots = rootAdvisories(name, vulnerabilities);
    for (const advisory of roots) seenIds.add(advisoryId(advisory));
    if ((SEVERITY_RANK[entry.severity] ?? 0) < floor) continue;
    if (!roots.length) {
      blocking.push(`${name}: vulnerable without an advisory to evaluate`);
      continue;
    }
    const unaccepted = roots.filter(
      (advisory) =>
        !accepted.some(
          (item) =>
            item.id.toUpperCase() === advisoryId(advisory) && item.package === advisory.name,
        ),
    );
    if (unaccepted.length) {
      blocking.push(
        ...unaccepted.map(
          (advisory) =>
            `${name}: ${advisoryId(advisory)} ${String(advisory.title ?? '').trim()} (${advisory.url})`,
        ),
      );
    } else {
      covered.push(
        `${name}: ${roots.map((advisory) => `${advisory.name} ${advisoryId(advisory)}`).join(', ')}`,
      );
    }
  }

  const stale = accepted
    .filter((item) => !seenIds.has(item.id.toUpperCase()))
    .map((item) => `${item.package} ${item.id} is no longer reported; remove the exception`);

  return { ok: blocking.length === 0 && stale.length === 0, blocking, covered, stale };
}

function main() {
  const registry = process.env.RDK_NPM_AUDIT_REGISTRY || DEFAULT_AUDIT_REGISTRY;
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // The advisories endpoint is looked up at the registry, so pin it instead of
  // depending on the developer's mirror (npmmirror does not implement it).
  const result = spawnSync(npm, ['audit', '--json', `--registry=${registry}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  let report;
  try {
    report = JSON.parse(result.stdout || '');
  } catch {
    report = null;
  }
  if (!report || typeof report !== 'object' || report.error) {
    const detail = report?.error?.message || result.stderr?.trim() || `exit ${result.status}`;
    console.error(`[dependency-audit] FAIL — could not read the audit report: ${detail}`);
    process.exit(1);
  }

  const verdict = classifyAuditReport(report);
  for (const line of verdict.covered) console.log(`[dependency-audit] accepted  ${line}`);
  for (const line of verdict.blocking) console.log(`[dependency-audit] BLOCKING  ${line}`);
  for (const line of verdict.stale) console.log(`[dependency-audit] STALE     ${line}`);
  const summary = report.metadata?.vulnerabilities ?? {};
  console.log(
    `[dependency-audit] ${verdict.ok ? 'PASS' : 'FAIL'} — ${Object.keys(report.vulnerabilities ?? {}).length} vulnerable package(s) in the report (${
      Object.entries(summary)
        .filter(([, count]) => count)
        .map(([severity, count]) => `${severity} ${count}`)
        .join(', ') || 'none'
    }); ${verdict.covered.length} covered by ${ACCEPTED_ADVISORIES.length} accepted advisories, ${verdict.blocking.length} blocking, ${verdict.stale.length} stale`,
  );
  process.exit(verdict.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
