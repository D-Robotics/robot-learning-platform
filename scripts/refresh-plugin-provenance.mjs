#!/usr/bin/env node
/**
 * Refresh the repository plugin's own distribution records after editing wrapper
 * sources or references. The sealed core bundle and the UI build inputs are never
 * touched: this only re-hashes files that already exist.
 *
 *   node scripts/refresh-plugin-provenance.mjs [--check]
 *
 * Mirrors scripts/build-workflow-plugin.mjs (wrapperSources hashing + inventory)
 * so an in-place edit and a packaged build produce byte-identical records.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugin = path.join(root, 'plugins', 'rdk-robot-learning-platform');
const args = process.argv.slice(2);
if (args.some((arg) => !['--check', '--help', '-h'].includes(arg))) {
  console.error('Usage: node scripts/refresh-plugin-provenance.mjs [--check]');
  process.exit(2);
} else if (args.includes('--help') || args.includes('-h')) {
  console.log(
    'Re-hash provenance.json wrapperSources and FILES.sha256 for the repository plugin.\n' +
      '--check reports drift without writing. Never edits code, the sealed core or uiBuild.',
  );
} else {
  const check = args.includes('--check');
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const digest = (name) => sha(fs.readFileSync(path.join(plugin, name)));
  const provenancePath = path.join(plugin, 'provenance.json');
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));

  // The retained core is sealed: a drift here means someone edited the bundle,
  // which must go through build-workflow-plugin.mjs, not this refresher.
  const retained = 'mcp/retained-core.mjs';
  if (fs.existsSync(path.join(plugin, retained))) {
    if (digest(retained) !== provenance.coreBundleSha256)
      throw new Error('Sealed core bundle no longer matches provenance.coreBundleSha256.');
  }

  const wrapperSources = {};
  for (const name of Object.keys(provenance.wrapperSources ?? {})) {
    if (!fs.existsSync(path.join(plugin, name)))
      throw new Error(`Wrapper provenance file is missing: ${name}`);
    wrapperSources[name] = digest(name);
  }
  const nextProvenance = { ...provenance, wrapperSources };
  const provenanceText = JSON.stringify(nextProvenance, null, 2) + '\n';

  const compareAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [];
  const inventory = (directory) => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => compareAscii(a.name, b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Plugin resources must be real files: ${file}`);
      if (entry.isDirectory()) inventory(file);
      else if (entry.isFile() && file !== path.join(plugin, 'FILES.sha256'))
        entries.push([
          path.relative(plugin, file).split(path.sep).join('/'),
          sha(fs.readFileSync(file)),
        ]);
    }
  };
  inventory(plugin);
  // provenance.json is itself inventoried, so hash the refreshed text, not the old bytes.
  const provenanceIndex = entries.findIndex(([name]) => name === 'provenance.json');
  if (provenanceIndex < 0) throw new Error('provenance.json must be part of the inventory.');
  entries[provenanceIndex] = ['provenance.json', sha(Buffer.from(provenanceText, 'utf8'))];
  const inventoryText = entries
    .sort(([a], [b]) => compareAscii(a, b))
    .map(([name, hash]) => `${hash}  ${name}\n`)
    .join('');

  const targets = [
    [provenancePath, provenanceText],
    [path.join(plugin, 'FILES.sha256'), inventoryText],
  ];
  let drifted = 0;
  for (const [file, content] of targets) {
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (existing === content) continue;
    drifted += 1;
    if (check)
      console.error(`${path.relative(root, file)} differs from the loaded sources; refresh it.`);
    else fs.writeFileSync(file, content);
  }
  if (check && drifted) process.exitCode = 1;
  else
    console.log(
      `Platform plugin provenance ${check ? 'verified' : 'refreshed'}: ` +
        `${Object.keys(wrapperSources).length} wrapper sources, ${entries.length} inventoried files.`,
    );
}
