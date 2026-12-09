'use strict';

/**
 * 路由：约会状态机 / 反馈
 * 契约：MVP_CONTRACT.md §9.7（dates） / §9.8
 */

const { DATE_STATUSES, FEEDBACK_SAFETY, WOULD_MEET_AGAIN } = require('../../core/constants.cjs');
const { ApiError } = require('../errors.cjs');
const {
  assertBoolean,
  assertEnum,
  assertInteger,
  assertString,
  assertUuid,
  queryValue
} = require('../validate.cjs');
const {
  assertParticipant,
  audit,
  buildDateView,
  getMatchOr404,
  notify,
  notifyModerators,
  pagination,
  peerIdOf,
  peerProjection,
  pick,
  resolveDateStart,
  listDatesCompat
} = require('../services.cjs');

async function loadDateForParticipant(ctx) {
  const date = await ctx.repos.dates.getDate(ctx.params.id);
  if (!date) throw new ApiError('NOT_FOUND', '约会不存在');
  const match = await getMatchOr404(ctx.repos, pick(date, 'matchId', 'match_id'));
  assertParticipant(match, ctx.userId);
  return { date, match };
}

async function listDates(ctx) {
  const scope = queryValue(ctx.query, 'scope');
  if (scope !== undefined && !['upcoming', 'completed', 'cancelled'].includes(scope)) {
    throw new ApiError('VALIDATION_ERROR', 'scope 必须是 upcoming|completed|cancelled', { field: 'scope' });
  }
  const { limit, cursor } = pagination(ctx.query);
  const result = await listDatesCompat(ctx.repos, { userId: ctx.userId, scope, limit, cursor });
  const items = [];
  for (const date of result.items || []) {
    items.push(await buildDateView({ repos: ctx.repos, date, viewerId: ctx.userId, withPeer: true }));
  }
  return { items, nextCursor: result.nextCursor || null };
}

async function getDate(ctx) {
  const { date } = await loadDateForParticipant(ctx);
  const view = await buildDateView({ repos: ctx.repos, date, viewerId: ctx.userId, withPeer: true });
  return { date: view, me: { checkin: null }, peer: view.peer };
}

async function selectProposal(ctx) {
  const { date, match } = await loadDateForParticipant(ctx);
  if (pick(date, 'status') !== DATE_STATUSES.PROPOSED) {
    throw new ApiError('STATE_INVALID', '当前约会状态不可选择方案', { status: pick(date, 'status') });
  }
  const proposerId = pick(date, 'proposerId', 'proposer_id');
  if (proposerId && proposerId === ctx.userId) {
    throw new ApiError('FORBIDDEN', '提案方不能选择自己的方案', { reason: 'proposer_cannot_select' });
  }
  const body = ctx.body || {};
  const proposalId = assertUuid(body.proposalId, 'proposalId');
  const proposals = Array.isArray(date.proposals) ? date.proposals : [];
  if (!proposals.some(proposal => pick(proposal, 'id') === proposalId)) {
    throw new ApiError('NOT_FOUND', '方案不存在', { field: 'proposalId' });
  }

  let updated;
  try {
    updated = await ctx.repos.dates.selectProposal({ dateId: pick(date, 'id'), userId: ctx.userId, proposalId });
  } catch (error) {
    if (error && error.code === 'STATE_INVALID') throw new ApiError('STATE_INVALID', '当前约会状态不可选择方案');
    throw error;
  }

  await notify(ctx.repos, ctx.logger, {
    userId: peerIdOf(match, ctx.userId),
    type: 'date_selected',
    title: '对方选择了一个约会方案',
    body: '请在 24 小时内确认。',
    payload: { matchId: pick(match, 'id'), dateId: pick(date, 'id'), proposalId }
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'date.select',
    targetType: 'date',
    targetId: pick(date, 'id'),
    meta: { proposalId }
  });
  return { date: await buildDateView({ repos: ctx.repos, date: updated, viewerId: ctx.userId }) };
}

async function confirmDate(ctx) {
  const { date, match } = await loadDateForParticipant(ctx);
  if (pick(date, 'status') !== DATE_STATUSES.SELECTED) {
    throw new ApiError('STATE_INVALID', '只有 selected 的约会可以确认', { status: pick(date, 'status') });
  }
  const proposerId = pick(date, 'proposerId', 'proposer_id');
  if (proposerId && proposerId !== ctx.userId) {
    throw new ApiError('FORBIDDEN', '只有提案方可以确认', { reason: 'only_proposer_can_confirm' });
  }
  const body = ctx.body || {};
  const confirmed = assertBoolean(body.confirm, 'confirm');

  if (!confirmed) {
    const cancelled = await ctx.repos.dates.cancelDate({ dateId: pick(date, 'id'), reason: 'proposer_declined' });
    try {
      await ctx.repos.matching.updateMatchStatus({
        matchId: pick(match, 'id'),
        status: 'mutual_yes',
        reason: 'date_cancelled'
      });
    } catch (error) {
      if (!error || error.code !== 'CONFLICT') ctx.logger.warn('回退匹配状态失败', { code: error && error.code });
    }
    await notify(ctx.repos, ctx.logger, {
      userId: peerIdOf(match, ctx.userId),
      type: 'system',
      title: '约会已取消',
      body: '可以重新提案。',
      payload: { matchId: pick(match, 'id'), dateId: pick(date, 'id') }
    });
    await audit(ctx.repos, ctx.logger, {
      actorId: ctx.userId,
      action: 'date.cancel',
      targetType: 'date',
      targetId: pick(date, 'id'),
      meta: { reason: 'proposer_declined' }
    });
    return { date: await buildDateView({ repos: ctx.repos, date: cancelled, viewerId: ctx.userId }) };
  }

  let updated;
  try {
    updated = await ctx.repos.dates.confirmDate({ dateId: pick(date, 'id'), userId: ctx.userId });
  } catch (error) {
    if (error && error.code === 'STATE_INVALID') throw new ApiError('STATE_INVALID', '当前约会状态不可确认');
    throw error;
  }
  for (const userId of [pick(match, 'userA', 'user_a'), pick(match, 'userB', 'user_b')]) {
    await notify(ctx.repos, ctx.logger, {
      userId,
      type: 'date_confirmed',
      title: '约会已确认',
      body: '记得在约会前后做安全签到。',
      payload: { matchId: pick(match, 'id'), dateId: pick(date, 'id') }
    });
  }
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'date.confirm',
    targetType: 'date',
    targetId: pick(date, 'id'),
    meta: { matchId: pick(match, 'id') }
  });
  return { date: await buildDateView({ repos: ctx.repos, date: updated, viewerId: ctx.userId }) };
}

async function cancelDate(ctx) {
  const { date, match } = await loadDateForParticipant(ctx);
  const status = pick(date, 'status');
  if (!['proposed', 'selected', 'confirmed'].includes(status)) {
    throw new ApiError('STATE_INVALID', '当前约会状态不可取消', { status });
  }
  let cancelled;
  try {
    cancelled = await ctx.repos.dates.cancelDate({ dateId: pick(date, 'id'), reason: 'user_cancelled' });
  } catch (error) {
    if (error && error.code === 'CONFLICT') throw new ApiError('STATE_INVALID', '当前约会状态不可取消', { status });
    throw error;
  }
  try {
    await ctx.repos.matching.updateMatchStatus({
      matchId: pick(match, 'id'),
      status: 'mutual_yes',
      reason: 'date_cancelled'
    });
  } catch (error) {
    if (!error || error.code !== 'CONFLICT') ctx.logger.warn('回退匹配状态失败', { code: error && error.code });
  }
  await notify(ctx.repos, ctx.logger, {
    userId: peerIdOf(match, ctx.userId),
    type: 'system',
    title: '约会已取消',
    body: '对方已取消本次约会，可以重新提案。',
    payload: { matchId: pick(match, 'id'), dateId: pick(date, 'id') }
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'date.cancel',
    targetType: 'date',
    targetId: pick(date, 'id'),
    meta: { reason: 'user_cancelled', fromStatus: status }
  });
  return { date: await buildDateView({ repos: ctx.repos, date: cancelled, viewerId: ctx.userId }) };
}

async function completeDate(ctx) {  const { date, match } = await loadDateForParticipant(ctx);
  if (pick(date, 'status') !== DATE_STATUSES.CONFIRMED) {
    throw new ApiError('STATE_INVALID', '只有 confirmed 的约会可以结案', { status: pick(date, 'status') });
  }
  const startAt = resolveDateStart(date);
  const now = ctx.clock();
  if (startAt && startAt.getTime() > now.getTime()) {
    throw new ApiError('STATE_INVALID', '约会尚未开始');
  }
  const body = ctx.body || {};
  const occurred = assertBoolean(body.occurred, 'occurred');
  const note = body.note === undefined || body.note === null
    ? null
    : assertString(body.note, 'note', { min: 0, max: 500 });

  let updated;
  try {
    updated = await ctx.repos.dates.completeDate({ dateId: pick(date, 'id'), userId: ctx.userId, occurred, note });
  } catch (error) {
    if (error && error.code === 'STATE_INVALID') throw new ApiError('STATE_INVALID', '当前约会状态不可结案');
    throw error;
  }
  try {
    await ctx.repos.matching.updateMatchStatus({
      matchId: pick(match, 'id'),
      status: 'completed',
      reason: occurred ? 'date_completed' : 'date_no_show'
    });
  } catch (error) {
    if (!error || error.code !== 'CONFLICT') ctx.logger.warn('匹配结案失败', { code: error && error.code });
  }
  for (const userId of [pick(match, 'userA', 'user_a'), pick(match, 'userB', 'user_b')]) {
    await notify(ctx.repos, ctx.logger, {
      userId,
      type: 'date_completed',
      title: '约会已完成',
      body: '可以提交你的反馈了。',
      payload: { matchId: pick(match, 'id'), dateId: pick(date, 'id') }
    });
    await notify(ctx.repos, ctx.logger, {
      userId,
      type: 'feedback_request',
      title: '说说这次见面',
      body: '反馈只用于改进匹配与安全保障。',
      payload: { dateId: pick(date, 'id') }
    });
  }
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'date.complete',
    targetType: 'date',
    targetId: pick(date, 'id'),
    meta: { occurred }
  });
  return {
    date: {
      id: pick(updated, 'id'),
      status: pick(updated, 'status'),
      completedAt: pick(updated, 'completedAt', 'completed_at')
    },
    feedbackDueAt: new Date(now.getTime() + 7 * 24 * 3600_000).toISOString()
  };
}

async function createFeedback(ctx) {
  const body = ctx.body || {};
  const dateId = assertUuid(body.dateId, 'dateId');
  const date = await ctx.repos.dates.getDate(dateId);
  if (!date) throw new ApiError('NOT_FOUND', '约会不存在', { field: 'dateId' });
  const match = await getMatchOr404(ctx.repos, pick(date, 'matchId', 'match_id'));
  assertParticipant(match, ctx.userId);

  const status = pick(date, 'status');
  if (status !== DATE_STATUSES.COMPLETED && status !== DATE_STATUSES.NO_SHOW) {
    throw new ApiError('STATE_INVALID', '约会结束后才能提交反馈', { status });
  }
  const met = assertBoolean(body.met, 'met');
  const safety = assertEnum(body.safety, FEEDBACK_SAFETY, 'safety');
  let wouldMeetAgain = null;
  if (met) {
    wouldMeetAgain = assertEnum(body.wouldMeetAgain, WOULD_MEET_AGAIN, 'wouldMeetAgain');
  } else if (body.wouldMeetAgain !== undefined && body.wouldMeetAgain !== null) {
    throw new ApiError('VALIDATION_ERROR', 'met=false 时 wouldMeetAgain 必须为 null', {
      field: 'wouldMeetAgain'
    });
  }
  const rating = body.rating === undefined || body.rating === null
    ? null
    : assertInteger(body.rating, 'rating', 1, 5);
  const note = body.note === undefined || body.note === null
    ? null
    : assertString(body.note, 'note', { min: 0, max: 2000 });

  const existing = await ctx.repos.feedback.getByDateAndUser({ dateId, userId: ctx.userId });
  if (existing) throw new ApiError('CONFLICT', '已提交过反馈');

  let feedback;
  try {
    feedback = await ctx.repos.feedback.create({
      dateId,
      userId: ctx.userId,
      met,
      safety,
      wouldMeetAgain,
      rating,
      note
    });
  } catch (error) {
    if (error && error.code === 'CONFLICT') throw new ApiError('CONFLICT', '已提交过反馈');
    throw error;
  }

  if (safety === 'unsafe') {
    await notifyModerators(ctx.repos, ctx.logger, {
      type: 'moderation',
      title: '收到不安全反馈',
      body: '有用户在约会反馈中标记不安全，请人工跟进。',
      payload: { dateId, matchId: pick(match, 'id') }
    });
  }
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'feedback.create',
    targetType: 'date',
    targetId: dateId,
    meta: { safety, met }
  });

  return {
    feedback: {
      id: pick(feedback, 'id'),
      dateId,
      met,
      safety,
      wouldMeetAgain,
      rating,
      createdAt: pick(feedback, 'createdAt', 'created_at')
    }
  };
}

async function listFeedback(ctx) {
  const { limit, cursor } = pagination(ctx.query);
  const result = await ctx.repos.feedback.listByUser({ userId: ctx.userId, limit, cursor });
  const items = [];
  for (const feedback of result.items || []) {
    const date = await ctx.repos.dates.getDate(pick(feedback, 'dateId', 'date_id'));
    let matchId = null;
    let peerDisplayName = null;
    let peerSubmitted = false;
    if (date) {
      matchId = pick(date, 'matchId', 'match_id');
      const match = await ctx.repos.matching.getMatch(matchId);
      if (match) {
        const peerId = peerIdOf(match, ctx.userId);
        const peer = await peerProjection(ctx.repos, ctx.userId, peerId, 'match_card');
        peerDisplayName = peer ? peer.displayName : null;
        // 只给结论：对方是否已反馈（不返回对方内容）
        if (typeof ctx.repos.feedback.getByDateAndUser === 'function') {
          const peerFeedback = await ctx.repos.feedback.getByDateAndUser({
            dateId: pick(feedback, 'dateId', 'date_id'),
            userId: peerId
          });
          peerSubmitted = Boolean(peerFeedback);
        }
      }
    }
    items.push({
      feedback,
      date: date
        ? { id: pick(date, 'id'), status: pick(date, 'status'), createdAt: pick(date, 'createdAt', 'created_at') }
        : null,
      matchId,
      peerDisplayName,
      peerSubmitted
    });
  }
  return { items, nextCursor: result.nextCursor || null };
}

module.exports = {
  listDates,
  getDate,
  selectProposal,
  confirmDate,
  cancelDate,
  completeDate,
  createFeedback,
  listFeedback,
  loadDateForParticipant
};
