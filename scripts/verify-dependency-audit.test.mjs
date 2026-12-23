import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACCEPTED_ADVISORIES,
  advisoryId,
  classifyAuditReport,
} from './verify-dependency-audit.mjs';

const CSS_WHAT = {
  'css-what': {
    name: 'css-what',
    severity: 'moderate',
    via: [
      {
        name: 'css-what',
        title: 're-emits raw CSS',
        url: 'https://github.com/advisories/GHSA-4x64-245j-54h4',
      },
      {
        name: 'css-what',
        title: 'nested selectors overflow',
        url: 'https://github.com/advisories/GHSA-2xp8-p559-r942',
      },
      {
        name: 'css-what',
        title: 'serializing exhausts the stack',
        url: 'https://github.com/advisories/GHSA-9j36-46c5-8qff',
      },
    ],
  },
  'css-select': { name: 'css-select', severity: 'moderate', via: ['css-what'] },
  'node-html-parser': { name: 'node-html-parser', severity: 'moderate', via: ['css-select'] },
  'rdk-docs-mcp': { name: 'rdk-docs-mcp', severity: 'moderate', via: ['node-html-parser'] },
};
const MINIMATCH = {
  minimatch: {
    name: 'minimatch',
    severity: 'moderate',
    via: [
      {
        name: 'minimatch',
        title: 'escape() mismatch',
        url: 'https://github.com/advisories/GHSA-c859-jr93-m5j4',
      },
    ],
  },
  eslint: { name: 'eslint', severity: 'moderate', via: ['minimatch'] },
};

const CSS_WHAT_ACCEPTED = Object.freeze([
  { id: 'GHSA-4x64-245j-54h4', package: 'css-what' },
  { id: 'GHSA-2xp8-p559-r942', package: 'css-what' },
  { id: 'GHSA-9j36-46c5-8qff', package: 'css-what' },
]);

test('the accepted list carries no stale css-what exceptions after rdk-docs-mcp 0.6.0', () => {
  assert.deepEqual(ACCEPTED_ADVISORIES, []);
});

test('a package made vulnerable only through accepted advisories is covered', () => {
  const verdict = classifyAuditReport(
    { vulnerabilities: CSS_WHAT },
    { accepted: CSS_WHAT_ACCEPTED },
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.blocking, []);
  assert.deepEqual(verdict.stale, []);
  assert.equal(verdict.covered.length, 4);
  assert.match(verdict.covered[3], /^rdk-docs-mcp: css-what GHSA-/);
});

test('any other advisory at or above the threshold blocks', () => {
  const verdict = classifyAuditReport(
    { vulnerabilities: { ...CSS_WHAT, ...MINIMATCH } },
    { accepted: CSS_WHAT_ACCEPTED },
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.blocking.length, 2);
  assert.match(verdict.blocking[0], /^minimatch: GHSA-C859-JR93-M5J4 escape\(\) mismatch /);
  assert.match(verdict.blocking[1], /^eslint: GHSA-C859-JR93-M5J4 /);
});

test('an exception is per advisory: a new css-what advisory still blocks', () => {
  const report = structuredClone(CSS_WHAT);
  report['css-what'].via.push({
    name: 'css-what',
    title: 'a future advisory',
    url: 'https://github.com/advisories/GHSA-aaaa-1111-2222',
  });
  const verdict = classifyAuditReport({ vulnerabilities: report }, { accepted: CSS_WHAT_ACCEPTED });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.blocking.length, 4);
  assert.ok(verdict.blocking.every((line) => line.includes('GHSA-AAAA-1111-2222')));
});

test('an exception whose advisory is gone fails until it is removed', () => {
  const verdict = classifyAuditReport({ vulnerabilities: {} }, { accepted: CSS_WHAT_ACCEPTED });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.blocking, []);
  assert.equal(verdict.stale.length, CSS_WHAT_ACCEPTED.length);
});

test('findings below the threshold do not block', () => {
  const verdict = classifyAuditReport(
    {
      vulnerabilities: {
        'low-pkg': {
          name: 'low-pkg',
          severity: 'low',
          via: [
            {
              name: 'low-pkg',
              title: 'low',
              url: 'https://github.com/advisories/GHSA-bbbb-3333-4444',
            },
          ],
        },
        ...CSS_WHAT,
      },
    },
    { accepted: CSS_WHAT_ACCEPTED },
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.blocking, []);
});

test('a higher threshold still tracks the accepted advisories, so none goes stale', () => {
  const verdict = classifyAuditReport(
    { vulnerabilities: CSS_WHAT },
    { level: 'high', accepted: CSS_WHAT_ACCEPTED },
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.stale, []);
  assert.deepEqual(verdict.covered, []);
});

test('advisoryId extracts an uppercase identifier from its URL', () => {
  assert.equal(
    advisoryId({ url: 'https://github.com/advisories/GHSA-4x64-245j-54h4' }),
    'GHSA-4X64-245J-54H4',
  );
  assert.equal(advisoryId({ url: '' }), '');
});
