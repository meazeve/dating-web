'use strict';

/**
 * Lane C 测试替身：内存版 RepositorySet（只实现引擎真正用到的方法）。
 *
 * 目的不是替代 Lane A 的 backend/repositories，而是让匹配/对话引擎的测试
 * 不依赖数据库、不联网、时间可控。字段形状对齐契约 §10.2 的方法签名；
 * 未实现的方法保持 undefined，引擎侧已做「可选依赖」处理。
 */

const { randomUUID } = require('node:crypto');
const { MATCH_STATUSES, MATCH_ACTIVE_STATUSES, MATCH_TERMINAL_STATUSES, MATCH_RETRY_COOLDOWN_DAYS } = require('../../../core/constants.cjs');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {{profiles?:object[], clock?:{now:()=>Date}, blocks?:Array, bans?:object[]}} [seed]
 */
function createFakeRepositories(seed = {}) {
  const clock = seed.clock || { now: () => new Date() };
  const profiles = new Map();
  const matches = new Map();
  const runs = new Map();
  const sessions = new Map();
  const messages = [];
  const decisions = [];
  const notifications = [];
  const blocks = [];
  const bans = [];
  const audit = [];

  for (const profile of seed.profiles || []) {
    profiles.set(profile.userId, clone(profile));
  }
  for (const block of seed.blocks || []) blocks.push({ ...block });
  for (const ban of seed.bans || []) bans.push({ ...ban });

  const calls = { createMatch: 0, runPair: 0 };

  const api = {
    calls,
    state: { matches, runs, sessions, messages, decisions, notifications, blocks, bans, audit },
    profiles: {
      async getOwn(userId) {
        const row = profiles.get(userId);
        return row ? clone(row) : null;
      },
      async getProjection({ viewerId, targetUserId, stage }) {
        const row = profiles.get(targetUserId);
        if (!row) return null;
        const fields = row.fields || {};
        const base = {
          displayName: fields.display_name || null,
          ageBand: row.ageBand || null,
          city: fields.city || null
        };
        if (stage !== 'after_mutual') return base;
        return {
          ...base,
          heightCm: fields.height_cm ?? null,
          educationLevel: fields.education_level ?? null,
          occupation: fields.occupation ?? null,
          relationshipStatus: fields.relationship_status || [],
          wantsKids: fields.wants_kids ?? null,
          tags: row.tags || []
        };
      }
    },
    matching: {
      async createRun({ scope, requestedBy }) {
        const id = randomUUID();
        const run = {
          id,
          scope,
          status: 'running',
          requested_by: requestedBy || null,
          counts: null,
          error: null,
          started_at: clock.now().toISOString(),
          finished_at: null
        };
        runs.set(id, run);
        return { ...run };
      },
      async updateRun({ runId, status, counts, error }) {
        const run = runs.get(runId);
        if (!run) throw new Error('run not found');
        if (status) run.status = status;
        if (counts) run.counts = clone(counts);
        if (error !== undefined) run.error = error;
        run.finished_at = clock.now().toISOString();
        return { ...run };
      },
      async getRun(runId) {
        const run = runs.get(runId);
        return run ? { ...run } : null;
      },
      async listEligiblePool({ limit }) {
        const rows = [...profiles.values()].slice(0, limit || 200).map(clone);
        return rows;
      },
      async findExistingPair({ userId, candidateId }) {
        for (const match of matches.values()) {
          const pair = [match.user_a, match.user_b].sort().join('|');
          const target = [userId, candidateId].sort().join('|');
          if (pair === target) return { ...match };
        }
        return null;
      },
      async createMatch({ runId, userA, userB, score, reasons, criteria }) {
        calls.createMatch += 1;
        const id = randomUUID();
        const match = {
          id,
          run_id: runId,
          user_a: userA < userB ? userA : userB,
          user_b: userA < userB ? userB : userA,
          status: MATCH_STATUSES.PENDING_DIALOGUE,
          score,
          reasons: clone(reasons),
          criteria: clone(criteria),
          created_at: clock.now().toISOString(),
          published_at: null,
          decision_due_at: null
        };
        matches.set(id, match);
        return { ...match };
      },
      async getMatch(matchId) {
        const match = matches.get(matchId);
        return match ? clone(match) : null;
      },
      async reopenMatch({ matchId, runId, score, reasons, criteria }) {
        const match = matches.get(matchId);
        if (!match) throw new Error('match not found');
        if (!MATCH_TERMINAL_STATUSES.includes(match.status)) throw new Error('match is not terminal');
        const session = sessions.get(matchId);
        if (session) {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i].session_id === session.id) messages.splice(i, 1);
          }
          sessions.delete(matchId);
        }
        for (let i = decisions.length - 1; i >= 0; i -= 1) {
          if (decisions[i].match_id === matchId) decisions.splice(i, 1);
        }
        Object.assign(match, {
          run_id: runId,
          status: MATCH_STATUSES.PENDING_DIALOGUE,
          score,
          reasons: clone(reasons),
          criteria: clone(criteria),
          published_at: null,
          decision_due_at: null,
          closed_at: null,
          status_reason: null
        });
        matches.set(matchId, match);
        return { ...match };
      },
      async listMatches({ userId, status, limit, cursor }) {
        const items = [...matches.values()]
          .filter(match => match.user_a === userId || match.user_b === userId)
          .filter(match => {
            if (!status || status === 'all') return true;
            if (status === 'active') return MATCH_ACTIVE_STATUSES.includes(match.status);
            return !MATCH_ACTIVE_STATUSES.includes(match.status);
          })
          .slice(0, limit || 20)
          .map(clone);
        return { items, nextCursor: null };
      },
      async getCurrentMatch(userId) {
        const active = [...matches.values()]
          .filter(match => (match.user_a === userId || match.user_b === userId) && MATCH_ACTIVE_STATUSES.includes(match.status))
          .sort((left, right) => (left.created_at < right.created_at ? 1 : -1));
        return active.length ? clone(active[0]) : null;
      },
      async listExistingPairKeys() {
        const cutoff = clock.now().getTime() - MATCH_RETRY_COOLDOWN_DAYS * 24 * 3600 * 1000;
        return [...matches.values()]
          .filter(match => match.user_a && match.user_b)
          .filter(match => MATCH_ACTIVE_STATUSES.includes(match.status)
            || !match.closed_at || new Date(match.closed_at).getTime() > cutoff)
          .map(match => (match.user_a < match.user_b ? `${match.user_a}|${match.user_b}` : `${match.user_b}|${match.user_a}`));
      },
      async listStaleDialogueMatches({ at, hours = 24 } = {}) {
        const moment = at ? new Date(at) : clock.now();
        const cutoff = new Date(moment.getTime() - Math.max(Number(hours) || 24, 1) * 3600 * 1000).toISOString();
        return [...matches.values()]
          .filter(match => [MATCH_STATUSES.PENDING_DIALOGUE, MATCH_STATUSES.DIALOGUE_RUNNING].includes(match.status))
          .filter(match => !match.published_at && (match.created_at || '') < cutoff)
          .map(clone);
      },
      async updateMatchStatus({ matchId, status, reason, decisionDueAt }) {
        const match = matches.get(matchId);
        if (!match) throw new Error('match not found');
        match.status = status;
        match.status_reason = reason || null;
        if (decisionDueAt !== undefined) match.decision_due_at = decisionDueAt;
        if (status === MATCH_STATUSES.AWAITING_DECISION && !match.published_at) {
          match.published_at = clock.now().toISOString();
        }
        if (MATCH_TERMINAL_STATUSES.includes(status)) match.closed_at = clock.now().toISOString();
        return { ...match };
      },
      async listExpiredMatches(now) {
        return [...matches.values()]
          .filter(match => match.status === MATCH_STATUSES.AWAITING_DECISION)
          .filter(match => match.decision_due_at && new Date(match.decision_due_at) <= new Date(now))
          .map(clone);
      },
      async setDecision({ matchId, userId, decision: value, reason, expiresAt }) {
        const existing = decisions.find(item => item.match_id === matchId && item.user_id === userId);
        const row = {
          match_id: matchId,
          user_id: userId,
          decision: value,
          reason: reason || null,
          decided_at: clock.now().toISOString(),
          expires_at: expiresAt || null
        };
        if (existing) Object.assign(existing, row);
        else decisions.push(row);
        return { ...row };
      },
      async getDecisions(matchId) {
        return decisions.filter(item => item.match_id === matchId).map(clone);
      },
      async countWeeklyPublished(userId, weekStart) {
        const from = new Date(weekStart).getTime();
        return [...matches.values()].filter(match =>
          (match.user_a === userId || match.user_b === userId) &&
          match.published_at &&
          new Date(match.published_at).getTime() >= from).length;
      }
    },
    dialogue: {
      async createSession({ matchId, plan }) {
        const existing = sessions.get(matchId);
        if (existing) return clone(existing);
        const session = {
          id: randomUUID(),
          match_id: matchId,
          status: 'pending',
          round_count: 0,
          plan: clone(plan),
          verdict: null,
          started_at: clock.now().toISOString(),
          ended_at: null
        };
        sessions.set(matchId, session);
        return clone(session);
      },
      async getSession(matchId) {
        const session = sessions.get(matchId);
        return session ? clone(session) : null;
      },
      async appendMessage({ sessionId, round, speaker, content }) {
        const row = { id: messages.length + 1, session_id: sessionId, round, speaker, content, created_at: clock.now().toISOString() };
        messages.push(row);
        const session = [...sessions.values()].find(item => item.id === sessionId);
        if (session) session.status = 'running';
        return { ...row };
      },
      async listMessages({ sessionId, limit }) {
        return messages.filter(item => item.session_id === sessionId).slice(0, limit || 200).map(clone);
      },
      async finishSession({ matchId, status, rounds, verdict }) {
        const session = sessions.get(matchId);
        if (!session) throw new Error('session not found');
        session.status = status;
        session.round_count = rounds;
        session.verdict = clone(verdict);
        session.ended_at = clock.now().toISOString();
        return clone(session);
      },
      async deleteSessionsForMatch(matchId) {
        const session = sessions.get(matchId);
        if (!session) return { removed: 0 };
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].session_id === session.id) messages.splice(i, 1);
        }
        sessions.delete(matchId);
        return { removed: 1 };
      }
    },
    safety: {
      async isBlocked({ userIdA, userIdB }) {
        return blocks.some(block =>
          (block.blocker_id === userIdA && block.blocked_id === userIdB) ||
          (block.blocker_id === userIdB && block.blocked_id === userIdA));
      },
      async createBlock({ blockerId, blockedId, matchId, reason }) {
        const row = { id: randomUUID(), blocker_id: blockerId, blocked_id: blockedId, match_id: matchId || null, reason: reason || null, created_at: clock.now().toISOString(), revoked_at: null };
        blocks.push(row);
        return { ...row };
      },
      async getActiveBan(userId) {
        const ban = bans.find(item => item.user_id === userId && (item.status || 'active') === 'active');
        return ban ? { ...ban } : null;
      },
      async createBan({ userId, scope, reason, startsAt, endsAt }) {
        const row = { id: randomUUID(), user_id: userId, scope: scope || 'all', reason: reason || null, status: 'active', starts_at: startsAt || null, ends_at: endsAt || null };
        bans.push(row);
        return { ...row };
      }
    },
    notifications: {
      async create({ userId, type, title, body, payload }) {
        const row = { id: randomUUID(), user_id: userId, type, title, body, payload: clone(payload) || null, read_at: null, created_at: clock.now().toISOString() };
        notifications.push(row);
        return { ...row };
      },
      async list({ userId }) {
        return notifications.filter(item => item.user_id === userId).map(clone);
      }
    },
    audit: {
      async write({ actorId, action, targetType, targetId, meta }) {
        audit.push({ actor_id: actorId, action, target_type: targetType, target_id: targetId, meta: clone(meta) || null, created_at: clock.now().toISOString() });
      }
    }
  };

  return api;
}

/** 构造一个「可入池」的画像（测试用），字段可覆盖。 */
function makeProfile(overrides = {}) {
  const userId = overrides.userId || 'user-1';
  const fields = {
    display_name: overrides.displayName || userId,
    gender: 'female',
    birth_date: '1996-05-01',
    city: '上海',
    height_cm: 165,
    education_level: 'bachelor',
    occupation: '产品经理',
    relationship_status: ['long_term'],
    wants_kids: 'maybe',
    bio_text: '',
    expect_text: '',
    gender_preference: ['male'],
    ...(overrides.fields || {})
  };
  return {
    userId,
    status: overrides.status || 'active',
    reviewStatus: overrides.reviewStatus || 'not_required',
    admitted: overrides.admitted === undefined ? true : overrides.admitted,
    fields,
    tags: overrides.tags || [],
    confidence: overrides.confidence || {},
    answeredCount: overrides.answeredCount || 12,
    ageBand: overrides.ageBand || '25-29',
    prefs: overrides.prefs || {}
  };
}

module.exports = Object.freeze({ createFakeRepositories, makeProfile, clone });
