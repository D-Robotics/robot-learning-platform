/** Host-bound Studio SSO or explicit browser consent. No password collection or profile scanning. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PluginRequestError,
  classifyPluginFailure,
  loginRecoveryAction,
  loginRequired,
  studioLoginInherited,
} from './plugin-errors.mjs';
/** Below this remaining lifetime, successful status replies carry a renewal reminder. */
export const RENEW_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
const formatExpiry = (ms) =>
  new Date(ms).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'short' });
export function normalizePluginRoot(value, platform = process.platform) {
  return platform === 'win32'
    ? value.replace(/^([a-z]):\\/, (_, drive) => drive.toUpperCase() + ':\\')
    : value;
}
const root = normalizePluginRoot(fileURLToPath(new URL('../', import.meta.url)));
const AUTH_SCHEMA = { type: 'object', properties: {}, additionalProperties: false };
export const AUTH_TOOLS = [
  {
    name: 'rdk_auth_login',
    description:
      '未登录时发起一次浏览器账号授权（成功后本机 14 天内免重复登录），返回授权入口与连接码；Studio 中优先传 openBrowser:false 并按 studioNavigation 用 studio_open_url 打开右侧工作台。已绑定宿主账号时直接复用，不索取密码。',
    inputSchema: {
      type: 'object',
      properties: { openBrowser: { type: 'boolean' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'rdk_auth_switch_account',
    description:
      '用户明确要求换学习平台账号时使用。重新打开授权页切换为另一个账号（授权后同样 14 天免重复登录）；已绑定宿主登录时在 Studio 账户菜单切换。不会更改原账号的实验或机器。',
    inputSchema: {
      type: 'object',
      properties: { openBrowser: { type: 'boolean' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'rdk_auth_status',
    description:
      '检查插件当前认证状态并自动领取已完成的浏览器授权结果（返回是否已登录及免登有效期）；不返回Cookie、密码或会话密钥。',
    inputSchema: AUTH_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'rdk_auth_logout',
    description:
      '退出插件自身连接并删除其私人浏览器会话；Studio账号退出请在Studio账号菜单操作，不会替用户退出其他应用。',
    inputSchema: AUTH_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];
export function createPluginAuth({
  env = process.env,
  fetchImpl = fetch,
  cacheDirectory = path.join(
    os.homedir(),
    '.config',
    'rdk-robot-learning-platform',
    'browser-auth',
  ),
  now = Date.now,
  openUrl = defaultOpen,
} = {}) {
  const base = new URL(
    env.RDK_SIM2REAL_MCP_BASE_URL || 'https://rdkstudio.d-robotics.cc/robotics-learning',
  );
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (
    (base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new PluginRequestError(
      'AUTH_CONFIGURATION_INVALID',
      '认证平台必须为HTTPS；本机测试可用HTTP回环地址。',
      { httpStatus: 400 },
    );
  const audience = base.href.replace(/\/$/, ''),
    origin = base.origin,
    native = studioLoginInherited(env),
    recovery = loginRecoveryAction(env);
  const relogin = (code, message) => loginRequired(code, message, { nextAction: recovery });
  const authorizePath = base.pathname.replace(/\/$/, '') + '/api/sso/plugin/authorize';
  const mode = native ? 'studio-session' : 'browser-login';
  const cacheScope = process.platform === 'win32' ? JSON.stringify([audience, root]) : audience;
  const filename = path.join(
    cacheDirectory,
    createHash('sha256').update(cacheScope).digest('hex') + '.json',
  );
  const pendingFilename = filename.replace(/\.json$/, '.pending.json');
  let pending = null,
    disconnected = false,
    loginPromise = null,
    startPromise = null,
    pollPromise = null,
    verifyFlight = null,
    lastVerified = null,
    expiredSession = null,
    revision = 0;
  const assertRevision = (expected) => {
    if (expected !== revision || disconnected)
      throw new PluginRequestError(
        'AUTH_OPERATION_SUPERSEDED',
        '登录操作已取消或更新，不会恢复旧会话。',
        { httpStatus: 409 },
      );
  };
  const safe = (value) =>
    value &&
    typeof value.accountId === 'string' &&
    value.accountId &&
    Number.isFinite(value.expiresAt) &&
    value.expiresAt > now() &&
    typeof value.cookie === 'string' &&
    /^rdk_(?:sso_web|sim2real_uc)_session=[^\r\n\0;]+$/.test(value.cookie);
  const cacheError = () =>
    new PluginRequestError('AUTH_CACHE_INVALID', '私人认证缓存的权限、归属或格式无效。', {
      nextAction: '请检查当前系统用户和插件目录配置；不要在聊天中粘贴缓存内容。',
    });
  function check(stat, directory = false) {
    if (
      stat.isSymbolicLink() ||
      !(directory ? stat.isDirectory() : stat.isFile()) ||
      (process.platform !== 'win32' &&
        (stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())))
    )
      throw cacheError();
  }
  async function readPrivate(file) {
    try {
      check(fs.lstatSync(cacheDirectory), true);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = fs.fstatSync(fd);
        check(stat);
        if (stat.size > 262144) throw cacheError();
        let value = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (process.platform === 'win32') {
          const { unprotectWindowsBinding } = await import('../windows-binding.mjs');
          value = unprotectWindowsBinding(value.protected, root);
        }
        if (value.platformUrl !== audience) throw cacheError();
        return value;
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof PluginRequestError) throw error;
      throw cacheError();
    }
  }
  async function read() {
    const value = await readPrivate(filename);
    if (!value) return null;
    const session =
      process.platform === 'win32'
        ? { ...value, cookie: value.credentials?.RDK_SIM2REAL_MCP_COOKIE }
        : value;
    if (safe(session)) {
      expiredSession = null;
      return session;
    }
    // Remember a lapsed grant so the learner hears "expired" instead of a generic login prompt.
    if (
      typeof session?.accountId === 'string' &&
      session.accountId &&
      Number.isFinite(session.expiresAt) &&
      session.expiresAt <= now()
    )
      expiredSession = { accountId: session.accountId, expiresAt: session.expiresAt };
    return null;
  }
  const expiredMessage = () =>
    expiredSession
      ? `插件对账号 ${expiredSession.accountId} 的 14 天授权已于 ${formatExpiry(expiredSession.expiresAt)} 到期，需要重新授权一次。`
      : null;
  async function writePrivate(file, value, expectedRevision) {
    assertRevision(expectedRevision);
    fs.mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
    check(fs.lstatSync(cacheDirectory), true);
    let payload = { ...value, platformUrl: audience };
    if (process.platform === 'win32') {
      const { protectWindowsBinding } = await import('../windows-binding.mjs');
      payload = { protected: protectWindowsBinding({ ...payload, root }) };
    }
    assertRevision(expectedRevision);
    const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
      await replaceFile(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  async function replaceFile(temp, file) {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        if (
          process.platform !== 'win32' ||
          attempt >= 4 ||
          !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  }
  async function save(value, expectedRevision = revision) {
    if (!safe(value))
      throw new PluginRequestError('AUTH_RESPONSE_INVALID', '平台未提供有效的登录结果。');
    const payload =
      process.platform === 'win32'
        ? {
            accountId: value.accountId,
            expiresAt: value.expiresAt,
            credentials: { RDK_SIM2REAL_MCP_COOKIE: value.cookie },
          }
        : value;
    await writePrivate(filename, payload, expectedRevision);
    assertRevision(expectedRevision);
  }
  function validPending(value) {
    let url;
    try {
      url = new URL(value?.verificationUrl);
    } catch {
      return false;
    }
    return (
      url.origin === origin &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname === authorizePath &&
      /^[a-f0-9]{32}$/.test(value.id ?? '') &&
      /^[A-Za-z0-9_-]{43}$/.test(value.secret ?? '') &&
      /^[A-Z0-9]{8}$/.test(value.userCode ?? '') &&
      url.searchParams.get('id') === value.id &&
      [...url.searchParams.keys()].every((key) => key === 'id') &&
      Number.isFinite(value.expiresAt) &&
      (value.previousAccountId === undefined ||
        (typeof value.previousAccountId === 'string' && value.previousAccountId.length > 0)) &&
      (value.rejectedAccount === undefined || value.rejectedAccount === true)
    );
  }
  async function restorePending() {
    const value = await readPrivate(pendingFilename);
    if (value && !validPending(value)) throw cacheError();
    pending = value && value.expiresAt > now() ? value : null;
    return pending;
  }
  async function discardPending(flow = pending) {
    pending = null;
    const stored = await readPrivate(pendingFilename);
    if (stored && (!flow || stored.id === flow.id)) unlink(pendingFilename);
  }
  async function request(route, { body, headers = {}, studioOrigin = false } = {}) {
    let response;
    try {
      response = await fetchImpl((studioOrigin ? origin : audience) + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      throw classifyPluginFailure(error);
    }
    if (!response.ok) {
      if (response.status === 404 && route.startsWith('/api/sso/'))
        throw new PluginRequestError(
          'AUTH_PROTOCOL_UNSUPPORTED',
          '此地址尚未提供插件授权接口，请核对学习平台地址和部署版本。',
          { httpStatus: 404, nextAction: '网页仍可登录。插件需连接已启用授权的学习平台。' },
        );
      if ([401, 410].includes(response.status))
        throw relogin(response.status === 410 ? 'LOGIN_CONFIRMATION_EXPIRED' : 'LOGIN_REQUIRED');
      if (response.status === 403)
        throw new PluginRequestError('AUTH_PERMISSION_DENIED', '当前账号未获准完成这次认证操作。', {
          httpStatus: 403,
          nextAction: '核对连接码、当前账号及权限，不要反复退出登录。',
        });
      throw new PluginRequestError(
        'AUTH_SERVICE_UNAVAILABLE',
        '认证服务暂时不可用，当前登录信息已保留。',
        {
          httpStatus: response.status,
          retryable: response.status >= 500,
          nextAction: '稍后检查平台或网络后重试原请求，不必退出登录。',
        },
      );
    }
    let value;
    try {
      value = await response.json();
    } catch {
      throw new PluginRequestError(
        'AUTH_RESPONSE_INVALID',
        '认证服务返回了不可识别响应，请核对平台登录服务。',
        { httpStatus: 502 },
      );
    }
    return { status: response.status, value };
  }
  async function begin(previousAccountId) {
    if (startPromise) return startPromise;
    const expectedRevision = revision;
    const flight = (async () => {
      const existing = await restorePending();
      if (existing && !existing.rejectedAccount && !previousAccountId) {
        assertRevision(expectedRevision);
        return existing;
      }
      const prior = previousAccountId ?? (await readPrivate(pendingFilename))?.previousAccountId;
      const { value } = await request('/api/sso/plugin/start', { body: { audience } });
      assertRevision(expectedRevision);
      if (!validPending(value) || value.expiresAt <= now())
        throw new PluginRequestError('AUTH_RESPONSE_INVALID', '浏览器授权入口无效。');
      const flow = prior ? { ...value, previousAccountId: prior } : value;
      await writePrivate(pendingFilename, flow, expectedRevision);
      assertRevision(expectedRevision);
      pending = flow;
      return flow;
    })();
    startPromise = flight;
    try {
      return await flight;
    } finally {
      if (startPromise === flight) startPromise = null;
    }
  }
  function publicPending() {
    return {
      authenticated: false,
      mode,
      needsLogin: true,
      ...(pending?.rejectedAccount ? { accountSelectionRequired: true } : {}),
      ...(!native && !pending && expiredSession
        ? {
            sessionExpired: true,
            expiredAccountId: expiredSession.accountId,
            expiredAt: expiredSession.expiresAt,
          }
        : {}),
      ...(pending && !pending.rejectedAccount
        ? {
            verificationUrl: pending.verificationUrl,
            userCode: pending.userCode,
            expiresAt: pending.expiresAt,
          }
        : {}),
      nextAction: native
        ? recovery
        : pending?.rejectedAccount
          ? '刚才确认的是原账号。请点击授权页的「切换其他账号」按钮切到目标账号，再说“切换学习平台账号”。'
          : pending?.previousAccountId
            ? '在浏览器用目标账号完成授权。如果页面仍显示原账号，请直接点击页面上的「切换其他账号」。'
            : pending
              ? '在浏览器确认当前连接码，再调用rdk_auth_status；不需要重新申请验证码。'
              : expiredSession
                ? `${expiredMessage()}${recovery}`
                : '调用rdk_auth_login开始浏览器授权；不要在聊天中发送密码或Cookie。',
    };
  }
  function unlink(file) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  async function clear() {
    revision++;
    pending = null;
    lastVerified = null;
    expiredSession = null;
    startPromise = null;
    pollPromise = null;
    if (!native) {
      unlink(filename);
      unlink(pendingFilename);
    }
  }
  async function clearIfCurrent(expectedCookie) {
    if (lastVerified?.cookie === expectedCookie) lastVerified = null;
    const saved = await read();
    if (saved && saved.cookie === expectedCookie) await clear();
  }
  const accountChanged = () =>
    new PluginRequestError('AUTH_OPERATION_SUPERSEDED', '账号已切换，请用当前账号重新操作。', {
      httpStatus: 409,
    });
  async function claimPending() {
    if (!pending || pending.rejectedAccount) return publicPending();
    if (!pollPromise) {
      const expectedRevision = revision,
        flow = pending;
      pollPromise = (async () => {
        const { status: code, value } = await request('/api/sso/plugin/poll', {
          body: { id: flow.id },
          headers: { authorization: 'Bearer ' + flow.secret },
        });
        assertRevision(expectedRevision);
        if (code === 202) return publicPending();
        if (value.status !== 'authenticated' || !safe(value))
          throw new PluginRequestError('AUTH_RESPONSE_INVALID', '平台未返回明确的登录确认结果。');
        const current = await readPrivate(pendingFilename);
        if (!current || current.id !== flow.id || current.secret !== flow.secret)
          throw new PluginRequestError(
            'AUTH_OPERATION_SUPERSEDED',
            '授权已退出或更新，不会恢复旧会话。',
            { httpStatus: 409 },
          );
        if (flow.previousAccountId === value.accountId) {
          pending = { ...flow, rejectedAccount: true };
          await writePrivate(pendingFilename, pending, expectedRevision);
          return publicPending();
        }
        await save(value, expectedRevision);
        await discardPending(flow);
        return null;
      })();
    }
    const flight = pollPromise;
    try {
      return await flight;
    } catch (error) {
      if ((error.needsLogin || error.httpStatus === 403) && !pending?.previousAccountId)
        await discardPending();
      throw error;
    } finally {
      if (pollPromise === flight) pollPromise = null;
    }
  }
  async function cookie({ accountId, verifySession = true } = {}) {
    const expectedRevision = revision;
    if (disconnected) throw relogin('LOGIN_REQUIRED', '插件已退出，请调用rdk_auth_login重新连接。');
    if (native) {
      const id = env.RDK_STUDIO_LOGIN_ACCOUNT,
        sid = env.RDK_STUDIO_LOGIN_SESSION;
      if (!id || !sid || env.RDK_STUDIO_LOGIN_ORIGIN !== origin)
        throw relogin(
          'STUDIO_LOGIN_REQUIRED',
          '请在当前Studio账号菜单登录后重新发起任务；不会改用其他账号。',
        );
      if (accountId && id !== accountId) throw accountChanged();
      const { value } = await request('/api/sso/plugin/session', {
        body: { audience, accountId: id },
        headers: { 'x-rdk-sso-session': sid },
        studioOrigin: true,
      });
      assertRevision(expectedRevision);
      if (value.accountId !== id || !safe(value))
        throw new PluginRequestError(
          'STUDIO_ACCOUNT_MISMATCH',
          'Studio与平台的当前账号未匹配，连接已停止。',
          { httpStatus: 403, nextAction: '请重新连接当前Studio账号，不会切换为其他账号。' },
        );
      return value.cookie;
    }
    let saved = await read();
    if (!saved && !accountId) {
      if (startPromise) await startPromise;
      saved = await read();
      if (!saved) {
        await restorePending();
        if (pending && !pending.rejectedAccount) {
          const progress = await claimPending();
          if (progress === null) saved = await read();
        }
      }
    }
    if (accountId && saved?.accountId !== accountId) throw accountChanged();
    if (saved) {
      if (
        verifySession === false &&
        lastVerified &&
        lastVerified.cookie === saved.cookie &&
        lastVerified.accountId === saved.accountId &&
        lastVerified.revision === expectedRevision &&
        now() - lastVerified.at < 30_000
      ) {
        return saved.cookie;
      }
      try {
        let flight = verifyFlight;
        if (!flight || flight.cookie !== saved.cookie || flight.revision !== expectedRevision) {
          const promise = request('/api/sso/session', {
            headers: { cookie: saved.cookie },
          }).finally(() => {
            if (verifyFlight?.promise === promise) verifyFlight = null;
          });
          flight = { cookie: saved.cookie, revision: expectedRevision, promise };
          verifyFlight = flight;
        }
        const { value } = await flight.promise;
        assertRevision(expectedRevision);
        if (value.ok === true && value.identity?.accountId === saved.accountId) {
          if ((await read())?.cookie !== saved.cookie) throw accountChanged();
          assertRevision(expectedRevision);
          lastVerified = {
            cookie: saved.cookie,
            accountId: saved.accountId,
            at: now(),
            revision: expectedRevision,
          };
          return saved.cookie;
        }
        throw new PluginRequestError(
          value.identity?.accountId ? 'AUTH_ACCOUNT_MISMATCH' : 'AUTH_RESPONSE_INVALID',
          '登录身份回执与已授权账号不一致或格式无效，连接已停止；不会自动换码。',
          {
            httpStatus: 502,
            nextAction: '保留当前授权，由维护者核对身份接口；不要反复申请验证码。',
          },
        );
      } catch (error) {
        if (!error.needsLogin) throw error;
      }
      await clearIfCurrent(saved.cookie);
      if (await read()) throw accountChanged();
    }
    throw relogin(
      'LOGIN_REQUIRED',
      expiredMessage() ?? '请先说“连接学习平台”，并在浏览器确认授权。',
    );
  }
  function unavailable(error) {
    const e = classifyPluginFailure(error);
    if (e.needsLogin) return { ...publicPending(), error: e.code, reason: e.message };
    return {
      authenticated: null,
      mode,
      needsLogin: false,
      error: e.code,
      httpStatus: e.httpStatus,
      retryable: e.retryable,
      ...(native ? { accountId: env.RDK_STUDIO_LOGIN_ACCOUNT } : {}),
      reason: e.message,
      nextAction: e.nextAction ?? '检查连接配置后重试，不必反复登录。',
    };
  }
  async function status() {
    if (disconnected) return { authenticated: false, mode, needsLogin: true };
    if (!native) {
      try {
        if (startPromise) await startPromise;
        // Another MCP process may already have claimed this flow and saved its session.
        if (await read()) pending = null;
        else await restorePending();
      } catch (error) {
        return unavailable(error);
      }
    }
    if (!native && pending) {
      if (pending.rejectedAccount) return publicPending();
      try {
        const progress = await claimPending();
        if (progress) return progress;
      } catch (error) {
        return unavailable(error);
      }
    }
    try {
      const validated = await cookie();
      if (native) return { authenticated: true, mode, accountId: env.RDK_STUDIO_LOGIN_ACCOUNT };
      const saved = await read();
      if (saved?.cookie !== validated) throw accountChanged();
      const remaining = saved.expiresAt - now();
      return {
        authenticated: true,
        mode,
        accountId: saved.accountId,
        expiresAt: saved.expiresAt,
        ...(remaining < RENEW_WINDOW_MS
          ? {
              renewSoon: true,
              nextAction: `插件授权将于 ${formatExpiry(saved.expiresAt)} 到期；到期后说“连接学习平台”重新确认一次即可，Studio 账户菜单登录不能续期。`,
            }
          : {}),
      };
    } catch (error) {
      return unavailable(error);
    }
  }
  async function verifiedIdentity({ allowClaim = true, verifySession = true } = {}) {
    if (disconnected) return null;
    if (!native && !allowClaim) {
      if (startPromise) return null;
      const saved = await read();
      if (!saved) return null;
    }
    const validated = await cookie({ verifySession });
    if (native) return { accountId: env.RDK_STUDIO_LOGIN_ACCOUNT, cookie: validated };
    const saved = await read();
    if (saved?.cookie !== validated) throw accountChanged();
    return { accountId: saved.accountId, cookie: validated };
  }
  return {
    audience,
    mode,
    recovery,
    cookie,
    status,
    verifiedIdentity,
    async call(name, args = {}) {
      if (
        Object.keys(args).some((key) => key !== 'openBrowser') ||
        (args.openBrowser !== undefined && typeof args.openBrowser !== 'boolean')
      )
        throw new Error('认证工具参数无效');
      if (name === 'rdk_auth_logout') {
        await clear();
        disconnected = true;
        return { authenticated: false, loggedOut: true, studioAccountUnchanged: native };
      }
      if (name === 'rdk_auth_login' || name === 'rdk_auth_switch_account') {
        disconnected = false;
        const switching = name === 'rdk_auth_switch_account';
        if (native) {
          const current = await status();
          return switching
            ? { ...current, nextAction: '请在 RDK Studio 账户菜单切换账号，再回来继续。' }
            : current;
        }
        const current = await status();
        if (current.authenticated === null || (current.error && !current.needsLogin))
          return current;
        if (current.authenticated === true && !switching) return current;
        const active = current.authenticated === true ? await read() : null;
        if (current.authenticated === true && active?.accountId !== current.accountId)
          throw accountChanged();
        loginPromise ??= (async () => {
          const flow = await begin(active?.accountId);
          if (active) {
            if ((await read())?.cookie !== active.cookie) throw accountChanged();
            unlink(filename);
          }
          return flow;
        })().finally(() => {
          loginPromise = null;
        });
        const flow = await loginPromise;
        let opened = false;
        if (args.openBrowser !== false) {
          try {
            await openUrl(flow.verificationUrl);
            opened = true;
          } catch {}
        }
        return { ...publicPending(), browserOpened: opened };
      }
      return status();
    },
    invalidate: clearIfCurrent,
  };
}
function defaultOpen(url) {
  return new Promise((resolve, reject) => {
    const [command, args] =
      process.platform === 'darwin'
        ? ['open', [url]]
        : process.platform === 'win32'
          ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
          : ['xdg-open', [url]];
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, shell: false });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('browser unavailable')),
    );
  });
}
