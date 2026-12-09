'use strict';

/**
 * 安全引擎（Lane D）
 * 契约：MVP_CONTRACT.md §11.5
 *
 * 能力：举报（去重 + 优先级 + 人工队列）、拉黑（立即取消双方非终态 match/date）、
 * 封禁查询、安全签到/求助、站内通知、账号删除请求（30 天冷静期）、
 * 同意（版本化、可撤回）、18+ 年龄门、内容审核适配器。
 *
 * 约束：
 * - 举报/拉黑/封禁/签到/同意/删除必须写审计（repos.audit）。
 * - need_help 只创建 ops 通知并返回本地求助文案，不自动报警、不存精确位置。
 * - 所有引擎返回普通对象，不返回数据库行原样。
 */

const { REPORT_REASONS, BAN_SCOPES, CONSENT_TYPES } = require('../../core/constants.cjs');
const { REPORT_PRIORITY, REPORT_SUGGESTED_ACTION, SAFETY_GUIDANCE } = require('./disclosure.cjs');
const { createModerationAdapter } = require('./moderation.cjs');
const { assertAdult, isAdult, ageBandOf } = require('./age.cjs');

/** PENDING_CONTRACT: 任务要求支持 ai_agent / sensitive_profile；共享 constants 尚未包含。 */
const LOCAL_CONSENT_TYPES = Object.freeze(
  Array.from(new Set([...CONSENT_TYPES, 'ai_agent', 'sensitive_profile']))
);

/**
 * 扩展同意类型 -> 共享契约已有的规范类型（仓储层只接受 constants.CONSENT_TYPES）。
 * - ai_agent 与 ai_dialogue 是同一件事（AI 分身披露）；
 * - sensitive_profile 按“敏感资料处理”落为 privacy 记录（撤回 privacy 同时停止敏感资料处理）。
 * PENDING_CONTRACT: 若产品要求独立区分，需要在 constants / 仓储枚举中新增类型。
 */
const CONSENT_CANONICAL = Object.freeze({
  ai_agent: 'ai_dialogue',
  sensitive_profile: 'privacy'
});

const DELETION_GRACE_DAYS = 30;
const HIGH_PRIORITY_REASONS = Object.freeze(['minor', 'fraud', 'harassment']);

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function safetyError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

/**
 * @param {{repos:object, config?:object, clock?:Function, logger?:object, moderation?:object}} opts
 */
function createSafetyEngine(opts) {
  const options = opts || {};
  const repos = options.repos;
  if (!repos) throw new Error('safety engine 需要 repos');
  const clock = options.clock || (() => new Date());
  const logger = options.logger || console;
  const config = options.config || null;
  const moderation = options.moderation || createModerationAdapter();

  function nowIso() {
    return clock().toISOString();
  }

  async function configNumber(key, path, fallback) {
    if (config && typeof config.getNumber === 'function') {
      try {
        return await config.getNumber(key, path, fallback);
      } catch {
        return fallback;
      }
    }
    return fallback;
  }

  async function writeAudit(entry) {
    if (!repos.audit || typeof repos.audit.write !== 'function') return;
    try {
      await repos.audit.write(entry);
    } catch (error) {
      logger.warn('safety audit 写入失败', { action: entry && entry.action });
    }
  }

  async function notify(userId, type, title, body, payload) {
    if (!repos.notifications || typeof repos.notifications.create !== 'function') return null;
    try {
      return await repos.notifications.create({ userId, type, title, body, payload: payload || null });
    } catch (error) {
      logger.warn('safety 通知写入失败', { type });
      return null;
    }
  }

  async function listOpsUsers() {
    // PENDING_CONTRACT: RepositorySet 未定义 listOps；仓储提供时使用，否则只写审计。
    if (repos.users && typeof repos.users.listOps === 'function') {
      try {
        const rows = await repos.users.listOps();
        if (Array.isArray(rows)) return rows;
      } catch {
        return [];
      }
    }
    return [];
  }

  async function notifyOps(title, body, payload) {
    const ops = await listOpsUsers();
    for (const user of ops) {
      const userId = pick(user, 'userId', 'user_id', 'id');
      if (userId) await notify(userId, 'moderation', title, body, payload);
    }
    return ops.length;
  }

  async function getMatchOrNull(matchId) {
    if (!matchId) return null;
    if (!repos.matching || typeof repos.matching.getMatch !== 'function') return null;
    return repos.matching.getMatch(matchId);
  }

  function matchParticipants(match) {
    return [pick(match, 'userA', 'user_a'), pick(match, 'userB', 'user_b')];
  }

  async function cancelActiveMatchesFor(userId, optsInner) {
    const inner = optsInner || {};
    if (!repos.matching || typeof repos.matching.listMatches !== 'function') return [];
    let listed;
    try {
      listed = await repos.matching.listMatches({ userId, status: 'active', limit: 50 });
    } catch {
      return [];
    }
    const items = (listed && listed.items) || [];
    const cancelled = [];
    for (const match of items) {
      const matchId = pick(match, 'id');
      if (!matchId) continue;
      const pairs = matchParticipants(match);
      const peerId = pairs[0] === userId ? pairs[1] : pairs[0];
      if (inner.onlyPeerId && peerId !== inner.onlyPeerId) continue;
      try {
        await repos.matching.updateMatchStatus({
          matchId,
          status: 'cancelled',
          reason: inner.reason || 'safety'
        });
        cancelled.push(matchId);
      } catch (error) {
        logger.warn('取消匹配失败', { matchId, code: error && error.code });
        continue;
      }
      if (repos.dates && typeof repos.dates.getByMatch === 'function') {
        try {
          const date = await repos.dates.getByMatch(matchId);
          const status = date && pick(date, 'status');
          if (date && status && !['completed', 'no_show', 'cancelled', 'expired'].includes(status)) {
            await repos.dates.cancelDate({ dateId: pick(date, 'id'), reason: inner.reason || 'safety' });
          }
        } catch (error) {
          logger.warn('取消约会失败', { matchId, code: error && error.code });
        }
      }
    }
    return cancelled;
  }

  function normalizeReport(report) {
    return {
      id: pick(report, 'id'),
      status: pick(report, 'status') || 'open',
      reason: pick(report, 'reason'),
      targetUserId: pick(report, 'targetUserId', 'target_user_id'),
      createdAt: pick(report, 'createdAt', 'created_at')
    };
  }

  async function report(input) {
    const userId = input && input.userId;
    const targetUserId = input && input.targetUserId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    if (!isUuid(targetUserId)) {
      throw safetyError('VALIDATION_ERROR', 'targetUserId 必须是 UUID', { field: 'targetUserId' });
    }
    if (targetUserId === userId) {
      throw safetyError('VALIDATION_ERROR', '不能举报自己', { field: 'targetUserId' });
    }
    const reason = input.reason;
    if (!REPORT_REASONS.includes(reason)) {
      throw safetyError('VALIDATION_ERROR', 'reason 不在枚举内', { field: 'reason' });
    }
    const detail = input.detail === undefined || input.detail === null ? '' : String(input.detail);
    if (detail.length > 2000) {
      throw safetyError('VALIDATION_ERROR', 'detail 超过 2000 字符', { field: 'detail' });
    }
    const evidence = Array.isArray(input.evidence)
      ? input.evidence.filter(item => typeof item === 'string').slice(0, 50)
      : [];

    const target = repos.users && typeof repos.users.getUser === 'function'
      ? await repos.users.getUser(targetUserId)
      : null;
    if (!target) throw safetyError('NOT_FOUND', '目标用户不存在', { field: 'targetUserId' });

    let matchId = input.matchId || null;
    if (matchId) {
      const match = await getMatchOrNull(matchId);
      if (!match) throw safetyError('NOT_FOUND', '匹配不存在', { field: 'matchId' });
      const pairs = matchParticipants(match);
      if (!pairs.includes(userId)) throw safetyError('NOT_FOUND', '匹配不存在', { field: 'matchId' });
      if (!pairs.includes(targetUserId)) {
        throw safetyError('VALIDATION_ERROR', 'targetUserId 不属于该匹配', { field: 'targetUserId' });
      }
    }

    const existing = await repos.safety.getOpenReport({ reporterId: userId, targetUserId });
    if (existing) {
      return Object.assign(normalizeReport(existing), { replayed: true });
    }

    const moderationResult = await moderation.checkText({ text: detail, context: 'report' });
    const created = await repos.safety.createReport({
      reporterId: userId,
      targetUserId,
      matchId,
      dateId: input.dateId || null,
      reason,
      detail,
      evidence
    });
    const reportId = pick(created, 'id');
    const priority = REPORT_PRIORITY[reason] || 'normal';

    await writeAudit({
      actorId: userId,
      action: 'report.create',
      targetType: 'report',
      targetId: reportId,
      meta: { reason, targetUserId, matchId, priority }
    });

    if (HIGH_PRIORITY_REASONS.includes(reason) || moderationResult.flagged) {
      await notifyOps(
        '新的高优先级举报',
        '举报类型：' + reason + '，请尽快处置。',
        { reportId, route: '/admin/reports' }
      );
    }

    return Object.assign(normalizeReport(created), {
      priority,
      moderation: {
        provider: moderationResult.provider,
        flagged: moderationResult.flagged,
        categories: moderationResult.categories,
        action: moderationResult.action
      }
    });
  }

  async function block(input) {
    const userId = input && input.userId;
    const targetUserId = input && input.targetUserId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    if (!isUuid(targetUserId)) {
      throw safetyError('VALIDATION_ERROR', 'targetUserId 必须是 UUID', { field: 'targetUserId' });
    }
    if (targetUserId === userId) {
      throw safetyError('VALIDATION_ERROR', '不能拉黑自己', { field: 'targetUserId' });
    }
    const reason = input.reason === undefined || input.reason === null ? null : String(input.reason);
    if (reason !== null && reason.length > 500) {
      throw safetyError('VALIDATION_ERROR', 'reason 超过 500 字符', { field: 'reason' });
    }
    const target = repos.users && typeof repos.users.getUser === 'function'
      ? await repos.users.getUser(targetUserId)
      : null;
    if (!target) throw safetyError('NOT_FOUND', '目标用户不存在', { field: 'targetUserId' });

    const existing = await repos.safety.getBlock({ blockerId: userId, blockedId: targetUserId });
    if (existing) {
      return {
        id: pick(existing, 'id'),
        targetUserId,
        createdAt: pick(existing, 'createdAt', 'created_at'),
        replayed: true
      };
    }

    const created = await repos.safety.createBlock({
      blockerId: userId,
      blockedId: targetUserId,
      matchId: input.matchId || null,
      reason
    });
    const cancelledMatches = await cancelActiveMatchesFor(userId, {
      onlyPeerId: targetUserId,
      reason: 'blocked'
    });

    await writeAudit({
      actorId: userId,
      action: 'block.create',
      targetType: 'user',
      targetId: targetUserId,
      meta: { matchId: input.matchId || null, cancelledMatches }
    });

    // 不说明具体原因，只告知"对方已结束匹配"
    if (cancelledMatches.length > 0) {
      await notify(targetUserId, 'match_declined', '匹配已结束', '对方已结束本次匹配。', {
        matchId: cancelledMatches[0]
      });
    }

    return {
      id: pick(created, 'id'),
      targetUserId,
      createdAt: pick(created, 'createdAt', 'created_at') || nowIso(),
      cancelledMatches
    };
  }

  async function checkin(input) {
    const userId = input && input.userId;
    const dateId = input && input.dateId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    if (!isUuid(dateId)) throw safetyError('VALIDATION_ERROR', 'dateId 必须是 UUID', { field: 'dateId' });
    const status = input.status;
    if (!['safe', 'need_help', 'cancel'].includes(status)) {
      throw safetyError('VALIDATION_ERROR', 'status 不在枚举内', { field: 'status' });
    }
    const note = input.note === undefined || input.note === null ? null : String(input.note);
    if (note !== null && note.length > 500) {
      throw safetyError('VALIDATION_ERROR', 'note 超过 500 字符', { field: 'note' });
    }

    const date = await repos.dates.getDate(dateId);
    if (!date) throw safetyError('NOT_FOUND', '约会不存在', { field: 'dateId' });
    const matchId = pick(date, 'matchId', 'match_id');
    const match = await getMatchOrNull(matchId);
    const pairs = match ? matchParticipants(match) : [];
    if (!pairs.includes(userId)) throw safetyError('NOT_FOUND', '约会不存在');
    if (pick(date, 'status') !== 'confirmed') {
      throw safetyError('STATE_INVALID', '只有已确认的约会可以签到', { status: pick(date, 'status') });
    }

    const windowHours = await configNumber('safety.checkin_window_hours', 'hours', 24);
    const startAt = resolveDateStart(date);
    /* 窗口只限制安全签到；取消约会不受时间限制（开始前任何时候都能取消） */
    if (status !== 'cancel' && startAt) {
      const windowMs = windowHours * 3600_000;
      const current = clock().getTime();
      if (current < startAt.getTime() - windowMs || current > startAt.getTime() + windowMs) {
        throw safetyError('STATE_INVALID', '不在安全签到窗口内');
      }
    }

    const created = await repos.dates.addCheckin({ dateId, userId, status, note });

    await writeAudit({
      actorId: userId,
      action: 'safety.checkin',
      targetType: 'date',
      targetId: dateId,
      meta: { status, matchId }
    });

    let notifiedOps = 0;
    if (status === 'need_help') {
      notifiedOps = await notifyOps('安全求助', '有用户在约会安全签到中求助。', {
        dateId,
        matchId
      });
    }
    if (status === 'cancel') {
      try {
        await repos.dates.cancelDate({ dateId, reason: 'checkin_cancel' });
        await repos.matching.updateMatchStatus({ matchId, status: 'mutual_yes', reason: 'date_cancelled' });
      } catch (error) {
        logger.warn('签到取消约会失败', { dateId, code: error && error.code });
      }
      await notify(peerOf(pairs, userId), 'system', '约会已取消', '对方已取消本次约会。', { dateId, matchId });
    }

    return {
      checkin: {
        id: pick(created, 'id'),
        status,
        createdAt: pick(created, 'createdAt', 'created_at') || nowIso()
      },
      guidance: SAFETY_GUIDANCE[status],
      notifiedOps
    };
  }

  function peerOf(pairs, userId) {
    return pairs[0] === userId ? pairs[1] : pairs[0];
  }

  function resolveDateStart(date) {
    const proposals = Array.isArray(date.proposals) ? date.proposals : [];
    const selectedId = pick(date, 'selectedProposalId', 'selected_proposal_id');
    const selected = proposals.find(proposal => pick(proposal, 'id') === selectedId);
    const startAt = pick(selected || date, 'startAt', 'start_at');
    if (!startAt) return null;
    const parsed = new Date(startAt);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  async function assertCanMatch(input) {
    const userIdA = input && input.userIdA;
    const userIdB = input && input.userIdB;
    if (!isUuid(userIdA) || !isUuid(userIdB)) {
      throw safetyError('VALIDATION_ERROR', 'userIdA / userIdB 必须是 UUID');
    }
    if (await repos.safety.isBlocked({ userIdA, userIdB })) {
      throw safetyError('BLOCKED_PAIR', '双方存在拉黑关系');
    }
    for (const userId of [userIdA, userIdB]) {
      const ban = await repos.safety.getActiveBan(userId);
      if (ban && isBanActive(ban, clock())) {
        const scope = pick(ban, 'scope');
        if (scope === 'matching' || scope === 'all') {
          throw safetyError('FORBIDDEN', '用户已被限制匹配', { reason: 'banned' });
        }
      }
      const user = await repos.users.getUser(userId);
      if (!user) throw safetyError('NOT_FOUND', '用户不存在');
      const status = pick(user, 'status');
      if (status === 'deletion_pending' || status === 'deleted') {
        throw safetyError('FORBIDDEN', '账号正在删除流程中', { reason: 'deletion_pending' });
      }
      const reviewStatus = pick(user, 'reviewStatus', 'review_status');
      if (reviewStatus === 'pending') {
        throw safetyError('FORBIDDEN', '资料审核中', { reason: 'male_review_pending' });
      }
      if (reviewStatus === 'rejected') {
        throw safetyError('FORBIDDEN', '资料审核未通过', { reason: 'review_rejected' });
      }
    }
  }

  async function assertCanInteract(input) {
    const userId = input && input.userId;
    const matchId = input && input.matchId;
    const match = await getMatchOrNull(matchId);
    if (!match) throw safetyError('NOT_FOUND', '匹配不存在');
    const pairs = matchParticipants(match);
    if (!pairs.includes(userId)) throw safetyError('NOT_FOUND', '匹配不存在');
    if (await repos.safety.isBlocked({ userIdA: pairs[0], userIdB: pairs[1] })) {
      throw safetyError('BLOCKED_PAIR', '双方存在拉黑关系');
    }
  }

  async function evaluateReport(input) {
    const report = (input && input.report) || null;
    let row = report;
    if (!row && input && input.reportId && repos.safety.getReport) {
      row = await repos.safety.getReport(input.reportId);
    }
    const reason = row ? pick(row, 'reason') : (input && input.reason);
    const priority = REPORT_PRIORITY[reason] || 'normal';
    return {
      priority,
      suggestedAction: REPORT_SUGGESTED_ACTION[reason] || 'dismiss'
    };
  }

  async function listPending(input) {
    return repos.safety.listPendingReports({
      limit: (input && input.limit) || 20,
      cursor: (input && input.cursor) || undefined
    });
  }

  // ---------------- 同意（版本化、可撤回） ----------------

  async function grantConsent(input) {
    const userId = input && input.userId;
    const type = input && input.type;
    const version = input && input.version;
    const granted = input && input.granted;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    if (!LOCAL_CONSENT_TYPES.includes(type)) {
      throw safetyError('VALIDATION_ERROR', 'type 不在枚举内', { field: 'type' });
    }
    if (typeof version !== 'string' || version.length < 1 || version.length > 40) {
      throw safetyError('VALIDATION_ERROR', 'version 长度必须是 1-40', { field: 'version' });
    }
    if (typeof granted !== 'boolean') {
      throw safetyError('VALIDATION_ERROR', 'granted 必须是布尔值', { field: 'granted' });
    }
    const canonicalType = CONSENT_CANONICAL[type] || type;
    const saved = await repos.consents.upsert({ userId, type: canonicalType, version, granted });
    const updatedAt = pick(saved, 'updatedAt', 'updated_at', 'grantedAt', 'granted_at') || nowIso();
    await writeAudit({
      actorId: userId,
      action: granted ? 'consent.grant' : 'consent.revoke',
      targetType: 'consent',
      targetId: canonicalType,
      meta: { version, granted, requestedType: type }
    });
    const consent = { type: canonicalType, version, granted, updatedAt };
    if (canonicalType !== type) consent.requestedType = type;
    return { consent };
  }

  function consentAliases(type) {
    if (type === 'ai_dialogue') return ['ai_dialogue', 'ai_agent'];
    if (type === 'ai_agent') return ['ai_agent', 'ai_dialogue'];
    return [type];
  }

  async function hasConsent(input) {
    const userId = input && input.userId;
    const type = input && input.type;
    if (!userId || !type) return false;
    let rows = [];
    try {
      rows = await repos.consents.list(userId);
    } catch {
      return false;
    }
    const aliases = consentAliases(type);
    const relevant = (rows || [])
      .map((row, index) => ({ row, index }))
      .filter(item => aliases.includes(pick(item.row, 'type')));
    if (relevant.length === 0) return false;
    // 同一时间戳（测试固定时钟）时用写入顺序作为次序，后写入的生效。
    relevant.sort((a, b) => {
      const at = new Date(pick(a.row, 'updatedAt', 'updated_at', 'grantedAt', 'granted_at') || 0).getTime();
      const bt = new Date(pick(b.row, 'updatedAt', 'updated_at', 'grantedAt', 'granted_at') || 0).getTime();
      if (bt !== at) return bt - at;
      return b.index - a.index;
    });
    const latest = relevant[0].row;
    const granted = pick(latest, 'granted');
    const revokedAt = pick(latest, 'revokedAt', 'revoked_at');
    return granted === true && !revokedAt;
  }

  async function assertConsents(input) {
    const types = (input && input.types) || [];
    const missing = [];
    for (const type of types) {
      if (!(await hasConsent({ userId: input.userId, type }))) missing.push(type);
    }
    if (missing.length > 0) {
      throw safetyError('CONSENT_REQUIRED', '缺少必要授权', { missing });
    }
  }

  // ---------------- 账号删除（30 天冷静期） ----------------

  async function requestDeletion(input) {
    const userId = input && input.userId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    const user = await repos.users.getUser(userId);
    if (!user) throw safetyError('NOT_FOUND', '用户不存在');
    const status = pick(user, 'status');
    if (status === 'deleted' || status === 'deletion_pending') {
      throw safetyError('CONFLICT', '账号已在删除流程中');
    }
    const requestedAt = clock();
    const purgeAfter = new Date(requestedAt.getTime() + DELETION_GRACE_DAYS * 24 * 3600_000);
    let saved = null;
    try {
      saved = await repos.users.requestDeletion({ userId, reason: input.reason || null });
    } catch (error) {
      if (error && error.code === 'NOT_FOUND') throw error;
      throw error;
    }
    const cancelledMatches = await cancelActiveMatchesFor(userId, { reason: 'account_deletion' });
    await writeAudit({
      actorId: userId,
      action: 'account.deletion_request',
      targetType: 'user',
      targetId: userId,
      meta: { purgeAfter: purgeAfter.toISOString(), cancelledMatches }
    });
    return {
      status: 'deletion_pending',
      requestedAt: (saved && pick(saved, 'requestedAt', 'requested_at')) || requestedAt.toISOString(),
      purgeAfter: (saved && pick(saved, 'purgeAfter', 'purge_after')) || purgeAfter.toISOString(),
      cancelledMatches
    };
  }

  // ---------------- 紧急联系人（MVP 只做最小留存） ----------------
  // PENDING_CONTRACT: RepositorySet 未定义 emergency contact；仓储提供
  // users.setEmergencyContact/getEmergencyContact 时落库，否则进程内内存（重启丢失）。
  const emergencyContacts = new Map();

  function maskPhone(phone) {
    const text = String(phone || '');
    if (text.length <= 4) return '****';
    return '*'.repeat(Math.max(0, text.length - 4)) + text.slice(-4);
  }

  async function setEmergencyContact(input) {
    const userId = input && input.userId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    const name = input.name;
    if (typeof name !== 'string' || name.trim().length < 1 || name.length > 40) {
      throw safetyError('VALIDATION_ERROR', 'name 长度必须是 1-40', { field: 'name' });
    }
    const phone = input.phone;
    if (typeof phone !== 'string' || !/^[+]?[0-9][0-9\s-]{4,29}$/.test(phone.trim())) {
      throw safetyError('VALIDATION_ERROR', 'phone 格式不合法', { field: 'phone' });
    }
    const relation = input.relation === undefined || input.relation === null ? null : String(input.relation);
    if (relation !== null && relation.length > 20) {
      throw safetyError('VALIDATION_ERROR', 'relation 超过 20 字符', { field: 'relation' });
    }
    const record = {
      name: name.trim(),
      phone: phone.trim(),
      relation,
      updatedAt: nowIso()
    };
    if (repos.users && typeof repos.users.setEmergencyContact === 'function') {
      try {
        await repos.users.setEmergencyContact({ userId, ...record });
      } catch (error) {
        logger.warn('紧急联系人落库失败，退化为进程内保存', { code: error && error.code });
        emergencyContacts.set(userId, record);
      }
    } else {
      emergencyContacts.set(userId, record);
    }
    await writeAudit({
      actorId: userId,
      action: 'safety.emergency_contact.update',
      targetType: 'user',
      targetId: userId,
      meta: { persisted: Boolean(repos.users && typeof repos.users.setEmergencyContact === 'function') }
    });
    return {
      emergencyContact: {
        name: record.name,
        phoneMasked: maskPhone(record.phone),
        relation: record.relation,
        updatedAt: record.updatedAt
      }
    };
  }

  async function getEmergencyContact(input) {
    const userId = input && input.userId;
    if (!isUuid(userId)) throw safetyError('AUTH_REQUIRED', '需要登录');
    let record = emergencyContacts.get(userId) || null;
    if (!record && repos.users && typeof repos.users.getEmergencyContact === 'function') {
      try {
        record = await repos.users.getEmergencyContact(userId);
      } catch {
        record = null;
      }
    }
    if (!record) return { emergencyContact: null };
    return {
      emergencyContact: {
        name: pick(record, 'name'),
        phoneMasked: maskPhone(pick(record, 'phone')),
        relation: pick(record, 'relation') || null,
        updatedAt: pick(record, 'updatedAt', 'updated_at') || null
      }
    };
  }

  return {
    report,
    block,
    checkin,
    assertCanMatch,
    assertCanInteract,
    evaluateReport,
    listPending,
    grantConsent,
    hasConsent,
    assertConsents,
    requestDeletion,
    setEmergencyContact,
    getEmergencyContact,
    assertAdult,
    isAdult,
    ageBandOf,
    moderation,
    constants: {
      LOCAL_CONSENT_TYPES,
      CONSENT_CANONICAL,
      DELETION_GRACE_DAYS,
      HIGH_PRIORITY_REASONS
    }
  };
}

function isBanActive(ban, now) {
  const status = pick(ban, 'status');
  if (status && status !== 'active') return false;
  const endsAt = pick(ban, 'endsAt', 'ends_at');
  if (endsAt && new Date(endsAt).getTime() <= now.getTime()) return false;
  return true;
}

module.exports = {
  createSafetyEngine,
  LOCAL_CONSENT_TYPES,
  CONSENT_CANONICAL,
  DELETION_GRACE_DAYS,
  isBanActive,
  BAN_SCOPES
};
