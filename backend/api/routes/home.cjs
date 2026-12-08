'use strict';

/**
 * 路由：首页聚合
 * 契约：MVP_CONTRACT.md §9.6
 */

const { MATCH_STATUSES, DATE_STATUSES } = require('../../core/constants.cjs');
const {
  buildMatchSummary,
  isPublished,
  listDatesCompat,
  pick,
  peerIdOf,
  resolveDateStart
} = require('../services.cjs');
const { onboardingState } = require('./core.cjs');

function eligibilityFrom({ profile, user }) {
  const admission = (profile && profile.admission) || {};
  const reviewStatus = pick(user || {}, 'reviewStatus', 'review_status') || 'not_required';
  const canMatch = Boolean(admission.eligible)
    && pick(user || {}, 'status') === 'active'
    && reviewStatus !== 'pending'
    && reviewStatus !== 'rejected';
  return {
    canMatch,
    reason: admission.reason || (canMatch ? 'pass' : 'not_eligible'),
    reviewStatus
  };
}

/** 供 /api/home 与 /api/matches/opt-in 复用：能否进入本周匹配池。 */
async function computeEligibility(ctx) {
  const { profile } = await onboardingState(ctx);
  return eligibilityFrom({ profile, user: ctx.user || {} });
}

/** 配对初筛通过、分身替用户去聊时缺资料，会在首页露出「和分身的对话」入口。 */
async function pendingAgentQuestion(repos, userId) {
  if (!repos.agent || typeof repos.agent.listThreads !== 'function') return null;
  try {
    const result = await repos.agent.listThreads({ userId, limit: 10 });
    const candidates = (result.items || []).filter(row => row
      && row.origin === 'match'
      && row.status === 'open'
      && !row.hasOwnerReply
      && row.lastMessage
      && row.lastMessage.role === 'agent');
    for (const item of candidates) {
      // 配对已结束（declined/cancelled/expired…）的旧线程不再打扰
      if (!item.matchId || typeof repos.matching.getMatch !== 'function') continue;
      const match = await repos.matching.getMatch(item.matchId);
      const status = pick(match || {}, 'status');
      if (![MATCH_STATUSES.PENDING_DIALOGUE, MATCH_STATUSES.DIALOGUE_RUNNING].includes(status)) continue;
      return {
        threadId: item.id,
        title: item.title || '和分身的对话',
        question: String(item.lastMessage.content || ''),
        updatedAt: item.updatedAt || null
      };
    }
    return null;
  } catch (error) {
    return null;
  }
}

async function getHome(ctx) {
  const { profile, onboarding, active } = await onboardingState(ctx);
  const user = ctx.user || {};
  const eligibility = eligibilityFrom({ profile, user });

  let matchSummary = null;
  const current = await ctx.repos.matching.getCurrentMatch(ctx.userId);
  if (current && isPublished(current)) {
    matchSummary = await buildMatchSummary({ repos: ctx.repos, match: current, viewerId: ctx.userId });
  }

  const upcomingResult = await listDatesCompat(ctx.repos, {
    userId: ctx.userId,
    scope: 'upcoming',
    limit: 5
  });
  const upcoming = [];
  for (const date of upcomingResult.items || []) {
    if (pick(date, 'status') !== DATE_STATUSES.CONFIRMED) continue;
    const match = await ctx.repos.matching.getMatch(pick(date, 'matchId', 'match_id'));
    const peer = match
      ? await ctx.repos.profiles.getProjection({
        viewerId: ctx.userId,
        targetUserId: peerIdOf(match, ctx.userId),
        stage: 'match_card'
      }).catch(() => null)
      : null;
    upcoming.push({
      id: pick(date, 'id'),
      matchId: pick(date, 'matchId', 'match_id'),
      status: pick(date, 'status'),
      startAt: startIso(date),
      peer: peer ? { userId: peer.userId, displayName: peer.displayName, ageBand: peer.ageBand, city: peer.city } : null
    });
  }

  const completedResult = await listDatesCompat(ctx.repos, {
    userId: ctx.userId,
    scope: 'completed',
    limit: 20
  });
  const pendingFeedback = [];
  for (const date of completedResult.items || []) {
    if (![DATE_STATUSES.COMPLETED, DATE_STATUSES.NO_SHOW].includes(pick(date, 'status'))) continue;
    const feedback = await ctx.repos.feedback.getByDateAndUser({ dateId: pick(date, 'id'), userId: ctx.userId });
    if (feedback) continue;
    const match = await ctx.repos.matching.getMatch(pick(date, 'matchId', 'match_id'));
    pendingFeedback.push({
      dateId: pick(date, 'id'),
      matchId: pick(date, 'matchId', 'match_id'),
      status: pick(date, 'status'),
      peerDisplayName: match
        ? (await ctx.repos.profiles.getProjection({
          viewerId: ctx.userId,
          targetUserId: peerIdOf(match, ctx.userId),
          stage: 'match_card'
        }).catch(() => null) || {}).displayName || null
        : null
    });
  }

  const unread = await ctx.repos.notifications.countUnread(ctx.userId);
  const agentQuestion = await pendingAgentQuestion(ctx.repos, ctx.userId);
  const displayName = profile.fields && profile.fields.display_name && profile.fields.display_name.status === 'answered'
    ? profile.fields.display_name.value
    : null;

  const actions = [];
  if (!profile.onboardingCompleted) {
    actions.push({ type: 'complete_onboarding', sessionId: active ? active.id : null });
  }
  if (matchSummary) actions.push({ type: 'view_current_match', matchId: matchSummary.id });
  if (pendingFeedback.length > 0) actions.push({ type: 'submit_feedback', dateId: pendingFeedback[0].dateId });
  if (unread > 0) actions.push({ type: 'read_notifications' });

  return {
    me: { id: ctx.userId, displayName, role: ctx.role },
    onboarding,
    eligibility,
    match: matchSummary,
    agentQuestion,
    dates: { upcoming, pendingFeedback },
    notifications: { unread },
    actions
  };
}

function startIso(date) {
  const start = resolveDateStart(date);
  return start ? start.toISOString() : null;
}

module.exports = { getHome, computeEligibility, MATCH_STATUSES };
