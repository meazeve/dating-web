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
async function getMatches(repos, matchIds) {
  if (typeof repos.matching.getMatches === 'function') return repos.matching.getMatches(matchIds);
  return Promise.all(matchIds.map(matchId => repos.matching.getMatch(matchId)));
}

async function getProjections(repos, viewerId, targetUserIds) {
  if (typeof repos.profiles.getProjections === 'function') {
    return repos.profiles.getProjections({ viewerId, targetUserIds, stage: 'match_card' });
  }
  return Promise.all(targetUserIds.map(targetUserId => repos.profiles.getProjection({
    viewerId, targetUserId, stage: 'match_card'
  }).catch(() => null)));
}

async function pendingAgentQuestion(repos, userId) {
  if (!repos.agent || typeof repos.agent.listThreads !== 'function') return null;
  try {
    const result = await repos.agent.listThreads({ userId, limit: 10 });
    const candidates = (result.items || []).filter(row => row
      && row.origin === 'match'
      && row.status === 'open'
      && !row.hasOwnerReply
      && row.lastMessage
      && row.lastMessage.role === 'agent'
      && row.matchId);
    if (typeof repos.matching.getMatches !== 'function' && typeof repos.matching.getMatch !== 'function') return null;
    const matches = await getMatches(repos, candidates.map(item => item.matchId));
    for (let index = 0; index < candidates.length; index += 1) {
      const item = candidates[index];
      // 配对已结束（declined/cancelled/expired…）的旧线程不再打扰
      const status = pick(matches[index] || {}, 'status');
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
  const upcomingDates = (upcomingResult.items || [])
    .filter(date => pick(date, 'status') === DATE_STATUSES.CONFIRMED);
  const upcomingMatches = await getMatches(ctx.repos, [...new Set(
    upcomingDates.map(date => pick(date, 'matchId', 'match_id'))
  )]);
  const upcomingMatchesById = new Map(upcomingMatches
    .filter(Boolean)
    .map(match => [pick(match, 'id'), match]));
  const upcomingPeerIds = [...new Set(upcomingDates
    .map(date => upcomingMatchesById.get(pick(date, 'matchId', 'match_id')))
    .filter(Boolean)
    .map(match => peerIdOf(match, ctx.userId)))];
  const upcomingProjections = await getProjections(ctx.repos, ctx.userId, upcomingPeerIds);
  const upcomingProjectionsById = new Map(upcomingProjections
    .filter(Boolean)
    .map(peer => [peer.userId, peer]));
  const upcoming = upcomingDates.map(date => {
    const matchId = pick(date, 'matchId', 'match_id');
    const match = upcomingMatchesById.get(matchId);
    const peer = match ? upcomingProjectionsById.get(peerIdOf(match, ctx.userId)) : null;
    return {
      id: pick(date, 'id'),
      matchId,
      status: pick(date, 'status'),
      startAt: startIso(date),
      peer: peer ? { userId: peer.userId, displayName: peer.displayName, ageBand: peer.ageBand, city: peer.city } : null
    };
  });

  const completedResult = await listDatesCompat(ctx.repos, {
    userId: ctx.userId,
    scope: 'completed',
    limit: 20
  });
  const completedDates = (completedResult.items || [])
    .filter(date => [DATE_STATUSES.COMPLETED, DATE_STATUSES.NO_SHOW].includes(pick(date, 'status')));
  const feedbackResults = await Promise.all(completedDates.map(date =>
    ctx.repos.feedback.getByDateAndUser({ dateId: pick(date, 'id'), userId: ctx.userId })));
  const pendingDates = completedDates.filter((_date, index) => !feedbackResults[index]);
  const completedMatches = await getMatches(ctx.repos, [...new Set(
    pendingDates.map(date => pick(date, 'matchId', 'match_id'))
  )]);
  const completedMatchesById = new Map(completedMatches
    .filter(Boolean)
    .map(match => [pick(match, 'id'), match]));
  const completedPeerIds = [...new Set(pendingDates
    .map(date => completedMatchesById.get(pick(date, 'matchId', 'match_id')))
    .filter(Boolean)
    .map(match => peerIdOf(match, ctx.userId)))];
  const completedProjections = await getProjections(ctx.repos, ctx.userId, completedPeerIds);
  const completedProjectionsById = new Map(completedProjections
    .filter(Boolean)
    .map(peer => [peer.userId, peer]));
  const pendingFeedback = pendingDates.map(date => {
    const matchId = pick(date, 'matchId', 'match_id');
    const match = completedMatchesById.get(matchId);
    const peer = match ? completedProjectionsById.get(peerIdOf(match, ctx.userId)) : null;
    return {
      dateId: pick(date, 'id'),
      matchId,
      status: pick(date, 'status'),
      peerDisplayName: peer ? peer.displayName || null : null
    };
  });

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
