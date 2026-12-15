import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerExistingWorker,
  readWorkerConnection,
} from '../plugins/rdk-robot-learning-platform/scripts/compute-onboarding.mjs';
import { developmentTargets } from '../plugins/rdk-robot-learning-platform/scripts/development-targets.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-registration-'));
  const file = path.join(root, 'worker.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      name: 'Test Worker',
      runnerUrl: 'https://worker.example.test/train',
      runnerToken: 'private-test-token',
    }),
    { mode: 0o600 },
  );
  return { file, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('registers an existing Worker and tests exactly the returned resource without exposing credentials', async () => {
  const f = fixture();
  try {
    let registered;
    const operations = [];
    const deps = {
      authentication: { status: async () => ({ authenticated: true, accountId: 'alice' }) },
      request: async (operation, args) => {
        operations.push(operation);
        assert.equal(args.accountId, 'alice');
        if (operation === 'compute') return { computeResources: registered ? [registered] : [] };
        if (operation === 'register-compute') {
          assert.equal(args.input.runnerToken, 'private-test-token');
          registered = { id: 'worker-a', name: args.input.name, runnerUrl: args.input.runnerUrl };
          return { computeResource: registered };
        }
        assert.equal(operation, 'test-compute');
        assert.equal(args.targetId, 'worker-a');
        return { connected: true, computeResource: { ...registered, engines: ['starter-ppo'] } };
      },
    };
    const args = { action: 'register-compute', connectionFile: f.file };
    const first = await developmentTargets(args, deps);
    const repeated = await developmentTargets(args, deps);
    assert.equal(first.computeResourceId, repeated.computeResourceId);
    assert.equal(first.connected, true);
    assert.deepEqual(operations, [
      'compute',
      'register-compute',
      'test-compute',
      'compute',
      'test-compute',
    ]);
    assert.ok(!JSON.stringify(first).includes('private-test-token'));
    assert.ok(!JSON.stringify(first).includes('worker.example.test'));
  } finally {
    f.close();
  }
});

test('refuses unsafe credential files and an account switch before a registration mutation', async () => {
  const f = fixture();
  try {
    if (process.platform !== 'win32') {
      fs.chmodSync(f.file, 0o644);
      assert.throws(() => readWorkerConnection(f.file), /私有常规文件/);
      fs.chmodSync(f.file, 0o600);
    }
    const linked = path.join(path.dirname(f.file), 'linked.json');
    fs.symlinkSync(f.file, linked);
    assert.throws(() => readWorkerConnection(linked));
    let calls = 0;
    await assert.rejects(
      registerExistingWorker(f.file, {
        authentication: {
          status: async () => ({ authenticated: true, accountId: ++calls === 1 ? 'alice' : 'bob' }),
        },
        request: async (operation) => {
          assert.equal(operation, 'compute');
          return { computeResources: [] };
        },
      }),
      /账号已变化/,
    );
  } finally {
    f.close();
  }
});

test('Studio deployment resumes by original ID, tests the original resource and reports unreachable workers honestly', async () => {
  const id = 'f'.repeat(64);
  const operations = [];
  let ready = false;
  const deps = {
    authentication: { status: async () => ({ authenticated: true, accountId: 'alice' }) },
    request: async (operation, args) => {
      operations.push(operation);
      assert.equal(args.accountId, 'alice');
      if (operation === 'deploy-compute') return { deploymentId: id, state: 'starting' };
      if (operation === 'deployment-status') {
        assert.equal(args.deploymentId, id);
        return {
          deploymentId: id,
          state: ready ? 'registered' : 'installing',
          computeResourceId: 'original',
        };
      }
      assert.equal(operation, 'test-compute');
      assert.equal(args.targetId, 'original');
      return { computeResource: { id: 'original', engines: ['starter-ppo'] }, connected: false };
    },
  };
  const start = await developmentTargets(
    {
      action: 'deploy-compute',
      targetId: 'studio-one',
      name: 'CPU',
      runnerUrl: 'https://worker.example.test/train',
    },
    deps,
  );
  assert.deepEqual(start.nextArguments, { action: 'deployment-status', deploymentId: id });
  const waiting = await developmentTargets(start.nextArguments, deps);
  assert.equal(waiting.state, 'installing');
  ready = true;
  const result = await developmentTargets(waiting.nextArguments, deps);
  assert.equal(result.computeResourceId, 'original');
  assert.equal(result.connected, false);
  assert.match(result.studentReply, /未通过/);
  assert.deepEqual(operations, [
    'deploy-compute',
    'deployment-status',
    'deployment-status',
    'test-compute',
  ]);
});

test('an account change after deployment polling never tests a resource under the replacement account', async () => {
  let accountId = 'alice';
  await assert.rejects(
    developmentTargets(
      { action: 'deployment-status', deploymentId: 'f'.repeat(64) },
      {
        authentication: { status: async () => ({ authenticated: true, accountId }) },
        request: async (operation) => {
          assert.equal(operation, 'deployment-status');
          accountId = 'bob';
          return {
            deploymentId: 'f'.repeat(64),
            state: 'registered',
            computeResourceId: 'original',
          };
        },
      },
    ),
    /账号已变化/,
  );
});

test('authenticated Studio adapter reconnects the original device and forwards its memory-only cookie after restart', async () => {
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const id = 'f'.repeat(64);
  const device = {
    id: 'studio-one',
    provider: 'studio-local-bridge',
    bridgeDeviceId: 'native-one',
    host: 'fixture-host',
  };
  const seen = [];
  let connects = 0;
  const authentication = {
    audience: 'https://studio.example.test/robotics-learning',
    cookie: async () => 'account=fixture',
    status: async () => ({ authenticated: true, accountId: 'alice' }),
  };
  const fetchImpl = async (url, options) => {
    const route = new URL(url).pathname.replace('/robotics-learning', '');
    seen.push([route, options.method, options.headers.cookie]);
    let value;
    const headers = { 'content-type': 'application/json' };
    if (route.endsWith('/device-connections')) value = { ok: true, studioDevices: [device] };
    else if (route.endsWith('/local-bridge/status'))
      value = { ok: true, bridges: [{ online: true, bridgeId: 'bridge-one', devices: [device] }] };
    else if (route.endsWith('/native-one/connect')) {
      connects++;
      assert.equal(JSON.parse(options.body).bridgeId, 'bridge-one');
      headers['set-cookie'] = 'rdk_studio_devices=private-fixture; HttpOnly; Secure; Path=/';
      value = { ok: true, device };
    } else if (route.endsWith('/deployments/' + id))
      value = { ok: true, deploymentId: id, deviceId: device.id };
    else if (route.endsWith('/deployments/' + id + '/poll')) {
      assert.match(options.headers.cookie, /account=fixture; rdk_studio_devices=private-fixture/);
      value = { ok: true, deploymentId: id, state: 'installing' };
    } else throw Error('unexpected route ' + route);
    return new Response(JSON.stringify(value), { headers });
  };
  for (let restart = 0; restart < 2; restart++) {
    const core = await connectAuthenticatedCore({
      authentication,
      fetchImpl,
      connect: () => ({ close: async () => {} }),
    });
    try {
      const result = await core.developmentTarget('deployment-status', {
        accountId: 'alice',
        deploymentId: id,
      });
      assert.equal(result.deploymentId, id);
      assert.equal(result.state, 'installing');
      assert.ok(!JSON.stringify(result).includes('private-fixture'));
    } finally {
      await core.close();
    }
  }
  assert.equal(connects, 2);
  assert.ok(!seen.some(([route]) => route.endsWith('/deployments')));
});

test('switch-compute, current-compute, clear-compute, and originman-gpu deploy setDefault persist per account without credentials', async () => {
  const bindingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-compute-test-'));
  try {
    const workers = [
      {
        id: 'gpu-5090',
        name: 'Cloud RTX 5090',
        status: 'online',
        mock: false,
        gpuName: 'NVIDIA RTX 5090',
        cuda: true,
        engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
      },
      {
        id: 'gpu-4090',
        name: 'Lab RTX 4090',
        status: 'online',
        mock: false,
        gpuName: 'NVIDIA RTX 4090',
        cuda: true,
        engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
      },
      {
        id: 'gpu-offline',
        name: 'Offline Box',
        status: 'offline',
        mock: false,
        engines: ['starter-ppo'],
      },
      {
        id: 'mock-1',
        name: 'Mock Worker',
        status: 'online',
        mock: true,
        engines: ['starter-ppo'],
      },
    ];
    let deployCalledWith = null;
    const depId = 'e'.repeat(64);
    const deps = {
      authentication: { status: async () => ({ authenticated: true, accountId: 'alice' }) },
      baseUrl: 'https://rdkstudio.example.test/learning',
      bindingDir,
      request: async (operation, args) => {
        if (operation === 'compute') return { computeResources: workers };
        if (operation === 'boards') return { connections: [] };
        if (operation === 'test-compute') {
          const found = workers.find((w) => w.id === args.targetId);
          return {
            connected: found?.status === 'online',
            computeResource: found,
          };
        }
        if (operation === 'deploy-compute') {
          deployCalledWith = args.input;
          return { deploymentId: depId, state: 'starting', profile: args.input.profile };
        }
        if (operation === 'deployment-status') {
          return {
            deploymentId: depId,
            state: 'registered',
            profile: 'originman-gpu',
            trainingDevice: 'cuda',
            gpuName: 'NVIDIA RTX 4090',
            bundleReady: true,
            computeResourceId: 'gpu-4090',
          };
        }
        throw Error('unexpected ' + operation);
      },
    };

    // 1. Switch by friendly name -> refreshes via test-compute and persists.
    const sw1 = await developmentTargets({ action: 'switch-compute', name: '5090' }, deps);
    assert.equal(sw1.ok, true);
    assert.equal(sw1.switched, true);
    assert.equal(sw1.activeCompute.computeResourceId, 'gpu-5090');
    assert.match(sw1.studentReply, /Cloud RTX 5090/);

    // 2. current-compute, list & list-compute annotate the active bound dev machine + live load tags.
    const cur = await developmentTargets({ action: 'current-compute' }, deps);
    assert.equal(cur.activeCompute.computeResourceId, 'gpu-5090');
    assert.match(cur.studentReply, /Cloud RTX 5090/);
    const listed = await developmentTargets({ action: 'list' }, deps);
    assert.equal(listed.compute.find((c) => c.id === 'gpu-5090')?.isDefault, true);
    assert.match(listed.studentReply, /Cloud RTX 5090【当前默认】/);
    assert.match(listed.studentReply, /在线·空闲/);
    const listCompute = await developmentTargets({ action: 'list-compute' }, deps);
    assert.equal(listCompute.compute.find((c) => c.id === 'gpu-5090')?.idle, true);
    assert.match(listCompute.studentReply, /Cloud RTX 5090【当前默认】.*空闲/);

    // 3. Switching to offline or mock worker fails cleanly and keeps previous binding intact.
    const failOffline = await developmentTargets(
      { action: 'switch-compute', targetId: 'gpu-offline' },
      deps,
    );
    assert.equal(failOffline.ok, false);
    assert.equal(failOffline.switched, false);
    const failMock = await developmentTargets(
      { action: 'switch-compute', targetId: 'mock-1' },
      deps,
    );
    assert.equal(failMock.ok, false);
    assert.equal(
      (await developmentTargets({ action: 'current-compute' }, deps)).activeCompute
        .computeResourceId,
      'gpu-5090',
    );

    // 4. deploy-compute with profile:"originman-gpu" + setDefault:true carries setDefault and binds on completion.
    const depStart = await developmentTargets(
      {
        action: 'deploy-compute',
        targetId: 'studio-gpu-2',
        name: 'Lab RTX 4090',
        runnerUrl: 'https://gpu4090.example.test/train',
        profile: 'originman-gpu',
        cuda: 'auto',
        mirror: 'tuna',
        setDefault: true,
      },
      deps,
    );
    assert.equal(deployCalledWith.profile, 'originman-gpu');
    assert.equal(deployCalledWith.mirror, 'tuna');
    assert.deepEqual(depStart.nextArguments, {
      action: 'deployment-status',
      deploymentId: depId,
      setDefault: true,
    });
    const depDone = await developmentTargets(depStart.nextArguments, deps);
    assert.equal(depDone.connected, true);
    assert.equal(depDone.setAsDefault, true);
    assert.equal(depDone.activeCompute.computeResourceId, 'gpu-4090');
    assert.match(depDone.studentReply, /NVIDIA RTX 4090.*已设为当前默认训练开发机/);

    // 5. clear-compute removes the active binding.
    const cleared = await developmentTargets({ action: 'clear-compute' }, deps);
    assert.equal(cleared.cleared, true);
    assert.equal(
      (await developmentTargets({ action: 'current-compute' }, deps)).activeCompute,
      null,
    );
  } finally {
    fs.rmSync(bindingDir, { recursive: true, force: true });
  }
});
