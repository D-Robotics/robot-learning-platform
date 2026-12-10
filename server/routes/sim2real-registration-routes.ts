import express, { type Request, type Response, Router } from 'express';
import {
  recordSim2RealAudit,
  setSim2RealAuditContext,
  type Sim2RealAuditInput,
  type Sim2RealAuditOutcome,
} from '../sim2real/audit-log.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import {
  localAccountStoreErrorCode,
  normalizeLocalUsername,
  resolveSelfRegisterMode,
  type LocalAccountStore,
  type LocalAccountStoreErrorCode,
} from '../sim2real/local-accounts.js';
import { createRateLimitMiddleware, type RateLimitMiddleware } from '../sim2real/rate-limit.js';

/**
 * Invite-code self-registration (`RDK_SIM2REAL_SELF_REGISTER=invite`).
 *
 *   GET  {prefix}/auth/registration  → { ok, mode } so the login page knows
 *                                       whether to offer registration
 *   POST {prefix}/auth/register      → create an account from a single-use
 *                                       invite; a follow-up login is required
 *
 * Off by default. With the switch off (or on an unknown value) both routes
 * answer 404 and the account store is neither constructed nor read. It is
 * also off while any of these is missing: a multi-user auth deployment and
 * an `accountStore` from the composition root. The factory takes explicit
 * dependencies so it can be exercised on an isolated Express app; the
 * composition root supplies the verified auth port, the store and the audit
 * sink.
 *
 * Mount order in the composition root: after the audit/limiter middlewares
 * and the JSON parser, behind `sim2RealCsrfMiddleware`, next to the other
 * unauthenticated auth POST routes and before any business router.
 */

export const SIM2REAL_REGISTRATION_DEFAULT_PREFIX = '/api/v1/duck';
export const SIM2REAL_REGISTRATION_DISCOVERY_PATH = '/auth/registration';
export const SIM2REAL_REGISTER_PATH = '/auth/register';
/**
 * Registration attempts per transport address per minute. The global limiter
 * is sized for UI polling (1200/min); invite codes and passwords need a much
 * smaller budget even though both are also bounded by scrypt cost.
 */
export const SIM2REAL_REGISTER_LIMIT_PER_MINUTE = 10;
const REGISTER_BODY_LIMIT = '8kb';

export type Sim2RealRegistrationDeps = {
  /** Verified auth port of the composition root; registration requires a multi-user deployment. */
  auth: Sim2RealAuthPort;
  /** `off` (default) or `invite`; resolved from RDK_SIM2REAL_SELF_REGISTER when omitted. */
  mode?: unknown;
  /** API prefix; defaults to the versioned one. */
  prefix?: string;
  /**
   * Lazy on purpose: only ever called when the feature is enabled. Omitting
   * it keeps the feature off even with `mode: 'invite'`, so the composition
   * root only hands over a store once store accounts can actually sign in.
   */
  accountStore?: () => LocalAccountStore;
  /** Dedicated limiter for the register route. */
  registerLimiter?: RateLimitMiddleware;
  /** Audit sink; defaults to the shared NDJSON audit facility. */
  recordAudit?: (input: Sim2RealAuditInput) => void;
};

export type Sim2RealRegistrationRouter = Router & {
  /** Resolved (prefixed) paths so the composition root and tests cannot drift. */
  paths: { discovery: string; register: string };
};

type RegisterFailure = {
  status: number;
  code: string;
  message: string;
  /** Whitelisted audit detail; never contains user input. */
  reason: string;
  /** Store-side failures are logged server-side with their real cause. */
  log: boolean;
};

const FAILURE_BY_STORE_CODE: Partial<Record<LocalAccountStoreErrorCode, RegisterFailure>> = {
  LOCAL_ACCOUNT_USERNAME_INVALID: {
    status: 400,
    code: 'SIM2REAL_REGISTER_USERNAME_INVALID',
    message:
      '用户名需为 3–32 位，只能包含小写字母、数字、下划线、点和短横线，且至少含一个字母或数字。',
    reason: 'username_invalid',
    log: false,
  },
  LOCAL_ACCOUNT_PASSWORD_WEAK: {
    status: 400,
    code: 'SIM2REAL_REGISTER_PASSWORD_WEAK',
    message: '密码至少 10 位，不能与用户名相同，也不能是常见弱密码。',
    reason: 'password_weak',
    log: false,
  },
  LOCAL_ACCOUNT_INVITE_INVALID: {
    status: 403,
    code: 'SIM2REAL_REGISTER_INVITE_INVALID',
    // One message for a wrong, expired and an already-used code: the response
    // must not reveal whether an invite exists or what state it is in.
    message: '邀请码无效、已使用或已过期，请向管理员确认。',
    reason: 'invite_invalid',
    log: false,
  },
  LOCAL_ACCOUNT_USERNAME_TAKEN: {
    status: 409,
    code: 'SIM2REAL_REGISTER_USERNAME_TAKEN',
    message: '该用户名已被占用，请换一个。',
    reason: 'username_taken',
    log: false,
  },
};

const STORE_UNAVAILABLE: RegisterFailure = {
  status: 503,
  code: 'SIM2REAL_REGISTER_STORE_UNAVAILABLE',
  message: '注册服务暂时不可用，请稍后重试或联系管理员。',
  reason: 'store_unavailable',
  log: true,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizePrefix(value: unknown): string {
  const prefix = String(value ?? SIM2REAL_REGISTRATION_DEFAULT_PREFIX).trim();
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(prefix)) {
    throw new Error(`Invalid Sim2Real registration API prefix: ${prefix}`);
  }
  return prefix;
}

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

function requestIdOf(response: Response): string | undefined {
  const value = response.getHeader('X-Request-Id');
  return typeof value === 'string' && value ? value : undefined;
}

export function createSim2RealRegistrationRouter(
  deps: Sim2RealRegistrationDeps,
): Sim2RealRegistrationRouter {
  const prefix = normalizePrefix(deps.prefix);
  const mode = resolveSelfRegisterMode(deps.mode);
  const accountStore = deps.accountStore;
  if (mode === 'invite' && !(accountStore && deps.auth.isMultiUserDeployment())) {
    console.warn(
      '[sim2real] RDK_SIM2REAL_SELF_REGISTER=invite 需要多用户认证模式，且组合根需提供账号库；当前部署的邀请注册按 off 处理。',
    );
  }
  // The switch alone never enables the feature: self-registration is
  // meaningless without per-account isolation, and an account that cannot
  // sign in must not be creatable in the first place.
  const isEnabled = (): boolean =>
    mode === 'invite' && Boolean(accountStore) && deps.auth.isMultiUserDeployment();
  const recordAudit = deps.recordAudit ?? recordSim2RealAudit;
  const parseRegisterBody = express.json({ limit: REGISTER_BODY_LIMIT });
  let registerLimiter: RateLimitMiddleware | null = null;

  const router = Router() as Sim2RealRegistrationRouter;
  router.paths = {
    discovery: `${prefix}${SIM2REAL_REGISTRATION_DISCOVERY_PATH}`,
    register: `${prefix}${SIM2REAL_REGISTER_PATH}`,
  };

  const unavailable = (response: Response): void => {
    sendApiError(response, 404, 'SIM2REAL_SELF_REGISTER_UNAVAILABLE', '当前部署未启用邀请注册。');
  };

  /**
   * Bounded JSON body. Resolves null only after answering the client itself
   * (the parser drains a rejected body before reporting, so the connection
   * stays usable).
   */
  const rejectBody = (response: Response, tooLarge: boolean): void => {
    sendApiError(
      response,
      tooLarge ? 413 : 400,
      tooLarge ? 'SIM2REAL_REGISTER_BODY_TOO_LARGE' : 'SIM2REAL_REGISTER_INVALID_REQUEST',
      tooLarge ? '请求体过大。' : '请求体必须是合法的 JSON 对象。',
    );
  };

  const readRegisterBody = (
    request: Request,
    response: Response,
  ): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => {
      const finish = (): void => {
        const record = asRecord(request.body);
        // A body that is not a JSON object is answered here too: the caller
        // treats null as "the client already has its response".
        if (!record) rejectBody(response, false);
        resolve(record);
      };
      if (request.body !== undefined) {
        finish();
        return;
      }
      parseRegisterBody(request, response, (error?: unknown) => {
        if (error) {
          rejectBody(response, (error as { status?: unknown }).status === 413);
          resolve(null);
          return;
        }
        finish();
      });
    });

  const audit = (
    input: {
      owner?: string;
      resourceId?: string;
      outcome: Sim2RealAuditOutcome;
      status: number;
      details: Record<string, string>;
    },
    response: Response,
  ): void => {
    const requestId = requestIdOf(response);
    recordAudit({
      ...(input.owner ? { owner: input.owner } : {}),
      action: 'register',
      resourceType: 'local_account',
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      outcome: input.outcome,
      status: input.status,
      ...(requestId ? { requestId } : {}),
      details: input.details,
    });
  };

  /** The username only enters the audit trail once it passed the format rule. */
  const auditResourceId = (value: unknown): string | undefined => {
    try {
      return normalizeLocalUsername(value);
    } catch {
      return undefined;
    }
  };

  router.get(router.paths.discovery, (_request: Request, response: Response) => {
    noStore(response);
    if (!isEnabled()) {
      unavailable(response);
      return;
    }
    // Only the mode is public: no account or invite existence is reflected.
    response.json({ ok: true, mode: 'invite' });
  });

  router.post(
    router.paths.register,
    (request: Request, response: Response, next) => {
      noStore(response);
      if (!isEnabled()) {
        unavailable(response);
        return;
      }
      registerLimiter ??=
        deps.registerLimiter ??
        createRateLimitMiddleware({
          limitPerMinute: SIM2REAL_REGISTER_LIMIT_PER_MINUTE,
        });
      registerLimiter(request, response, next);
    },
    wrapAsync(async (request: Request, response: Response) => {
      const body = await readRegisterBody(request, response);
      if (!body) {
        audit(
          {
            outcome: 'failed',
            status: response.statusCode,
            details: { reason: 'invalid_request' },
          },
          response,
        );
        return;
      }
      const resourceId = auditResourceId(body.username);
      const store = accountStore ? accountStore() : null;
      if (!store) return;
      try {
        const account = await store.register({
          username: body.username,
          password: body.password,
          inviteCode: body.inviteCode,
        });
        // Attribute the generic audit middleware's HTTP-level event to the
        // new owner as well, so the account's own audit feed shows its origin.
        setSim2RealAuditContext(request, { owner: account.accountId });
        audit(
          {
            owner: account.accountId,
            resourceId: account.username,
            outcome: 'succeeded',
            status: 201,
            details: { source: 'invite', role: account.role },
          },
          response,
        );
        response.status(201).json({
          ok: true,
          registered: true,
          // No session is minted here: the new account signs in through the
          // regular account/password path like every other account.
          loginRequired: true,
          user: {
            accountId: account.accountId,
            username: account.username,
            displayName: account.username,
            role: account.role,
          },
        });
      } catch (error) {
        const storeCode = localAccountStoreErrorCode(error);
        const failure = storeCode
          ? (FAILURE_BY_STORE_CODE[storeCode] ?? STORE_UNAVAILABLE)
          : STORE_UNAVAILABLE;
        if (failure.log) {
          console.error(
            '[sim2real] self-registration refused:',
            storeCode ?? 'UNEXPECTED_ERROR',
            redactInternalError(error),
          );
        }
        sendApiError(response, failure.status, failure.code, failure.message, {
          ...(failure.status === 503 ? { retryable: true } : {}),
        });
        audit(
          {
            resourceId,
            outcome: failure.status === 403 ? 'denied' : 'failed',
            status: failure.status,
            details: { source: 'invite', reason: failure.reason },
          },
          response,
        );
      }
    }),
  );

  return router;
}
