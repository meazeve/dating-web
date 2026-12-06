'use strict';

/**
 * 路由：健康检查 / 当前用户 / 资料 / 授权 / 通知 / 配置
 * 契约：MVP_CONTRACT.md §9.2 / §9.3 / §9.4 / §9.10 / §9.11 / §9.13
 */

const { ONBOARDING_STATES, EMAIL_DOMAIN_ALLOWLIST } = require('../../core/constants.cjs');
const { ApiError } = require('../errors.cjs');
const {
  assertBoolean,
  assertEnum,
  assertInteger,
  assertString,
  assertUuid,
  queryFlag,
  queryValue,
  validateFieldsPayload,
  validateTags,
  LOCAL_CONSENT_TYPES
} = require('../validate.cjs');
const { audit, normalizeOwnProfile, pagination, pick, toRepoFieldValues } = require('../services.cjs');
const { createProviderRegistry, FEATURES } = require('../../providers/index.cjs');

const API_VERSION = '0.1.0';

async function healthz(ctx) {
  const driver = (ctx.env && ctx.env.REPOSITORY_DRIVER) || 'memory';
  const authOk = Boolean(ctx.authConfigured);
  const status = driver === 'memory' || authOk ? 'ok' : 'degraded';
  const snapshot = providerSnapshot(ctx);
  const providers = {};
  for (const [kind, entry] of Object.entries(snapshot.providers || {})) {
    providers[kind] = { mode: entry.mode, status: entry.status, available: entry.available };
  }
  return {
    status,
    version: API_VERSION,
    time: ctx.clock().toISOString(),
    driver,
    dependencies: {
      db: driver === 'memory' ? 'memory' : (authOk ? 'configured' : 'unknown'),
      auth: authOk ? 'configured' : 'not_configured',
      llm: (ctx.env && ctx.env.LLM_PROVIDER) || 'not_configured'
    },
    providers,
    capabilities: { overallStatus: snapshot.overallStatus, version: snapshot.version }
  };
}

function providerSnapshot(ctx) {
  const registry = ctx.providers || createProviderRegistry({
    env: ctx.env || {},
    llm: null,
    moderation: ctx.moderation || null,
    auth: { configured: Boolean(ctx.authConfigured), devAuthEnabled: Boolean(ctx.devAuthEnabled) }
  });
  return registry.snapshot();
}

async function capabilities(ctx) {
  const snapshot = providerSnapshot(ctx);
  return {
    version: snapshot.version,
    generatedAt: snapshot.generatedAt,
    providers: snapshot.providers,
    features: FEATURES
  };
}

async function getConfig(ctx) {
  return ctx.config.getPublic();
}

/* 注册邮箱域名策略：库里的 app_config 优先，缺省用主流邮箱白名单。
   仅返回域名列表，不含任何用户数据。 */
async function getEmailPolicy(ctx) {
  const raw = await ctx.config.get('auth.email_domain_allowlist', null);
  const domains = Array.isArray(raw)
    ? raw.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().toLowerCase())
    : EMAIL_DOMAIN_ALLOWLIST;
  return { domains: domains.length ? domains : EMAIL_DOMAIN_ALLOWLIST };
}

function latestConsents(rows) {
  const latest = new Map();
  for (const row of rows || []) {
    const existing = latest.get(row.type);
    if (!existing || String(row.updatedAt || '') >= String(existing.updatedAt || '')) {
      latest.set(row.type, row);
    }
  }
  return [...latest.values()].map(row => ({
    type: row.type,
    version: row.version,
    granted: row.granted === true && !row.revokedAt
  }));
}

async function onboardingState(ctx) {
  const profile = normalizeOwnProfile(
    await ctx.repos.profiles.getOwn(ctx.userId),
    ctx.userId,
    ctx.clock()
  );
  const latest = await ctx.repos.onboarding.getLatestConfirmedVersion(ctx.userId);
  let active = null;
  if (ctx.repos.onboarding.getActiveSession) {
    active = await ctx.repos.onboarding.getActiveSession(ctx.userId);
  }
  let state = ONBOARDING_STATES.S0_OPENING;
  if (latest && latest.state) state = latest.state;
  else if (profile.onboardingCompleted) {
    state = profile.admission && profile.admission.eligible
      ? ONBOARDING_STATES.S5_POOL_ELIGIBLE
      : ONBOARDING_STATES.S5_CONFIRMED_NOT_ELIGIBLE;
  } else if (active && active.state) state = active.state;
  const admission = profile.admission || {};
  return {
    profile,
    active,
    onboarding: {
      state,
      completed: Boolean(profile.onboardingCompleted),
      eligible: Boolean(admission.eligible),
      admissionReason: admission.reason || null
    }
  };
}

async function getMe(ctx) {
  const { profile, onboarding } = await onboardingState(ctx);
  const consents = latestConsents(await ctx.repos.consents.list(ctx.userId));
  return {
    id: ctx.userId,
    // 人类可读平台 ID（LP-######）：非敏感、可公开，供用户在「我的」页查看、
    // 便于向客服/运维口头报出以定位账号。老库未迁移或仓储未回填时为 null。
    platformId: pick(ctx.user, 'platformId', 'platform_id') || null,
    email: ctx.email || null,
    role: ctx.role,
    status: pick(ctx.user, 'status') || 'active',
    reviewStatus: pick(ctx.user, 'reviewStatus', 'review_status') || 'not_required',
    onboarding,
    profileVersion: profile.version,
    consents,
    createdAt: pick(ctx.user, 'createdAt', 'created_at') || null
  };
}

async function deleteMe(ctx) {
  const body = ctx.body || {};
  if (body.confirm !== 'DELETE') {
    throw new ApiError('VALIDATION_ERROR', 'confirm 必须精确为 DELETE', { field: 'confirm' });
  }
  const reason = body.reason === undefined || body.reason === null ? null : String(body.reason);
  if (reason !== null && reason.length > 500) {
    throw new ApiError('VALIDATION_ERROR', 'reason 超过 500 字符', { field: 'reason' });
  }
  const result = await ctx.safety.requestDeletion({ userId: ctx.userId, reason });
  // 审计已在 safety engine 内写入；这里不再重复。
  return {
    status: result.status,
    requestedAt: result.requestedAt,
    purgeAfter: result.purgeAfter
  };
}

async function getProfile(ctx) {
  return normalizeOwnProfile(await ctx.repos.profiles.getOwn(ctx.userId), ctx.userId, ctx.clock());
}

async function putProfile(ctx) {
  const body = ctx.body || {};
  const expectedVersion = assertInteger(body.expectedVersion, 'expectedVersion', 1);
  const { fields } = validateFieldsPayload(body.fields, ctx.clock());
  const tags = validateTags(body.tags);
  const current = normalizeOwnProfile(
    await ctx.repos.profiles.getOwn(ctx.userId),
    ctx.userId,
    ctx.clock()
  );
  const latest = await ctx.repos.onboarding.getLatestConfirmedVersion(ctx.userId);
  if (fields.gender && (current.onboardingCompleted || latest)) {
    throw new ApiError('FORBIDDEN', '性别在资料确认后不可修改', { field: 'gender' });
  }
  let saved;
  try {
    saved = await ctx.repos.profiles.saveProfile({
      userId: ctx.userId,
      expectedVersion,
      fields: toRepoFieldValues(fields),
      tags: tags === undefined ? current.tags : tags,
      source: 'user_edit'
    });
  } catch (error) {
    if (error && error.code === 'CONFLICT') {
      const currentVersion = (error.details && error.details.currentVersion)
        || (error.details && error.details.actualVersion)
        || current.version;
      throw new ApiError('CONFLICT', '资料版本冲突', { currentVersion });
    }
    throw error;
  }
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'profile.update',
    targetType: 'profile',
    targetId: ctx.userId,
    meta: { fields: Object.keys(fields) }
  });
  const normalized = normalizeOwnProfile(saved, ctx.userId, ctx.clock());
  return normalized;
}

async function postConsent(ctx) {
  const body = ctx.body || {};
  const type = assertEnum(body.type, LOCAL_CONSENT_TYPES, 'type');
  const version = assertString(body.version, 'version', { min: 1, max: 40 });
  const granted = assertBoolean(body.granted, 'granted');
  return ctx.safety.grantConsent({ userId: ctx.userId, type, version, granted });
}

async function listNotifications(ctx) {
  const { limit, cursor } = pagination(ctx.query);
  const unread = queryFlag(ctx.query, 'unread');
  const result = await ctx.repos.notifications.list({ userId: ctx.userId, unread, limit, cursor });
  const unreadCount = await ctx.repos.notifications.countUnread(ctx.userId);
  return {
    items: (result.items || []).map(item => ({
      id: item.id,
      type: item.type,
      title: item.title,
      body: item.body,
      payload: item.payload || null,
      readAt: pick(item, 'readAt', 'read_at') || null,
      createdAt: pick(item, 'createdAt', 'created_at') || null
    })),
    nextCursor: result.nextCursor || null,
    unreadCount
  };
}

async function markNotifications(ctx) {
  const body = ctx.body || {};
  const markAll = body.markAll === undefined ? false : assertBoolean(body.markAll, 'markAll');
  let ids = [];
  if (!markAll) {
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100) {
      throw new ApiError('VALIDATION_ERROR', 'ids 必须是 1-100 个 UUID', { field: 'ids' });
    }
    ids = body.ids.map((id, index) => assertUuid(id, 'ids[' + index + ']'));
  }
  const result = await ctx.repos.notifications.markRead({ userId: ctx.userId, ids, markAll });
  const unreadCount = await ctx.repos.notifications.countUnread(ctx.userId);
  const updated = result && Number.isInteger(result.updated)
    ? result.updated
    : (result && Number.isInteger(result.count) ? result.count : 0);
  return { updated, unreadCount };
}

module.exports = {
  healthz,
  capabilities,
  getConfig,
  getEmailPolicy,
  getMe,
  deleteMe,
  getProfile,
  putProfile,
  postConsent,
  listNotifications,
  markNotifications,
  latestConsents,
  onboardingState,
  queryValue
};
