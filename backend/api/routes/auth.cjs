'use strict';

/**
 * 路由：注册 / 邮箱验证（模式 B · 代码自动确认）
 *
 * 背景：Supabase 项目开启 Confirm email 但未配置 SMTP 时，注册拿不到 session。
 * 模式 A（关闭确认）不需要本接口；模式 B 由环境变量 AUTH_AUTO_CONFIRM=1 开启，
 * 注册成功后前端调用本接口，用 service_role 把账号标记为已确认，再正常登录。
 *
 * 安全约束：
 *   - 开关关闭时返回 404，不暴露能力；
 *   - service_role 只在服务端内存里使用，绝不出现在响应与日志；
 *   - 只有 userId（UUID）一个入参，不允许改邮箱/密码。
 */

const { ApiError } = require('../errors.cjs');
const { assertUuid } = require('../validate.cjs');
const { audit } = require('../services.cjs');

const CONFIRM_TIMEOUT_MS = 10_000;

function serviceRoleConfigured(env) {
  return Boolean(env && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

function upstreamUnavailable() {
  return new ApiError('UPSTREAM_AUTH', '账号确认服务暂不可用');
}

async function confirmSignup(ctx) {
  const env = ctx.env || {};
  if (env.AUTH_AUTO_CONFIRM !== '1') {
    /* 关闭时不暴露能力：按"资源不存在"处理，不告诉调用方这里曾经有什么。 */
    throw new ApiError('NOT_FOUND', '资源不存在');
  }
  const body = ctx.body || {};
  const userId = assertUuid(body.userId, 'userId');

  if (!serviceRoleConfigured(env)) {
    if (ctx.logger && typeof ctx.logger.error === 'function') {
      ctx.logger.error('自动确认缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY', {
        requestId: ctx.requestId
      });
    }
    throw new ApiError('NOT_IMPLEMENTED', '自动确认未配置');
  }

  const fetchImpl = ctx.fetch || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) throw upstreamUnavailable();

  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const endpoint = String(env.SUPABASE_URL).replace(/\/+$/, '')
    + '/auth/v1/admin/users/' + encodeURIComponent(userId);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), CONFIRM_TIMEOUT_MS) : null;

  let response = null;
  try {
    response = await fetchImpl(endpoint, {
      method: 'PUT',
      headers: {
        apikey: serviceKey,
        Authorization: 'Bearer ' + serviceKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email_confirm: true }),
      signal: controller ? controller.signal : undefined
    });
  } catch (error) {
    if (ctx.logger && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn('自动确认上游请求失败', {
        requestId: ctx.requestId,
        userId,
        reason: (error && error.name) || 'network'
      });
    }
    throw upstreamUnavailable();
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response || !response.ok) {
    if (ctx.logger && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn('自动确认上游返回失败', {
        requestId: ctx.requestId,
        userId,
        upstreamStatus: response ? response.status : null
      });
    }
    throw upstreamUnavailable();
  }

  await audit(ctx.repos, ctx.logger, {
    actorId: null,
    action: 'auth.confirm_signup',
    targetType: 'user',
    targetId: userId,
    meta: { via: 'auto_confirm' }
  });
  if (ctx.logger && typeof ctx.logger.info === 'function') {
    ctx.logger.info('账号已自动确认', { requestId: ctx.requestId, userId });
  }

  return { userId, confirmed: true };
}

module.exports = { confirmSignup };
