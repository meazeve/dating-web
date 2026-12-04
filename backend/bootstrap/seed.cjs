'use strict';

/**
 * Demo / E2E 种子（集成线）
 * ------------------------------------------------------------------
 * 为什么需要：Lane A 的 memory 仓储没有「把会话推进到 S4」的公开写入口以外的路径，
 * 且 `p1_profiles.onboarding_completed` 只有仓储 `onboarding.confirm()` 会置真。
 * 因此演示与 E2E 的「已确认画像」必须走**仓储的 confirm 事务**（Lane A），
 * 不能直接 `PUT /api/profile` 假装完成（那样 listEligiblePool 永远为空）。
 *
 * 本模块不写死业务规则：字段值由调用方给，准入判定仍由仓储 confirm 与 app_config 决定。
 */

const { randomUUID } = require('node:crypto');
const { FIELD_KEYS, FIELD_BY_KEY, ONBOARDING_STATES } = require('../core/constants.cjs');

const TERMS_VERSION = '2026-12-01';
const SEED_CONFIDENCE = 0.95;

/** 扁平字段值 → 仓储 confirm 需要的 {status,value,confidence,type} 结构。 */
function buildConfirmFields(fields) {
  const out = Object.create(null);
  for (const key of FIELD_KEYS) {
    const value = fields ? fields[key] : undefined;
    const empty = value === undefined || value === null || value === ''
      || (Array.isArray(value) && value.length === 0);
    if (empty) continue;
    const def = FIELD_BY_KEY[key];
    out[key] = {
      status: 'answered',
      value: Array.isArray(value) ? value.slice() : value,
      confidence: SEED_CONFIDENCE,
      type: def ? def.type : undefined,
      source: 'user_edit'
    };
  }
  return out;
}

/**
 * 写入一个「已确认、已入池」的用户（幂等：重复调用复用同一 onboarding 会话）。
 * @param {{repos:object, userId:string, email?:string, fields:object, tags?:string[],
 *          termsVersion?:string, logger?:object}} input
 * @returns {Promise<{userId:string, admitted:boolean, state:string, sessionId:string, profileVersionId:string|null}>}
 */
async function seedConfirmedProfile(input) {
  const opts = input || {};
  const { repos } = opts;
  if (!repos) throw new Error('seedConfirmedProfile 需要 repos');
  if (!opts.userId) throw new Error('seedConfirmedProfile 需要 userId');
  const logger = opts.logger || { warn() {} };
  const termsVersion = opts.termsVersion || TERMS_VERSION;

  await repos.users.ensureUser({ userId: opts.userId, email: opts.email || null });
  for (const type of ['terms', 'privacy']) {
    await repos.consents.upsert({ userId: opts.userId, type, version: termsVersion, granted: true });
  }

  const started = await repos.onboarding.startOrResume({ userId: opts.userId });
  const session = started && started.session ? started.session : started;
  let state = session.state;
  if (state !== ONBOARDING_STATES.S4_CONFIRM && !String(state || '').startsWith('S5')) {
    await repos.onboarding.updateSessionState({
      userId: opts.userId,
      sessionId: session.id,
      state: ONBOARDING_STATES.S4_CONFIRM
    });
    state = ONBOARDING_STATES.S4_CONFIRM;
  }

  let result;
  if (state === ONBOARDING_STATES.S4_CONFIRM) {
    // 草稿版本：聊天问过几轮后 draftVersion > 0，仓储按它做乐观锁；这里读当前版本而不是写死 0。
    let draftVersion = 0;
    if (typeof repos.onboarding.getDraft === 'function') {
      try {
        const draft = await repos.onboarding.getDraft(opts.userId);
        if (draft && Number.isInteger(draft.versionNo)) draftVersion = draft.versionNo;
      } catch (error) {
        logger.warn('seed.draft_read_failed', { userId: opts.userId, code: error && error.code });
      }
    }
    result = await repos.onboarding.confirm({
      userId: opts.userId,
      sessionId: session.id,
      confirmIdempotencyKey: randomUUID(),
      draftVersion,
      fields: buildConfirmFields(opts.fields),
      openQuestions: [],
      termsVersion
    });
  } else {
    // 已确认过：读最近版本，保持幂等
    result = await repos.onboarding.getLatestConfirmedVersion(opts.userId);
  }

  if (Array.isArray(opts.tags) && opts.tags.length > 0 && typeof repos.profiles.getOwn === 'function') {
    try {
      const own = await repos.profiles.getOwn(opts.userId);
      const version = own && (own.profileVersion || own.version) ? (own.profileVersion || own.version) : 1;
      await repos.profiles.saveProfile({
        userId: opts.userId,
        expectedVersion: version,
        fields: {},
        tags: opts.tags,
        source: 'demo_seed'
      });
    } catch (error) {
      logger.warn('seed.tags_failed', { userId: opts.userId, code: error && error.code });
    }
  }

  return {
    userId: opts.userId,
    admitted: Boolean(result && (result.admitted ?? result.admissionReason === 'pass')),
    state: (result && result.state) || state,
    sessionId: session.id,
    profileVersionId: (result && result.profileVersionId) || null
  };
}

module.exports = { seedConfirmedProfile, buildConfirmFields, TERMS_VERSION, SEED_CONFIDENCE };
