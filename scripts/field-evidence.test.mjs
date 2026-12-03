import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSecondRobotEvidenceBundle,
  redactEvidencePayload,
} from './archive-field-evidence.mjs';
import { auditEvidenceDirectory, validateEvidenceDocument } from './verify-field-evidence.mjs';

test('docs/evidence directory passes strict redaction and schema audit', () => {
  const res = auditEvidenceDirectory();
  assert.equal(res.ok, true, `Unexpected evidence errors: ${res.errors.join('; ')}`);
  assert.ok(res.summary.totalFiles >= 5);
  assert.ok(
    res.summary.rehearsalRegistryFiles.includes(
      'postgres-object-rollback-rehearsal-2026-12-03.json',
    ),
  );
});

test('redactEvidencePayload strips private IPs and secrets', () => {
  const clean = redactEvidencePayload({
    host: 'http://10.208.179.180:19100/v1',
    lan: '192.168.1.55',
    authToken: 'super-secret-value',
    nested: { boardPassword: 'xyz', ok: true },
  });
  assert.equal(clean.host, 'http://<board-host>:19100/v1');
  assert.equal(clean.lan, '<board-host>');
  assert.equal('authToken' in clean, false);
  assert.equal('boardPassword' in clean.nested, false);
  assert.equal(clean.nested.ok, true);
});

test('buildSecondRobotEvidenceBundle rejects mock hardware and accepts verified OriginMan receipt', () => {
  assert.throws(
    () =>
      buildSecondRobotEvidenceBundle({
        robotKind: 'originman',
        preflight: { mock: true },
        boardLatencyReceipt: { stage: 'board-onnx', artifactSha256: 'a'.repeat(64) },
        safetyChecks: { emergencyStopVerified: true, watchdogVerified: true },
        telemetryLines: ['{"t":0,"q":[0]}'],
      }),
    /mock must be false/i,
  );

  const bundle = buildSecondRobotEvidenceBundle({
    robotKind: 'originman',
    preflight: { mock: false, board: { platform: 'rdk-x5', mock: false }, host: '192.168.10.20' },
    boardLatencyReceipt: {
      stage: 'board-onnx',
      artifactSha256: 'a'.repeat(64),
      decisionHz: 50,
      p95Ms: 4.1,
      passed: true,
    },
    safetyChecks: { emergencyStopVerified: true, watchdogVerified: true, watchdogTimeoutMs: 350 },
    telemetryLines: ['{"t":0.02,"joint":[0.1]}', '{"t":0.04,"joint":[0.2]}'],
  });
  const raw = JSON.stringify(bundle);
  const check = validateEvidenceDocument('originman-sample.json', raw, bundle);
  assert.deepEqual(check.errors, []);
  assert.equal(check.kind, 'real-hardware-second-robot');
  assert.equal(raw.includes('192.168.10.20'), false);
});
