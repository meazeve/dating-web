'use strict';

/**
 * 路由：匹配 / 表态 / 约会提案
 * 契约：MVP_CONTRACT.md §9.7
 */

const { MATCH_STATUSES, MATCH_ACTIVE_STATUSES, MATCH_TERMINAL_STATUSES, DATE_STATUSES, LIMITS, isoWeekKey } = require('../../core/constants.cjs');
const { ApiError } = require('../errors.cjs');
const {
  assertBoolean,
  assertEnum,
  assertInteger,
  assertIsoDateTime,
  assertString,
  assertUuid,
  parseLimit,
  queryValue
} = require('../validate.cjs');
const {
  assertParticipant,
  audit,
  buildDateView,
  buildMatchSummary,
  dateSummary,
  dialogueSummary,
  getMatchOr404,
  isPublished,
  isTerminal,
  notify,
  notImplemented,
  pagination,
  peerIdOf,
  peerProjection,
  pick,
  requireConsents
} = require('../services.cjs');
const { computeEligibility } = require('./home.cjs');

// ---------------- 主动结束匹配 ----------------
// 任一方都可以结束 mutual_yes 的匹配；若还有未完结的约会，一并取消，
// 避免留下「没有匹配、却有约会」的孤儿数据。结束后双方正常回到候选池。
async function closeMatch(ctx) {
  const match = await getMatchOr404(ctx.repos, ctx.params.id);
  assertParticipant(match, ctx.userId);
  const body = ctx.body || {};
  const reason = body.reason === undefined || body.reason === null
    ? 'user_left'
    : assertString(body.reason, 'reason', { min: 1, max: 200 });

  const current = pick(match, 'status');
  if (current === MATCH_STATUSES.CANCELLED) {
    return { matchId: match.id, status: current, replayed: true };
  }
  if (MATCH_TERMINAL_STATUSES.includes(current)) {
    throw new ApiError('STATE_INVALID', '匹配已结束', { status: current });
  }
  if (current !== MATCH_STATUSES.MUTUAL_YES) {
    throw new ApiError('STATE_INVALID', '只有双方已接受的匹配可以主动结束', { status: current });
  }

  if (ctx.repos.dates && typeof ctx.repos.dates.getByMatch === 'function') {
    const date = await ctx.repos.dates.getByMatch(match.id);
    const dateStatus = date && pick(date, 'status');
    if (date && ![DATE_STATUSES.COMPLETED, DATE_STATUSES.NO_SHOW, DATE_STATUSES.CANCELLED, DATE_STATUSES.EXPIRED].includes(dateStatus)) {
      try {
        await ctx.repos.dates.cancelDate({ dateId: pick(date, 'id'), reason: 'match_closed' });
      } catch (error) {
        if (!error || error.code !== 'CONFLICT') throw error;
      }
    }
  }

  let updated;
  try {
    updated = await ctx.repos.matching.updateMatchStatus({
      matchId: match.id,
      status: MATCH_STATUSES.CANCELLED,
      reason
    });
  } catch (error) {
    if (error && error.code === 'CONFLICT') throw new ApiError('STATE_INVALID', '匹配已结束');
    throw error;
  }

  const peerId = peerIdOf(match, ctx.userId);
  await notify(ctx.repos, ctx.logger, {
    userId: peerId,
    type: 'system',
    title: '对方结束了这段匹配',
    body: '这段匹配已结束，你们都可以继续匹配。',
    payload: { matchId: match.id, reason }
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'match.close',
    targetType: 'match',
    targetId: match.id,
    meta: { reason }
  });
  return { matchId: match.id, status: pick(updated, 'status') || MATCH_STATUSES.CANCELLED };
}

// ---------------- matching run（admin/ops） ----------------

async function runMatching(ctx) {
  if (!['admin', 'ops'].includes(ctx.role)) {
    throw new ApiError('FORBIDDEN', '需要 admin 或 ops 角色');
  }
  const body = ctx.body || {};
  const scope = body.scope === undefined ? 'all' : assertEnum(body.scope, ['all', 'user'], 'scope');
  const limit = body.limit === undefined ? 50 : assertInteger(body.limit, 'limit', 1, 50);
  const dryRun = body.dryRun === undefined ? false : assertBoolean(body.dryRun, 'dryRun');
  let userId = null;
  if (scope === 'user') {
    userId = assertUuid(body.userId, 'userId');
  }
  const matchingEngine = ctx.engines && ctx.engines.matching;
  if (!matchingEngine || typeof matchingEngine.run !== 'function') {
    throw notImplemented('匹配引擎');
  }
  const result = await matchingEngine.run({ scope, userId, limit, dryRun, requestId: ctx.requestId });
  return {
    runId: result.runId || (result.run && pick(result.run, 'id')) || null,
    status: result.status || 'succeeded',
    counts: result.counts || null,
    skipped: result.skipped || [],
    startedAt: result.startedAt || null,
    finishedAt: result.finishedAt || null
  };
}

// ---------------- 活跃匹配池（本周窗口） ----------------
// 产品决策：只有本周主动点「开始匹配」的用户才进候选池。

function currentWeekKey(ctx) {
  const at = typeof ctx.clock === 'function' ? ctx.clock() : new Date();
  return isoWeekKey(at);
}

async function getOptIn(ctx) {
  const weekKey = currentWeekKey(ctx);
  const row = typeof ctx.repos.matching.getWeeklyOptIn === 'function'
    ? await ctx.repos.matching.getWeeklyOptIn({ userId: ctx.userId, weekKey })
    : null;
  const pref = typeof ctx.repos.matching.getOptInPref === 'function'
    ? await ctx.repos.matching.getOptInPref({ userId: ctx.userId })
    : null;
  const eligibility = await computeEligibility(ctx);
  return {
    weekKey,
    optedIn: Boolean(row),
    optedInAt: row ? pick(row, 'optedInAt', 'opted_in_at') : null,
    // 自动每周报名偏好：不存在 = 新用户默认关闭
    autoWeekly: Boolean(pref && (pref.autoWeekly ?? pref.auto_weekly)),
    autoWeeklyUpdatedAt: pref ? pick(pref, 'updatedAt', 'updated_at') : null,
    eligibility
  };
}

/**
 * 点「开始匹配」= 立刻为自己跑一次 scope=user 匹配（产品确认 2026-12-07）。
 * 引擎里要跑 AI 分身对话（几十秒起），所以放后台执行，不阻塞本次响应；
 * 结果由前端轮询 /api/matches/current 与通知承接。
 * 冷却只防「重复点击刷 matching_run」，不做跨进程保证（单进程部署）。
 */
const SELF_RUN_COOLDOWN_MS = 60 * 1000;
const selfRunAt = new Map();
const pendingSelfRuns = new Map();

function pruneSelfRuns(nowMs) {
  if (selfRunAt.size < 1000) return;
  for (const [userId, at] of selfRunAt) {
    if (nowMs - at >= SELF_RUN_COOLDOWN_MS && !pendingSelfRuns.has(userId)) selfRunAt.delete(userId);
  }
}

function scheduleSelfMatchRun(ctx) {
  const engine = ctx.engines && ctx.engines.matching;
  if (!engine || typeof engine.run !== 'function') {
    return { triggered: false, reason: 'engine_unavailable' };
  }
  const nowMs = typeof ctx.clock === 'function' ? ctx.clock().getTime() : Date.now();
  const last = pendingSelfRuns.get(ctx.userId) ?? selfRunAt.get(ctx.userId);
  if (last !== undefined && (pendingSelfRuns.has(ctx.userId) || nowMs - last < SELF_RUN_COOLDOWN_MS)) {
    return {
      triggered: false,
      reason: 'cooldown',
      retryAfterMs: Math.max(0, SELF_RUN_COOLDOWN_MS - (nowMs - last)),
      acceptedAt: new Date(last).toISOString()
    };
  }
  selfRunAt.set(ctx.userId, nowMs);
  pendingSelfRuns.set(ctx.userId, nowMs);
  pruneSelfRuns(nowMs);
  setImmediate(() => {
    Promise.resolve().then(() => engine.run({
      scope: 'user',
      userId: ctx.userId,
      limit: 50,
      requestedBy: ctx.userId,
      requestId: ctx.requestId
    })).then(result => {
      if (ctx.logger && ctx.logger.info) {
        ctx.logger.info('matching.self_run_finished', {
          userId: ctx.userId,
          runId: result && result.runId,
          published: result && result.counts ? result.counts.matchesPublished : null
        });
      }
    }).catch(error => {
      selfRunAt.delete(ctx.userId);
      if (ctx.logger && ctx.logger.warn) {
        ctx.logger.warn('matching.self_run_failed', {
          userId: ctx.userId,
          code: error && error.code,
          message: error && error.message ? String(error.message).slice(0, 200) : undefined
        });
      }
    }).finally(() => {
      pendingSelfRuns.delete(ctx.userId);
    });
  });
  return { triggered: true, reason: null, acceptedAt: new Date(nowMs).toISOString() };
}

async function optIn(ctx) {
  const eligibility = await computeEligibility(ctx);
  if (!eligibility.canMatch) {
    throw new ApiError('ADMISSION_BLOCKED', '当前不满足入池条件，暂不能开始本周匹配', {
      reason: eligibility.reason
    });
  }
  if (typeof ctx.repos.matching.optInWeekly !== 'function') {
    throw notImplemented('活跃匹配池');
  }
  const body = ctx.body || {};
  // 可选：点「配对」时顺带把「自动报名」偏好写下来（前端默认勾选）。
  let autoWeekly = null;
  if (body.autoWeekly !== undefined && body.autoWeekly !== null) {
    autoWeekly = assertBoolean(body.autoWeekly, 'autoWeekly');
  }
  const weekKey = currentWeekKey(ctx);
  const row = await ctx.repos.matching.optInWeekly({ userId: ctx.userId, weekKey });
  let pref = null;
  if (autoWeekly !== null && typeof ctx.repos.matching.setOptInPref === 'function') {
    pref = await ctx.repos.matching.setOptInPref({ userId: ctx.userId, autoWeekly });
  }
  const run = scheduleSelfMatchRun(ctx);
  return {
    weekKey,
    optedIn: true,
    optedInAt: row ? pick(row, 'optedInAt', 'opted_in_at') : null,
    autoWeekly: autoWeekly !== null
      ? autoWeekly
      : null,
    autoWeeklyUpdatedAt: pref ? pick(pref, 'updatedAt', 'updated_at') : null,
    matchRun: run
  };
}

/**
 * 报名偏好（自动每周进入配对池）。
 * 新用户默认关闭：没有记录 = false。只影响调度器每周一是否自动报名，不改变本周报名。
 */
async function updateOptInSettings(ctx) {
  const body = ctx.body || {};
  const autoWeekly = assertBoolean(body.autoWeekly, 'autoWeekly');
  if (typeof ctx.repos.matching.setOptInPref !== 'function') {
    throw notImplemented('报名偏好');
  }
  const row = await ctx.repos.matching.setOptInPref({ userId: ctx.userId, autoWeekly });
  return {
    autoWeekly: Boolean(row && (row.autoWeekly ?? row.auto_weekly)),
    updatedAt: row ? pick(row, 'updatedAt', 'updated_at') : null
  };
}


// ---------------- 读取 ----------------

function matchingStatus(run, published) {
  if (!run) return null;
  const counts = run.counts || {};
  let status;
  if (run.status === 'running') status = 'running';
  else if (run.status === 'failed') status = 'failed';
  else if (run.status !== 'succeeded') return null;
  else if (published) status = 'published';
  else if (counts.dialoguesNoConsent > 0) status = 'completed_without_recommendation';
  else if (counts.dialoguesFailed > 0) status = 'failed';
  else if (counts.dialoguesStarted > 0 || counts.matchesPublished > 0) status = 'completed_without_recommendation';
  else status = 'no_candidate';
  const messages = {
    running: '分身正在沟通，请稍候',
    completed_without_recommendation: '本轮沟通已结束，暂未形成见面建议',
    no_candidate: '暂无合适候选，请稍后再试',
    failed: '本轮匹配未能完成，请稍后重试',
    published: '已生成见面建议，请查看匹配结果'
  };
  return {
    status,
    message: messages[status],
    startedAt: pick(run, 'startedAt', 'started_at', 'createdAt', 'created_at') || null,
    finishedAt: pick(run, 'finishedAt', 'finished_at') || null
  };
}

async function getCurrent(ctx) {
  const match = await ctx.repos.matching.getCurrentMatch(ctx.userId);
  const run = typeof ctx.repos.matching.getLatestRunForUser === 'function'
    ? await ctx.repos.matching.getLatestRunForUser(ctx.userId)
    : null;
  const published = Boolean(match && isPublished(match));
  let matching = matchingStatus(run, published);
  // 进行中的配对不展示对方身份，但要让本人知道「还在聊 / 在等你补充资料」。
  if (match && !published) {
    const status = pick(match, 'status');
    if (status === MATCH_STATUSES.PENDING_DIALOGUE || status === MATCH_STATUSES.DIALOGUE_RUNNING) {
      const waitingOwner = pick(match, 'closeReason', 'close_reason') === 'dialogue_waiting_owner';
      matching = {
        status: waitingOwner ? 'waiting_owner' : 'running',
        message: waitingOwner
          ? '分身想问你几个问题，去「我的分身 → 对话记录」回复后继续'
          : '分身正在沟通，请稍候',
        startedAt: pick(match, 'createdAt', 'created_at') || null,
        finishedAt: null
      };
    }
  }
  return {
    match: published ? await buildMatchSummary({ repos: ctx.repos, match, viewerId: ctx.userId }) : null,
    matching
  };
}

/** 暂停等本人补充资料时，「记录」里直接露出分身提问并点进对话。 */
async function waitingOwnerThreads(repos, userId) {
  const map = new Map();
  if (!repos.agent || typeof repos.agent.listThreads !== 'function') return map;
  try {
    const result = await repos.agent.listThreads({ userId, limit: 20 });
    for (const row of result.items || []) {
      if (!row || !row.matchId) continue;
      if (row.origin !== 'match' || row.status !== 'open' || row.hasOwnerReply) continue;
      if (!row.lastMessage || row.lastMessage.role !== 'agent') continue;
      map.set(row.matchId, row);
    }
  } catch (error) {
    return map;
  }
  return map;
}

async function listMatches(ctx) {
  const status = queryValue(ctx.query, 'status') || 'all';
  if (!['all', 'active', 'closed'].includes(status)) {
    throw new ApiError('VALIDATION_ERROR', 'status 必须是 all|active|closed', { field: 'status' });
  }
  const { limit, cursor } = pagination(ctx.query);
  const statuses = status === 'all' ? undefined : status === 'active' ? MATCH_ACTIVE_STATUSES : MATCH_TERMINAL_STATUSES;
  const result = await ctx.repos.matching.listMatches({ userId: ctx.userId, status: statuses, limit, cursor });
  const privileged = ['admin', 'ops'].includes(ctx.role);
  const threadMap = privileged ? new Map() : await waitingOwnerThreads(ctx.repos, ctx.userId);
  const items = [];
  for (const match of result.items || []) {
    if (privileged) {
      items.push(await buildMatchSummary({ repos: ctx.repos, match, viewerId: ctx.userId }));
      continue;
    }
    if (isPublished(match) && pick(match, 'publishedAt', 'published_at')) {
      items.push(await buildMatchSummary({ repos: ctx.repos, match, viewerId: ctx.userId }));
      continue;
    }
    // 进行中（含暂停等本人补充资料）：只露状态，不露对方与对话内容。
    const matchStatus = pick(match, 'status');
    if (matchStatus !== MATCH_STATUSES.PENDING_DIALOGUE && matchStatus !== MATCH_STATUSES.DIALOGUE_RUNNING) continue;
    const closeReason = pick(match, 'closeReason', 'close_reason') || null;
    const thread = closeReason === 'dialogue_waiting_owner' ? threadMap.get(match.id) : null;
    items.push({
      id: match.id,
      status: matchStatus,
      createdAt: pick(match, 'createdAt', 'created_at') || null,
      publishedAt: null,
      closeReason,
      ownerThread: thread
        ? {
          id: thread.id,
          title: '和分身的对话',
          question: String(thread.lastMessage.content || '').slice(0, 200),
          updatedAt: thread.updatedAt || null
        }
        : null,
      peer: null,
      myDecision: 'pending',
      peerDecision: null,
      score: null,
      reasons: [],
      dialogue: null,
      date: null,
      inProgress: true
    });
  }
  return { items, nextCursor: result.nextCursor || null };
}

async function getMatch(ctx) {
  const match = await getMatchOr404(ctx.repos, ctx.params.id);
  const privileged = ['admin', 'ops'].includes(ctx.role);
  const viewerIsParticipant = assertParticipantOrNull(match, ctx.userId);
  if (!viewerIsParticipant && !privileged) {
    throw new ApiError('NOT_FOUND', '匹配不存在');
  }
  if ((!isPublished(match) || !pick(match, 'publishedAt', 'published_at')) && !privileged) {
    throw new ApiError('NOT_FOUND', '匹配不存在');
  }

  // 决策辅助视角：「a」= 当前用户是 user_a；非参与者（admin/ops 审阅）用 includeAll 看全量。
  const viewerSide = pick(match, 'user_a', 'userA') === ctx.userId ? 'a' : 'b';
  const includeAll = privileged && !viewerIsParticipant;

  const peerId = peerIdOf(match, ctx.userId);
  const revealed = [MATCH_STATUSES.MUTUAL_YES, MATCH_STATUSES.COMPLETED].includes(pick(match, 'status'));
  const peer = await peerProjection(ctx.repos, ctx.userId, peerId, revealed ? 'after_mutual' : 'match_card');

  const decisions = await ctx.repos.matching.getDecisions(match.id);
  const mine = decisions.find(decision => pick(decision, 'userId', 'user_id') === ctx.userId);
  const theirs = decisions.find(decision => pick(decision, 'userId', 'user_id') === peerId);
  const myDecision = mine ? pick(mine, 'decision') : 'pending';
  const peerVisible = isTerminal(match) || myDecision !== 'pending';

  const dialogue = await dialogueSummary(ctx.repos, match.id, {
    viewerSide: viewerIsParticipant ? viewerSide : null,
    includeAll
  });
  let messages = [];
  if (dialogue && ctx.repos.dialogue.listMessages) {
    const session = await ctx.repos.dialogue.getSession(match.id);
    if (session) {
      const rows = await ctx.repos.dialogue.listMessages({ sessionId: pick(session, 'id'), limit: 100 });
      // 红娘只在后台/分身之间工作；旧会话里残留的 moderator 消息一律不展示给用户。
      messages = (rows || [])
        .filter(row => pick(row, 'speaker') !== 'moderator')
        .map(row => ({
          round: pick(row, 'round'),
          speaker: pick(row, 'speaker'),
          content: pick(row, 'content'),
          createdAt: pick(row, 'createdAt', 'created_at')
        }));
    }
  }

  const date = await ctx.repos.dates.getByMatch(match.id);
  const dateView = date ? await buildDateView({ repos: ctx.repos, date, viewerId: ctx.userId }) : null;
  let feedback = { mine: null, peerSubmitted: false };
  if (date && ctx.repos.feedback) {
    const dateId = pick(date, 'id');
    const own = await ctx.repos.feedback.getByDateAndUser({ dateId, userId: ctx.userId });
    const peerFeedback = await ctx.repos.feedback.getByDateAndUser({ dateId, userId: peerId });
    feedback = { mine: own || null, peerSubmitted: Boolean(peerFeedback) };
  }

  if (privileged && !viewerIsParticipant) {
    await audit(ctx.repos, ctx.logger, {
      actorId: ctx.userId,
      action: 'admin.match.read',
      targetType: 'match',
      targetId: match.id,
      meta: { role: ctx.role }
    });
  }

  const meDisplayName = viewerIsParticipant ? await ownDisplayName(ctx.repos, ctx.userId) : null;

  return {
    match: {
      id: match.id,
      status: pick(match, 'status'),
      score: pick(match, 'score') === undefined ? null : pick(match, 'score'),
      reasons: Array.isArray(match.reasons) ? match.reasons : [],
      decisionDueAt: pick(match, 'decisionDueAt', 'decision_due_at') || null
    },
    /* side/displayName 只给参与者：对话转录按用户名署名，不再用 A/B 代号。 */
    me: {
      userId: ctx.userId,
      decision: myDecision,
      side: viewerIsParticipant ? viewerSide : null,
      displayName: meDisplayName
    },
    peer,
    dialogue: dialogue
      ? {
        status: dialogue.status,
        rounds: dialogue.rounds,
        summary: dialogue.summary,
        reasons: dialogue.reasons || [],
        criteria: dialogue.criteria || [],
        decisionSupport: dialogue.decisionSupport || null,
        agentConsent: dialogue.agentConsent || null,
        thinking: viewerIsParticipant ? (dialogue.thinking || []) : [],
        messages
      }
      : null,
    date: dateView,
    feedback
  };
}

function assertParticipantOrNull(match, userId) {
  try {
    assertParticipant(match, userId);
    return true;
  } catch {
    return false;
  }
}

/** 对话转录要按用户名署名：只取本人已答的显示名，取不到就留空。 */
async function ownDisplayName(repos, userId) {
  if (!repos.profiles || typeof repos.profiles.getOwn !== 'function') return null;
  try {
    const profile = await repos.profiles.getOwn(userId);
    const field = profile && profile.fields && profile.fields.display_name;
    return field && field.status === 'answered' ? field.value : null;
  } catch {
    return null;
  }
}

// ---------------- 表态 ----------------

async function decide(ctx) {
  const match = await getMatchOr404(ctx.repos, ctx.params.id);
  assertParticipant(match, ctx.userId);
  const body = ctx.body || {};
  const decision = assertEnum(body.decision, ['accept', 'decline'], 'decision');
  const reason = body.reason === undefined || body.reason === null
    ? null
    : assertString(body.reason, 'reason', { min: 0, max: 200 });

  const before = await ctx.repos.matching.getDecisions(match.id);
  const mineBefore = before.find(row => pick(row, 'userId', 'user_id') === ctx.userId);
  // 发布时仓储会预置一行 pending；pending 不是"已表态"，不能据此拒绝。
  if (mineBefore && pick(mineBefore, 'decision') !== 'pending') {
    if (pick(mineBefore, 'decision') !== decision) {
      throw new ApiError('DECISION_CLOSED', '已提交过不同表态');
    }
    return decisionResult(ctx, match, { replayed: true });
  }
  if (isTerminal(match)) throw new ApiError('DECISION_CLOSED', '该匹配已结束');
  if (pick(match, 'status') !== MATCH_STATUSES.AWAITING_DECISION) {
    throw new ApiError('MATCH_NOT_ACTIVE', '匹配尚未发布或不在可表态状态');
  }

  const expiresAt = pick(match, 'decisionDueAt', 'decision_due_at') || null;
  try {
    await ctx.repos.matching.setDecision({
      matchId: match.id,
      userId: ctx.userId,
      decision,
      reason,
      expiresAt
    });
  } catch (error) {
    if (error && error.code === 'CONFLICT') {
      throw new ApiError('DECISION_CLOSED', '该匹配已结束或已表态');
    }
    if (error && error.code === 'NOT_FOUND') throw new ApiError('NOT_FOUND', '匹配不存在');
    throw error;
  }

  const decisions = await ctx.repos.matching.getDecisions(match.id);
  const peerId = peerIdOf(match, ctx.userId);
  const mine = decisions.find(row => pick(row, 'userId', 'user_id') === ctx.userId);
  const peer = decisions.find(row => pick(row, 'userId', 'user_id') === peerId);
  const myDecision = mine ? pick(mine, 'decision') : 'pending';
  const peerDecision = peer ? pick(peer, 'decision') : 'pending';

  let nextStatus = pick(match, 'status');
  let mutual = false;
  let next = null;
  let dateId = null;

  if (myDecision === 'accept' && peerDecision === 'accept') {
    try {
      const updated = await ctx.repos.matching.updateMatchStatus({
        matchId: match.id,
        status: MATCH_STATUSES.MUTUAL_YES,
        reason: 'mutual_accept'
      });
      nextStatus = pick(updated, 'status') || MATCH_STATUSES.MUTUAL_YES;
    } catch (error) {
      if (!error || error.code !== 'CONFLICT') throw error;
      nextStatus = MATCH_STATUSES.MUTUAL_YES;
    }
    mutual = true;
    next = 'date_proposals';
    const date = await ensureDate(ctx.repos, match.id, ctx.logger);
    dateId = date ? pick(date, 'id') : null;
    for (const userId of [match.userA || pick(match, 'user_a'), match.userB || pick(match, 'user_b')]) {
      await notify(ctx.repos, ctx.logger, {
        userId,
        type: 'mutual_yes',
        title: '你们都想见面',
        body: '去商量第一次见面吧。',
        payload: { matchId: match.id, dateId }
      });
    }
  } else if (myDecision === 'decline' || peerDecision === 'decline') {
    try {
      const updated = await ctx.repos.matching.updateMatchStatus({
        matchId: match.id,
        status: MATCH_STATUSES.DECLINED,
        reason: 'declined'
      });
      nextStatus = pick(updated, 'status') || MATCH_STATUSES.DECLINED;
    } catch (error) {
      if (!error || error.code !== 'CONFLICT') throw error;
      nextStatus = MATCH_STATUSES.DECLINED;
    }
    next = 'closed';
    for (const userId of [match.userA || pick(match, 'user_a'), match.userB || pick(match, 'user_b')]) {
      await notify(ctx.repos, ctx.logger, {
        userId,
        type: 'match_declined',
        title: '本次匹配结束',
        body: '这次没有继续，下一轮匹配再见。',
        payload: { matchId: match.id }
      });
    }
  } else {
    await notify(ctx.repos, ctx.logger, {
      userId: peerId,
      type: 'decision_needed',
      title: '对方已表态',
      body: '去看看吧。',
      payload: { matchId: match.id }
    });
  }

  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'match.decision',
    targetType: 'match',
    targetId: match.id,
    meta: { decision, status: nextStatus }
  });

  return {
    matchId: match.id,
    status: nextStatus,
    myDecision,
    peerDecision: mutual || nextStatus === MATCH_STATUSES.DECLINED ? peerDecision : (peerDecision === 'pending' ? 'pending' : peerDecision),
    mutual,
    next,
    dateId,
    replayed: false
  };
}

async function decisionResult(ctx, match, opts) {
  const decisions = await ctx.repos.matching.getDecisions(match.id);
  const peerId = peerIdOf(match, ctx.userId);
  const mine = decisions.find(row => pick(row, 'userId', 'user_id') === ctx.userId);
  const peer = decisions.find(row => pick(row, 'userId', 'user_id') === peerId);
  const myDecision = mine ? pick(mine, 'decision') : 'pending';
  const mutual = pick(match, 'status') === MATCH_STATUSES.MUTUAL_YES
    || (myDecision === 'accept' && peer && pick(peer, 'decision') === 'accept');
  const date = await ctx.repos.dates.getByMatch(match.id);
  const status = pick(match, 'status');
  // 业务重放：mutual 之后下一步是提案；只有已结束的匹配才是 closed；单方已表态等待对方为 null。
  const next = mutual
    ? 'date_proposals'
    : ([MATCH_STATUSES.DECLINED, MATCH_STATUSES.EXPIRED, MATCH_STATUSES.CANCELLED, MATCH_STATUSES.COMPLETED].includes(status)
      ? 'closed'
      : null);
  return {
    matchId: match.id,
    status,
    myDecision,
    peerDecision: peer ? pick(peer, 'decision') : 'pending',
    mutual,
    next,
    dateId: date ? pick(date, 'id') : null,
    replayed: Boolean(opts && opts.replayed)
  };
}

/**
 * mutual_yes 后「预建」约会记录：Lane A 仓储没有 ensureDateForMatch，也不接受
 * proposerId=null 的空提案。这里只做「有就返回、没有就等提案时再建」，
 * 不伪造日期，也不让预建失败回滚已经成立的 mutual_yes。
 */
async function ensureDate(repos, matchId, logger) {
  try {
    if (typeof repos.dates.ensureDateForMatch === 'function') {
      return await repos.dates.ensureDateForMatch({ matchId });
    }
    return await repos.dates.getByMatch(matchId);
  } catch (error) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn('约会记录预建失败（等待提案时创建）', { code: error && error.code });
    }
    return null;
  }
}

// ---------------- 约会提案 ----------------

async function createProposals(ctx) {
  const match = await getMatchOr404(ctx.repos, ctx.params.id);
  assertParticipant(match, ctx.userId);
  if (pick(match, 'status') !== MATCH_STATUSES.MUTUAL_YES) {
    throw new ApiError('MATCH_NOT_ACTIVE', '只有 mutual_yes 的匹配可以提案');
  }
  await requireConsents(ctx, ['terms', 'privacy']);

  const body = ctx.body || {};
  const rawProposals = body.proposals;
  if (!Array.isArray(rawProposals)) {
    throw new ApiError('VALIDATION_ERROR', 'proposals 必须是数组', { field: 'proposals' });
  }
  const min = await ctx.config.getNumber('date.proposals_min', 'min', LIMITS.DATE_PROPOSALS_MIN);
  const max = await ctx.config.getNumber('date.proposals_max', 'max', LIMITS.DATE_PROPOSALS_MAX);
  if (rawProposals.length < min || rawProposals.length > max) {
    throw new ApiError('DATE_INVALID', '一次需要 ' + min + '-' + max + ' 个方案', { field: 'proposals' });
  }
  const leadHours = LIMITS.DATE_LEAD_TIME_MIN_HOURS;
  const now = ctx.clock();
  const proposals = rawProposals.map((raw, index) => {
    const prefix = 'proposals[' + index + ']';
    const startAt = assertIsoDateTime(raw && raw.startAt, prefix + '.startAt');
    const endAt = assertIsoDateTime(raw && raw.endAt, prefix + '.endAt');
    if (endAt.getTime() <= startAt.getTime()) {
      throw new ApiError('DATE_INVALID', prefix + ' 结束时间必须晚于开始时间', { field: prefix });
    }
    const durationMinutes = (endAt.getTime() - startAt.getTime()) / 60000;
    if (durationMinutes < LIMITS.DATE_DURATION_MIN_MINUTES || durationMinutes > LIMITS.DATE_DURATION_MAX_MINUTES) {
      throw new ApiError('DATE_INVALID', prefix + ' 时长必须是 30-240 分钟', { field: prefix });
    }
    if (startAt.getTime() < now.getTime() + leadHours * 3600_000) {
      throw new ApiError('DATE_INVALID', prefix + ' 开始时间至少晚于当前 2 小时', { field: prefix });
    }
    return {
      startAt: startAt.toISOString(),
      endAt: endAt.toISOString(),
      timezone: raw.timezone === undefined ? 'Asia/Shanghai' : assertString(raw.timezone, prefix + '.timezone', {
        min: 1,
        max: 64
      }),
      placeName: assertString(raw.placeName, prefix + '.placeName', { min: 1, max: 200 }),
      placeArea: assertString(raw.placeArea, prefix + '.placeArea', { min: 1, max: 200 }),
      placeNote: raw.placeNote === undefined || raw.placeNote === null
        ? null
        : assertString(raw.placeNote, prefix + '.placeNote', { min: 0, max: 200 })
    };
  });
  const note = body.note === undefined || body.note === null
    ? null
    : assertString(body.note, 'note', { min: 0, max: 200 });

  const existing = await ctx.repos.dates.getByMatch(match.id);
  if (existing) {
    const status = pick(existing, 'status');
    if (status === DATE_STATUSES.PROPOSED) {
      if (Array.isArray(existing.proposals) && existing.proposals.length > 0) {
        throw new ApiError('STATE_INVALID', '已提交过约会方案');
      }
    } else if (status === DATE_STATUSES.CANCELLED || status === DATE_STATUSES.EXPIRED) {
      // 契约 §9.7：取消/过期后可重新提案（PENDING_CONTRACT: RepositorySet 无 reopen 方法）
      if (typeof ctx.repos.dates.reopenForProposals !== 'function') {
        throw new ApiError('STATE_INVALID', '当前约会记录不可重新提案', { status });
      }
      await ctx.repos.dates.reopenForProposals({ dateId: pick(existing, 'id') });
    } else {
      throw new ApiError('STATE_INVALID', '已有进行中的约会', { status });
    }
  }

  let date;
  try {
    date = await ctx.repos.dates.createProposals({
      matchId: match.id,
      proposerId: ctx.userId,
      proposals,
      note
    });
  } catch (error) {
    if (error && error.code === 'CONFLICT') throw new ApiError('STATE_INVALID', '已提交过约会方案');
    if (error && error.code === 'STATE_INVALID') throw new ApiError('STATE_INVALID', '当前约会状态不可提案');
    throw error;
  }

  await notify(ctx.repos, ctx.logger, {
    userId: peerIdOf(match, ctx.userId),
    type: 'date_proposed',
    title: '收到新的约会方案',
    body: '去挑一个合适的时间吧。',
    payload: { matchId: match.id, dateId: pick(date, 'id') }
  });
  await audit(ctx.repos, ctx.logger, {
    actorId: ctx.userId,
    action: 'date.proposals',
    targetType: 'date',
    targetId: pick(date, 'id'),
    meta: { matchId: match.id, count: proposals.length }
  });

  return { date: await buildDateView({ repos: ctx.repos, date, viewerId: ctx.userId }) };
}

module.exports = {
  runMatching,
  getCurrent,
  getOptIn,
  optIn,
  updateOptInSettings,
  listMatches,
  getMatch,
  decide,
  closeMatch,
  createProposals,
  dateSummary,
  parseLimit
};
