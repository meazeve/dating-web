'use strict';

/**
 * 匹配引擎（Lane C）。
 * 契约：docs/MVP_CONTRACT.md §11.3、§9.7、§4.2、§4.3、§5.2。
 *
 * 工厂：createMatchingEngine({ repositories, repos, llm, dialogue, config, clock, logger, requestId })
 *   - `repositories` 与 `repos` 同义（任务书写 repositories，契约 §11.1 写 repos），任一即可。
 *   - `dialogue` 可注入；未注入且 matching.require_dialogue=true 时不会发布 match。
 *   - 全部依赖注入：不读 env、不联网、不读全局时间（clock 注入）。
 *
 * 失败语义（写死，测试覆盖）：
 *   - 对话失败/超时：match 留在 `pending_dialogue`，counts.dialoguesFailed +1，等待重跑重试；
 *     不伪造 verdict、不发布。
 *   - 分身未双向同意：match 置终态 `declined`（close_reason=dialogue_no_mutual_consent），
 *     不发布、不通知；两人随即可与别人配对，该对不再重跑。
 *   - 仓储抛错：run 记录置 `failed` 并写 error（脱敏），异常继续向上抛给 API 层。
 */

const { MATCH_STATUSES, MATCH_TERMINAL_STATUSES, MATCH_RETRY_COOLDOWN_DAYS, DECISIONS, API_ERRORS, LIMITS, isoWeekKey } = require('../../core/constants.cjs');
const {
  SKIP_REASON, GATE_RESULT, readConfig, readConfigValue
} = require('./constants.cjs');
const { toProfile, projectPeer, auditSummary } = require('./profile.cjs');
const { checkAccountEligibility, banBlocksMatching } = require('./gate.cjs');
const { buildCandidateLists, candidateK } = require('./candidates.cjs');
const { splitPools, stableGreedy, clusterPools } = require('./batch.cjs');
const { scorePair } = require('./pair-score.cjs');

const DEFAULT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
const BLOCK_PREFLIGHT_MAX = 120;

function engineError(code, message) {
  const meta = API_ERRORS[code] || API_ERRORS.INTERNAL;
  const error = new Error(message || meta.message);
  error.code = code;
  error.http = meta.http;
  return error;
}

/** 周一 00:00:00Z —— 与 matching.cadence 的周口径一致（时区细节由调度层负责）。 */
function isoWeekStart(now) {
  const at = new Date(now.getTime());
  const day = at.getUTCDay(); // 0=Sun
  const diff = (day + 6) % 7;
  at.setUTCDate(at.getUTCDate() - diff);
  at.setUTCHours(0, 0, 0, 0);
  return at;
}

function normalizeScope(scope) {
  const value = scope === undefined || scope === null ? 'all' : String(scope);
  if (value !== 'all' && value !== 'user') throw engineError('VALIDATION_ERROR', 'scope must be all|user');
  return value;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null) return 50;
  const value = Number(limit);
  if (!Number.isInteger(value) || value < 1 || value > LIMITS.LIST_PAGE_SIZE_MAX) {
    throw engineError('VALIDATION_ERROR', 'limit must be an integer 1-50');
  }
  return value;
}

function createMatchingEngine(options = {}) {
  const repos = options.repositories || options.repos || null;
  if (repos && !repos.matching) throw new TypeError('repositories.matching is required when repositories are injected');
  const config = options.config || { get: () => undefined };
  const clock = options.clock || { now: () => new Date() };
  const logger = options.logger || DEFAULT_LOGGER;
  const dialogue = options.dialogue || options.dialogueEngine || null;
  const requireDialogue = options.requireDialogue !== undefined
    ? Boolean(options.requireDialogue)
    : (dialogue ? readConfigValue(config, 'matching.require_dialogue', true) !== false : false);

  const safety = (repos && repos.safety) || {};
  const notifications = (repos && repos.notifications) || {};
  /** 进程内 runId → 已成交 pairKey，用于无仓储/仓储缺 listMatchesByRun 时的幂等。 */
  const batchLedger = new Map();

  function now() {
    const value = clock.now();
    return value instanceof Date ? value : new Date(value);
  }

  function asProfile(raw, at) {
    if (raw && typeof raw === 'object' && Array.isArray(raw.genderPreference) &&
        Array.isArray(raw.answeredKeys) && raw.ageBand !== undefined) {
      return raw; // 已经是归一化画像
    }
    return toProfile(raw, { now: at || now() });
  }

  function pairKeyOf(userIdA, userIdB) {
    return userIdA < userIdB ? `${userIdA}|${userIdB}` : `${userIdB}|${userIdA}`;
  }

  function gateOptions() {
    const strictGender = (readConfigValue(config, 'matching.strict_gender_gate', { enabled: true }) || {}).enabled !== false;
    const minConfidence = readConfigValue(config, 'onboarding.admission_min_confidence', { min: LIMITS.HARD_GATE_MIN_CONFIDENCE });
    return {
      strictGender,
      minConfidence: Number(minConfidence && minConfidence.min !== undefined ? minConfidence.min : LIMITS.HARD_GATE_MIN_CONFIDENCE)
    };
  }

  async function isBlockedPair(userIdA, userIdB) {
    if (typeof safety.isBlocked !== 'function') return false;
    try {
      return Boolean(await safety.isBlocked({ userIdA, userIdB }));
    } catch (error) {
      logger.warn('matching.block_check_failed', { code: error && error.code });
      return true; // 查不到拉黑关系时保守：当作已拉黑，避免把可能的拉黑对配出去
    }
  }

  /** 预检拉黑对：O(n²)，demo 池规模可接受；超过阈值改为成交前逐对复核（见 commitPair）。 */
  async function precomputeBlocked(profiles) {
    const blocked = new Set();
    if (typeof safety.isBlocked !== 'function') return blocked;
    if (profiles.length > BLOCK_PREFLIGHT_MAX) {
      logger.warn('matching.block_preflight_skipped', { size: profiles.length });
      return blocked;
    }
    for (let i = 0; i < profiles.length; i += 1) {
      for (let j = i + 1; j < profiles.length; j += 1) {
        const a = profiles[i].userId;
        const b = profiles[j].userId;
        if (await isBlockedPair(a, b)) {
          blocked.add(a < b ? `${a}|${b}` : `${b}|${a}`);
        }
      }
    }
    return blocked;
  }

  async function run(input = {}) {
    if (!repos) throw engineError('VALIDATION_ERROR', 'run requires injected repositories');
    const scope = normalizeScope(input.scope);
    const limit = normalizeLimit(input.limit);
    const dryRun = Boolean(input.dryRun);
    if (scope === 'user' && typeof input.userId !== 'string') {
      throw engineError('VALIDATION_ERROR', 'scope=user requires userId');
    }

    const startedAt = now();
    const runRecord = await repos.matching.createRun({
      scope: scope === 'user' ? 'user' : 'all',
      requestedBy: input.requestedBy || null
    });
    const runId = runRecord && (runRecord.id || runRecord.runId);

    const counts = {
      candidates: 0,
      gatedOut: 0,
      dialoguesStarted: 0,
      dialoguesFailed: 0,
      dialoguesPaused: 0,
      dialoguesNoConsent: 0,
      matchesPublished: 0
    };
    const skipped = [];

    try {
      const poolLimit = Math.max(limit, Number(readConfig(config, 'matching.pool_limit', 200)) || 200);
      const at = now();
      let rawPool = await repos.matching.listEligiblePool({ limit: poolLimit });
      // 活跃匹配池：只有本周主动点「开始匹配」的用户才进候选（产品决策 2026-12-04）。
      // 仓储未实现 opt-in（旧夹具/旧 driver）时退回全池，保持兼容。
      if (typeof repos.matching.listWeeklyOptInUserIds === 'function') {
        const weekKey = isoWeekKey(at);
        const optedIn = new Set(await repos.matching.listWeeklyOptInUserIds({ weekKey }));
        rawPool = (Array.isArray(rawPool) ? rawPool : [])
          .filter(raw => optedIn.has(raw.userId || raw.user_id));
      }
      const profiles = (Array.isArray(rawPool) ? rawPool : []).map(raw => toProfile(raw, { now: at }));

      // 账号级硬停（status / 审核 / 准入 / 封禁 / 已有非终态 match / 周配额）
      const maleRequiresReview = (readConfigValue(config, 'matching.male_requires_review', { enabled: true }) || {}).enabled !== false;
      const quotaConfig = readConfigValue(config, 'matching.weekly_quota', { count: LIMITS.MATCH_WEEKLY_QUOTA }) || { count: LIMITS.MATCH_WEEKLY_QUOTA };
      const weeklyQuota = Number.isFinite(Number(quotaConfig.count)) ? Number(quotaConfig.count) : LIMITS.MATCH_WEEKLY_QUOTA;
      const weekStart = isoWeekStart(at);

      const eligible = [];
      for (const profile of profiles) {
        const account = checkAccountEligibility(profile, { maleRequiresReview });
        if (!account.eligible) {
          skipped.push({ userId: profile.userId, reason: account.reason });
          continue;
        }
        if (typeof safety.getActiveBan === 'function') {
          const ban = await safety.getActiveBan(profile.userId);
          if (banBlocksMatching(ban)) {
            skipped.push({ userId: profile.userId, reason: SKIP_REASON.BANNED });
            continue;
          }
        }
        if (typeof repos.matching.getCurrentMatch === 'function') {
          const current = await repos.matching.getCurrentMatch(profile.userId);
          if (current && !MATCH_TERMINAL_STATUSES.includes(current.status)) {
            skipped.push({ userId: profile.userId, reason: 'active_match' });
            continue;
          }
        }
        if (weeklyQuota > 0 && typeof repos.matching.countWeeklyPublished === 'function') {
          const published = await repos.matching.countWeeklyPublished(profile.userId, weekStart);
          if (Number(published) >= weeklyQuota) {
            skipped.push({ userId: profile.userId, reason: SKIP_REASON.WEEKLY_QUOTA_REACHED });
            continue;
          }
        }
        eligible.push(profile);
      }

      if (scope === 'user') {
        const target = eligible.find(profile => profile.userId === input.userId);
        if (!target) {
          // 目标用户自己不可入池：不抛错，返回空候选（API 仍 200，便于运营看原因）
          const finishedAt = now();
          await repos.matching.updateRun({ runId, status: 'succeeded', counts, error: null });
          return {
            runId,
            status: 'succeeded',
            counts,
            skipped,
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString()
          };
        }
      }

      const blockedPairs = await precomputeBlocked(eligible);
      // 正在成对 / 冷却期内（一个月）的两人不再进贪心：否则会有一人把唯一名额耗在建不出来的配对上。
      // 冷却期已过的终态配对允许重开，commit 时的 findExistingPair 是兜底。
      if (typeof repos.matching.listExistingPairKeys === 'function') {
        try {
          for (const key of await repos.matching.listExistingPairKeys({ limit: 1000 })) blockedPairs.add(key);
        } catch (error) {
          logger.warn('matching.pair_keys_error', { code: error && error.code });
        }
      }
      const gateOpts = gateOptions();
      const hasExistingMatch = () => false; // 已有非终态 match 的用户已在上面被排除；成对去重在贪心前 + commit 时各复核一次

      const candidatesResult = buildCandidateLists({
        profiles: eligible,
        pool: eligible,
        config,
        options: gateOpts,
        isBlocked: (a, b) => blockedPairs.has(a < b ? `${a}|${b}` : `${b}|${a}`),
        hasExistingMatch,
        quotaExcluded: new Set()
      });
      counts.candidates = candidatesResult.byUser.size;
      counts.gatedOut = candidatesResult.gatedOut;
      skipped.push(...candidatesResult.skipped);

      const byUser = candidatesResult.byUser;
      if (scope === 'user') {
        for (const [userId, list] of byUser.entries()) {
          if (userId === input.userId) continue;
          byUser.set(userId, list.filter(entry => entry.userId === input.userId));
        }
      }

      // 分池：同城优先；分池后逐池稳定贪心
      const pools = splitPools(eligible, config);
      const selected = [];
      for (const members of pools.values()) {
        const memberIds = new Set(members.map(profile => profile.userId));
        const scoped = new Map();
        for (const [userId, list] of byUser.entries()) {
          if (!memberIds.has(userId)) continue;
          scoped.set(userId, list.filter(entry => memberIds.has(entry.userId)));
        }
        const { pairs } = stableGreedy({ byUser: scoped });
        selected.push(...pairs);
      }

      const profileById = new Map(eligible.map(profile => [profile.userId, profile]));
      // 一人最多一个 match（跨池兜底，防止 scope=user 或多池重叠）
      const claimed = new Set();
      const finalPairs = selected.filter(pair => {
        if (claimed.has(pair.userA) || claimed.has(pair.userB)) return false;
        claimed.add(pair.userA);
        claimed.add(pair.userB);
        return true;
      });

      if (dryRun) {
        counts.matchesPlanned = finalPairs.length;
        const finishedAt = now();
        await repos.matching.updateRun({ runId, status: 'succeeded', counts, error: null });
        return {
          runId,
          status: 'succeeded',
          counts,
          skipped,
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString()
        };
      }

      const ttlHours = Number((readConfigValue(config, 'decision.ttl_hours', { hours: LIMITS.DECISION_TTL_HOURS }) || {}).hours) || LIMITS.DECISION_TTL_HOURS;

      for (const pair of finalPairs) {
        const profileA = profileById.get(pair.userA);
        const profileB = profileById.get(pair.userB);
        const scored = scorePair({ a: profileA, b: profileB, config, options: gateOpts });
        const pairBlocked = await isBlockedPair(pair.userA, pair.userB);
        if (pairBlocked) {
          logger.warn('matching.pair_blocked_at_commit', { pairKey: pair.pairKey });
          counts.gatedOut += 1;
          continue;
        }

        let existing = null;
        if (typeof repos.matching.findExistingPair === 'function') {
          existing = await repos.matching.findExistingPair({ userId: pair.userA, candidateId: pair.userB });
        }
        if (existing) {
          const existingStatus = existing.status || '';
          const closedAt = existing.closedAt || existing.closed_at || existing.updatedAt || existing.updated_at || null;
          const cooldownMs = MATCH_RETRY_COOLDOWN_DAYS * 24 * 3600 * 1000;
          const retryable = MATCH_TERMINAL_STATUSES.includes(existingStatus)
            && closedAt
            && new Date(closedAt).getTime() <= now().getTime() - cooldownMs;
          if (!retryable || typeof repos.matching.reopenMatch !== 'function') {
            logger.info('matching.pair_exists', { pairKey: pair.pairKey, status: existingStatus });
            counts.gatedOut += 1;
            continue;
          }
        }

        const criteriaSnapshot = {
          version: 1,
          gate: { a2b: scored.gates.a2b, b2a: scored.gates.b2a },
          desires: scored.desires,
          similarity: { score: scored.similarity.score, contributions: scored.similarity.contributions },
          profiles: { a: auditSummary(profileA), b: auditSummary(profileB) },
          dialogue: null
        };
        const created = existing
          ? await repos.matching.reopenMatch({
            matchId: existing.id,
            runId,
            score: pair.score,
            reasons: scored.reasons,
            criteria: criteriaSnapshot
          })
          : await repos.matching.createMatch({
            runId,
            userA: pair.userA,
            userB: pair.userB,
            score: pair.score,
            reasons: scored.reasons,
            criteria: criteriaSnapshot
          });
        const matchId = created && (created.id || created.matchId);

        if (!requireDialogue || !dialogue || typeof dialogue.runPair !== 'function') {
          counts.matchesPublished += 1;
          await publish({ matchId, ttlHours, profileA, profileB });
          continue;
        }

        counts.dialoguesStarted += 1;
        let dialogueResult = null;
        try {
          dialogueResult = await dialogue.runPair({ matchId, requestId: input.requestId || null });
        } catch (error) {
          logger.warn('matching.dialogue_error', { code: error && error.code });
          dialogueResult = null;
        }

        await applyDialogueOutcome({ matchId, ttlHours, profileA, profileB, dialogueResult, counts });
      }

      const finishedAt = now();
      await repos.matching.updateRun({ runId, status: 'succeeded', counts, error: null });
      return {
        runId,
        status: 'succeeded',
        counts,
        skipped,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString()
      };
    } catch (error) {
      const message = String((error && error.message) || 'matching run failed').slice(0, 300);
      try {
        await repos.matching.updateRun({ runId, status: 'failed', counts, error: message });
      } catch (writeError) {
        logger.error('matching.run_writeback_failed', { code: writeError && writeError.code });
      }
      throw error;
    }
  }

  async function publish({ matchId, ttlHours, profileA, profileB, dialogueResult }) {
    const at = now();
    const dueAt = new Date(at.getTime() + ttlHours * 3600 * 1000);
    await repos.matching.updateMatchStatus({
      matchId,
      status: MATCH_STATUSES.AWAITING_DECISION,
      reason: null,
      decisionDueAt: dueAt.toISOString()
    });
    const summary = dialogueResult && dialogueResult.summary
      ? String(dialogueResult.summary).slice(0, 300)
      : null;
    for (const [self, peer] of [[profileA, profileB], [profileB, profileA]]) {
      if (typeof notifications.create !== 'function') break;
      try {
        await notifications.create({
          userId: self.userId,
          type: 'decision_needed',
          title: '有新的匹配等你决定',
          body: summary || '双分身聊完了，来看看是否愿意见面',
          payload: { matchId }
        });
      } catch (error) {
        logger.warn('matching.notify_failed', { code: error && error.code });
      }
    }
  }

  function mutualConsent(dialogueResult) {
    const consent = (dialogueResult && dialogueResult.agentConsent) ||
      (dialogueResult && dialogueResult.verdict && dialogueResult.verdict.agentConsent) || null;
    return Boolean(consent && consent.mutual === true);
  }

  /**
   * 对话结果落地：暂停/失败 → 留在 pending_dialogue；无互相同意 → declined；互相同意 → 发布。
   * run() 与 resumePaused() 共用同一套判定，避免两条路径口径不一致。
   */
  async function applyDialogueOutcome({ matchId, ttlHours, profileA, profileB, dialogueResult, counts, keepWaitingOnFailure = false } = {}) {
    const bump = (key) => {
      if (counts && Number.isFinite(counts[key])) counts[key] += 1;
    };
    const status = dialogueResult && dialogueResult.status;

    if (status === 'paused') {
      bump('dialoguesPaused');
      await repos.matching.updateMatchStatus({
        matchId,
        status: MATCH_STATUSES.PENDING_DIALOGUE,
        reason: 'dialogue_waiting_owner'
      });
      return { status: 'waiting_owner', matchId };
    }

    if (!dialogueResult || status !== 'done' || !dialogueResult.verdict) {
      bump('dialoguesFailed');
      await repos.matching.updateMatchStatus({
        matchId,
        status: MATCH_STATUSES.PENDING_DIALOGUE,
        reason: keepWaitingOnFailure
          ? 'dialogue_waiting_owner'
          : (status ? `dialogue_${status}` : 'dialogue_failed')
      });
      return { status: 'failed', matchId };
    }

    // 双方分身都同意才算真的匹配成功；否则这配对到此为止。
    if (!mutualConsent(dialogueResult)) {
      bump('dialoguesNoConsent');
      await repos.matching.updateMatchStatus({
        matchId,
        status: MATCH_STATUSES.DECLINED,
        reason: 'dialogue_no_mutual_consent'
      });
      return { status: 'declined', matchId };
    }

    bump('matchesPublished');
    await publish({ matchId, ttlHours, profileA, profileB, dialogueResult });
    return { status: 'published', matchId };
  }

  async function loadProfileFor(userId) {
    if (!repos.profiles || typeof repos.profiles.getOwn !== 'function') return null;
    const raw = await repos.profiles.getOwn(userId);
    return raw ? toProfile(raw, { now: now() }) : null;
  }

  /**
   * 暂停后续跑：本人在「我的分身 → 对话记录」回复（含「这点不回答」）后调用。
   * 只处理停在 dialogue_waiting_owner 的配对；重开一场对话，按新结果发布/结束/再暂停。
   */
  async function resumePaused({ matchId, requestId = null } = {}) {
    if (!repos || !repos.matching) throw engineError('VALIDATION_ERROR', 'repositories not configured');
    if (!matchId) throw engineError('VALIDATION_ERROR', 'matchId is required');
    if (!dialogue || typeof dialogue.restartPair !== 'function') {
      throw engineError('NOT_IMPLEMENTED', 'dialogue restart unavailable');
    }
    const match = await repos.matching.getMatch(matchId);
    if (!match) throw engineError('NOT_FOUND', 'match not found');
    const status = match.status;
    const reason = match.closeReason || match.close_reason || match.status_reason || null;
    if (status !== MATCH_STATUSES.PENDING_DIALOGUE || reason !== 'dialogue_waiting_owner') {
      return { status: 'skipped', reason: 'not_waiting_owner', matchId };
    }
    const userA = match.user_a || match.userA;
    const userB = match.user_b || match.userB;
    const profileA = await loadProfileFor(userA);
    const profileB = await loadProfileFor(userB);
    const ttlHours = Number((readConfigValue(config, 'decision.ttl_hours', { hours: LIMITS.DECISION_TTL_HOURS }) || {}).hours)
      || LIMITS.DECISION_TTL_HOURS;

    let dialogueResult = null;
    try {
      dialogueResult = await dialogue.restartPair({ matchId, requestId });
    } catch (error) {
      logger.warn('matching.resume_dialogue_error', { code: error && error.code });
      dialogueResult = null;
    }

    return applyDialogueOutcome({
      matchId,
      ttlHours,
      profileA: profileA || { userId: userA },
      profileB: profileB || { userId: userB },
      dialogueResult,
      keepWaitingOnFailure: true
    });
  }

  async function assertParticipant(match, userId, viewerRole) {
    if (!match) throw engineError('NOT_FOUND', 'match not found');
    const isParticipant = match.user_a === userId || match.userA === userId ||
      match.user_b === userId || match.userB === userId;
    const isAdmin = viewerRole === 'admin' || viewerRole === 'ops';
    if (!isParticipant && !isAdmin) throw engineError('FORBIDDEN', 'not a participant of this match');
    return isParticipant;
  }

  function sideOf(match, userId) {
    const userA = match.user_a || match.userA;
    return userA === userId ? 'a' : 'b';
  }

  function peerOf(match, userId) {
    const userA = match.user_a || match.userA;
    const userB = match.user_b || match.userB;
    return userA === userId ? userB : userA;
  }

  async function peerProjection({ viewerId, peerId, revealed }) {
    const stage = revealed ? 'after_mutual' : 'match_card';
    if (repos.profiles && typeof repos.profiles.getProjection === 'function') {
      try {
        const projection = await repos.profiles.getProjection({ viewerId, targetUserId: peerId, stage });
        if (projection) return projection;
      } catch (error) {
        logger.warn('matching.projection_failed', { code: error && error.code });
      }
    }
    if (repos.profiles && typeof repos.profiles.getOwn === 'function') {
      const raw = await repos.profiles.getOwn(peerId);
      if (raw) return projectPeer(toProfile(raw, { now: now() }), stage);
    }
    return null;
  }

  async function getMatch({ userId, matchId, viewerRole } = {}) {
    if (!matchId) throw engineError('VALIDATION_ERROR', 'matchId is required');
    const match = await repos.matching.getMatch(matchId);
    const isParticipant = await assertParticipant(match, userId, viewerRole);
    if (!isParticipant && typeof repos.audit === 'object' && repos.audit && typeof repos.audit.write === 'function') {
      await repos.audit.write({
        actorId: userId,
        action: 'match.read_transcript',
        targetType: 'match',
        targetId: matchId,
        meta: { role: viewerRole || 'unknown' }
      });
    }

    const status = match.status;
    const terminal = MATCH_TERMINAL_STATUSES.includes(status);
    const peerId = peerOf(match, userId);
    const revealed = status === MATCH_STATUSES.MUTUAL_YES || terminal || status === MATCH_STATUSES.COMPLETED;

    let decisions = [];
    if (typeof repos.matching.getDecisions === 'function') {
      decisions = await repos.matching.getDecisions(matchId);
    }
    const mine = decisions.find(item => (item.user_id || item.userId) === userId) || null;
    const peerDecisionRecord = decisions.find(item => (item.user_id || item.userId) === peerId) || null;
    const mineDecided = mine && mine.decision !== 'pending';
    const peerDecision = mineDecided || terminal ? (peerDecisionRecord ? peerDecisionRecord.decision : null) : null;

    let dialoguePayload = null;
    if (repos.dialogue && typeof repos.dialogue.getSession === 'function') {
      const session = await repos.dialogue.getSession(matchId);
      if (session) {
        const messages = typeof repos.dialogue.listMessages === 'function'
          ? await repos.dialogue.listMessages({ sessionId: session.id, limit: 200 })
          : [];
        const verdict = session.verdict || null;
        const side = isParticipant ? sideOf(match, userId) : null;
        const consent = verdict && verdict.agentConsent && typeof verdict.agentConsent === 'object'
          ? verdict.agentConsent
          : null;
        const mutual = Boolean(consent && consent.mutual === true);
        const thinking = side && verdict && verdict.privateThinking && Array.isArray(verdict.privateThinking[side])
          ? verdict.privateThinking[side].filter(item => item && item.text)
          : [];
        dialoguePayload = {
          status: session.status,
          rounds: session.round_count || session.roundCount || 0,
          summary: mutual && verdict && verdict.summary ? verdict.summary : null,
          agentConsent: consent ? { mutual, mine: side ? consent[side] === true : null } : null,
          thinking,
          // 红娘不出现在对话里：旧会话残留的 moderator 消息直接过滤。
          messages: (messages || [])
            .filter(item => item.speaker !== 'moderator')
            .map(item => ({
              round: item.round,
              speaker: item.speaker,
              content: item.content,
              createdAt: item.created_at || item.createdAt || null
            }))
        };
      }
    }

    const peer = await peerProjection({ viewerId: userId, peerId, revealed });
    const result = {
      match: {
        id: matchId,
        status,
        score: match.score === undefined ? null : Number(match.score),
        reasons: Array.isArray(match.reasons) ? match.reasons : [],
        decisionDueAt: match.decision_due_at || match.decisionDueAt || null
      },
      me: { userId, decision: mine ? mine.decision : 'pending' },
      peer: {
        userId: peerId,
        displayName: peer ? peer.displayName || peer.display_name || null : null,
        ageBand: peer ? peer.ageBand || peer.age_band || null : null,
        city: peer ? peer.city || null : null,
        revealed,
        ...(revealed && peer ? {
          heightCm: peer.heightCm ?? peer.height_cm ?? null,
          educationLevel: peer.educationLevel || peer.education_level || null,
          occupation: peer.occupation || null,
          relationshipStatus: peer.relationshipStatus || peer.relationship_status || [],
          wantsKids: peer.wantsKids || peer.wants_kids || null,
          tags: peer.tags || []
        } : {})
      },
      dialogue: dialoguePayload,
      date: null,
      feedback: { mine: null, peerSubmitted: false }
    };
    if (viewerRole === 'admin' || viewerRole === 'ops') result.peerDecision = peerDecision;
    return result;
  }

  async function getCurrent({ userId } = {}) {
    if (!userId) throw engineError('VALIDATION_ERROR', 'userId is required');
    if (typeof repos.matching.getCurrentMatch !== 'function') return null;
    const match = await repos.matching.getCurrentMatch(userId);
    if (!match) return null;
    const peerId = peerOf(match, userId);
    const revealed = match.status === MATCH_STATUSES.MUTUAL_YES || MATCH_TERMINAL_STATUSES.includes(match.status);
    const projection = await peerProjection({ viewerId: userId, peerId, revealed });
    return {
      id: match.id || match.matchId,
      status: match.status,
      score: match.score === undefined ? null : Number(match.score),
      reasons: Array.isArray(match.reasons) ? match.reasons : [],
      decisionDueAt: match.decision_due_at || match.decisionDueAt || null,
      peer: {
        userId: peerId,
        displayName: projection ? projection.displayName || projection.display_name || null : null,
        ageBand: projection ? projection.ageBand || projection.age_band || null : null,
        city: projection ? projection.city || null : null,
        revealed
      }
    };
  }

  async function listMatches({ userId, status = 'all', limit = LIMITS.LIST_PAGE_SIZE, cursor } = {}) {
    if (!userId) throw engineError('VALIDATION_ERROR', 'userId is required');
    if (!['all', 'active', 'closed'].includes(status)) throw engineError('VALIDATION_ERROR', 'status must be all|active|closed');
    if (typeof repos.matching.listMatches !== 'function') return { items: [], nextCursor: null };
    const page = await repos.matching.listMatches({ userId, status, limit, cursor });
    const items = ((page && page.items) || []).map(match => ({
      id: match.id || match.matchId,
      status: match.status,
      score: match.score === undefined ? null : Number(match.score),
      createdAt: match.created_at || match.createdAt || null,
      peer: { userId: sideOf(match, userId) === 'a' ? (match.user_b || match.userB) : (match.user_a || match.userA) }
    }));
    return { items, nextCursor: (page && page.nextCursor) || null };
  }

  async function decide({ userId, matchId, decision, reason, idempotencyKey } = {}) {
    if (!userId) throw engineError('VALIDATION_ERROR', 'userId is required');
    if (!DECISIONS.includes(decision)) throw engineError('VALIDATION_ERROR', 'decision must be accept|decline');
    if (!matchId) throw engineError('VALIDATION_ERROR', 'matchId is required');

    const match = await repos.matching.getMatch(matchId);
    await assertParticipant(match, userId, null);
    if (match.status !== MATCH_STATUSES.AWAITING_DECISION) {
      throw engineError(MATCH_TERMINAL_STATUSES.includes(match.status) ? 'DECISION_CLOSED' : 'STATE_INVALID',
        'decision is only allowed in awaiting_decision');
    }

    const existing = typeof repos.matching.getDecisions === 'function' ? await repos.matching.getDecisions(matchId) : [];
    const mine = existing.find(item => (item.user_id || item.userId) === userId) || null;
    if (mine && mine.decision === decision) {
      return {
        matchId,
        status: match.status,
        myDecision: decision,
        peerDecision: null,
        mutual: false,
        replayed: true,
        next: null
      };
    }
    if (mine && mine.decision !== 'pending') throw engineError('DECISION_CLOSED', 'decision already submitted');

    const at = now();
    const ttlHours = Number((readConfigValue(config, 'decision.ttl_hours', { hours: LIMITS.DECISION_TTL_HOURS }) || {}).hours) || LIMITS.DECISION_TTL_HOURS;
    await repos.matching.setDecision({
      matchId,
      userId,
      decision,
      reason: decision === 'decline' ? (reason ? String(reason).slice(0, 500) : null) : null,
      expiresAt: new Date(at.getTime() + ttlHours * 3600 * 1000).toISOString(),
      idempotencyKey: idempotencyKey || null
    });

    const decisions = typeof repos.matching.getDecisions === 'function' ? await repos.matching.getDecisions(matchId) : [];
    const mineNow = decisions.find(item => (item.user_id || item.userId) === userId) || { decision };
    const peerRecord = decisions.find(item => (item.user_id || item.userId) !== userId) || null;
    const peerDecision = peerRecord ? peerRecord.decision : 'pending';

    let status = match.status;
    let next = null;
    let mutual = false;
    if (peerDecision === 'decline' || decision === 'decline') {
      status = MATCH_STATUSES.DECLINED;
      await repos.matching.updateMatchStatus({ matchId, status, reason: 'decision_declined' });
    } else if (peerDecision === 'accept' && decision === 'accept') {
      status = MATCH_STATUSES.MUTUAL_YES;
      mutual = true;
      next = 'date_proposals';
      await repos.matching.updateMatchStatus({ matchId, status, reason: null });
      for (const target of [match.user_a || match.userA, match.user_b || match.userB]) {
        if (typeof notifications.create !== 'function') break;
        try {
          await notifications.create({
            userId: target,
            type: 'mutual_yes',
            title: '双方都想见面',
            body: '可以开始提约会方案了',
            payload: { matchId }
          });
        } catch (error) {
          logger.warn('matching.notify_failed', { code: error && error.code });
        }
      }
    }

    return {
      matchId,
      status,
      myDecision: mineNow.decision,
      peerDecision: mutual || status === MATCH_STATUSES.DECLINED ? peerDecision : null,
      mutual,
      replayed: false,
      next
    };
  }

  async function expireStale({ now: at } = {}) {
    const at2 = at ? new Date(at) : now();
    let expired = 0;
    if (typeof repos.matching.listExpiredMatches === 'function') {
      const stale = await repos.matching.listExpiredMatches(at2);
      for (const match of stale || []) {
        const matchId = match.id || match.matchId;
        if (!matchId) continue;
        if (typeof repos.matching.getDecisions === 'function' && typeof repos.matching.setDecision === 'function') {
          const decisions = await repos.matching.getDecisions(matchId);
          for (const item of decisions || []) {
            if ((item.decision === 'pending' || !item.decision)) {
              await repos.matching.setDecision({
                matchId,
                userId: item.user_id || item.userId,
                decision: 'expired',
                reason: 'decision_ttl_exceeded',
                expiresAt: at2.toISOString()
              });
            }
          }
        }
        await repos.matching.updateMatchStatus({ matchId, status: MATCH_STATUSES.EXPIRED, reason: 'decision_ttl_exceeded' });
        expired += 1;
      }
    }

    // 僵尸对话：从没聊完也从没发布给用户，却一直占着「进行中」名额。到期作废，两人回池。
    let dialoguesExpired = 0;
    if (typeof repos.matching.listStaleDialogueMatches === 'function') {
      const cfg = readConfigValue(config, 'matching.dialogue_expiry_hours', { hours: 24 }) || { hours: 24 };
      const hours = Number.isFinite(Number(cfg.hours)) && Number(cfg.hours) > 0 ? Number(cfg.hours) : 24;
      const zombies = await repos.matching.listStaleDialogueMatches({ at: at2, hours });
      for (const match of zombies || []) {
        const matchId = match.id || match.matchId;
        if (!matchId) continue;
        await repos.matching.updateMatchStatus({ matchId, status: MATCH_STATUSES.EXPIRED, reason: 'dialogue_stale_expired' });
        dialoguesExpired += 1;
      }
    }
    return { expired, dialoguesExpired };
  }

  /**
   * 纯函数：双向评分（任务书 §1 scorePair）。
   * 分数只由 backend/matching/score.cjs 的 scoreMatch 计算；本函数只做形状整理。
   * @param {{a:object,b:object,now?:Date}} input
   */
  function scorePairPublic({ a, b, now: at } = {}) {
    if (!a || !b) throw new TypeError('scorePair requires a and b');
    const atDate = at ? new Date(at) : now();
    const profileA = asProfile(a, atDate);
    const profileB = asProfile(b, atDate);
    const scored = scorePair({ a: profileA, b: profileB, config, options: gateOptions() });
    return Object.freeze({
      pairKey: scored.pairKey,
      userA: scored.userA,
      userB: scored.userB,
      eligible: scored.eligible,
      score: scored.score,
      desireA2B: scored.desires.a2b,
      desireB2A: scored.desires.b2a,
      gates: scored.gates,
      breakdown: Object.freeze({
        formula: 'score = sqrt(desireA2B * desireB2A)，仅当 a2b 与 b2a 两个 gate 都 pass',
        scoreModule: 'backend/matching/score.cjs',
        similarity: scored.similarity.score,
        contributions: scored.similarity.contributions,
        coverage: scored.similarity.coverage,
        confidence: scored.desires.confidence,
        signalCount: scored.desires.signalCount,
        gateFailures: scored.audit.gateFailures,
        reasons: scored.reasons
      }),
      reasons: scored.reasons
    });
  }

  /**
   * 候选生成（L0 双向硬门）：性别取向 / 18+ / 年龄区间 / 城市（池）/ 关系状态 / 婚育冲突。
   * 软偏好（标签、职业相似度等）只参与排序，不做硬筛。
   * 账号级：status=active、资料 admitted、男性审核通过；可选拉黑 / 已有 match 判定。
   *
   * @param {{viewer:object,pool:object[],limit?:number,isBlocked?:Function,hasExistingMatch?:Function,now?:Date}} input
   * @returns {Array<{userId,score,desireA2B,desireB2A,gates,breakdown,pairKey}>}
   */
  function buildCandidates(input = {}) {
    const { viewer, pool } = input;
    if (!viewer || !Array.isArray(pool)) throw new TypeError('buildCandidates requires viewer and pool');
    const atDate = input.now ? new Date(input.now) : now();
    const me = asProfile(viewer, atDate);
    const maleRequiresReview = (readConfigValue(config, 'matching.male_requires_review', { enabled: true }) || {}).enabled !== false;
    const account = checkAccountEligibility(me, { maleRequiresReview });
    if (!account.eligible) return [];
    if (me.gender === 'undisclosed') return [];

    const limit = Number.isInteger(input.limit) ? Math.min(50, Math.max(1, input.limit)) : candidateK(config);
    const isBlocked = typeof input.isBlocked === 'function' ? input.isBlocked : () => false;
    const hasExistingMatch = typeof input.hasExistingMatch === 'function' ? input.hasExistingMatch : () => false;
    const gateOpts = gateOptions();

    const out = [];
    for (const raw of pool) {
      if (!raw || !raw.userId || raw.userId === me.userId) continue;
      if (isBlocked(me.userId, raw.userId)) continue;
      if (hasExistingMatch(me.userId, raw.userId)) continue;
      const candidate = asProfile(raw, atDate);
      const candidateAccount = checkAccountEligibility(candidate, { maleRequiresReview });
      if (!candidateAccount.eligible) continue;

      const scored = scorePair({ a: me, b: candidate, config, options: gateOpts });
      if (!scored.eligible || !(scored.score > 0)) continue;
      out.push(Object.freeze({
        userId: candidate.userId,
        score: scored.score,
        desireA2B: scored.desires.a2b,
        desireB2A: scored.desires.b2a,
        gates: Object.freeze({
          a2b: scored.gates.a2b.status,
          b2a: scored.gates.b2a.status
        }),
        breakdown: Object.freeze({
          similarity: scored.similarity.score,
          confidence: scored.desires.confidence,
          signalCount: scored.desires.signalCount,
          gateFailures: scored.audit.gateFailures,
          reasons: scored.reasons
        }),
        pairKey: scored.pairKey
      }));
    }

    out.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
    });
    return out.slice(0, limit);
  }

  /**
   * 周批次（任务书 §3）：分池 → top-K → 稳定匹配 → 跑双分身对话 → 产出 match 记录。
   * 仓储可选：无仓储时返回纯数据（id 由 runId + 无序对确定性生成）；
   * 有仓储时创建 match 并回写状态。同 runId 幂等：已成交的 pairKey 不再重复建 match。
   *
   * @param {{scope?:'all'|'user',runId?:string,pool?:object[],now?:Date,userId?:string,dryRun?:boolean}} input
   */
  async function runBatch(input = {}) {
    const scope = input.scope === undefined || input.scope === null ? 'all' : String(input.scope);
    if (scope !== 'all' && scope !== 'user') throw engineError('VALIDATION_ERROR', 'scope must be all|user');
    if (scope === 'user' && typeof input.userId !== 'string') {
      throw engineError('VALIDATION_ERROR', 'scope=user requires userId');
    }
    const atDate = input.now ? new Date(input.now) : now();
    const effectiveRunId = typeof input.runId === 'string' && input.runId.trim()
      ? input.runId.trim()
      : `run-${atDate.toISOString()}`;
    const dryRun = Boolean(input.dryRun);

    let rawPool = input.pool;
    if (!Array.isArray(rawPool)) {
      if (!repos || typeof repos.matching.listEligiblePool !== 'function') {
        throw engineError('VALIDATION_ERROR', 'runBatch requires pool or repositories.matching.listEligiblePool');
      }
      rawPool = await repos.matching.listEligiblePool({
        limit: Number(readConfig(config, 'matching.pool_limit', 200)) || 200
      });
    }

    const maleRequiresReview = (readConfigValue(config, 'matching.male_requires_review', { enabled: true }) || {}).enabled !== false;
    const profiles = [];
    const skipped = [];
    for (const raw of rawPool) {
      let profile;
      try {
        profile = asProfile(raw, atDate);
      } catch (error) {
        continue; // 缺 userId 的脏数据直接跳过，不中断整批
      }
      const account = checkAccountEligibility(profile, { maleRequiresReview });
      if (!account.eligible) {
        skipped.push({ userId: profile.userId, reason: account.reason });
        continue;
      }
      profiles.push(profile);
    }

    const minSize = Number(readConfig(config, 'matching.pool_min', 30)) || 30;
    const maxSize = Number(readConfig(config, 'matching.pool_max', 150)) || 150;
    const clustered = clusterPools(profiles, { minSize, maxSize });
    const gateOpts = gateOptions();

    const selected = [];
    for (const pool of clustered.pools) {
      if (scope === 'user' && !pool.members.some(item => item.userId === input.userId)) continue;
      const candidates = buildCandidateLists({
        profiles: pool.members,
        pool: pool.members,
        config,
        options: gateOpts
      });
      const byUser = candidates.byUser;
      if (scope === 'user') {
        for (const [userId, list] of byUser.entries()) {
          if (userId === input.userId) continue;
          byUser.set(userId, list.filter(entry => entry.userId === input.userId));
        }
      }
      const { pairs } = stableGreedy({ byUser });
      selected.push(...pairs.map(pair => ({ ...pair, poolId: pool.id })));
    }

    // 一人最多一个 match（跨池兜底），并按 pairKey 升序保证输出稳定
    const claimed = new Set();
    const finalPairs = selected
      .slice()
      .sort((left, right) => (left.pairKey < right.pairKey ? -1 : left.pairKey > right.pairKey ? 1 : 0))
      .filter(pair => {
        if (claimed.has(pair.userA) || claimed.has(pair.userB)) return false;
        claimed.add(pair.userA);
        claimed.add(pair.userB);
        return true;
      });

    // 幂等账本只在「有仓储」时生效：无仓储的纯数据模式每次重算同一份结果，便于复现与评测。
    const ledgerKey = `${scope}:${effectiveRunId}`;
    const ledger = repos ? (batchLedger.get(ledgerKey) || new Set()) : new Set();
    const existingKeys = new Set(ledger);
    if (repos && repos.matching && typeof repos.matching.listMatchesByRun === 'function') {
      const rows = await repos.matching.listMatchesByRun({ runId: effectiveRunId });
      for (const row of rows || []) {
        const userA = row.user_a || row.userA;
        const userB = row.user_b || row.userB;
        if (userA && userB) existingKeys.add(pairKeyOf(userA, userB));
      }
    }

    const profileById = new Map(profiles.map(profile => [profile.userId, profile]));
    const ttlHours = Number((readConfigValue(config, 'decision.ttl_hours', { hours: LIMITS.DECISION_TTL_HOURS }) || {}).hours) || LIMITS.DECISION_TTL_HOURS;
    const counts = {
      candidates: profiles.length,
      gatedOut: skipped.length,
      dialoguesStarted: 0,
      dialoguesFailed: 0,
      dialoguesPaused: 0,
      dialoguesNoConsent: 0,
      matchesPublished: 0,
      matchesPlanned: finalPairs.length
    };
    const matches = [];
    const startedAt = atDate;

    for (const pair of finalPairs) {
      if (existingKeys.has(pair.pairKey)) continue;
      const profileA = profileById.get(pair.userA);
      const profileB = profileById.get(pair.userB);
      if (!profileA || !profileB) continue;
      const scored = scorePair({ a: profileA, b: profileB, config, options: gateOpts });
      if (!scored.eligible) continue;

      const deterministicId = `match_${effectiveRunId}_${pair.userA}_${pair.userB}`.replace(/[^A-Za-z0-9_.:-]/g, '_');
      let matchId = deterministicId;
      let created = null;
      if (!dryRun && repos && typeof repos.matching.createMatch === 'function') {
        created = await repos.matching.createMatch({
          runId: effectiveRunId,
          userA: pair.userA,
          userB: pair.userB,
          score: scored.score,
          reasons: scored.reasons,
          criteria: {
            version: 1,
            batch: { poolId: pair.poolId, runId: effectiveRunId },
            gate: { a2b: scored.gates.a2b, b2a: scored.gates.b2a },
            desires: scored.desires,
            similarity: { score: scored.similarity.score, contributions: scored.similarity.contributions },
            profiles: { a: auditSummary(profileA), b: auditSummary(profileB) },
            dialogue: null
          }
        });
        matchId = (created && (created.id || created.matchId)) || deterministicId;
      }
      existingKeys.add(pair.pairKey);
      ledger.add(pair.pairKey);

      let dialogueResult = null;
      const runner = dialogue;
      const canRun = runner && (typeof runner.run === 'function' || (typeof runner.runPair === 'function' && repos));
      if (!dryRun && canRun) {
        counts.dialoguesStarted += 1;
        try {
          dialogueResult = typeof runner.run === 'function'
            ? await runner.run({ a: profileA, b: profileB, matchId })
            : await runner.runPair({ matchId, requestId: input.requestId || null });
        } catch (error) {
          logger.warn('matching.batch_dialogue_error', { code: error && error.code });
          dialogueResult = null;
        }
      }

      const dialoguePaused = Boolean(dialogueResult && dialogueResult.status === 'paused');
      const dialogueDone = dialogueResult && dialogueResult.status === 'done' && dialogueResult.verdict;
      if (canRun && dialoguePaused) counts.dialoguesPaused += 1;
      else if (canRun && !dialogueDone) counts.dialoguesFailed += 1;
      const noConsent = dialogueDone && !mutualConsent(dialogueResult);
      if (noConsent) counts.dialoguesNoConsent += 1;
      const status = (dialogueDone && !noConsent) || (!canRun && !requireDialogue)
        ? MATCH_STATUSES.AWAITING_DECISION
        : noConsent
          ? MATCH_STATUSES.DECLINED
          : MATCH_STATUSES.PENDING_DIALOGUE;
      const decisionDueAt = new Date(atDate.getTime() + ttlHours * 3600 * 1000).toISOString();
      const reason = status === MATCH_STATUSES.PENDING_DIALOGUE
        ? (dialoguePaused ? 'dialogue_waiting_owner' : 'dialogue_pending')
        : noConsent ? 'dialogue_no_mutual_consent' : null;

      if (!dryRun && repos && typeof repos.matching.updateMatchStatus === 'function' && created) {
        await repos.matching.updateMatchStatus({
          matchId,
          status,
          reason,
          decisionDueAt: status === MATCH_STATUSES.AWAITING_DECISION ? decisionDueAt : undefined
        });
      }
      if (status === MATCH_STATUSES.AWAITING_DECISION) counts.matchesPublished += 1;

      matches.push(Object.freeze({
        id: matchId,
        runId: effectiveRunId,
        poolId: pair.poolId,
        userA: pair.userA,
        userB: pair.userB,
        score: scored.score,
        status,
        decisionDueAt: status === MATCH_STATUSES.AWAITING_DECISION ? decisionDueAt : null,
        reasons: dialogueDone && dialogueResult.verdict.reasons
          ? dialogueResult.verdict.reasons
          : scored.reasons,
        reasonCard: dialogueResult && dialogueResult.reasonCard ? dialogueResult.reasonCard : null,
        dialogue: dialogueResult ? {
          status: dialogueResult.status,
          rounds: dialogueResult.rounds || 0,
          summary: dialogueResult.verdict ? dialogueResult.verdict.summary || null : null,
          criteriaResults: dialogueResult.criteriaResults || null
        } : null
      }));
    }

    if (!dryRun && repos && typeof repos.matching.updateRun === 'function') {
      try {
        await repos.matching.updateRun({ runId: effectiveRunId, status: 'succeeded', counts, error: null });
      } catch (error) {
        logger.warn('matching.batch_run_writeback_failed', { code: error && error.code });
      }
    }
    batchLedger.set(ledgerKey, ledger);

    return {
      runId: effectiveRunId,
      status: 'succeeded',
      counts,
      matches,
      skipped,
      pools: clustered.pools.map(pool => ({ id: pool.id, size: pool.size, undersized: pool.undersized })),
      startedAt: startedAt.toISOString(),
      finishedAt: (input.now ? atDate : now()).toISOString()
    };
  }

  return Object.freeze({
    run,
    runBatch,
    resumePaused,
    buildCandidates,
    scorePair: scorePairPublic,
    getCurrent,
    getMatch,
    listMatches,
    decide,
    expireStale,
    // 供评测/调试复用（纯函数，不碰仓储）
    _internals: Object.freeze({ candidateK, isoWeekStart, gateOptions, clusterPools })
  });
}

module.exports = Object.freeze({ createMatchingEngine, isoWeekStart });
