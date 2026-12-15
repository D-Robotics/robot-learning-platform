#!/usr/bin/env node
/**
 * Audit every JSON artifact under `docs/evidence/` for release-checklist
 * honesty, redaction hygiene (no raw private IPs or tokens), SHA-256 format,
 * and accurate hardware vs rehearsal classification.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, 'docs/evidence');

const PRIVATE_IP_RE =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/;
const SECRET_RE =
  /(?:Bearer\s+[A-Za-z0-9._-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]+PRIVATE KEY-----)/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function validateEvidenceDocument(fileName, rawText, data) {
  const errors = [];
  if (PRIVATE_IP_RE.test(rawText)) {
    errors.push(`${fileName}: contains unredacted private IP address (replace with <board-host>)`);
  }
  if (SECRET_RE.test(rawText)) {
    errors.push(`${fileName}: contains credential/token-like material`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    errors.push(`${fileName}: root must be a JSON object`);
    return { errors, kind: 'invalid' };
  }
  // Legacy BPU load-test MVP record (honestly marked policyClass="synthetic", deployable=false)
  if (data.compile && data.x5LoadTest) {
    if (!SHA256_RE.test(String(data.compile.sha256 ?? ''))) {
      errors.push(`${fileName}: compile.sha256 must be a 64-hex digest`);
    }
    if (data.policyClass === 'synthetic' && data.deployable !== false) {
      errors.push(`${fileName}: synthetic policyClass must have deployable === false`);
    }
    return { errors, kind: 'real-hardware-first-robot', robot: 'rdk-x5-originbot-bpu' };
  }

  const capturedAt = data.capturedAt || data.timestamp || data.createdAt;
  if (!capturedAt || Number.isNaN(Date.parse(String(capturedAt)))) {
    errors.push(`${fileName}: missing valid ISO timestamp (capturedAt/timestamp/createdAt)`);
  }

  // Classify evidence document honestly
  if (data.registry) {
    if (typeof data.production !== 'boolean') {
      errors.push(`${fileName}: registry evidence must explicitly declare boolean "production"`);
    }
    const hashes = [];
    if (data.artifact?.sha256) hashes.push(data.artifact.sha256);
    if (Array.isArray(data.artifacts)) {
      for (const item of data.artifacts) {
        if (item?.sha256) hashes.push(item.sha256);
      }
    }
    if (hashes.length === 0) {
      errors.push(`${fileName}: registry evidence must include at least one artifact sha256`);
    }
    for (const h of hashes) {
      if (!SHA256_RE.test(String(h))) {
        errors.push(`${fileName}: invalid sha256 digest "${h}"`);
      }
    }
    return {
      errors,
      kind: data.production ? 'production-registry' : 'rehearsal-registry',
      robot: null,
    };
  }

  if (data.robotKind === 'originman' || data.robotKind === 'd6a-arm') {
    if (data.mock !== false) {
      errors.push(`${fileName}: second-robot field evidence must have mock === false`);
    }
    const receipt = data.boardLatencyReceipt;
    if (
      !receipt ||
      receipt.stage !== 'board-onnx' ||
      !SHA256_RE.test(String(receipt.artifactSha256 ?? ''))
    ) {
      errors.push(
        `${fileName}: requires valid boardLatencyReceipt (stage="board-onnx" + 64-hex artifactSha256)`,
      );
    }
    if (
      data.safetyChecks?.emergencyStopVerified !== true ||
      data.safetyChecks?.watchdogVerified !== true
    ) {
      errors.push(
        `${fileName}: requires safetyChecks.emergencyStopVerified === true and watchdogVerified === true`,
      );
    }
    if (
      !data.telemetrySummary ||
      typeof data.telemetrySummary.samples !== 'number' ||
      data.telemetrySummary.samples < 1
    ) {
      errors.push(`${fileName}: requires non-empty telemetrySummary.samples >= 1`);
    }
    return { errors, kind: 'real-hardware-second-robot', robot: data.robotKind };
  }

  // Existing first-robot X5 / OriginBot evidence
  if (data.mock === true) {
    errors.push(`${fileName}: mock=true hardware evidence must not be archived as field evidence`);
  }
  return {
    errors,
    kind: 'real-hardware-first-robot',
    robot: data.before?.profile?.id || data.profile?.id || 'rdk-x5-originbot',
  };
}

export function auditEvidenceDirectory(dir = EVIDENCE_DIR) {
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const errors = [];
  const summary = {
    totalFiles: files.length,
    firstRobotFiles: [],
    secondRobotFiles: [],
    rehearsalRegistryFiles: [],
    productionRegistryFiles: [],
  };
  for (const name of files) {
    const full = path.join(dir, name);
    const raw = fs.readFileSync(full, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push(`${name}: invalid JSON (${err.message})`);
      continue;
    }
    const res = validateEvidenceDocument(name, raw, parsed);
    errors.push(...res.errors);
    if (res.kind === 'real-hardware-first-robot') summary.firstRobotFiles.push(name);
    else if (res.kind === 'real-hardware-second-robot') summary.secondRobotFiles.push(name);
    else if (res.kind === 'rehearsal-registry') summary.rehearsalRegistryFiles.push(name);
    else if (res.kind === 'production-registry') summary.productionRegistryFiles.push(name);
  }
  return { ok: errors.length === 0, errors, summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = auditEvidenceDirectory();
  if (!result.ok) {
    console.error('[verify-field-evidence] FAIL:');
    for (const err of result.errors) console.error('  -', err);
    process.exit(1);
  }
  const { summary } = result;
  console.log(
    `[verify-field-evidence] PASS — ${summary.totalFiles} files audited (firstRobot=${summary.firstRobotFiles.length}, secondRobot=${summary.secondRobotFiles.length}, rehearsalRegistry=${summary.rehearsalRegistryFiles.length}, productionRegistry=${summary.productionRegistryFiles.length})`,
  );
}
