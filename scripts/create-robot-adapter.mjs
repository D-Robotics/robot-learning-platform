#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    'Usage: npm run create:adapter -- <id> [diff-drive|omni-drive|joint|custom] [displayName]',
  );
  console.log('Creates adapters/<id>.json, profiles/<id>-profile.json and robots/<id>/pack.json.');
  console.log(
    'Replace CHANGE_ME, then run npm run verify:hardware-profiles and npm run verify:robot-packs.',
  );
  process.exit(0);
}
const [id = 'new-robot', family = 'diff-drive', displayName = 'New RDK Robot'] = args;
const families = new Set(['diff-drive', 'omni-drive', 'joint', 'custom']);
if (!/^[a-z][a-z0-9-]{1,63}$/.test(id) || !families.has(family)) {
  throw new Error(
    'usage: node scripts/create-robot-adapter.mjs <id> [diff-drive|omni-drive|joint|custom] [displayName]',
  );
}
if (!String(displayName).trim()) throw new Error('displayName must not be empty');

const profileId = `${id}-profile`;
const commandTopic = '/CHANGE_ME';
const drive = family === 'diff-drive';
const policyActionSize = drive ? 2 : 1;
const manifest = {
  schemaVersion: 1,
  id,
  displayName,
  hardwareProfileId: profileId,
  board: {
    platform: 'rdk-x5',
    family: 'rdk-custom',
    model: 'CHANGE_ME',
  },
  ros: {
    setupPaths: ['/opt/tros/humble/setup.bash', '/userdata/dev_ws/install/setup.bash'],
    topics: {
      imu: { name: '/CHANGE_ME/imu', type: 'sensor_msgs/msg/Imu', required: false },
      odom: { name: '/CHANGE_ME/odom', type: 'nav_msgs/msg/Odometry', required: false },
      battery: {
        name: '/CHANGE_ME/battery',
        type: 'sensor_msgs/msg/BatteryState',
        required: false,
      },
      cmdVel: { name: commandTopic, type: 'geometry_msgs/msg/Twist', required: true },
    },
  },
  actuator: {
    kind: family,
    commandTopic,
    messageType: 'geometry_msgs/msg/Twist',
    linearAxis: 'x',
    angularAxis: 'z',
    maxLinear: 0.1,
    maxAngular: 0.5,
    watchdogMs: 500,
  },
  runtime: {
    decisionHz: 10,
    actionProjection: drive ? 'identity' : 'custom',
  },
  safety: { maxLinear: 0.1, maxAngular: 0.5, sensorStallSec: 0.5 },
  policy: {
    observationAdapterId: `${id}-observation-v1`,
    actionAdapterId: `${id}-action-v1`,
    observationSize: 1,
    actionSize: policyActionSize,
  },
  capabilities: ['CHANGE_ME'],
  provenance: {
    kind: 'template',
    mock: true,
    note: 'Replace every CHANGE_ME value and pass conformance tests before use.',
  },
};

const adapterPath = path.join('adapters', `${id}.json`);
const profilePath = path.join('profiles', `${profileId}.json`);
const packDirectory = path.join('robots', id);
const packPath = path.join(packDirectory, 'pack.json');
for (const target of [adapterPath, profilePath, packPath]) {
  if (fs.existsSync(target)) throw new Error(`refusing to overwrite existing file: ${target}`);
}
for (const directory of ['adapters', 'profiles', packDirectory]) {
  fs.mkdirSync(directory, { recursive: true });
}

// A robot is more than one contract: the pack is what the discovery catalog
// lists, so every scaffolded robot starts as a claimed, template-level pack.
const wheeled = family === 'diff-drive' || family === 'omni-drive';
const pack = {
  schemaVersion: 1,
  id,
  displayName,
  form: wheeled ? 'wheeled' : family === 'joint' ? 'legged' : 'other',
  adapters: [id],
  profileId,
  integration: { kind: 'core' },
  tasks: [],
  engines: [],
  viewer: { kind: 'none' },
  board: { runtime: wheeled ? 'twist' : family === 'joint' ? 'joint-position-offset' : 'none' },
  provenance: {
    kind: 'template',
    mock: true,
    note: 'Scaffolded pack. Declare the simulation model, tasks and engines, then run npm run verify:robot-packs.',
  },
  verification: { level: 'template', evidence: [] },
};

const profile = { ...manifest, id: profileId };
delete profile.hardwareProfileId;
fs.writeFileSync(adapterPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
fs.writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`, { flag: 'wx' });
fs.writeFileSync(packPath, `${JSON.stringify(pack, null, 2)}\n`, { flag: 'wx' });
console.log(`[adapter-scaffold] created ${adapterPath}, ${profilePath} and ${packPath}`);
console.log(
  '[adapter-scaffold] template remains mock=true until CHANGE_ME fields are validated on hardware',
);
console.log(
  '[adapter-scaffold] next: describe the simulation model, tasks and engines in the pack, then run npm run verify:robot-packs',
);
