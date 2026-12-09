'use strict';

/**
 * 产品 HTTP API（Lane D）
 * 契约：docs/MVP_CONTRACT.md §7 / §8 / §9 / §12
 *
 * 中间件顺序（§12.1）：
 *   requestId → CORS → body 限制/JSON 解析 → auth → rate limit → 路由 → 统一错误 → 响应包络
 *
 * 依赖注入：createApp({repos, engines, auth, config, logger, clock, env})
 * 本文件不监听端口；server.cjs 负责读 env、组装、listen。
 */

const { createIdempotencyStore, requestFingerprint, assertIdempotencyKey } = require('./idempotency.cjs');
const {
  createRateLimiter,
  RATE_RULES,
  readIncidentReportGlobalRule,
  hitIncidentReportGlobal
} = require('./rate-limit.cjs');
const { createConfigAccessor } = require('./config.cjs');
const { createSafetyEngine, isBanActive } = require('../engines/safety/index.cjs');
const { createModerationAdapter } = require('../engines/safety/moderation.cjs');
const { createAuthVerifier } = require('../auth/index.cjs');
const { ApiError, normalizeError } = require('./errors.cjs');
const {
  applyCorsHeaders,
  parseCorsOrigins,
  parseJsonBody,
  readBody,
  resolveRequestId,
  isUuid,
  sendFailure,
  sendSuccess
} = require('./http.cjs');
const { LIMITS } = require('../core/constants.cjs');
const coreRoutes = require('./routes/core.cjs');
const authRoutes = require('./routes/auth.cjs');
const { proxyVerify } = require('./routes/verify-proxy.cjs');
const onboardingRoutes = require('./routes/onboarding.cjs');
const homeRoutes = require('./routes/home.cjs');
const matchesRoutes = require('./routes/matches.cjs');
const datesRoutes = require('./routes/dates.cjs');
const safetyRoutes = require('./routes/safety.cjs');
const adminRoutes = require('./routes/admin.cjs');
const incidentsRoutes = require('./routes/incidents.cjs');
const agentRoutes = require('./routes/agent.cjs');
const { createProviderRegistry } = require('../providers/index.cjs');

const incidentReportRateLimitLogger = createRateLimiter();

const ROUTES = Object.freeze([
  { method: 'GET', path: '/healthz', public: true, handler: coreRoutes.healthz },
  { method: 'GET', path: '/api/capabilities', public: true, handler: coreRoutes.capabilities },

  /* 公开配置：注册页在拿到 session 之前需要知道 auth.autoConfirm（模式 B）。 */
  { method: 'GET', path: '/api/config', public: true, handler: coreRoutes.getConfig },
  { method: 'GET', path: '/api/auth/email-policy', public: true, handler: coreRoutes.getEmailPolicy },
  {
    method: 'POST',
    path: '/api/auth/confirm-signup',
    public: true,
    rateLimit: 'auth_confirm',
    handler: authRoutes.confirmSignup
  },
  { method: 'GET', path: '/api/me', handler: coreRoutes.getMe },
  { method: 'DELETE', path: '/api/me', write: true, idempotent: true, handler: coreRoutes.deleteMe },
  { method: 'GET', path: '/api/profile', handler: coreRoutes.getProfile },
  { method: 'PUT', path: '/api/profile', write: true, handler: coreRoutes.putProfile },
  { method: 'POST', path: '/api/consents', write: true, idempotent: true, handler: coreRoutes.postConsent },
  { method: 'GET', path: '/api/notifications', handler: coreRoutes.listNotifications },
  { method: 'POST', path: '/api/notifications', write: true, handler: coreRoutes.markNotifications },

  /* 报错一键反馈：登录页也可能用到，所以公开；按 IP 限流，有会话时附带 userId。 */
  {
    method: 'POST',
    path: '/api/incident-reports',
    public: true,
    write: true,
    rateLimit: 'incident_report',
    handler: incidentsRoutes.createIncidentReport
  },

  { method: 'POST', path: '/api/onboarding/sessions', write: true, handler: onboardingRoutes.startSession },
  { method: 'GET', path: '/api/onboarding/sessions/:id', handler: onboardingRoutes.getSession },
  {
    method: 'POST',
    path: '/api/onboarding/sessions/:id/messages',
    write: true,
    idempotent: true,
    rateLimit: 'onboarding_message',
    handler: onboardingRoutes.postMessage
  },
  {
    method: 'POST',
    path: '/api/onboarding/sessions/:id/confirm',
    write: true,
    idempotent: true,
    handler: onboardingRoutes.confirmSession
  },

  { method: 'GET', path: '/api/home', handler: homeRoutes.getHome },

  /* 我的分身：近期记忆 / 指令 / 知识库（第一期可用优先） */
  { method: 'GET', path: '/api/agent/memories', handler: agentRoutes.listMemories },
  { method: 'POST', path: '/api/agent/memories', write: true, handler: agentRoutes.createMemory },
  { method: 'PUT', path: '/api/agent/memories/:id', write: true, handler: agentRoutes.updateMemory },
  { method: 'DELETE', path: '/api/agent/memories/:id', write: true, handler: agentRoutes.deleteMemory },
  { method: 'GET', path: '/api/agent/instruction', handler: agentRoutes.getInstruction },
  { method: 'PUT', path: '/api/agent/instruction', write: true, handler: agentRoutes.putInstruction },
  { method: 'GET', path: '/api/agent/knowledge', handler: agentRoutes.listKnowledge },
  { method: 'POST', path: '/api/agent/knowledge', write: true, handler: agentRoutes.createKnowledge },
  { method: 'DELETE', path: '/api/agent/knowledge/:id', write: true, handler: agentRoutes.deleteKnowledge },

  /* 分身对话：资料收集归档 + 配对缺资料回问 */
  { method: 'GET', path: '/api/agent/threads', handler: agentRoutes.listThreads },
  { method: 'GET', path: '/api/agent/onboarding/:id', handler: agentRoutes.getOnboardingThread },
  { method: 'GET', path: '/api/agent/threads/:id', handler: agentRoutes.getThread },
  { method: 'DELETE', path: '/api/agent/threads/:id', write: true, idempotent: true, handler: agentRoutes.deleteThread },
  { method: 'DELETE', path: '/api/agent/threads', write: true, idempotent: true, handler: agentRoutes.deleteThreads },
  { method: 'POST', path: '/api/agent/threads/:id/messages', write: true, handler: agentRoutes.replyThread },
  { method: 'POST', path: '/api/agent/threads/:id/close', write: true, handler: agentRoutes.closeThread },

  {
    method: 'POST',
    path: '/api/matching/run',
    roles: ['admin', 'ops'],
    write: true,
    rateLimit: 'matching_run',
    handler: matchesRoutes.runMatching
  },
  { method: 'GET', path: '/api/matches/opt-in', handler: matchesRoutes.getOptIn },
  {
    method: 'POST',
    path: '/api/matches/opt-in',
    write: true,
    idempotent: true,
    handler: matchesRoutes.optIn
  },
  {
    method: 'PUT',
    path: '/api/matches/opt-in/settings',
    write: true,
    handler: matchesRoutes.updateOptInSettings
  },
  { method: 'GET', path: '/api/matches/current', handler: matchesRoutes.getCurrent },
  { method: 'GET', path: '/api/matches', handler: matchesRoutes.listMatches },
  { method: 'GET', path: '/api/matches/:id', handler: matchesRoutes.getMatch },
  {
    method: 'POST',
    path: '/api/matches/:id/close',
    write: true,
    handler: matchesRoutes.closeMatch
  },
  {
    method: 'POST',
    path: '/api/matches/:id/decision',
    write: true,
    idempotent: true,
    handler: matchesRoutes.decide
  },
  {
    method: 'POST',
    path: '/api/matches/:id/dates/proposals',
    write: true,
    idempotent: true,
    handler: matchesRoutes.createProposals
  },

  { method: 'GET', path: '/api/dates', handler: datesRoutes.listDates },
  { method: 'GET', path: '/api/dates/:id', handler: datesRoutes.getDate },
  { method: 'POST', path: '/api/dates/:id/select', write: true, handler: datesRoutes.selectProposal },
  { method: 'POST', path: '/api/dates/:id/confirm', write: true, handler: datesRoutes.confirmDate },
  { method: 'POST', path: '/api/dates/:id/cancel', write: true, handler: datesRoutes.cancelDate },
  { method: 'POST', path: '/api/dates/:id/complete', write: true, handler: datesRoutes.completeDate },

  { method: 'POST', path: '/api/feedback', write: true, idempotent: true, handler: datesRoutes.createFeedback },
  { method: 'GET', path: '/api/feedback', handler: datesRoutes.listFeedback },

  { method: 'POST', path: '/api/reports', write: true, idempotent: true, handler: safetyRoutes.createReport },
  { method: 'POST', path: '/api/blocks', write: true, idempotent: true, handler: safetyRoutes.createBlock },
  {
    method: 'POST',
    path: '/api/safety/checkins',
    write: true,
    idempotent: true,
    handler: safetyRoutes.createCheckin
  },
  // 补充接口（契约 §9 未列出）：紧急联系人，只存最小信息，电话只回掩码。
  { method: 'GET', path: '/api/safety/emergency-contact', handler: safetyRoutes.getEmergencyContact },
  { method: 'PUT', path: '/api/safety/emergency-contact', write: true, handler: safetyRoutes.setEmergencyContact },

  { method: 'GET', path: '/api/admin/reviews', roles: ['admin', 'ops'], handler: adminRoutes.listReviews },
  {
    method: 'POST',
    path: '/api/admin/reviews/:userId',
    roles: ['admin', 'ops'],
    write: true,
    handler: adminRoutes.reviewDecision
  },
  { method: 'GET', path: '/api/admin/reports', roles: ['admin', 'ops'], handler: adminRoutes.listAdminReports },
  {
    method: 'POST',
    path: '/api/admin/reports/:id/resolve',
    roles: ['admin', 'ops'],
    write: true,
    handler: adminRoutes.resolveReport
  },
  {
    method: 'GET',
    path: '/api/admin/review-items',
    roles: ['admin', 'ops'],
    handler: adminRoutes.listReviewItems
  },
  {
    method: 'POST',
    path: '/api/admin/review-items/:id/resolve',
    roles: ['admin', 'ops'],
    write: true,
    handler: adminRoutes.resolveReviewItem
  }
]);

function splitPath(pathname) {
  if (pathname === '/') return [];
  return pathname.replace(/^\/+|\/+$/g, '').split('/');
}

/**
 * @returns {{route?:object, params?:object, methodNotAllowed?:boolean}}
 */
function matchRoute(method, pathname) {
  const segments = splitPath(pathname);
  let pathMatched = false;
  for (const route of ROUTES) {
    const pattern = splitPath(route.path);
    if (pattern.length !== segments.length) continue;
    const params = {};
    let ok = true;
    for (let index = 0; index < pattern.length; index += 1) {
      const expected = pattern[index];
      const actual = segments[index];
      if (expected.startsWith(':')) {
        if (!isUuid(actual)) {
          ok = false;
          break;
        }
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    return { route, params };
  }
  return pathMatched ? { methodNotAllowed: true, params: {} } : { params: {} };
}

function createApp(opts) {
  const options = opts || {};
  const env = options.env || process.env;
  const logger = options.logger || console;
  const clock = options.clock || (() => new Date());
  const repos = options.repos;
  if (!repos) throw new Error('createApp 需要 repos');
  const engines = options.engines || {};
  const config = options.config || createConfigAccessor({ repos, env });
  const moderation = options.moderation || createModerationAdapter();

  const auth = options.auth || createAuthVerifier({
    supabaseUrl: env.SUPABASE_URL,
    anonKey: env.SUPABASE_ANON_KEY,
    allowDevAuth: env.ALLOW_DEV_AUTH === '1' || options.allowDevAuth === true,
    nodeEnv: env.NODE_ENV,
    logger,
    clock
  });

  const safety = options.safety || createSafetyEngine({ repos, config, clock, logger, moderation });
  // 外部能力注册表：未注入时按 env 生成占位快照（mock / not_configured），绝不外泄密钥。
  const providers = options.providers || createProviderRegistry({
    env, llm: options.llm || null, moderation, auth
  });
  const limiter = options.limiter || createRateLimiter({ clock });
  const rateRules = Object.assign({}, RATE_RULES, options.rateLimits || {});
  rateRules.INCIDENT_REPORT_GLOBAL = readIncidentReportGlobalRule(
    env, options.rateLimits?.INCIDENT_REPORT_GLOBAL
  );
  const fetchImpl = options.fetch || (typeof fetch === 'function' ? fetch : null);
  const idempotency = options.idempotency || createIdempotencyStore({ repos, clock });
  const corsOrigins = parseCorsOrigins(env.CORS_ORIGINS || options.corsOrigins);
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes)
    ? options.maxBodyBytes
    : LIMITS.REQUEST_BODY_MAX_BYTES;

  async function loadUser(authUser) {
    let user = null;
    try {
      user = await repos.users.ensureUser({
        userId: authUser.userId,
        email: authUser.email,
        roleHint: authUser.roleHint
      });
    } catch (error) {
      if (error && (error.code === 'UPSTREAM_DB' || error.code === 'CONNECTION')) {
        throw new ApiError('UPSTREAM_DB', '用户初始化失败');
      }
      throw error;
    }
    if (!user) user = await repos.users.getUser(authUser.userId);
    if (!user) throw new ApiError('AUTH_INVALID', '用户不存在');
    let role = user.role || 'user';
    if (authUser.devRole && auth.devAuthEnabled) {
      role = authUser.devRole;
      if (logger && typeof logger.warn === 'function') logger.warn('WARN dev-auth 角色覆盖', { role });
    }
    return { user, role };
  }

  async function assertAccountUsable(ctx, route) {
    const status = ctx.user.status || 'active';
    if (status === 'deleted') throw new ApiError('FORBIDDEN', '账号已删除');
    const isMeRead = route.path === '/api/me' && route.method === 'GET';
    const isMeDelete = route.path === '/api/me' && route.method === 'DELETE';
    if (status === 'deletion_pending') {
      // 删除冷静期内只允许查看/再次确认删除（再次 DELETE 由业务返回 409）
      if (isMeRead || isMeDelete) return;
      throw new ApiError('FORBIDDEN', '账号正在删除流程中');
    }
    if (status === 'suspended') {
      let ban = null;
      try {
        ban = await repos.safety.getActiveBan(ctx.userId);
      } catch {
        ban = null;
      }
      const scope = ban && ban.scope;
      if (ban && isBanActive(ban, clock()) && (scope === 'login' || scope === 'all')) {
        if (isMeRead) return;
        throw new ApiError('FORBIDDEN', '账号已被限制访问');
      }
    }
  }

  async function handler(req, res) {
    const requestId = resolveRequestId(req.headers);
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const url = new URL(req.url, 'http://internal.local');
    const pathname = url.pathname;

    if (!applyCorsHeaders(req, res, corsOrigins)) {
      return sendFailure(res, requestId, { code: 'FORBIDDEN', status: 403, message: '来源不在白名单', details: null });
    }

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    /* 邮件里的重置/确认链接把 /auth/v1/verify 挂在 API 地址（8787），
     * GoTrue 的 token 校验只在 Supabase 网关生效，这里原样转发并透传 303。 */
    if (req.method === 'GET' && pathname === '/auth/v1/verify') {
      const verifyCtx = {
        req, res, url,
        query: null,
        requestId, logger, env, fetch: fetchImpl
      };
      return proxyVerify(req, res, verifyCtx)
        .catch((error) => {
          const normalized = normalizeError(error);
          if (logger && typeof logger.warn === 'function') {
            logger.warn('verify 代理失败', { requestId, code: normalized.code });
          }
          return sendFailure(res, requestId, normalized);
        });
    }

    const query = Object.create(null);
    for (const key of new Set(url.searchParams.keys())) {
      const values = url.searchParams.getAll(key);
      query[key] = values.length > 1 ? values : values[0];
    }

    const matched = matchRoute(req.method, pathname);
    if (!matched.route) {
      if (matched.methodNotAllowed) {
        return sendFailure(res, requestId, {
          code: 'METHOD_NOT_ALLOWED',
          status: 405,
          message: '方法不允许',
          details: null
        });
      }
      return sendFailure(res, requestId, { code: 'NOT_FOUND', status: 404, message: '资源不存在', details: null });
    }
    const route = matched.route;

    if (!route.public) res.setHeader('Cache-Control', 'no-store');

    let body = {};
    let rawBody = '';
    try {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const read = await readBody(req, maxBodyBytes);
        if (read.tooLarge) {
          res.setHeader('Connection', 'close');
          return sendFailure(res, requestId, {
            code: 'PAYLOAD_TOO_LARGE',
            status: 413,
            message: '请求体超过 64 KiB',
            details: null
          });
        }
        rawBody = read.raw;
        body = parseJsonBody(rawBody, {
          requireJson: true,
          contentType: req.headers['content-type']
        });
      }
    } catch (error) {
      const normalized = normalizeError(error);
      if (logger && typeof logger.warn === 'function') {
        logger.warn('请求体解析失败', { requestId, code: normalized.code });
      }
      return sendFailure(res, requestId, normalized);
    }

    const ctx = {
      req,
      res,
      url,
      params: matched.params,
      query,
      body,
      rawBody,
      requestId,
      userId: null,
      user: null,
      role: 'user',
      email: null,
      repos,
      engines,
      config,
      clock,
      logger,
      safety,
      moderation,
      providers,
      env,
      fetch: fetchImpl,
      auth,
      authConfigured: auth.configured,
      devAuthEnabled: auth.devAuthEnabled
    };

    /* 公开接口也要限流：自动确认按来源 IP，开关关闭时不消耗桶。 */
    if (route.rateLimit === 'auth_confirm' && env.AUTH_AUTO_CONFIRM === '1') {
      const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
      const gate = limiter.hit('auth_confirm', ip, rateRules.AUTH_CONFIRM);
      if (!gate.allowed) {
        return sendFailure(res, requestId, {
          code: 'RATE_LIMITED',
          status: 429,
          message: '请求过于频繁',
          details: null
        }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) });
      }
    }

    if (route.rateLimit === 'incident_report') {
      const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
      let gate = limiter.hit('incident_report', ip, rateRules.INCIDENT_REPORT);
      let scope = 'ip';
      if (gate.allowed) {
        gate = hitIncidentReportGlobal(rateRules.INCIDENT_REPORT_GLOBAL);
        scope = 'global';
      }
      if (!gate.allowed) {
        const logGate = incidentReportRateLimitLogger.hit(
          'incident_report_rate_limit_log', scope, { limit: 1, windowMs: 60_000 }
        );
        if (logGate.allowed && logger && typeof logger.warn === 'function') {
          logger.warn('incident.report.rate_limited', { scope });
        }
        return sendFailure(res, requestId, {
          code: 'RATE_LIMITED',
          status: 429,
          message: '反馈提交过于频繁',
          details: null
        }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) });
      }
    }

    if (!route.public) {
      const verified = await auth.verify({ headers: req.headers, remoteAddress: req.socket && req.socket.remoteAddress, requestId });
      if (!verified.ok) {
        const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
        const gate = limiter.hit('auth_failure', ip, rateRules.AUTH_FAILURE_IP);
        if (!gate.allowed) {
          return sendFailure(res, requestId, {
            code: 'RATE_LIMITED',
            status: 429,
            message: '认证失败次数过多',
            details: null
          }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) });
        }
        return sendFailure(res, requestId, {
          code: verified.code,
          status: verified.code === 'AUTH_REQUIRED' ? 401 : 401,
          message: verified.message,
          details: null
        });
      }
      let loaded;
      try {
        loaded = await loadUser(verified.user);
      } catch (error) {
        return sendFailure(res, requestId, normalizeError(error));
      }
      ctx.user = loaded.user;
      ctx.userId = verified.user.userId;
      ctx.role = loaded.role;
      ctx.email = verified.user.email;

      try {
        await assertAccountUsable(ctx, route);
      } catch (error) {
        return sendFailure(res, requestId, normalizeError(error));
      }

      if (route.roles && !route.roles.includes(ctx.role)) {
        return sendFailure(res, requestId, {
          code: 'FORBIDDEN',
          status: 403,
          message: '需要 ' + route.roles.join('/') + ' 角色',
          details: null
        });
      }

      if (route.write) {
        const writeGate = limiter.hit('user_write', ctx.userId, rateRules.USER_WRITE);
        if (!writeGate.allowed) {
          return sendFailure(res, requestId, {
            code: 'RATE_LIMITED',
            status: 429,
            message: '写操作过于频繁',
            details: null
          }, { 'Retry-After': String(Math.ceil(writeGate.retryAfterMs / 1000)) });
        }
      }
      if (route.rateLimit === 'onboarding_message') {
        const gate = limiter.hit('onboarding_message', ctx.userId, rateRules.ONBOARDING_MESSAGE);
        if (!gate.allowed) {
          return sendFailure(res, requestId, {
            code: 'RATE_LIMITED',
            status: 429,
            message: '消息发送过于频繁',
            details: null
          }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) });
        }
      }
      if (route.rateLimit === 'matching_run') {
        const gate = limiter.hit('matching_run', ctx.userId, rateRules.MATCHING_RUN);
        if (!gate.allowed) {
          return sendFailure(res, requestId, {
            code: 'RATE_LIMITED',
            status: 429,
            message: '匹配运行过于频繁',
            details: null
          }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) });
        }
      }
    }

    // 幂等重放（仅认证后的写接口）
    let idempotencyEntry = null;
    if (route.idempotent && !route.public) {
      const headerKey = req.headers['idempotency-key'];
      if (headerKey !== undefined) {
        try {
          const key = assertIdempotencyKey(headerKey);
          idempotencyEntry = {
            key,
            requestHash: requestFingerprint({ method: req.method, path: pathname, rawBody })
          };
          const cached = await idempotency.get({ scope: 'api', key, userId: ctx.userId });
          if (cached) {
            if (cached.requestHash && cached.requestHash !== idempotencyEntry.requestHash) {
              return sendFailure(res, requestId, {
                code: 'IDEMPOTENCY_CONFLICT',
                status: 409,
                message: '幂等键被用于不同请求',
                details: null
              });
            }
            const data = cached.response && typeof cached.response === 'object'
              ? Object.assign({}, cached.response, { replayed: true })
              : cached.response;
            return sendSuccess(res, requestId, data, 200);
          }
        } catch (error) {
          return sendFailure(res, requestId, normalizeError(error));
        }
      }
    }

    let data;
    try {
      data = await route.handler(ctx);
    } catch (error) {
      const normalized = normalizeError(error);
      if (normalized.status >= 500 && logger && typeof logger.error === 'function') {
        logger.error('API 处理失败', {
          requestId,
          path: pathname,
          method: req.method,
          code: normalized.code,
          error: error && error.name
        });
      }
      return sendFailure(res, requestId, normalized);
    }

    if (idempotencyEntry) {
      try {
        await idempotency.put({
          scope: 'api',
          key: idempotencyEntry.key,
          userId: ctx.userId,
          method: req.method,
          path: pathname,
          requestHash: idempotencyEntry.requestHash,
          response: data,
          status: 200
        });
      } catch (error) {
        logger.warn('幂等写入失败', { requestId, code: error && error.code });
      }
    }

    return sendSuccess(res, requestId, data, 200);
  }

  return {
    handler,
    routes: ROUTES,
    config,
    safety,
    limiter,
    auth,
    moderation
  };
}

module.exports = { createApp, matchRoute, ROUTES };
