'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { loadConfig } = require('./config.cjs');
const { loadContract } = require('./contract.cjs');
const { createStore, NotAvailableError, RpcError } = require('./store.cjs');
const {
  createAuthClient,
  createSessionStore,
  createLoginLimiter,
  parseCookies,
  serializeCookie,
  AuthError,
} = require('./auth.cjs');
const { ROLES, PERMISSIONS, normalizeRoles, highestRole, canAccessApp, hasPermission } = require('./rbac.cjs');
const { checkTransition, allowedNext, STATES, PRIORITIES } = require('./tickets.cjs');
const incidents = require('./incidents.cjs');
const { maskAuthUser, maskProfile } = require('./masking.cjs');
const { createLlmBridge, deriveOverrides, legacySanitize, PURPOSES } = require('./llm-bridge.cjs');

const COOKIE_NAME = 'admin_sid';
const MAX_BODY_BYTES = 64 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_MAX = 500;
// 举报状态与 mvp_report 的 check 约束一致；客服只读，不提供处置动作。
const REPORT_STATUSES = ['open', 'reviewing', 'actioned', 'dismissed'];
// 客服建议的动作枚举，与 p3_support_report_suggest 的 check 逐字一致。
// 注意：这是「建议」不是「处置」，不会改 mvp_report.status。
const SUGGESTED_ACTIONS = ['warn', 'suspend', 'ban', 'dismiss'];
const REVIEW_STATUSES = ['pending', 'reviewed', 'dismissed', 'escalated'];
// 约会反馈的安全标记（mvp_feedback.safety 的 check 一致）；反馈建议不接受 dismiss。
const FEEDBACK_SAFETIES = ['safe', 'unsafe'];
const FEEDBACK_SUGGESTED_ACTIONS = ['warn', 'suspend', 'ban'];

// 所有响应都带这些头。noindex 是防收录，不是安全边界。
const BASE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};

// RpcError.kind -> 对外响应。不透传数据库的 message / hint / details。
const RPC_STATUS = {
  forbidden: [403, 'forbidden', '当前角色无权执行该操作'],
  bad_request: [400, 'bad_request', '请求参数不合法或状态转换非法'],
  not_found: [404, 'not_found', '目标对象不存在'],
  token_expired: [401, 'unauthenticated', '会话已过期，请重新登录'],
  internal: [500, 'internal_error', '服务器内部错误'],
};

// llm 层的配置校验信息对操作者有价值（该改哪个环境变量、填了哪个模型 id），但原始错误
// 会带内部路径。发到浏览器前必须脱敏。
//
// 主脱敏层是 llm 层自己的 `backend/llm/public-error.cjs#toPublicError`。
// ⚠️ 它自 2026-12-04 起是**白名单式**：`message` 由 llm 层按 kind 生成固定模板 +
// 白名单 token（环境变量名 / model id / provider / 用途 / endpoint / 纯整数），
// 路径、文件名、URL、栈一律不出现。所以**这里不再对它的输出跑正则** —— 二次处理只会误伤。
//
// `legacySanitize()` 只在 llm 层没提供 toPublicError（模块缺失或被替换成替身）时兜底，
// 那时输入是原始 error.message，抹除式正则才有意义。
function toPublicConfigError(llm, check) {
  const raw = check && typeof check.message === 'string' ? check.message : '配置不合法';
  const kind = check && typeof check.kind === 'string' ? check.kind : undefined;
  if (llm && typeof llm.toPublicError === 'function') {
    const shaped = llm.toPublicError({ message: raw, kind });
    return {
      kind: typeof shaped.kind === 'string' ? shaped.kind : 'internal',
      message: typeof shaped.message === 'string' ? shaped.message.slice(0, 600) : '配置不合法',
      retryable: Boolean(shaped.retryable),
    };
  }
  return {
    kind: kind || 'config',
    message: legacySanitize(raw),
    retryable: false,
  };
}

function loadPages() {
  const dir = path.join(__dirname, 'pages');
  return {
    ops: fs.readFileSync(path.join(dir, 'ops.html'), 'utf8'),
    support: fs.readFileSync(path.join(dir, 'support.html'), 'utf8'),
    css: fs.readFileSync(path.join(dir, 'admin.css'), 'utf8'),
    js: fs.readFileSync(path.join(dir, 'admin.js'), 'utf8'),
  };
}

function createAdminServer(options = {}) {
  const env = options.env || process.env;
  const config = options.config || loadConfig(env);
  const contract = options.contract || loadContract(env);
  const store = options.store || createStore({
    supabaseUrl: config.supabaseUrl,
    secretKey: config.secretKey,
    anonKey: config.anonKey,
    contract,
    fetchImpl: options.fetchImpl,
  });
  const authClient = options.authClient || createAuthClient({
    supabaseUrl: config.supabaseUrl,
    anonKey: config.anonKey,
    fetchImpl: options.fetchImpl,
  });
  const sessions = options.sessions || createSessionStore({ ttlMs: config.sessionTtlMs });
  const limiter = options.limiter || createLoginLimiter();
  const pages = options.pages || loadPages();
  const log = options.log || (() => {});
  const now = options.now || (() => Date.now());
  const providerSettings = options.providerSettings || require('../llm/provider-settings.cjs').createProviderSettings(env);
  const llm = options.llm || createLlmBridge({ env, log, fetchImpl: options.fetchImpl });
  function credentialWritable(req) {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const host = String(req.headers.host || '').split(':')[0];
    return Boolean(req.socket.encrypted || (local && (['127.0.0.1', 'localhost'].includes(host) || (config.cookieSecure && req.headers['x-forwarded-proto'] === 'https'))));
  }

  const apps = {
    ops: { name: 'ops', base: `/${config.opsPath}` },
    support: { name: 'support', base: `/${config.supportPath}` },
  };

  // ---- 响应工具 ----

  // 最后一道闸：任何要发给浏览器的内容里出现 service_role 就直接熔断。
  function assertNoSecret(text) {
    if (typeof text === 'string' && config.secretKey && text.includes(config.secretKey)) {
      throw new Error('refusing to emit a response containing the service role key');
    }
  }

  function send(res, status, body, headers = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    assertNoSecret(payload);
    for (const value of Object.values(headers)) assertNoSecret(String(value));
    res.writeHead(status, {
      ...BASE_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...headers,
    });
    res.end(payload);
  }

  const json = (res, status, obj, headers) => send(res, status, obj, headers);

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          const parsed = JSON.parse(text);
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch {
          reject(Object.assign(new Error('bad json'), { statusCode: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  // ---- 服务端事件留痕 ----
  //
  // 业务变更的审计由数据库 RPC 在同一事务里写（append-only，service_role 也写不进去）。
  // 「没走到业务 RPC」的事件（拒绝 / 登录失败 / 退出等）走 p3_audit_event：
  //   1) 该 RPC 只允许 service_role 调用，且只能写服务端事件动作；
  //   2) 未配置（ADMIN_AUDIT_EVENT_RPC 设为空）或它不存在时，退回服务端 stderr。
  // 无论哪种都**不会**让请求失败——留痕失败不能变成放行，也不能变成 500 掩盖真实的 403。
  async function recordEvent(session, action, targetType, targetId, detail, phase = 'result') {
    const event = {
      p_actor_id: session ? session.userId : null,
      p_actor_role: session ? highestRole(session.roles) : null,
      p_action: action,
      p_target_type: targetType,
      p_target_id: targetId,
      p_detail: detail || {},
      p_phase: phase,
    };
    try {
      const stored = await store.audit.recordEvent(event);
      if (stored) return true;
    } catch {
      // 落到 stderr。
    }
    log('[admin-event]', JSON.stringify(event));
    return false;
  }

  // platform_id 补全：任何异常/未接入/store 不支持都返回空映射，绝不拖垮用户列表/详情/工单主流程。
  // platform_id 非敏感、可公开；缺失时前端显示"—"。
  async function safePlatformIds(userIds) {
    const ids = (Array.isArray(userIds) ? userIds : []).filter(Boolean);
    if (!ids.length) return {};
    if (!store.users || typeof store.users.platformIds !== 'function') return {};
    try {
      const map = await store.users.platformIds(ids);
      return map && typeof map === 'object' ? map : {};
    } catch {
      return {};
    }
  }

  // ---- 会话与授权 ----

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    return sessions.get(cookies[COOKIE_NAME]);
  }

  // 角色每 30 秒重新查一次库，撤销角色能很快生效。
  async function refreshRoles(session) {
    if (!sessions.rolesStale(session)) return session;
    let roles;
    try {
      roles = normalizeRoles(await store.roles.listForUser(session.userId));
    } catch {
      // 查不到角色 = 拒绝（fail closed），不能沿用旧权限。
      sessions.destroy(session.token);
      return null;
    }
    sessions.markRolesRefreshed(session, roles);
    return session;
  }

  function csrfOk(req, session) {
    const provided = req.headers['x-csrf-token'];
    if (typeof provided !== 'string' || !provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(session.csrf);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function originOk(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function requireReason(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > REASON_MAX) return null;
    return text;
  }

  // ---- 路由 ----

  const routes = [];
  function route(method, pattern, permission, handler) {
    routes.push({ method, pattern, permission, handler });
  }

  function matchRoute(method, pathname) {
    for (const item of routes) {
      if (item.method !== method) continue;
      const keys = [];
      const regex = new RegExp(
        `^${item.pattern.replace(/:[A-Za-z0-9_]+/g, match => {
          keys.push(match.slice(1));
          return '([^/]+)';
        })}$`
      );
      const found = regex.exec(pathname);
      if (!found) continue;
      const params = {};
      keys.forEach((key, index) => { params[key] = decodeURIComponent(found[index + 1]); });
      return { item, params };
    }
    return null;
  }

  // ---- 处理器 ----

  async function handleLogin(ctx) {
    const { req, res, app, body, ip } = ctx;
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password) return json(res, 400, { error: 'bad_request', message: '需要邮箱和密码' });

    const limitKey = `${ip}|${email.toLowerCase()}`;
    if (limiter.isBlocked(limitKey)) {
      return json(res, 429, { error: 'too_many_attempts', message: '尝试次数过多，请稍后再试' });
    }
    if (!authClient.available) {
      return json(res, 503, { error: 'not_connected', component: 'auth', message: '未配置 SUPABASE_ANON_KEY，无法登录' });
    }

    let identity;
    try {
      identity = await authClient.loginWithPassword(email, password);
    } catch (error) {
      limiter.recordFailure(limitKey);
      await recordEvent(null, 'login_failed', 'app', app.name, {
        reason: error instanceof AuthError ? error.code : 'error',
        ip,
      });
      // 认证服务不可达与"密码错"要分开：前者是运维故障，混成 401 会误导排查。
      // 两者都不泄露账号是否存在。
      if (error instanceof AuthError && error.code === 'auth_unreachable') {
        return json(res, 503, {
          error: 'not_connected',
          component: 'auth',
          message: '认证服务不可达，登录被拒绝（fail closed）',
        });
      }
      return json(res, 401, { error: 'invalid_credentials', message: '邮箱或密码错误' });
    }

    let roles;
    try {
      roles = normalizeRoles(await store.roles.listForUser(identity.user.id));
    } catch (error) {
      if (error instanceof NotAvailableError) {
        return json(res, 503, {
          error: 'not_connected',
          component: 'roles',
          message: '角色表未接入，无法确认权限，登录被拒绝',
        });
      }
      throw error;
    }

    if (!canAccessApp(app.name, roles)) {
      await recordEvent(null, 'login_denied', 'app', app.name, {
        user_id: identity.user.id,
        roles,
        ip,
      });
      return json(res, 403, { error: 'forbidden', message: '该账号无权访问此后台' });
    }

    limiter.reset(limitKey);
    const session = sessions.create({
      userId: identity.user.id,
      email: identity.user.email,
      accessToken: identity.accessToken,
      roles,
    });
    await recordEvent(session, 'login_success', 'app', app.name, { ip });

    const secure = config.cookieSecure || req.headers['x-forwarded-proto'] === 'https';
    const cookie = serializeCookie(COOKIE_NAME, session.token, {
      path: app.base,
      maxAgeSec: Math.floor(config.sessionTtlMs / 1000),
      secure,
    });
    return json(res, 200, { ok: true, csrf_token: session.csrf, role: highestRole(roles) }, { 'Set-Cookie': cookie });
  }

  async function handleLogout(ctx) {
    const { req, res, app } = ctx;
    const cookies = parseCookies(req.headers.cookie);
    const session = sessions.get(cookies[COOKIE_NAME]);
    if (session) {
      sessions.destroy(session.token);
      await recordEvent(session, 'logout', 'app', app.name, {});
    }
    const cookie = serializeCookie(COOKIE_NAME, '', { path: app.base, maxAgeSec: 0 });
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }

  async function handleSession(ctx) {
    const { res, app, session } = ctx;
    const permissions = Object.keys(PERMISSIONS).filter(permission => hasPermission(permission, session.roles));
    return json(res, 200, {
      app: app.name,
      user_id: session.userId,
      role: highestRole(session.roles),
      roles: session.roles,
      permissions,
      csrf_token: session.csrf,
      ops_user_browsing: config.opsUserBrowsing,
      model_config_writable: config.modelConfigWritable,
      ticket_states: STATES,
      ticket_priorities: PRIORITIES,
      report_statuses: REPORT_STATUSES,
      suggested_actions: SUGGESTED_ACTIONS,
      feedback_safeties: FEEDBACK_SAFETIES,
      feedback_suggested_actions: FEEDBACK_SUGGESTED_ACTIONS,
      review_statuses: REVIEW_STATUSES,
      purposes: PURPOSES,
      known_roles: ROLES,
    });
  }

  // ---- 模型配置（真实可写：p3_get_model_config / p3_set_model_config） ----
  //
  // 接线方式（llm-layer 提供的 override 入口）：
  //   llm_model_config 里启用中的行 → deriveOverrides() → { provider, routes }
  //   → loadConfig(env, overrides) → toPublicView() → 进程实际生效配置。
  // 写入前先用同一套 override 试跑校验，不通过就拒绝落库。

  // provider 注册表（llm_provider_registry，中转站）：有 RPC 才读，读不到就退回「无注册表」。
  // 读失败不能让整个页面 500 —— 页面要能如实显示「注册表未接入」。
  async function refreshLlmRegistry(session) {
    if (!llm || typeof llm.setRegistry !== 'function') return false;
    const name = contract.rpc.providerRegistry;
    if (!name || !store.providers || typeof store.providers.list !== 'function') {
      llm.setRegistry([]);
      return false;
    }
    try {
      const rows = await store.providers.list(session ? session.accessToken : null);
      llm.setRegistry(Array.isArray(rows) ? rows : []);
      return true;
    } catch (error) {
      if (!(error instanceof NotAvailableError)) {
        log('[admin] provider 注册表读取失败：', error && error.kind, error && error.code);
      }
      llm.setRegistry([]);
      return false;
    }
  }

  async function handleModelConfigGet(ctx) {
    const { res, session } = ctx;
    // 先刷新 provider 注册表（无密钥，只有 name / base_url / proxy / is_active），
    // 否则 llm 层认不出动态 provider，页面会把它们当成「未接入」。
    await refreshLlmRegistry(session);
    const rows = await store.modelConfig.get(session.accessToken);
    const configs = Array.isArray(rows) ? rows : [];
    const derived = deriveOverrides(configs);
    const snapshot = llm.snapshot(derived.overrides);
    return json(res, 200, {
      configs,
      writable: config.modelConfigWritable,
      llm_modules: llm.modules,
      provider_registry_size: typeof llm.registrySize === 'function' ? llm.registrySize() : 0,
      overrides: {
        applied: Boolean(derived.overrides) && snapshot.available === true,
        value: derived.overrides,
        reason: derived.reason,
      },
      process_snapshot: snapshot,
      note: 'configs 来自 llm_model_config 表（p3_get_model_config）；process_snapshot 是后台按当前配置通过 '
        + 'backend/llm/config.cjs#toPublicView 计算的配置校验预览（非产品进程回执）（已脱敏，不含密钥与 baseUrl）。'
        + 'overrides.applied=false 时表示数据库配置没能映射成 llm 层的 override，原因见 overrides.reason。'
        + 'budget_cny 仅记录，本轮不封顶。',
    });
  }

  async function handleModelConfigPost(ctx) {
    const { res, session, body } = ctx;
    const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
    const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    const reason = requireReason(body.reason);
    if (!PURPOSES.includes(purpose)) return json(res, 400, { error: 'bad_request', message: '未知用途档位' });
    if (!provider || provider.length > 60) return json(res, 400, { error: 'bad_request', message: 'provider 不合法' });
    if (!model || model.length > 120) return json(res, 400, { error: 'bad_request', message: 'model 不合法' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写变更原因（1-500 字）' });
    if (!config.modelConfigWritable) {
      return json(res, 403, {
        error: 'model_config_readonly',
        message: '模型配置写回未开启（ADMIN_MODEL_CONFIG_WRITABLE != 1）',
      });
    }

    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    const isActive = body.is_active === undefined ? true : Boolean(body.is_active);
    let budgetCny = null;
    if (body.budget_cny !== undefined && body.budget_cny !== null && body.budget_cny !== '') {
      const value = Number(body.budget_cny);
      if (!Number.isFinite(value) || value < 0) {
        return json(res, 400, { error: 'bad_request', message: 'budget_cny 必须是非负数' });
      }
      budgetCny = value;
    }

    // 先在内存里把这次变更套到现有配置上，用 llm 层的同一套校验试跑。
    // 不通过就拒绝落库——避免数据库被写成 llm 层加载不了的状态。
    await refreshLlmRegistry(session);
    const existing = await store.modelConfig.get(session.accessToken);
    const merged = (Array.isArray(existing) ? existing : []).map(row => ({ ...row }));
    const target = merged.find(row => row.purpose === purpose && row.provider === provider && row.model === model);
    if (target) {
      target.params = params;
      target.is_active = isActive;
      target.budget_cny = budgetCny;
    } else {
      merged.push({ purpose, provider, model, params, is_active: isActive, budget_cny: budgetCny });
    }
    const derived = deriveOverrides(merged);
    if (derived.overrides) {
      const check = llm.validate(derived.overrides);
      if (!check.ok) {
        const publicError = toPublicConfigError(llm, check);
        return json(res, 400, {
          error: 'invalid_model_config',
          kind: publicError.kind,
          message: publicError.message,
          retryable: publicError.retryable,
        });
      }
    } else if (isActive) {
      // 启用了一行却映射不出 override：允许落库（可能是补齐某个用途的一半），
      // 但必须明确告诉操作者它当前不会生效。
      // 不拒绝，因为"逐行补齐"是合法操作路径。
    }

    // 审计由 p3_set_model_config 在同一事务里写（action = model_config_change）。
    const result = await store.modelConfig.set(session.accessToken, {
      purpose, provider, model, params, isActive, budgetCny, reason,
    });
    return json(res, 200, {
      ok: true,
      result,
      overrides_applied: Boolean(derived.overrides),
      overrides_reason: derived.reason,
      note: '已写入 llm_model_config 并由数据库写入 model_config_change 审计。'
        + (derived.overrides
          ? '当前配置可映射为 llm 层 override 并通过校验。'
          : `当前配置未能映射为 llm 层 override（${derived.reason || '未知原因'}），llm 层的实际路由不会改变。`)
        + ' budget_cny 仅记录，本轮不封顶。',
    });
  }

  // ---- 提供商注册表（llm_provider_registry，中转站） ----
  //
  // 与 relay 管理器同构：CRUD 一个中转站 = 登记一个 provider 的 name / base_url / proxy /
  // is_active。api_key 红线：绝不入库、绝不回显，只走服务端环境变量 LLM_API_KEY_<NAME>。
  // base_url 可留空回退 LLM_BASE_URL_<NAME>；proxy 只存在注册表（无 env 约定）。

  async function handleProvidersGet(ctx) {
    const { req, res, session } = ctx;
    await refreshLlmRegistry(session);
    const rows = await store.providers.list(session.accessToken);
    return json(res, 200, {
      providers: (Array.isArray(rows) ? rows : []).map(row => {
        const view = providerSettings.publicView(row.name);
        return { ...row, ...view, models: view.models.length ? view.models : (row.models || []) };
      }),
      writable: true,
      model_config_writable: config.modelConfigWritable,
      credential_writable: credentialWritable(req),
      note: 'providers 来自 llm_provider_registry（p3_get_provider_registry）。'
        + '密钥加密保存在服务器受限文件，仅返回配置状态，也支持环境变量；'
        + 'base_url 可留空回退 LLM_BASE_URL_<NAME>；proxy 只存注册表。'
        + '停用（is_active=false）后不参与路由，但不会被物理删除。',
    });
  }

  async function handleProvidersPost(ctx) {
    const { req, res, session, body } = ctx;
    const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : '';
    const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : '';
    const proxy = typeof body.proxy === 'string' ? body.proxy.trim() : '';
    const reason = requireReason(body.reason);
    if (!/^[a-z][a-z0-9_]{0,59}$/.test(name)) {
      return json(res, 400, { error: 'bad_request', message: 'name 只允许小写字母/数字/下划线，1-60 位' });
    }
    if (baseUrl && baseUrl.length > 300) return json(res, 400, { error: 'bad_request', message: 'base_url 过长（≤300）' });
    if (proxy && proxy.length > 300) return json(res, 400, { error: 'bad_request', message: 'proxy 过长（≤300）' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写变更原因（1-500 字）' });
    // 注册中转站只写 llm_provider_registry 与本机凭据文件，不改用途路由，
    // 因此不受 ADMIN_MODEL_CONFIG_WRITABLE 约束；改路由仍走 /api/model-config 那道门。
    const registered = await store.providers.list(session.accessToken);
    const alreadyRegistered = (Array.isArray(registered) ? registered : []).some(row => row && row.name === name);
    const managed = providerSettings.publicView(name).managed === true;
    const builtIn = require('../llm/config.cjs').PROVIDERS[name];
    if ((builtIn && builtIn.settingsManaged !== true && !managed) || (!builtIn && alreadyRegistered && !managed)) return json(res, 409, { error: 'existing_provider_protected', message: '该供应商在接入新供应商功能之前已存在，按只读保护处理；不会修改其密钥、地址、模型或原有路由' });
    const apiKey = body.api_key;
    if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 8192 || Array.from(apiKey).some(c => c.charCodeAt(0) < 32))) return json(res, 400, { error: 'bad_request', message: '密钥格式不合法' });
    if (apiKey && !credentialWritable(req)) return json(res, 403, { error: 'https_required', message: '请使用 HTTPS 或本机回环地址更新密钥，禁止在公网 HTTP 上传输密钥' });
    if (baseUrl) {
      try {
        const target = new URL(baseUrl);
        if ((target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))) || target.username || target.password || target.search || target.hash) throw new Error();
      } catch { return json(res, 400, { error: 'bad_request', message: '服务地址须为 HTTPS（本机可用 HTTP），且不能含密钥、查询参数或片段' }); }
    }
    if (body.models !== undefined && (!Array.isArray(body.models) || body.models.length > 300 || body.models.some(m => !m || typeof m.id !== 'string' || !m.id.trim() || m.id.length > 120 || (m.kind && !['chat', 'embedding', 'unknown'].includes(m.kind)) || ['input_cny_per_million', 'output_cny_per_million'].some(k => m[k] !== undefined && m[k] !== null && m[k] !== '' && (typeof m[k] === 'boolean' || !Number.isFinite(Number(m[k])) || Number(m[k]) < 0 || Number(m[k]) > 1000000))))) return json(res, 400, { error: 'bad_request', message: '模型列表或单价不合法' });
    if (body.models && (new Set(body.models.map(m => m.id.trim())).size !== body.models.length || body.models.some(m => /[\x00-\x1f]/.test(m.id)))) return json(res, 400, { error: 'bad_request', message: '模型标识不能重复或含控制字符' });
    const isActive = body.is_active === undefined ? true : Boolean(body.is_active);
    const result = await store.providers.set(session.accessToken, {
      name,
      baseUrl: baseUrl || null,
      proxy: proxy || null,
      isActive,
      reason,
    });
    try {
      providerSettings.save(name, { apiKey: apiKey || undefined, models: body.models, managed: true });
    } catch (error) {
      return json(res, 400, { error: 'bad_request', message: '密钥或候选模型保存失败，原配置未被替换' });
    }
    let discovery = null;
    if (body.discover === true) {
      try {
        await refreshLlmRegistry(session);
        const probe = await llm.probe(name, { kind: 'models' });
        if (probe.ok) {
          const priceById = new Map((providerSettings.publicView(name).models || []).map(row => [row.id, row]));
          const candidates = (Array.isArray(probe.catalog) ? probe.catalog : []).slice(0, 300).map(row => {
            const previous = priceById.get(row.id);
            return {
              id: row.id,
              kind: row.kind,
              input_cny_per_million: previous ? previous.input_cny_per_million : null,
              output_cny_per_million: previous ? previous.output_cny_per_million : null
            };
          });
          providerSettings.save(name, { models: candidates, managed: true });
          discovery = {
            ok: true,
            count: probe.count,
            models: candidates.map(row => row.id),
            kinds: Object.fromEntries(candidates.map(row => [row.id, row.kind])),
            blacklist: probe.blacklist || [],
            note: probe.note || '仅候选，不改变原有模型和用途路由'
          };
        } else {
          discovery = { ok: false, kind: probe.kind || 'error', status: probe.status || null, message: probe.message || '未能拉取模型列表' };
        }
      } catch (error) {
        discovery = { ok: false, kind: 'internal', message: '拉取模型失败，供应商已保存但候选列表未写入' };
      }
    }
    return json(res, 200, {
      ok: true,
      result,
      discovery,
      note: '供应商已保存；密钥不回显。请到模型配置为用途选择模型，不会自动切换任何现有模型或用途路由。',
    });
  }

  // 测试/探测：列出模型 + 发一条最小消息。出站调用，结果脱敏（apiKey 绝不回显）。
  // 返回 200 + ok 标志，前端统一按 ok 分支渲染，避免把「上游鉴权失败」误当成本服务 500。
  async function handleProviderModels(ctx) {
    const { res, session, params } = ctx;
    await refreshLlmRegistry(session);
    const result = await llm.probe(params.name, { kind: 'models' });
    return json(res, 200, result);
  }

  async function handleProviderTest(ctx) {
    const { res, session, params, body } = ctx;
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model || model.length > 120) return json(res, 400, { error: 'bad_request', message: 'model 不合法' });
    await refreshLlmRegistry(session);
    const result = await llm.probe(params.name, { kind: 'chat', model });
    return json(res, 200, result);
  }

  // ---- 用量与成本 ----

  function usageWindow(url) {
    const days = Number(url.searchParams.get('days') || 30);
    if (!Number.isFinite(days) || days <= 0 || days > 365) {
      throw Object.assign(new Error('bad days'), { statusCode: 400 });
    }
    const to = new Date(now());
    const from = new Date(to.getTime() - days * 86400 * 1000);
    return { days, from: from.toISOString(), to: to.toISOString() };
  }

  async function handleUsageGet(ctx) {
    const { res, session, url } = ctx;
    const window = usageWindow(url);
    const rows = await store.usage.summary(session.accessToken, window);
    const list = Array.isArray(rows) ? rows : [];
    const totals = list.reduce((acc, row) => {
      acc.calls += Number(row.calls || 0);
      acc.succeeded += Number(row.succeeded || 0);
      acc.failed += Number(row.failed || 0);
      acc.prompt_tokens += Number(row.prompt_tokens || 0);
      acc.completion_tokens += Number(row.completion_tokens || 0);
      acc.total_tokens += Number(row.total_tokens || 0);
      // cost_cny 可能为 null（未计价 / 失败调用）。数据库侧已把全 null 归一成 0，
      // 并单独给 unpriced_calls；这里不把 null 当 0 冒充免费，而是把未计价条数单独展示。
      acc.cost_cny += Number(row.cost_cny || 0);
      acc.unpriced_calls += Number(row.unpriced_calls || 0);
      return acc;
    }, {
      calls: 0, succeeded: 0, failed: 0,
      prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
      cost_cny: 0, unpriced_calls: 0,
    });

    return json(res, 200, {
      window_days: window.days,
      from: window.from,
      to: window.to,
      totals,
      // 预算暂时不封顶，这里只做展示。
      budget: { capped: false, note: '预算未封顶，仅统计已花费金额' },
      // cost_cny 为 null 的调用（失败拿不到 usage / 模型未登记价格）不计入花费，
      // 单独计数，避免显示成"免费"。
      unpriced_note: 'unpriced_calls 是 cost_cny 为 null 的调用数（失败调用或未登记价格的模型），不计入 cost_cny',
      // 列宽：llm_usage.cost_cny 是 numeric(18,10)（llm 层按 8 位小数计价）。
      // 早期版本是 numeric(12,6)，会把 1 token 的便宜调用四舍五入成 0.000000 ——
      // 它仍不是 null，所以 unpriced_calls 抓不到，账面会"静默变免费"。列宽已修，
      // 但 p3_llm_usage_summary 不返回"priced 且 cost_cny=0"的行数，
      // 所以这里只能如实说明：cost_cny=0 可能是真免费模型，也可能是历史数据被旧列宽抹过。
      cost_precision_note: 'cost_cny 列宽为 numeric(18,10)，可容纳 8 位小数；'
        + 'cost_cny = 0 且 priced = true 的行可能是登记价格为 0 的真免费模型，'
        + '也可能是旧列宽 numeric(12,6) 时期被四舍五入抹成 0 的历史行 —— 汇总接口无法区分，'
        + '不要把 0 直接当成"免费调用"。',
      // error_kind 的取值表有 9 个，但只有 6 个会真正落到 llm_usage 行里：
      // config / unknown_model / budget_exceeded 在写行之前就被 llm 层拦下（不产生 usage 行）。
      // 所以看板/指标不要为这三种建"失败数"，它们恒为 0，会给人"没有配置错误"的错觉。
      error_kinds_note: {
        recorded: ['timeout', 'rate_limited', 'client_error', 'server_error', 'network', 'invalid_response'],
        never_recorded: ['config', 'unknown_model', 'budget_exceeded'],
        note: 'never_recorded 这三种在写 llm_usage 行之前就被 llm 层拦下，'
          + '数据库里不会有对应行；给它们建指标会恒为 0，不能据此认为"没有发生"。'
          + 'p3_llm_usage_summary 不按 error_kind 分组，失败原因分布只能从 CSV 导出的 error_kind 列看。',
      },
      by_purpose_model: list,
      generated_at: new Date(now()).toISOString(),
    });
  }

  // CSV 导出只对 ops/super_admin 开放；support 没有 usage.export 权限。
  // 数据库侧 p3_export_llm_usage 会在同一事务里写 data_export 审计。
  function csvCell(value) {
    const text = value === null || value === undefined ? '' : String(value);
    // 防 CSV 公式注入。
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  }

  async function handleUsageExport(ctx) {
    const { res, session, url } = ctx;
    const window = usageWindow(url);
    const rows = await store.usage.exportRows(session.accessToken, {
      from: window.from,
      to: window.to,
      limit: config.exportRowLimit,
    });
    const list = Array.isArray(rows) ? rows : [];
    // 表头必须与 p3_export_llm_usage 的返回字段一致（db-auth + llm 层已对齐）。
    const header = [
      'created_at', 'request_id', 'user_id', 'purpose', 'provider', 'model', 'endpoint',
      'prompt_tokens', 'completion_tokens', 'total_tokens', 'cost_cny', 'priced',
      'status', 'error_kind', 'latency_ms', 'attempts',
    ];
    const lines = [header.join(',')];
    for (const row of list) lines.push(header.map(key => csvCell(row[key])).join(','));
    lines.push(`# window_days=${window.days} rows=${list.length} limit=${config.exportRowLimit}`);
    return send(res, 200, lines.join('\n'), {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="llm-usage.csv"',
    });
  }

  // ---- 角色（仅 super_admin 可写） ----

  async function handleRolesList(ctx) {
    const { res, session } = ctx;
    const rows = await store.roles.list(session.accessToken);
    return json(res, 200, { roles: Array.isArray(rows) ? rows : [], known_roles: ROLES });
  }

  async function handleRoleGrant(ctx) {
    const { res, session, body } = ctx;
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    const role = typeof body.role === 'string' ? body.role.toLowerCase() : '';
    const reason = requireReason(body.reason);
    if (!UUID_PATTERN.test(userId)) return json(res, 400, { error: 'bad_request', message: 'user_id 格式不合法' });
    if (!ROLES.includes(role)) return json(res, 400, { error: 'bad_request', message: '未知角色' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写授予原因（1-500 字）' });
    // 数据库 p3_grant_role 会拒绝"改自己的角色"，这里先拦一层给出更清晰的错误。
    if (userId === session.userId) {
      return json(res, 400, { error: 'self_lockout', message: '不能修改自己的角色' });
    }
    const result = await store.roles.grant(session.accessToken, { userId, role, reason });
    return json(res, 200, { ok: true, result });
  }

  async function handleRoleRevoke(ctx) {
    const { res, session, body } = ctx;
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    const role = typeof body.role === 'string' ? body.role.toLowerCase() : '';
    const reason = requireReason(body.reason);
    if (!UUID_PATTERN.test(userId)) return json(res, 400, { error: 'bad_request', message: 'user_id 格式不合法' });
    if (!ROLES.includes(role)) return json(res, 400, { error: 'bad_request', message: '未知角色' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写撤销原因（1-500 字）' });
    if (userId === session.userId) {
      return json(res, 400, { error: 'self_lockout', message: '不能撤销自己的角色' });
    }
    const result = await store.roles.revoke(session.accessToken, { userId, role, reason });
    return json(res, 200, { ok: true, result });
  }

  // ---- 封禁 / 解封（ops + super_admin） ----

  async function handleBansList(ctx) {
    const { res, session } = ctx;
    const rows = await store.bans.list(session.accessToken);
    return json(res, 200, { bans: Array.isArray(rows) ? rows : [] });
  }

  async function handleBan(ctx) {
    const { res, session, body } = ctx;
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    const reason = requireReason(body.reason);
    if (!UUID_PATTERN.test(userId)) return json(res, 400, { error: 'bad_request', message: 'user_id 格式不合法' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写封禁原因（1-500 字）' });
    let expiresAt = null;
    if (typeof body.expires_at === 'string' && body.expires_at) {
      const parsed = new Date(body.expires_at);
      if (Number.isNaN(parsed.getTime())) {
        return json(res, 400, { error: 'bad_request', message: 'expires_at 不是合法时间' });
      }
      expiresAt = parsed.toISOString();
    }
    const result = await store.bans.ban(session.accessToken, { userId, reason, expiresAt });
    return json(res, 200, { ok: true, result });
  }

  async function handleUnban(ctx) {
    const { res, session, body } = ctx;
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    const reason = requireReason(body.reason);
    if (!UUID_PATTERN.test(userId)) return json(res, 400, { error: 'bad_request', message: 'user_id 格式不合法' });
    if (!reason) return json(res, 400, { error: 'bad_request', message: '必须填写解封原因（1-500 字）' });
    const result = await store.bans.unban(session.accessToken, { userId, reason });
    return json(res, 200, { ok: true, result });
  }

  // ---- 审计 ----
  //
  // 两个入口，权限不同：
  //   GET /api/audit       全量，仅 super_admin（p3_audit_query）
  //   GET /api/audit/self  只看自己发起的操作，ops + super_admin（p3_audit_query_self）

  function auditParams(url) {
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || 100) || 100));
    const action = url.searchParams.get('action');
    return { limit, action: action || null };
  }

  async function handleAuditList(ctx) {
    const { res, session, url } = ctx;
    const params = auditParams(url);
    const rows = await store.audit.query(session.accessToken, params);
    return json(res, 200, { scope: 'all', limit: params.limit, entries: Array.isArray(rows) ? rows : [] });
  }

  async function handleAuditSelf(ctx) {
    const { res, session, url } = ctx;
    const params = auditParams(url);
    const rows = await store.audit.querySelf(session.accessToken, params);
    return json(res, 200, {
      scope: 'self',
      actor_id: session.userId,
      limit: params.limit,
      entries: Array.isArray(rows) ? rows : [],
      note: '只包含 actor_id = 你自己 的记录（数据库函数内硬约束，无法查询他人操作）。',
    });
  }

  // ---- 运维用户浏览（默认关闭） ----
  //
  // 详情走 p3_ops_user_snapshot（数据库在同事务写 profile_view 审计）；
  // 列表没有对应 RPC，只能走 Supabase Auth Admin API，只有服务端事件审计。

  async function handleUsersList(ctx) {
    const { res, url, session } = ctx;
    if (!config.opsUserBrowsing) {
      return json(res, 503, {
        error: 'not_connected',
        component: 'ops_user_browsing',
        message: '运维用户浏览默认关闭（见 README）。开启后 ops 将能看到 email / intro / expect。',
      });
    }
    const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') || 50) || 50));
    // 搜索：平台 ID（LP-000123）或 user UUID。两者都唯一，最多一条。
    const q = (url.searchParams.get('q') || '').trim();
    if (q) {
      const isUuid = UUID_PATTERN.test(q);
      const found = isUuid
        ? { user_id: q, platform_id: null }
        : await store.users.findByPlatformId(q).catch(() => null);
      const auditedQ = await recordEvent(session, 'ops_user_list', 'user', found ? found.user_id : null, { q });
      const auditedNote = auditedQ ? 'p3_audit_event（服务端事件审计）' : '仅服务端 stderr 日志';
      if (!found) {
        return json(res, 200, {
          page: 1, per_page: perPage, total: 0, users: [], audited: auditedNote,
          note: `未找到平台 ID「${q}」对应的用户。`,
        });
      }
      const authUser = await store.users.get(found.user_id).catch(() => null);
      const masked = authUser ? maskAuthUser(authUser) : null;
      const platformMap = masked ? await safePlatformIds([found.user_id]) : {};
      const users = masked
        ? [{ ...masked, platform_id: found.platform_id || platformMap[found.user_id] || null }]
        : [];
      return json(res, 200, {
        page: 1, per_page: perPage, total: users.length, users, audited: auditedNote,
        note: users.length
          ? `${isUuid ? '按用户 UUID' : '按平台 ID'}精确搜索；邮箱与手机号已掩码。`
          : (isUuid ? `没有找到用户「${q}」。` : `未找到平台 ID「${q}」对应的用户。`),
      });
    }
    const page = Math.max(1, Number(url.searchParams.get('page') || 1) || 1);
    const audited = await recordEvent(session, 'ops_user_list', 'user', null, { page, per_page: perPage });
    const { users, total } = await store.users.list(page, perPage);
    // platform_id 来自产品表 mvp_app_user（GoTrue 不带它）；批量补全，取不到则为 null。
    const platformMap = await safePlatformIds(users.map((u) => u && u.id));
    return json(res, 200, {
      page,
      per_page: perPage,
      total,
      // 这条路拿的是 Auth Admin API 的**原始**数据（数据库没脱敏过），
      // 所以这里必须自己脱敏 —— 与 handleUserDetail 的 RPC 路径相反，别搞混。
      users: users.map((u) => {
        const masked = maskAuthUser(u);
        return masked ? { ...masked, platform_id: (masked.id && platformMap[masked.id]) || null } : masked;
      }),
      audited: audited ? 'p3_audit_event（服务端事件审计）' : '仅服务端 stderr 日志',
      note: '邮箱与手机号已掩码；不返回 user_metadata / app_metadata。',
    });
  }

  async function handleUserDetail(ctx) {
    const { res, params, session } = ctx;
    if (!UUID_PATTERN.test(params.id)) return json(res, 400, { error: 'bad_request', message: 'id 格式不合法' });
    if (!config.opsUserBrowsing) {
      return json(res, 503, {
        error: 'not_connected',
        component: 'ops_user_browsing',
        message: '运维用户浏览默认关闭（见 README）。',
      });
    }
    // p3_ops_user_snapshot：数据库在同事务写 profile_view 审计（这是它存在的理由）。
    const snapshot = await store.users.snapshot(session.accessToken, params.id);
    if (!snapshot || !snapshot.user_id) return json(res, 404, { error: 'not_found', message: '用户不存在' });
    // platform_id 单独从 mvp_app_user 补（快照 RPC 不带它）；取不到则为 null，不影响主流程。
    const platformMap = await safePlatformIds([snapshot.user_id]);
    return json(res, 200, {
      user: {
        id: snapshot.user_id,
        // 人类可读平台 ID（LP-######），便于运维/客服口头定位；非敏感、可公开。
        platform_id: platformMap[snapshot.user_id] || null,
        // ⚠️ email 已由数据库 private.p3_mask_email 脱敏（形如 ab***@outlook.com，域名完整），
        // super_admin 拿到的是明文（数据库按角色决定）。此处**不得再脱敏**：
        // 再套一层 maskEmail() 会把域名也掩掉，变成 r***@o***.com，客服/运维无法辨认域名。
        // maskEmail() 只用于未经数据库脱敏的来源，例如 Auth Admin API 的原始用户列表（见 handleUsersList）。
        email: snapshot.email,
        profile: maskProfile(snapshot.profile),
        banned: Boolean(snapshot.banned),
        ban: snapshot.ban || null,
      },
      audited: '数据库已写 profile_view 审计（p3_ops_user_snapshot）',
    });
  }

  // ---- 工单（support + super_admin） ----

  async function handleTicketsList(ctx) {
    const { res, session, url } = ctx;
    const status = url.searchParams.get('status');
    if (status && !STATES.includes(status)) {
      return json(res, 400, { error: 'bad_request', message: '未知状态' });
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
    const rows = await store.tickets.list(session.accessToken, { status: status || null, limit });
    return json(res, 200, { tickets: Array.isArray(rows) ? rows : [] });
  }

  // 工单详情是客服读用户信息的唯一入口，且数据库侧每次调用都写 profile_view 审计。
  async function handleTicketDetail(ctx) {
    const { res, session, params } = ctx;
    if (!UUID_PATTERN.test(params.id)) return json(res, 400, { error: 'bad_request', message: 'id 格式不合法' });
    const detail = await store.tickets.detail(session.accessToken, params.id);
    if (!detail || !detail.ticket) return json(res, 404, { error: 'not_found', message: '工单不存在' });
    // 工单关联用户补 platform_id（RPC 只带 user_id/email/profile），便于客服口头定位。
    let user = detail.user || null;
    if (user && user.user_id) {
      const platformMap = await safePlatformIds([user.user_id]);
      user = { ...user, platform_id: platformMap[user.user_id] || null };
    }
    return json(res, 200, {
      ticket: detail.ticket,
      messages: Array.isArray(detail.messages) ? detail.messages : [],
      // ⚠️ user.email 已由数据库 private.p3_mask_email 脱敏（super_admin 拿明文），
      // 此处**不得再脱敏**。原因见 handleUserDetail 的注释。
      user,
      allowed_next: allowedNext(detail.ticket.status),
      audited: '数据库已写 profile_view 审计',
    });
  }

  // 举报队列（只读）：客服能看举报的最小字段，每次调用由数据库写 report_queue_view 审计。
  // 这里**没有**任何写接口——warn/suspend/ban/dismiss 仍由产品 API 的超管/ops 执行，
  // 避免把 support 映射成产品 API 的 ops 而扩大权限面。
  async function handleReportsList(ctx) {
    const { res, session, url } = ctx;
    const status = url.searchParams.get('status');
    if (status && !REPORT_STATUSES.includes(status)) {
      return json(res, 400, { error: 'bad_request', message: '未知举报状态' });
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
    const rows = await store.reports.queue(session.accessToken, { status: status || null, limit });
    return json(res, 200, {
      reports: Array.isArray(rows) ? rows : [],
      audited: '数据库已写 report_queue_view 审计',
      // 明确告知前端：这里只读，处置走产品 API 超管。
      readonly: true,
    });
  }

  // 客服写建议：只落 mvp_review_item。数据库 RPC 内校验 support/super_admin，
  // 并拒绝已处置举报。这里再做一次输入校验，避免把脏数据送进数据库。
  async function handleReportsSuggest(ctx) {
    const { res, session, params, body } = ctx;
    if (!UUID_PATTERN.test(params.id)) {
      return json(res, 400, { error: 'bad_request', message: 'id 格式不合法' });
    }
    const action = body && body.suggestedAction;
    if (!SUGGESTED_ACTIONS.includes(action)) {
      return json(res, 400, { error: 'bad_request', message: '未知建议动作', allowed: SUGGESTED_ACTIONS });
    }
    const note = typeof (body && body.note) === 'string' ? body.note.trim() : '';
    if (!note || note.length > 500) {
      return json(res, 400, { error: 'bad_request', message: '建议内容需 1-500 字' });
    }
    // 不在这里吞异常：route 外层会按 NotAvailableError / RpcError 统一翻译，
    // 保证「数据库未接入」返回 503 而不是假装建议成功。
    const result = await store.reports.suggest(session.accessToken, {
      reportId: params.id,
      suggestedAction: action,
      note,
    });
    return json(res, 200, {
      suggestion: result || null,
      audited: '数据库已写 report_suggest_create / update 审计',
      readonly: false,
    });
  }

  // 约会反馈队列：只读 + 审计，字段与举报队列同款最小集。
  async function handleFeedbackList(ctx) {
    const { res, session, url } = ctx;
    const safety = url.searchParams.get('safety');
    if (safety && !FEEDBACK_SAFETIES.includes(safety)) {
      return json(res, 400, { error: 'bad_request', message: '未知反馈安全标记' });
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
    const rows = await store.feedback.queue(session.accessToken, { safety: safety || null, limit });
    return json(res, 200, {
      feedback: Array.isArray(rows) ? rows : [],
      audited: '数据库已写 feedback_queue_view 审计',
      readonly: true,
    });
  }

  // 客服对反馈提交封号建议：只写 mvp_review_item(source=feedback)，被建议对象是约会对方。
  async function handleFeedbackSuggest(ctx) {
    const { res, session, params, body } = ctx;
    if (!UUID_PATTERN.test(params.id)) {
      return json(res, 400, { error: 'bad_request', message: 'id 格式不合法' });
    }
    const action = body && body.suggestedAction;
    if (!FEEDBACK_SUGGESTED_ACTIONS.includes(action)) {
      return json(res, 400, {
        error: 'bad_request',
        message: '未知建议动作',
        allowed: FEEDBACK_SUGGESTED_ACTIONS,
      });
    }
    const note = typeof (body && body.note) === 'string' ? body.note.trim() : '';
    if (!note || note.length > 500) {
      return json(res, 400, { error: 'bad_request', message: '建议内容需 1-500 字' });
    }
    const result = await store.feedback.suggest(session.accessToken, {
      feedbackId: params.id,
      suggestedAction: action,
      note,
    });
    return json(res, 200, {
      suggestion: result || null,
      audited: '数据库已写 feedback_suggest_create / update 审计',
      readonly: false,
    });
  }

  // ops 复核队列：读客服建议 + 举报当前处置状态（同一份事实，无搬运）。
  async function handleReviewQueue(ctx) {
    const { res, session, url } = ctx;
    const status = url.searchParams.get('status');
    if (status && !REVIEW_STATUSES.includes(status)) {
      return json(res, 400, { error: 'bad_request', message: '未知复核状态' });
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
    const rows = await store.reviews.queue(session.accessToken, { status: status || null, limit });
    return json(res, 200, {
      reviews: Array.isArray(rows) ? rows : [],
      audited: '数据库已写 review_queue_view 审计',
      readonly: true,
    });
  }

  async function handleTicketReply(ctx) {
    const { res, session, params, body } = ctx;
    if (!UUID_PATTERN.test(params.id)) return json(res, 400, { error: 'bad_request', message: 'id 格式不合法' });
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    if (!text || text.length > 4000) {
      return json(res, 400, { error: 'bad_request', message: '回复内容不能为空，且不超过 4000 字' });
    }
    const to = body.status === undefined || body.status === null || body.status === '' ? null : body.status;
    const priority = body.priority === undefined || body.priority === null || body.priority === '' ? null : body.priority;
    if (priority !== null && !PRIORITIES.includes(priority)) {
      return json(res, 400, { error: 'bad_request', message: '未知优先级' });
    }

    let target = null;
    if (to !== null) {
      const current = await store.tickets.detail(session.accessToken, params.id);
      if (!current || !current.ticket) return json(res, 404, { error: 'not_found', message: '工单不存在' });
      target = current.ticket.status;
      const check = checkTransition(target, to);
      if (!check.ok) {
        await recordEvent(session, 'ticket_transition_rejected', 'ticket', params.id, {
          from: target, to, code: check.code,
        });
        return json(res, 400, { error: check.code, message: check.message, allowed_next: allowedNext(target) });
      }
    }

    // 审计由 p3_support_reply 在同一事务里写（ticket_reply + ticket_status_change）。
    const result = await store.tickets.reply(session.accessToken, {
      ticketId: params.id,
      body: text,
      status: to,
      priority,
    });
    return json(res, 200, {
      ok: true,
      result,
      allowed_next: result && result.status ? allowedNext(result.status) : [],
    });
  }

  // ---- 用户报错反馈队列（“反馈给运维”入口提交的工单，文件存储）----

  async function handleIncidentsList(ctx) {
    const { res, url } = ctx;
    const status = url.searchParams.get('status') || 'open';
    if (!['open', 'resolved', 'all'].includes(status)) {
      return json(res, 400, { error: 'bad_request', message: '未知状态' });
    }
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
    try {
      return json(res, 200, incidents.listIncidents({ status, limit }));
    } catch (error) {
      log('[admin-incidents]', error && error.message ? error.message : String(error));
      return json(res, 500, { error: 'internal', message: '反馈队列读取失败' });
    }
  }

  async function handleIncidentResolve(ctx) {
    const { res, session, params } = ctx;
    const result = incidents.resolveIncident(params.id, session.email || session.userId);
    if (!result.ok) return json(res, 404, { error: 'not_found', message: '反馈不存在' });
    await recordEvent(session, 'incident_resolve', 'incident', params.id, {}, 'result');
    return json(res, 200, { ok: true, incident: result.incident });
  }

  route('GET', '/api/session', null, handleSession);

  route('GET', '/api/model-config', 'model.read', handleModelConfigGet);
  route('POST', '/api/model-config', 'model.write', handleModelConfigPost);

  route('GET', '/api/providers', 'model.read', handleProvidersGet);
  route('POST', '/api/providers', 'model.write', handleProvidersPost);
  route('GET', '/api/providers/:name/models', 'model.read', handleProviderModels);
  route('POST', '/api/providers/:name/test', 'model.write', handleProviderTest);

  route('GET', '/api/usage', 'usage.read', handleUsageGet);
  route('GET', '/api/usage/export.csv', 'usage.export', handleUsageExport);

  route('GET', '/api/roles', 'role.read', handleRolesList);
  route('POST', '/api/roles/grant', 'role.write', handleRoleGrant);
  route('POST', '/api/roles/revoke', 'role.write', handleRoleRevoke);

  route('GET', '/api/bans', 'ban.read', handleBansList);
  route('POST', '/api/bans/ban', 'ban.write', handleBan);
  route('POST', '/api/bans/unban', 'ban.write', handleUnban);

  route('GET', '/api/audit', 'audit.read_all', handleAuditList);
  route('GET', '/api/audit/self', 'audit.read_self', handleAuditSelf);

  route('GET', '/api/users', 'user.read', handleUsersList);
  route('GET', '/api/users/:id', 'user.read', handleUserDetail);

  route('GET', '/api/reports', 'report.read', handleReportsList);
  route('POST', '/api/reports/:id/suggest', 'report.suggest', handleReportsSuggest);
  route('GET', '/api/feedback-queue', 'report.read', handleFeedbackList);
  route('POST', '/api/feedback-queue/:id/suggest', 'report.suggest', handleFeedbackSuggest);
  route('GET', '/api/reviews', 'review.read', handleReviewQueue);

  route('GET', '/api/tickets', 'ticket.read', handleTicketsList);
  route('GET', '/api/tickets/:id', 'ticket.read', handleTicketDetail);
  route('POST', '/api/tickets/:id/reply', 'ticket.write', handleTicketReply);

  route('GET', '/api/incidents', 'ticket.read', handleIncidentsList);
  route('POST', '/api/incidents/:id/resolve', 'ticket.write', handleIncidentResolve);

  // ---- 主循环 ----

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const ip = req.socket.remoteAddress || 'unknown';

    const app = Object.values(apps).find(
      candidate => pathname === candidate.base || pathname.startsWith(`${candidate.base}/`)
    );
    // 猜不到路径就是 404，响应里不含任何关于后台存在的线索。
    if (!app) return json(res, 404, { error: 'not_found' });

    const sub = pathname.slice(app.base.length) || '/';

    if (req.method === 'GET' && (sub === '/' || sub === '/index.html')) {
      return send(res, 200, pages[app.name], { 'Content-Type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'GET' && sub === '/admin.css') {
      return send(res, 200, pages.css, { 'Content-Type': 'text/css; charset=utf-8' });
    }
    if (req.method === 'GET' && sub === '/admin.js') {
      return send(res, 200, pages.js, { 'Content-Type': 'text/javascript; charset=utf-8' });
    }

    if (sub === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      return handleLogin({ req, res, app, body, ip, url });
    }
    if (sub === '/api/logout' && req.method === 'POST') {
      return handleLogout({ req, res, app, url });
    }

    const matched = matchRoute(req.method, sub);
    if (!matched) return json(res, 404, { error: 'not_found' });

    const session = getSession(req);
    if (!session) {
      return json(res, 401, { error: 'unauthenticated', message: '请先登录' });
    }
    const refreshed = await refreshRoles(session);
    if (!refreshed) {
      return json(res, 401, { error: 'unauthenticated', message: '会话已失效，请重新登录' });
    }
    // 角色不含本后台的准入角色：即使拿着有效会话也拒绝。
    if (!canAccessApp(app.name, session.roles)) {
      await recordEvent(session, 'authz_denied', 'app', app.name, {
        permission: 'app.access',
        roles: session.roles,
      });
      return json(res, 403, { error: 'forbidden', message: '该账号无权访问此后台' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!originOk(req)) return json(res, 403, { error: 'bad_origin', message: '来源不合法' });
      if (!csrfOk(req, session)) return json(res, 403, { error: 'bad_csrf', message: 'CSRF 校验失败，请刷新页面' });
    }

    const permission = matched.item.permission;
    if (permission && !hasPermission(permission, session.roles)) {
      await recordEvent(session, 'authz_denied', 'endpoint', `${req.method} ${sub}`, { permission });
      return json(res, 403, { error: 'forbidden', message: '当前角色无权执行该操作' });
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
    return matched.item.handler({ req, res, app, session, params: matched.params, body, url, ip });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      // 细节只进服务端日志，不进响应。
      log('[admin] error:', error && error.name, error && error.message);
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof NotAvailableError) {
        return json(res, 503, {
          error: 'not_connected',
          component: error.component,
          message: '依赖的数据库对象尚未接入，此功能暂不可用',
        });
      }
      if (error instanceof RpcError) {
        const [status, code, message] = RPC_STATUS[error.kind] || RPC_STATUS.internal;
        if (error.kind === 'token_expired') {
          const cookies = parseCookies(req.headers.cookie);
          if (cookies[COOKIE_NAME]) sessions.destroy(cookies[COOKIE_NAME]);
        }
        return json(res, status, { error: code, message });
      }
      if (error && error.statusCode === 400) {
        return json(res, 400, { error: 'bad_request', message: '请求体不合法' });
      }
      if (error && error.statusCode === 413) {
        return json(res, 413, { error: 'payload_too_large', message: '请求体过大' });
      }
      json(res, 500, { error: 'internal_error', message: '服务器内部错误' });
    });
  });

  server.apps = apps;
  server.config = config;
  return server;
}

module.exports = { createAdminServer, COOKIE_NAME, BASE_HEADERS };
