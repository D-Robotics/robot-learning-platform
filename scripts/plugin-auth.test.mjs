import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const authModuleUrl =
  process.env.RDK_PLUGIN_AUTH_TEST_MODULE ||
  new URL('../plugins/rdk-robot-learning-platform/scripts/plugin-auth.mjs', import.meta.url).href;
const { createPluginAuth, normalizePluginRoot } = await import(authModuleUrl);
function assertPrivateCacheFile(file, secrets = []) {
  const raw = fs.readFileSync(file, 'utf8');
  if (process.platform === 'win32') {
    const parsed = JSON.parse(raw);
    assert.equal(typeof parsed.protected, 'string');
    assert.ok(parsed.protected.length > 0);
    for (const secret of secrets) assert.ok(!raw.includes(secret));
  } else {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
}
const origin = 'https://studio.example';
const base = origin + '/robotics-learning';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let approved = false,
    revoked = false,
    account = 'alice',
    clock = Date.now();
  const seen = [];
  const secret = 's'.repeat(43),
    id = 'a'.repeat(32);
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers });
    const p = new URL(url).pathname;
    let value;
    let status = 200;
    if (p.endsWith('/start'))
      value = {
        ok: true,
        id,
        secret,
        verificationUrl: base + '/api/sso/plugin/authorize?id=' + id,
        userCode: 'AAAAAAAA',
        expiresAt: clock + 300000,
      };
    else if (p.endsWith('/poll')) {
      status = approved ? 200 : 202;
      value = approved
        ? {
            ok: true,
            status: 'authenticated',
            accountId: account,
            expiresAt: clock + 60000,
            cookie:
              'rdk_sso_web_session=private-cookie' + (account === 'alice' ? '' : '-' + account),
          }
        : { ok: true, status: 'pending' };
    } else if (p === '/robotics-learning/api/sso/session') {
      const suffix = init.headers.cookie === 'rdk_sso_web_session=private-cookie-bob';
      status = revoked ? 401 : 200;
      value = { ok: !revoked, identity: { accountId: suffix ? 'bob' : 'alice' } };
    } else if (p.endsWith('/session')) {
      const body = JSON.parse(init.body);
      status = revoked ? 401 : 200;
      value = revoked
        ? { error: 'STUDIO_LOGIN_REQUIRED' }
        : {
            ok: true,
            accountId: body.accountId,
            expiresAt: clock + 60000,
            cookie: 'rdk_sso_web_session=private-cookie',
          };
    } else throw Error('unexpected endpoint');
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return {
    dir,
    fetchImpl,
    seen,
    approve: (id = 'alice') => {
      account = id;
      approved = true;
    },
    revoke: () => (revoked = true),
    now: () => clock,
    expire: () => (clock += 70000),
  };
}
test('generic host starts browser guidance, keeps secret out of results, persists privately and restores', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  };
  const a = createPluginAuth(options);
  const pending = await a.call('rdk_auth_login', { openBrowser: false });
  assert.equal(pending.authenticated, false);
  assert.ok(pending.verificationUrl);
  assert.ok(!JSON.stringify(pending).includes('s'.repeat(43)));
  assert.equal((await a.status()).authenticated, false);
  f.approve();
  assert.equal((await a.status()).accountId, 'alice');
  assertPrivateCacheFile(path.join(f.dir, fs.readdirSync(f.dir)[0]), ['private-cookie']);
  const b = createPluginAuth(options);
  assert.equal((await b.status()).authenticated, true);
  assert.ok(!JSON.stringify(await b.status()).includes('private-cookie'));
  await a.call('rdk_auth_logout');
  assert.equal((await a.status()).authenticated, false);
  assert.equal(fs.readdirSync(f.dir).length, 0);
});
test('native host never opens browser or reads another account, sends credential only to pinned origin', async (t) => {
  const f = fixture(t);
  let opens = 0;
  const a = createPluginAuth({
    env: {
      RDK_SIM2REAL_MCP_BASE_URL: base,
      RDK_STUDIO_LOGIN_BOUND: '1',
      RDK_STUDIO_LOGIN_ACCOUNT: 'alice',
      RDK_STUDIO_LOGIN_SESSION: 'native-private',
      RDK_STUDIO_LOGIN_ORIGIN: origin,
    },
    fetchImpl: f.fetchImpl,
    cacheDirectory: f.dir,
    openUrl: async () => opens++,
  });
  const result = await a.call('rdk_auth_login');
  const switchResult = await a.call('rdk_auth_switch_account');
  assert.equal(switchResult.accountId, 'alice');
  assert.match(switchResult.nextAction, /Studio 账户菜单/);
  assert.equal(result.mode, 'studio-session');
  assert.equal(result.accountId, 'alice');
  assert.equal(opens, 0);
  assert.equal(f.seen.length, 2);
  assert.equal(f.seen[0].headers['x-rdk-sso-session'], 'native-private');
  assert.ok(!JSON.stringify(result).includes('native-private'));
  f.revoke();
  assert.equal((await a.status()).authenticated, false);
});
test('unbound/logged-out Studio does not fall back to browser or stale explicit passwords', async (t) => {
  const f = fixture(t);
  const a = createPluginAuth({
    env: {
      RDK_SIM2REAL_MCP_BASE_URL: base,
      RDK_STUDIO_LOGIN_BOUND: '1',
      RDK_SIM2REAL_MCP_PASSWORD: 'old-password',
    },
    fetchImpl: f.fetchImpl,
    cacheDirectory: f.dir,
  });
  assert.equal((await a.status()).authenticated, false);
  assert.equal(f.seen.length, 0);
});
test('cross-origin native binding and malformed remote URL fail before credentials leave', async (t) => {
  const f = fixture(t);
  const a = createPluginAuth({
    env: {
      RDK_SIM2REAL_MCP_BASE_URL: base,
      RDK_STUDIO_LOGIN_BOUND: '1',
      RDK_STUDIO_LOGIN_ACCOUNT: 'alice',
      RDK_STUDIO_LOGIN_SESSION: 'native-private',
      RDK_STUDIO_LOGIN_ORIGIN: 'https://evil.example',
    },
    fetchImpl: f.fetchImpl,
    cacheDirectory: f.dir,
  });
  await assert.rejects(
    a.cookie(),
    (e) => e.code === 'STUDIO_LOGIN_REQUIRED' && e.httpStatus === 401,
  );
  assert.equal(f.seen.length, 0);
  assert.throws(
    () => createPluginAuth({ env: { RDK_SIM2REAL_MCP_BASE_URL: 'http://evil.example' } }),
    /HTTPS/,
  );
});
test('browser parent logout/expiry is checked against SSO before every use', async (t) => {
  const f = fixture(t);
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  });
  await a.call('rdk_auth_login');
  f.approve();
  assert.equal((await a.status()).authenticated, true);
  f.revoke();
  assert.equal((await a.status()).authenticated, false);
  assert.ok(f.seen.some((x) => x.url === base + '/api/sso/session'));
});

test('authenticated proxy preserves idempotency and locale without forwarding host credentials', async () => {
  const { proxyRequestHeaders } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const h = proxyRequestHeaders(
    {
      'idempotency-key': 'one-write',
      'accept-language': 'en-US',
      'x-sim2real-turn-id': 'turn-7',
      authorization: 'Bearer untrusted',
      cookie: 'proxy-secret',
      origin: 'https://evil.example',
    },
    Buffer.from('{}'),
    'rdk_sso_web_session=verified',
  );
  assert.equal(h['idempotency-key'], 'one-write');
  assert.equal(h['accept-language'], 'en-US');
  assert.equal(h['x-sim2real-turn-id'], 'turn-7');
  assert.equal(h.cookie, 'rdk_sso_web_session=verified');
  assert.equal(h.authorization, undefined);
  assert.equal(h.origin, undefined);
});

test('native authentication transport errors preserve identity and do not ask to sign in again', async (t) => {
  const f = fixture(t);
  const a = createPluginAuth({
    env: {
      RDK_SIM2REAL_MCP_BASE_URL: base,
      RDK_STUDIO_LOGIN_BOUND: '1',
      RDK_STUDIO_LOGIN_ACCOUNT: 'alice',
      RDK_STUDIO_LOGIN_SESSION: 'native-private',
      RDK_STUDIO_LOGIN_ORIGIN: origin,
    },
    cacheDirectory: f.dir,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  const status = await a.status();
  assert.equal(status.authenticated, null);
  assert.equal(status.needsLogin, false);
  assert.equal(status.error, 'PLATFORM_NETWORK_ERROR');
  assert.equal(status.accountId, 'alice');
});
test('a temporary SSO service failure preserves the browser cache and recovers without another approval', async (t) => {
  const f = fixture(t);
  let unavailable = false;
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    fetchImpl: async (...args) =>
      unavailable
        ? new Response(JSON.stringify({ error: 'SERVER_UNAVAILABLE' }), { status: 503 })
        : f.fetchImpl(...args),
    openUrl: async () => {},
  });
  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  assert.equal((await a.status()).authenticated, true);
  unavailable = true;
  const before = fs.readdirSync(f.dir);
  const status = await a.status();
  assert.equal(status.needsLogin, false);
  assert.equal(status.authenticated, null);
  assert.deepEqual(fs.readdirSync(f.dir), before);
  unavailable = false;
  assert.equal((await a.status()).authenticated, true);
});

test('concurrent first-use checks share one browser confirmation code', async (t) => {
  const f = fixture(t);
  let starts = 0;
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    fetchImpl: async (...args) => {
      if (String(args[0]).endsWith('/start')) {
        starts++;
        await new Promise((r) => setTimeout(r, 15));
      }
      return f.fetchImpl(...args);
    },
    openUrl: async () => {},
  });
  const results = await Promise.all([
    a.status(),
    a.call('rdk_auth_login', { openBrowser: false }),
    a.status(),
  ]);
  assert.equal(starts, 1);
  assert.equal(new Set(results.map((x) => x.userCode).filter(Boolean)).size, 1);
});
test('logout during browser confirmation cannot restore the old session or recreate its cache', async (t) => {
  const f = fixture(t);
  let release, entered;
  const waiting = new Promise((r) => (entered = r));
  const gate = new Promise((r) => (release = r));
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    fetchImpl: async (...args) => {
      if (String(args[0]).endsWith('/poll')) {
        entered();
        await gate;
      }
      return f.fetchImpl(...args);
    },
    openUrl: async () => {},
  });
  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  const status = a.status();
  await waiting;
  await a.call('rdk_auth_logout');
  release();
  await status;
  assert.equal((await a.status()).authenticated, false);
  assert.equal(fs.readdirSync(f.dir).length, 0);
});

test('status without an authorization is read-only and does not issue a confirmation code', async (t) => {
  const f = fixture(t);
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
  });
  const status = await a.status();
  assert.equal(status.authenticated, false);
  assert.equal(status.needsLogin, true);
  assert.equal(f.seen.length, 0);
});

test('an unclaimed browser confirmation survives auth-owner recreation and is claimed without issuing a new code', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  };
  const original = await createPluginAuth(options).call('rdk_auth_login', { openBrowser: false });
  for (let i = 0; i < 6; i++) {
    const pending = await createPluginAuth(options).status();
    assert.equal(pending.userCode, original.userCode);
  }
  f.approve();
  const result = await createPluginAuth(options).status();
  assert.equal(result.authenticated, true);
  assert.equal(result.accountId, 'alice');
  assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
  assert.equal((await createPluginAuth(options).status()).authenticated, true);
  assert.equal(fs.readdirSync(f.dir).filter((x) => x.endsWith('.pending.json')).length, 0);
});

test('login on a restored valid browser session does not start another approval', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  };
  await createPluginAuth(options).call('rdk_auth_login', { openBrowser: false });
  f.approve();
  await createPluginAuth(options).status();
  const result = await createPluginAuth(options).call('rdk_auth_login', { openBrowser: false });
  assert.equal(result.authenticated, true);
  assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
});

test('expired browser confirmation is not silently replaced by status queries', async (t) => {
  const f = fixture(t);
  let clock = f.now();
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: () => clock,
    openUrl: async () => {},
  };
  await createPluginAuth(options).call('rdk_auth_login', { openBrowser: false });
  clock += 301000;
  const result = await createPluginAuth(options).status();
  assert.equal(result.authenticated, false);
  assert.equal(result.userCode, undefined);
  assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
});

test('pending confirmations are private, do not leak their secret, and survive temporary poll failure', async (t) => {
  const f = fixture(t);
  let offline = false;
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    fetchImpl: async (...args) =>
      offline ? new Response('{}', { status: 503 }) : f.fetchImpl(...args),
    openUrl: async () => {},
  };
  const first = await createPluginAuth(options).call('rdk_auth_login', { openBrowser: false });
  const file = path.join(
    f.dir,
    fs.readdirSync(f.dir).find((x) => x.endsWith('.pending.json')),
  );
  assertPrivateCacheFile(file, ['s'.repeat(43)]);
  assert.ok(!JSON.stringify(first).includes('s'.repeat(43)));
  offline = true;
  const unavailable = await createPluginAuth(options).status();
  assert.equal(unavailable.needsLogin, false);
  assert.equal(unavailable.authenticated, null);
  assert.ok(fs.existsSync(file));
  offline = false;
  f.approve();
  assert.equal((await createPluginAuth(options).status()).authenticated, true);
  assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
});

test('logout in a separate auth owner prevents an in-flight pending claim from restoring login', async (t) => {
  const f = fixture(t);
  let release, entered;
  const ready = new Promise((r) => {
    entered = r;
  });
  const gate = new Promise((r) => {
    release = r;
  });
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    fetchImpl: async (...args) => {
      if (String(args[0]).endsWith('/poll')) {
        entered();
        await gate;
      }
      return f.fetchImpl(...args);
    },
    openUrl: async () => {},
  };
  const a = createPluginAuth(options);
  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  const waiting = a.status();
  await ready;
  await createPluginAuth(options).call('rdk_auth_logout');
  release();
  const result = await waiting;
  assert.equal(result.error, 'AUTH_OPERATION_SUPERSEDED');
  assert.equal(fs.readdirSync(f.dir).length, 0);
  assert.equal((await createPluginAuth(options).status()).authenticated, false);
});

test('pending browser authorization survives actual Node process exit, approval, and restart', async (t) => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const f = fixture(t);
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const response = await f.fetchImpl(url + req.url, {
      headers: req.headers,
      ...(body ? { body } : {}),
    });
    const value = await response.json();
    if (req.url.endsWith('/start'))
      value.verificationUrl = url + '/robotics-learning/api/sso/plugin/authorize?id=' + value.id;
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const url = 'http://127.0.0.1:' + server.address().port;
  const moduleUrl = authModuleUrl;
  const call = (name) =>
    new Promise((resolve, reject) => {
      const script = `import {createPluginAuth} from ${JSON.stringify(moduleUrl)}; const a=createPluginAuth({env:{RDK_SIM2REAL_MCP_BASE_URL:process.env.AUTH_FIXTURE_URL},cacheDirectory:process.env.AUTH_FIXTURE_DIRECTORY}); console.log(JSON.stringify(await a.call(process.env.AUTH_FIXTURE_OPERATION,{openBrowser:false})));`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          AUTH_FIXTURE_URL: url + '/robotics-learning',
          AUTH_FIXTURE_DIRECTORY: f.dir,
          AUTH_FIXTURE_OPERATION: name,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (x) => {
        stdout += x;
      });
      child.stderr.on('data', (x) => {
        stderr += x;
      });
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)),
      );
    });
  const login = await call('rdk_auth_login');
  assert.equal(login.authenticated, false);
  assert.equal((await call('rdk_auth_status')).userCode, login.userCode);
  f.approve();
  assert.equal((await call('rdk_auth_status')).authenticated, true);
  assert.equal((await call('rdk_auth_status')).accountId, 'alice');
  assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
});

test('unrecognized or mismatched identity receipts preserve authorization and do not request another code', async (t) => {
  const f = fixture(t);
  let me;
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: async (...args) =>
      String(args[0]) === base + '/api/sso/session' && me !== undefined
        ? new Response(JSON.stringify(me), { status: 200 })
        : f.fetchImpl(...args),
    now: f.now,
    openUrl: async () => {},
  };
  const a = createPluginAuth(options);
  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  assert.equal((await a.status()).authenticated, true);
  for (const value of [{ ok: true }, { ok: true, identity: { accountId: 'someone-else' } }]) {
    me = value;
    const status = await a.status();
    assert.equal(status.authenticated, null);
    assert.equal(status.needsLogin, false);
    assert.equal(status.userCode, undefined);
    assert.equal(f.seen.filter((x) => x.url.endsWith('/start')).length, 1);
  }
  me = undefined;
  assert.equal((await a.status()).authenticated, true);
});

test('switch requires another browser account across processes and stale 401 cannot clear it', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
  };
  const first = createPluginAuth(options);
  await first.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  assert.equal((await first.status()).accountId, 'alice');
  const oldCookie = await first.cookie();
  const second = createPluginAuth(options);
  const switchFlow = await second.call('rdk_auth_switch_account', { openBrowser: false });
  assert.equal(switchFlow.authenticated, false);
  assert.ok(switchFlow.verificationUrl);
  assert.doesNotMatch(JSON.stringify(switchFlow), /alice|private-cookie|previousAccountId/);
  assert.equal((await first.status()).accountSelectionRequired, true);
  assert.equal((await second.status()).accountSelectionRequired, true);
  const before = f.seen.length;
  await assert.rejects(first.cookie(), /连接学习平台/);
  assert.equal(f.seen.length, before);
  assert.ok((await first.call('rdk_auth_switch_account', { openBrowser: false })).verificationUrl);
  f.approve('bob');
  assert.equal((await second.status()).accountId, 'bob');
  await first.invalidate(oldCookie);
  assert.equal((await first.status()).accountId, 'bob');
  await assert.rejects(first.cookie({ accountId: 'alice' }), /账号已切换/);
});

test('unconnected requests and disabled Studio inheritance never start browser or native authorization', async (t) => {
  const f = fixture(t);
  const auth = createPluginAuth({
    env: {
      RDK_SIM2REAL_MCP_BASE_URL: base,
      RDK_STUDIO_INHERIT_LOGIN: '0',
      RDK_STUDIO_LOGIN_BOUND: '1',
      RDK_STUDIO_LOGIN_ACCOUNT: 'alice',
      RDK_STUDIO_LOGIN_SESSION: 'native-private',
      RDK_STUDIO_LOGIN_ORIGIN: origin,
    },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
  });
  await assert.rejects(auth.cookie(), /连接学习平台/);
  assert.equal((await auth.status()).authenticated, false);
  assert.equal(f.seen.length, 0);
});

test('cookie() automatically claims an approved browser authorization without requiring a prior status() call', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  };
  const starter = createPluginAuth(options);
  await starter.call('rdk_auth_login', { openBrowser: false });
  f.approve('alice');
  // A fresh auth owner (simulating the next request or restarted MCP process)
  // can immediately call cookie() without a separate rdk_auth_status step.
  const next = createPluginAuth(options);
  const claimed = await next.cookie();
  assert.equal(claimed, 'rdk_sso_web_session=private-cookie');
  assert.equal(fs.readdirSync(f.dir).filter((x) => x.endsWith('.pending.json')).length, 0);
  const savedFiles = fs.readdirSync(f.dir);
  assert.equal(savedFiles.length, 1);
  assertPrivateCacheFile(path.join(f.dir, savedFiles[0]), ['private-cookie']);
  assert.equal((await createPluginAuth(options).status()).accountId, 'alice');
});

test('normalizePluginRoot uppercases Windows drive letters without altering POSIX paths', () => {
  assert.equal(
    normalizePluginRoot('c:\\Users\\Alice\\插件\\', 'win32'),
    'C:\\Users\\Alice\\插件\\',
  );
  assert.equal(
    normalizePluginRoot('C:\\Users\\Alice\\插件\\', 'win32'),
    'C:\\Users\\Alice\\插件\\',
  );
  assert.equal(normalizePluginRoot('/Users/alice/plugin/', 'darwin'), '/Users/alice/plugin/');
  assert.equal(normalizePluginRoot('/home/alice/plugin/', 'linux'), '/home/alice/plugin/');
});

test('concurrent cookie() auto-claims share one poll and clean pending without ENOENT', async (t) => {
  const f = fixture(t);
  let polls = 0;
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    openUrl: async () => {},
    fetchImpl: async (...args) => {
      if (String(args[0]).endsWith('/poll')) {
        polls++;
        await new Promise((r) => setTimeout(r, 20));
      }
      return f.fetchImpl(...args);
    },
  };
  const auth = createPluginAuth(options);
  await auth.call('rdk_auth_login', { openBrowser: false });
  f.approve('alice');
  const [first, second] = await Promise.all([auth.cookie(), auth.cookie()]);
  assert.equal(first, 'rdk_sso_web_session=private-cookie');
  assert.equal(second, 'rdk_sso_web_session=private-cookie');
  assert.equal(polls, 1);
  assert.equal(fs.readdirSync(f.dir).filter((x) => x.endsWith('.pending.json')).length, 0);
});

test('course readiness distinguishes a retired course from a rejected resource', async () => {
  const { classifyCourseReadinessResponse } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { PluginRequestError } =
    await import('../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');
  const unsupported = {
    supported: false,
    trainingSubmitted: false,
    taskEnvironmentVerified: false,
  };
  assert.deepEqual(classifyCourseReadinessResponse(404, null), unsupported);
  assert.deepEqual(
    classifyCourseReadinessResponse(200, { ok: false, error: 'SIM2REAL_PREFLIGHT_NOT_SUPPORTED' }),
    unsupported,
  );
  assert.throws(
    () =>
      classifyCourseReadinessResponse(410, {
        ok: false,
        error: 'SIM2REAL_WORKSHOP_RETIRED',
        message: '该课程已下线。',
      }),
    (e) =>
      e instanceof PluginRequestError &&
      e.code === 'COURSE_RETIRED' &&
      e.httpStatus === 410 &&
      /下线/.test(e.message) &&
      /舞蹈 Workshop/.test(e.message),
  );
  assert.throws(
    () => classifyCourseReadinessResponse(410, null),
    (e) => e.code === 'COURSE_RETIRED' && e.httpStatus === 410,
  );
  assert.throws(
    () => classifyCourseReadinessResponse(422, { ok: false, error: 'SIM2REAL_INVALID_TRAINING' }),
    (e) => e.code === 'COURSE_PREFLIGHT_REJECTED' && e.httpStatus === 422,
  );
  const ready = { ok: true, schemaVersion: 1, computeResource: { id: 'c1a55-x' } };
  assert.equal(classifyCourseReadinessResponse(200, ready), ready);
});

test('expired 14-day grant reports expiry with browser-login recovery, never Studio re-login', async (t) => {
  const f = fixture(t);
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base, RDK_STUDIO_INHERIT_LOGIN: '0' },
    cacheDirectory: f.dir,
    fetchImpl: f.fetchImpl,
    now: f.now,
    openUrl: async () => {},
  };
  const a = createPluginAuth(options);
  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve('alice');
  const fresh = await a.status();
  assert.equal(fresh.authenticated, true);
  // Fixture grants 60s, so a successful status already falls inside the renewal window.
  assert.equal(fresh.renewSoon, true);
  assert.match(fresh.nextAction, /到期/);
  f.expire();
  const b = createPluginAuth(options);
  const expired = await b.status();
  assert.equal(expired.authenticated, false);
  assert.equal(expired.needsLogin, true);
  assert.equal(expired.sessionExpired, true);
  assert.equal(expired.expiredAccountId, 'alice');
  assert.match(expired.reason, /alice.*14 天授权已于.*到期/);
  assert.match(expired.nextAction, /rdk_auth_login/);
  assert.match(expired.nextAction, /不能恢复插件授权/);
  assert.doesNotMatch(expired.nextAction, /请在 ?Studio ?账户菜单(重新)?登录后/);
  await assert.rejects(b.cookie(), (e) => {
    assert.equal(e.needsLogin, true);
    assert.equal(e.code, 'LOGIN_REQUIRED');
    assert.match(e.message, /到期/);
    assert.match(e.nextAction, /rdk_auth_login/);
    return true;
  });
  // Starting a new grant replaces the expiry notice with the live connection code.
  const renewed = await b.call('rdk_auth_login', { openBrowser: false });
  assert.ok(renewed.userCode);
  assert.equal(renewed.sessionExpired, undefined);
});

test('login recovery text follows the configured Studio inheritance mode', async () => {
  const { loginRecoveryAction, studioLoginInherited, toolFailureDetails, loginRequired } =
    await import('../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');
  const browser = { RDK_STUDIO_INHERIT_LOGIN: '0', RDK_STUDIO_LOGIN_BOUND: '1' };
  const inherited = { RDK_STUDIO_LOGIN_BOUND: '1' };
  assert.equal(studioLoginInherited(browser), false);
  assert.equal(studioLoginInherited({}), false);
  assert.equal(studioLoginInherited(inherited), true);
  assert.match(loginRecoveryAction(browser), /rdk_auth_login/);
  assert.match(loginRecoveryAction(browser), /不继承 Studio 账号/);
  assert.match(loginRecoveryAction(inherited), /Studio 账户菜单重新登录/);
  assert.doesNotMatch(loginRecoveryAction(inherited), /rdk_auth_login/);
  const error = loginRequired('LOGIN_REQUIRED', 'x', { nextAction: loginRecoveryAction(browser) });
  assert.equal(error.httpStatus, 401);
  assert.match(error.nextAction, /不能恢复插件授权/);
  const saved = { ...process.env };
  try {
    delete process.env.RDK_STUDIO_LOGIN_BOUND;
    process.env.RDK_STUDIO_INHERIT_LOGIN = '0';
    const details = toolFailureDetails(
      { code: 'LOGIN_REQUIRED', httpStatus: 401, message: 'm', needsLogin: true },
      'rdk_originman_motion_library',
    );
    assert.equal(details.category, 'authentication');
    assert.match(details.recovery, /rdk_auth_login/);
    assert.doesNotMatch(details.recovery, /Studio 使用账号继承时/);
  } finally {
    for (const key of ['RDK_STUDIO_LOGIN_BOUND', 'RDK_STUDIO_INHERIT_LOGIN'])
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
  }
});

test('concurrent cookie() calls coalesce /api/sso/session while sequential revocation remains immediate', async (t) => {
  const f = fixture(t);
  let sessionHits = 0;
  let releaseSession;
  const wrappedFetch = async (...args) => {
    if (String(args[0]) === base + '/api/sso/session') {
      sessionHits += 1;
      if (releaseSession) {
        const wait = releaseSession;
        releaseSession = null;
        await wait;
      }
    }
    return f.fetchImpl(...args);
  };
  const a = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    fetchImpl: wrappedFetch,
    now: f.now,
    openUrl: async () => {},
  });
  // Unauthenticated verifiedIdentity({ allowClaim: false }) returns null with 0 network calls.
  assert.equal(await a.verifiedIdentity({ allowClaim: false }), null);
  assert.equal(f.seen.length, 0);

  await a.call('rdk_auth_login', { openBrowser: false });
  f.approve('alice');
  assert.equal((await a.status()).authenticated, true);
  sessionHits = 0;

  // 4 concurrent cookie() calls share 1 single in-flight /api/sso/session verification.
  let resolveGate;
  releaseSession = new Promise((resolve) => {
    resolveGate = resolve;
  });
  const pendingCookies = Promise.all([a.cookie(), a.cookie(), a.cookie(), a.cookie()]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  resolveGate();
  const cookies = await pendingCookies;
  assert.equal(sessionHits, 1);
  assert.equal(new Set(cookies).size, 1);

  // Sequential revocation is still caught immediately (no post-flight stale caching).
  f.revoke();
  assert.equal((await a.status()).authenticated, false);
  assert.equal(sessionHits, 2);

  // verifySession: false skips redundant /api/sso/session within 30s window after first verification,
  // while still clearing immediately on invalidate() or default cookie() / status().
  const f2 = fixture(t);
  let sessionHits2 = 0;
  const a2 = createPluginAuth({
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f2.dir,
    fetchImpl: async (...args) => {
      if (String(args[0]) === base + '/api/sso/session') sessionHits2 += 1;
      return f2.fetchImpl(...args);
    },
    now: f2.now,
    openUrl: async () => {},
  });
  await a2.call('rdk_auth_login', { openBrowser: false });
  f2.approve('alice');
  assert.equal((await a2.status()).authenticated, true);
  const hitsAfterLogin = sessionHits2;
  const c1 = await a2.cookie({ verifySession: false });
  const c2 = await a2.cookie({ verifySession: false });
  assert.equal(c1, c2);
  assert.equal(
    sessionHits2,
    hitsAfterLogin,
    'verifySession:false must reuse recent verified cookie',
  );
  await a2.invalidate(c1);
  await assert.rejects(a2.cookie({ verifySession: false }), /连接学习平台/);
});

test('plugin auth accepts user-center rdk_sim2real_uc_session cookies in private cache', async (t) => {
  const f = fixture(t);
  const ucCookie = 'rdk_sim2real_uc_session=uc-token-123';
  const options = {
    env: { RDK_SIM2REAL_MCP_BASE_URL: base },
    cacheDirectory: f.dir,
    now: f.now,
    openUrl: async () => {},
    fetchImpl: async (url, init = {}) => {
      if (String(url) === base + '/api/sso/session') {
        return init.headers?.cookie === ucCookie
          ? Response.json({ ok: true, identity: { accountId: 'uc-alice' } })
          : Response.json({}, { status: 401 });
      }
      const response = await f.fetchImpl(url, init);
      if (!new URL(url).pathname.endsWith('/poll') || response.status !== 200) return response;
      return Response.json({ ...(await response.json()), accountId: 'uc-alice', cookie: ucCookie });
    },
  };
  const auth = createPluginAuth(options);
  await auth.call('rdk_auth_login', { openBrowser: false });
  f.approve();
  assert.equal((await auth.status()).authenticated, true);
  const files = fs.readdirSync(f.dir);
  assert.equal(files.length, 1);
  assertPrivateCacheFile(path.join(f.dir, files[0]), [ucCookie]);

  const restarted = createPluginAuth(options);
  const status = await restarted.status();
  assert.equal(status.authenticated, true);
  assert.equal(status.accountId, 'uc-alice');
  assert.equal(await restarted.cookie(), ucCookie);
});

test('every producer leaves the same error fields once a failure is enriched', async () => {
  const { enrichToolError } = await import(
    '../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs'
  );
  const failed = (structuredContent) => ({
    isError: true,
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  });
  const pluginTool = enrichToolError(
    failed({
      ok: false,
      error: {
        message: '授权已到期',
        platformCode: 'LOGIN_REQUIRED',
        httpStatus: 401,
        needsLogin: true,
        nextAction: '重新授权',
      },
      recovery: '重新授权',
    }),
    'rdk_robots_list',
  );
  const retainedCore = enrichToolError(
    failed({
      ok: false,
      error: 'LOGIN_REQUIRED',
      message: '授权已到期',
      httpStatus: 401,
      needsLogin: true,
      retryable: false,
      nextAction: '重新授权',
      recovery: '重新授权',
    }),
    'rdk_compute_resources_list',
  );
  const capabilityWrapper = enrichToolError(
    failed({
      schemaVersion: 'duck-lab.tool-error.v1',
      ok: false,
      error: {
        code: 'DSH_CAPABILITY_REJECTED',
        platformCode: 'LOGIN_REQUIRED',
        httpStatus: 401,
        message: '[DSH_CAPABILITY_REJECTED] 授权已到期',
        recovery: '重新授权',
        retry: 'read-after-recovery',
      },
    }),
    'rdk_projects_list',
  );
  const cases = [
    ['plugin tool', pluginTool],
    ['retained core', retainedCore],
    ['capability wrapper', capabilityWrapper],
  ];
  for (const [producer, result] of cases) {
    const payload = result.structuredContent;
    assert.equal(payload.ok, false, producer);
    assert.equal(payload.message, '授权已到期', producer);
    assert.equal(payload.httpStatus, 401, producer);
    assert.equal(payload.needsLogin, true, producer);
    assert.equal(payload.error.platformCode, 'LOGIN_REQUIRED', producer);
    assert.equal(typeof payload.error.code, 'string', producer);
    assert.equal(payload.error.message, '授权已到期', producer);
    assert.equal(payload.error.httpStatus, 401, producer);
    assert.equal(payload.error.category, 'authentication', producer);
    assert.equal(payload.error.needsLogin, true, producer);
    assert.equal(payload.error.retryable, false, producer);
    assert.ok(payload.error.nextAction.trim().length > 0, producer);
    assert.equal(typeof payload.error.recovery, 'string', producer);
    assert.equal(JSON.parse(result.content[0].text).error.message, '授权已到期', producer);
  }
  assert.equal(capabilityWrapper.structuredContent.error.code, 'DSH_CAPABILITY_REJECTED');
  assert.equal(capabilityWrapper.structuredContent.schemaVersion, 'duck-lab.tool-error.v1');
  assert.equal(pluginTool.structuredContent.error.code, 'LOGIN_REQUIRED');
  assert.equal(pluginTool.structuredContent.error.nextAction, '重新授权');
  assert.equal(retainedCore.structuredContent.error.nextAction, '重新授权');
  assert.equal(
    capabilityWrapper.structuredContent.error.nextAction,
    capabilityWrapper.structuredContent.error.recovery,
  );
  enrichToolError({ isError: false, structuredContent: { ok: true } }, 'rdk_runs_list');
});
