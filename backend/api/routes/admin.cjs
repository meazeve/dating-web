'use strict';

/**
 * 路由：管理接口（P0 最小）
 * 契约：MVP_CONTRACT.md §9.12
 * 角色来自 mvp_app_user.role，路由表已做 admin/ops 二次校验。
 */

const { BAN_SCOPES, REPORT_ACTIONS, REPORT_STATUSES } = require('../../core/constants.cjs');
const { ApiError } = require('../errors.cjs');
const {
  assertEnum,
  assertIsoDateTime,
  assertString,
  assertUuid,
  queryValue
} = require('../validate.cjs');
const { audit, notify, pagination, pick } = require('../services.cjs');

async function listReviews(ctx) {
  const status = queryValue(ctx.query, 'status') || 'pending';
  if (!['pending', 'approved', 'rejected', 'not_required'].includes(status)) {
    throw new ApiError('VALIDATION_ERROR', 'status 不合法', { field: 'status' });
  }
  const { limit, cursor } = pagination(ctx.query);
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'admin.reviews.read',
    targetType: 'review_queue',
    targetId: null,
    meta: { role: ctx.role, status }
  });
  if (status !== 'pending') return { items: [], nextCursor: null };
  const result = await ctx.repos.users.listPendingReviews({ limit, cursor });
  return {
    items: (result.items || []).map(item => ({
      userId: pick(item, 'userId', 'user_id'),
      displayName: item.displayName || null,
      ageBand: item.ageBand || null,
      city: item.city || null,
      gender: item.gender || null,
      reviewStatus: pick(item, 'reviewStatus', 'review_status'),
      createdAt: pick(item, 'createdAt', 'created_at') || null
    })),
    nextCursor: result.nextCursor || null
  };
}

async function reviewDecision(ctx) {
  const userId = assertUuid(ctx.params.userId, 'userId');
  const body = ctx.body || {};
  const decision = assertEnum(body.decision, ['approve', 'reject'], 'decision');
  const reason = body.reason === undefined || body.reason === null
    ? null
    : assertString(body.reason, 'reason', { min: 0, max: 500 });

  const user = await ctx.repos.users.getUser(userId);
  if (!user) throw new ApiError('NOT_FOUND', '用户不存在');
  const current = pick(user, 'reviewStatus', 'review_status');
  if (current !== 'pending') {
    throw new ApiError('STATE_INVALID', '该用户不在待审核状态', { reviewStatus: current });
  }
  const reviewStatus = decision === 'approve' ? 'approved' : 'rejected';
  const saved = await ctx.repos.users.setReviewStatus({ userId, reviewStatus, reason });
  await notify(ctx.repos, ctx.logger, {
    userId,
    type: 'system',
    title: decision === 'approve' ? '资料审核已通过' : '资料审核未通过',
    body: decision === 'approve' ? '你可以继续参与匹配了。' : '请修改资料后重试。',
    payload: null
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'admin.review.decide',
    targetType: 'user',
    targetId: userId,
    meta: { decision, role: ctx.role }
  });
  return {
    userId,
    reviewStatus: pick(saved, 'reviewStatus', 'review_status') || reviewStatus,
    reviewedAt: ctx.clock().toISOString()
  };
}

async function listAdminReports(ctx) {
  const status = queryValue(ctx.query, 'status') || 'open';
  assertEnum(status, REPORT_STATUSES, 'status');
  const { limit, cursor } = pagination(ctx.query);
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'admin.reports.read',
    targetType: 'report_queue',
    targetId: null,
    meta: { role: ctx.role, status }
  });
  const result = await ctx.repos.safety.listReports({ status, limit, cursor });
  return {
    items: (result.items || []).map(report => ({
      id: pick(report, 'id'),
      reporterId: pick(report, 'reporterId', 'reporter_id'),
      targetUserId: pick(report, 'targetUserId', 'target_user_id'),
      matchId: pick(report, 'matchId', 'match_id') || null,
      dateId: pick(report, 'dateId', 'date_id') || null,
      reason: pick(report, 'reason'),
      status: pick(report, 'status'),
      detail: pick(report, 'detail') || null,
      evidence: Array.isArray(report.evidence) ? report.evidence : [],
      createdAt: pick(report, 'createdAt', 'created_at') || null
    })),
    nextCursor: result.nextCursor || null
  };
}

async function getReportById(repos, reportId) {
  if (typeof repos.safety.getReport === 'function') {
    const report = await repos.safety.getReport(reportId);
    if (report) return report;
  }
  const listed = await repos.safety.listReports({ status: 'open', limit: 50 });
  const found = (listed.items || []).find(item => pick(item, 'id') === reportId);
  if (found) return found;
  const reviewing = await repos.safety.listReports({ status: 'reviewing', limit: 50 });
  return (reviewing.items || []).find(item => pick(item, 'id') === reportId) || null;
}

async function resolveReport(ctx) {
  const reportId = assertUuid(ctx.params.id, 'id');
  const body = ctx.body || {};
  const action = assertEnum(body.action, REPORT_ACTIONS, 'action');
  const reason = body.reason === undefined || body.reason === null
    ? null
    : assertString(body.reason, 'reason', { min: 0, max: 500 });
  const report = await getReportById(ctx.repos, reportId);
  if (!report) throw new ApiError('NOT_FOUND', '举报不存在');
  const status = pick(report, 'status');
  if (status === 'actioned' || status === 'dismissed') {
    throw new ApiError('CONFLICT', '举报已处置');
  }

  let scope = null;
  if (body.scope !== undefined && body.scope !== null) scope = assertEnum(body.scope, BAN_SCOPES, 'scope');
  let endsAt = null;
  if (body.endsAt !== undefined && body.endsAt !== null) {
    endsAt = assertIsoDateTime(body.endsAt, 'endsAt').toISOString();
  }

  let ban = null;
  if (action === 'suspend' || action === 'ban') {
    if (action === 'ban' && ctx.role !== 'admin') {
      throw new ApiError('FORBIDDEN', '永久封禁仅 admin 可执行');
    }
    const targetUserId = pick(report, 'targetUserId', 'target_user_id');
    const resolvedScope = scope || (action === 'suspend' ? 'matching' : 'all');
    const resolvedEndsAt = endsAt !== undefined && endsAt !== null
      ? endsAt
      : (action === 'suspend'
        ? new Date(ctx.clock().getTime() + 7 * 24 * 3600_000).toISOString()
        : null);
    ban = await ctx.repos.safety.createBan({
      userId: targetUserId,
      scope: resolvedScope,
      reason,
      startsAt: ctx.clock().toISOString(),
      endsAt: resolvedEndsAt,
      actorId: ctx.userId
    });
    if (resolvedScope === 'login' || resolvedScope === 'all') {
      try {
        await ctx.repos.users.setStatus({ userId: targetUserId, status: 'suspended' });
      } catch (error) {
        if (!error || error.code !== 'NOT_FOUND') throw error;
      }
    }
  }

  const resolved = await ctx.repos.safety.resolveReport({
    reportId,
    action,
    reason,
    actorId: ctx.userId
  });

  for (const userId of [pick(report, 'reporterId', 'reporter_id'), pick(report, 'targetUserId', 'target_user_id')]) {
    if (!userId) continue;
    await notify(ctx.repos, ctx.logger, {
      userId,
      type: 'system',
      title: '举报已处理',
      body: '平台已根据社区规则处理该举报。',
      payload: { reportId }
    });
  }
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'admin.report.resolve',
    targetType: 'report',
    targetId: reportId,
    meta: { action, scope: ban ? pick(ban, 'scope') : null, role: ctx.role }
  });

  return {
    reportId,
    status: pick(resolved, 'status') || (action === 'dismiss' ? 'dismissed' : 'actioned'),
    action
  };
}

module.exports = { listReviews, reviewDecision, listAdminReports, resolveReport };
