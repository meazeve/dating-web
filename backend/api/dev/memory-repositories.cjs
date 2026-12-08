'use strict';

/**
 * 进程内内存仓储（Lane D 的 dev / test 兜底）
 * ------------------------------------------------------------------
 * PENDING_CONTRACT: 真正的 RepositorySet 由 Lane A 提供
 * （backend/repositories/index.cjs）。本文件只用于：
 *   1) REPOSITORY_DRIVER=memory 时在没有 Lane A 仓储前让 API 可独立启动；
 *   2) backend/api 的 HTTP 测试注入 fake repo/engines。
 * 方法签名遵循 docs/MVP_CONTRACT.md §10.2 的最小集 + 少量可选扩展
 * （setSessionState / getActiveSession / ensureDateForMatch / listOps / listProposals）。
 * 不得用于生产。
 */

const crypto = require('node:crypto');
const { PRODUCT_DEFAULTS, FIELD_KEYS, MATCH_ACTIVE_STATUSES } = require('../../core/constants.cjs');

class RepositoryError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'RepositoryError';
    this.code = code;
    this.details = details || null;
  }
}

const TERMINAL_MATCH = new Set(['declined', 'expired', 'cancelled', 'completed']);
const ACTIVE_SESSION_STATES = new Set(['S0_opening', 'S1_self', 'S2_expect', 'S3_gaps', 'S4_confirm']);
const TERMINAL_DATE = new Set(['completed', 'no_show', 'cancelled', 'expired']);

function clone(value) {
  if (value === undefined || value === null) return value;
  return structuredClone(value);
}

function emptyFields() {
  const fields = Object.create(null);
  for (const key of FIELD_KEYS) fields[key] = { status: 'unknown' };
  return fields;
}

function paginate(items, limit, cursor) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : 20;
  const offset = cursor ? Number.parseInt(String(cursor), 10) : 0;
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const slice = items.slice(start, start + max);
  const next = start + max < items.length ? String(start + max) : null;
  return { items: slice, nextCursor: next };
}

function createMemoryRepositories(opts) {
  const options = opts || {};
  const clock = options.clock || (() => new Date());
  const iso = () => clock().toISOString();

  // 人类可读平台 ID（LP-######），镜像 supabase/p4_mvp/007_platform_id.sql 的触发器。
  let platformSeq = 0;
  const nextPlatformId = () => `LP-${String((platformSeq += 1)).padStart(6, '0')}`;

  const users = new Map();
  const profiles = new Map();
  const sessions = new Map();
  const messages = new Map();
  const drafts = new Map();
  const profileVersions = new Map();
  const runs = new Map();
  const matches = new Map();
  const matchOptins = new Map(); // `${userId}|${weekKey}`：本周主动 opt-in（活跃匹配池）
  const matchOptinPrefs = new Map(); // userId -> { userId, autoWeekly, updatedAt }
  const decisions = new Map();
  const dialogueSessions = new Map();
  const dialogueMessages = new Map();
  const dates = new Map();
  const checkins = new Map();
  const feedbacks = new Map();
  const reports = new Map();
  const blocks = new Map();
  const bans = new Map();
  const reviewItems = new Map(); // id -> 复核项（人工队列，P0 占位）
  const reviewDedupe = new Map(); // dedupeKey -> id
  const notifications = new Map();
  const consents = new Map();
  const agentMemories = new Map();
  const agentInstructions = new Map();
  const agentKnowledge = new Map();
  const agentThreads = new Map();
  const agentThreadMessages = [];
  const config = new Map();
  const auditLog = [];
  const idempotency = new Map();

  // ---------------- users ----------------

  const usersApi = {
    async ensureUser(input) {
      const userId = input && input.userId;
      if (!userId) throw new RepositoryError('VALIDATION_ERROR', 'userId 必填');
      let user = users.get(userId);
      if (!user) {
        const role = ['user', 'ops', 'admin'].includes(input.roleHint) ? input.roleHint : 'user';
        user = {
          userId,
          platformId: nextPlatformId(),
          email: input.email || null,
          role,
          status: 'active',
          reviewStatus: 'not_required',
          reviewReason: null,
          createdAt: iso(),
          updatedAt: iso()
        };
        users.set(userId, user);
      } else if (input.email && !user.email) {
        user.email = input.email;
        user.updatedAt = iso();
      }
      return clone(user);
    },
    async getUser(userId) {
      const user = users.get(userId);
      return user ? clone(user) : null;
    },
    async setStatus({ userId, status }) {
      const user = requireUser(userId);
      user.status = status;
      user.updatedAt = iso();
      return clone(user);
    },
    async setReviewStatus({ userId, reviewStatus, reason }) {
      const user = requireUser(userId);
      user.reviewStatus = reviewStatus;
      user.reviewReason = reason || null;
      user.updatedAt = iso();
      return clone(user);
    },
    // 扩展（PENDING_CONTRACT）：仅测试/本地种子用；真实提权只能由 DBA 执行 SQL（§7.3）
    async setRole({ userId, role }) {
      if (!['user', 'ops', 'admin'].includes(role)) {
        throw new RepositoryError('VALIDATION_ERROR', 'role 不合法');
      }
      const user = requireUser(userId);
      user.role = role;
      user.updatedAt = iso();
      return clone(user);
    },
    async listPendingReviews({ limit, cursor } = {}) {
      const items = [...users.values()]
        .filter(user => user.reviewStatus === 'pending')
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map(user => {
          const profile = profiles.get(user.userId);
          const fields = (profile && profile.fields) || emptyFields();
          return {
            userId: user.userId,
            displayName: valueOf(fields, 'display_name') || null,
            ageBand: (profile && profile.derived && profile.derived.ageBand) || null,
            city: valueOf(fields, 'city') || null,
            gender: valueOf(fields, 'gender') || null,
            reviewStatus: user.reviewStatus,
            createdAt: user.createdAt
          };
        });
      return paginate(items, limit, cursor);
    },
    async requestDeletion({ userId, reason }) {
      const user = requireUser(userId);
      const requestedAt = clock();
      const purgeAfter = new Date(requestedAt.getTime() + 30 * 24 * 3600_000);
      user.status = 'deletion_pending';
      user.deletionRequestedAt = requestedAt.toISOString();
      user.purgeAfter = purgeAfter.toISOString();
      user.deletionReason = reason || null;
      user.updatedAt = iso();
      return { status: user.status, requestedAt: user.deletionRequestedAt, purgeAfter: user.purgeAfter };
    },
    // 扩展（PENDING_CONTRACT）：安全引擎给 ops 发通知需要
    async listOps() {
      return [...users.values()]
        .filter(user => user.role === 'ops' || user.role === 'admin')
        .map(user => ({ userId: user.userId, role: user.role }));
    }
  };

  function requireUser(userId) {
    const user = users.get(userId);
    if (!user) throw new RepositoryError('NOT_FOUND', '用户不存在');
    return user;
  }

  function valueOf(fields, key) {
    const entry = fields && fields[key];
    if (!entry || entry.status !== 'answered') return null;
    return entry.value === undefined ? null : entry.value;
  }

  // ---------------- profiles ----------------

  function ensureProfile(userId) {
    let profile = profiles.get(userId);
    if (!profile) {
      const user = users.get(userId);
      profile = {
        userId,
        version: 1,
        onboardingCompleted: false,
        fields: emptyFields(),
        derived: { ageBand: null },
        tags: [],
        photos: [],
        admission: {
          eligible: false,
          reason: 'not_onboarded',
          reviewStatus: (user && user.reviewStatus) || 'not_required'
        },
        updatedAt: iso()
      };
      profiles.set(userId, profile);
    }
    return profile;
  }

  function refreshDerived(profile) {
    const birth = valueOf(profile.fields, 'birth_date');
    profile.derived = { ageBand: birth ? require('../../core/constants.cjs').deriveAgeBand(birth, clock()) : null };
  }

  const profilesApi = {
    async getOwn(userId) {
      return clone(ensureProfile(userId));
    },
    async getVersion({ userId, versionNo }) {
      const list = profileVersions.get(userId) || [];
      const found = list.find(item => item.versionNo === versionNo);
      return found ? clone(found) : null;
    },
    async getLatestVersion(userId) {
      const list = profileVersions.get(userId) || [];
      return list.length ? clone(list[list.length - 1]) : null;
    },
    async saveProfile({ userId, expectedVersion, fields, tags }) {
      const profile = ensureProfile(userId);
      if (Number.isInteger(expectedVersion) && expectedVersion !== profile.version) {
        throw new RepositoryError('CONFLICT', '资料版本冲突', { currentVersion: profile.version });
      }
      for (const [key, entry] of Object.entries(fields || {})) {
        if (!Object.prototype.hasOwnProperty.call(profile.fields, key)) continue;
        // 契约 §10.2 未规定写入形状：兼容 {status,value} 与原始值（Lane A 仓储按原始值接收）。
        let next;
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          next = Object.assign({}, entry);
        } else if (entry === undefined || entry === null) {
          next = { status: 'unknown' };
        } else {
          next = { status: 'answered', value: entry };
        }
        if (next.status !== 'answered') delete next.value;
        profile.fields[key] = next;
      }
      if (Array.isArray(tags)) profile.tags = tags.slice();
      refreshDerived(profile);
      profile.version += 1;
      profile.updatedAt = iso();
      return clone(profile);
    },
    async getProjection({ viewerId, targetUserId, stage }) {
      const profile = ensureProfile(targetUserId);
      const revealed = stage === 'after_mutual';
      const projection = {
        userId: targetUserId,
        displayName: valueOf(profile.fields, 'display_name') || '用户',
        ageBand: profile.derived.ageBand,
        city: valueOf(profile.fields, 'city'),
        photos: clone(profile.photos) || [],
        revealed
      };
      if (revealed) {
        projection.heightCm = valueOf(profile.fields, 'height_cm');
        projection.educationLevel = valueOf(profile.fields, 'education_level');
        projection.occupation = valueOf(profile.fields, 'occupation');
        projection.relationshipStatus = valueOf(profile.fields, 'relationship_status');
        projection.wantsKids = valueOf(profile.fields, 'wants_kids');
        projection.bioText = valueOf(profile.fields, 'bio_text');
        projection.expectText = valueOf(profile.fields, 'expect_text');
        projection.tags = clone(profile.tags) || [];
      }
      return clone(projection);
    },
    async listEligible({ limit, excludeUserIds }) {
      const excluded = new Set(excludeUserIds || []);
      return [...profiles.values()]
        .filter(profile => profile.admission && profile.admission.eligible)
        .filter(profile => !excluded.has(profile.userId))
        .slice(0, limit || 50)
        .map(profile => ({
          userId: profile.userId,
          displayName: valueOf(profile.fields, 'display_name'),
          ageBand: profile.derived.ageBand,
          city: valueOf(profile.fields, 'city'),
          tags: clone(profile.tags)
        }));
    }
  };

  // ---------------- onboarding ----------------

  function activeSessionFor(userId) {
    for (const session of sessions.values()) {
      if (session.userId === userId && ACTIVE_SESSION_STATES.has(session.state)) return session;
    }
    return null;
  }

  function buildSessionBundle(session) {
    const msgList = [...messages.values()].filter(message => message.sessionId === session.id);
    const draft = drafts.get(session.userId) || { sessionId: session.id, versionNo: 1, fields: emptyFields(), openQuestions: [] };
    const answered = Object.values(draft.fields).filter(entry => entry && entry.status === 'answered').length;
    return {
      session: clone(session),
      messages: clone(msgList),
      fields: clone(draft.fields),
      openQuestions: clone(draft.openQuestions || []),
      progress: { answered, minAnswered: 9, total: 12 },
      admission: { eligible: Boolean(session.admitted), reason: session.admissionReason || 'insufficient_fields' }
    };
  }

  function hasActiveConsent(userId, type) {
    const list = consents.get(userId) || [];
    const relevant = list.filter(item => item.type === type);
    if (relevant.length === 0) return false;
    const latest = relevant[relevant.length - 1];
    return latest.granted === true && !latest.revokedAt;
  }

  const onboardingApi = {
    async startOrResume({ userId, forceNew, mode }) {
      let active = activeSessionFor(userId);
      if (active && forceNew) {
        active.state = 'abandoned';
        active.updatedAt = iso();
        active = null;
      }
      if (active) return { session: clone(active), messages: clone([...messages.values()].filter(m => m.sessionId === active.id)), reused: true };
      const session = {
        id: crypto.randomUUID(),
        userId,
        state: 'S0_opening',
        turnCount: 0,
        mode: mode === 'deep' ? 'deep' : 'standard',
        canConfirm: false,
        admitted: false,
        admissionReason: null,
        createdAt: iso(),
        updatedAt: iso()
      };
      sessions.set(session.id, session);
      const opening = {
        id: crypto.randomUUID(),
        sessionId: session.id,
        role: 'agent',
        content: '怎么称呼你？',
        createdAt: iso()
      };
      messages.set(opening.id, opening);
      drafts.set(userId, { sessionId: session.id, versionNo: 1, fields: emptyFields(), openQuestions: [] });
      return { session: clone(session), messages: clone([opening]), reused: false };
    },
    async getSession({ userId, sessionId }) {
      const session = sessions.get(sessionId);
      if (!session || session.userId !== userId) throw new RepositoryError('NOT_FOUND', '会话不存在');
      return buildSessionBundle(session);
    },
    async listMessages({ sessionId, afterMessageId, limit }) {
      let list = [...messages.values()].filter(message => message.sessionId === sessionId);
      if (afterMessageId !== undefined && afterMessageId !== null && afterMessageId !== '') {
        const index = list.findIndex(message => message.id === String(afterMessageId));
        if (index >= 0) list = list.slice(index + 1);
      }
      if (Number.isInteger(limit) && limit > 0) list = list.slice(0, limit);
      return clone(list);
    },
    async listSessions({ userId, limit } = {}) {
      const size = Math.max(1, Math.min(100, Number(limit) || 10));
      return clone([...sessions.values()]
        .filter(row => row.userId === userId)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, size));
    },
    async appendMessage(input) {
      const session = sessions.get(input.sessionId);
      if (!session) throw new RepositoryError('NOT_FOUND', '会话不存在');
      if (input.clientMessageId) {
        const existing = [...messages.values()].find(
          message => message.sessionId === input.sessionId && message.clientMessageId === input.clientMessageId
        );
        if (existing) return clone(existing);
      }
      const message = {
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: input.role,
        content: input.content,
        clientMessageId: input.clientMessageId || null,
        intent: input.intent || null,
        extractedFields: clone(input.extractedFields) || null,
        createdAt: iso()
      };
      messages.set(message.id, message);
      if (input.role === 'user') {
        session.turnCount += 1;
        session.updatedAt = iso();
      }
      return clone(message);
    },
    async getDraft(userId) {
      const draft = drafts.get(userId);
      return draft ? clone(draft) : null;
    },
    async saveDraft({ userId, sessionId, versionNo, fields, openQuestions }) {
      const draft = {
        sessionId,
        versionNo: versionNo === undefined || versionNo === null ? 1 : versionNo,
        fields: clone(fields) || emptyFields(),
        openQuestions: clone(openQuestions) || []
      };
      drafts.set(userId, draft);
      return clone(draft);
    },
    async confirm(input) {
      const session = sessions.get(input.sessionId);
      if (!session || session.userId !== input.userId) throw new RepositoryError('NOT_FOUND', '会话不存在');
      if (session.state !== 'S4_confirm') throw new RepositoryError('STATE_INVALID', '只有 S4_confirm 可确认');
      const draft = drafts.get(input.userId) || { versionNo: 1, fields: emptyFields() };
      if (Number.isInteger(input.draftVersion) && input.draftVersion !== draft.versionNo) {
        throw new RepositoryError('CONFLICT', '草稿版本冲突', {
          expected: input.draftVersion,
          actual: draft.versionNo
        });
      }
      const mergedFields = Object.assign({}, draft.fields, clone(input.fields) || {});
      const profile = ensureProfile(input.userId);
      profile.fields = mergedFields;
      profile.onboardingCompleted = true;
      refreshDerived(profile);

      const answeredKeys = FIELD_KEYS.filter(key => valueOf(mergedFields, key) !== null);
      const gender = valueOf(mergedFields, 'gender');
      const genderPref = valueOf(mergedFields, 'gender_preference');
      const gateConfidence = ['gender', 'gender_preference'].every(key => {
        const entry = mergedFields[key];
        return entry && entry.status === 'answered' && (!entry.confidence || entry.confidence >= 0.8);
      });
      let admitted = answeredKeys.length >= 9 && Boolean(gender) && Boolean(genderPref) && gateConfidence;
      let admissionReason = 'pass';
      if (answeredKeys.length < 9) admissionReason = 'insufficient_fields';
      else if (!gateConfidence || !gender || !genderPref) admissionReason = 'low_confidence_gates';
      if (gender === 'undisclosed') {
        admitted = false;
        admissionReason = 'gender_undisclosed';
      }

      const user = requireUser(input.userId);
      // 契约 §9.5：未授予 terms/privacy 时 confirm 仍 200，但 admitted=false
      if (admitted && !(hasActiveConsent(input.userId, 'terms') && hasActiveConsent(input.userId, 'privacy'))) {
        admitted = false;
        admissionReason = 'term_not_accepted';
      }
      if (admitted && user.reviewStatus === 'not_required' && gender === 'male') {
        user.reviewStatus = 'pending';
        admitted = false;
        admissionReason = 'male_review_pending';
      }
      profile.admission = { eligible: admitted, reason: admissionReason, reviewStatus: user.reviewStatus };
      profile.version += 1;
      profile.updatedAt = iso();

      session.state = admitted ? 'S5_pool_eligible' : 'S5_confirmed_not_eligible';
      session.admitted = admitted;
      session.admissionReason = admissionReason;
      session.canConfirm = false;
      session.updatedAt = iso();

      const version = {
        id: crypto.randomUUID(),
        userId: input.userId,
        versionNo: (profileVersions.get(input.userId) || []).length + 1,
        state: session.state,
        admitted,
        admissionReason,
        answeredFields: answeredKeys.length,
        fields: clone(mergedFields),
        createdAt: iso()
      };
      const list = profileVersions.get(input.userId) || [];
      list.push(version);
      profileVersions.set(input.userId, list);

      return {
        profileVersionId: version.id,
        versionNo: version.versionNo,
        admitted,
        state: session.state,
        admissionReason,
        answeredFields: answeredKeys.length,
        replayed: false
      };
    },
    async getLatestConfirmedVersion(userId) {
      const list = profileVersions.get(userId) || [];
      return list.length ? clone(list[list.length - 1]) : null;
    },
    // 扩展（PENDING_CONTRACT）：引擎推进状态需要
    async setSessionState({ sessionId, state, canConfirm, admitted, admissionReason }) {
      const session = sessions.get(sessionId);
      if (!session) throw new RepositoryError('NOT_FOUND', '会话不存在');
      if (state) session.state = state;
      if (canConfirm !== undefined) session.canConfirm = canConfirm;
      if (admitted !== undefined) session.admitted = admitted;
      if (admissionReason !== undefined) session.admissionReason = admissionReason;
      session.updatedAt = iso();
      return clone(session);
    },
    async getActiveSession(userId) {
      const active = activeSessionFor(userId);
      return active ? clone(active) : null;
    }
  };

  // ---------------- matching ----------------

  function userPair(match) {
    return [match.userA, match.userB];
  }

  function isParticipant(match, userId) {
    return match && (match.userA === userId || match.userB === userId);
  }

  const matchingApi = {
    async createRun({ scope, requestedBy }) {
      const run = {
        id: crypto.randomUUID(),
        scope: scope || 'all',
        status: 'running',
        requestedBy: requestedBy || null,
        counts: null,
        error: null,
        startedAt: iso(),
        finishedAt: null
      };
      runs.set(run.id, run);
      return clone(run);
    },
    async updateRun({ runId, status, counts, error }) {
      const run = runs.get(runId);
      if (!run) throw new RepositoryError('NOT_FOUND', '运行不存在');
      if (status) run.status = status;
      if (counts !== undefined) run.counts = clone(counts);
      if (error !== undefined) run.error = error;
      if (status && status !== 'running') run.finishedAt = iso();
      return clone(run);
    },
    async getRun(runId) {
      const run = runs.get(runId);
      return run ? clone(run) : null;
    },
    async listEligiblePool({ limit }) {
      return profilesApi.listEligible({ limit: limit || 50 });
    },
    // ---------------- 活跃匹配池（本周 opt-in） ----------------
    async optInWeekly({ userId, weekKey }) {
      const key = `${userId}|${weekKey}`;
      let row = matchOptins.get(key);
      if (!row) {
        row = { userId, weekKey, optedInAt: iso() };
        matchOptins.set(key, row);
      }
      return clone(row);
    },
    async getWeeklyOptIn({ userId, weekKey }) {
      return clone(matchOptins.get(`${userId}|${weekKey}`) || null);
    },
    async listWeeklyOptInUserIds({ weekKey }) {
      return [...matchOptins.values()]
        .filter(row => row.weekKey === weekKey)
        .map(row => row.userId)
        .sort();
    },
    // ---------------- 自动每周报名偏好（新用户默认关闭） ----------------
    async getOptInPref({ userId }) {
      return clone(matchOptinPrefs.get(userId) || null);
    },
    async setOptInPref({ userId, autoWeekly }) {
      const row = { userId, autoWeekly: Boolean(autoWeekly), updatedAt: iso() };
      matchOptinPrefs.set(userId, row);
      return clone(row);
    },
    async listAutoWeeklyUserIds() {
      return [...matchOptinPrefs.values()]
        .filter(row => row.autoWeekly)
        .map(row => row.userId)
        .sort();
    },
    async findExistingPair({ userId, candidateId }) {
      const userA = [userId, candidateId].sort()[0];
      const userB = [userId, candidateId].sort()[1];
      for (const match of matches.values()) {
        if (match.userA === userA && match.userB === userB && MATCH_ACTIVE_STATUSES.includes(match.status)) {
          return clone(match);
        }
      }
      return null;
    },
    async createMatch({ runId, userA, userB, score, reasons, criteria }) {
      const sorted = [userA, userB].sort();
      if (sorted[0] === sorted[1]) throw new RepositoryError('VALIDATION_ERROR', '不能与自己匹配');
      for (const match of matches.values()) {
        if (match.userA === sorted[0] && match.userB === sorted[1] && MATCH_ACTIVE_STATUSES.includes(match.status)) {
          throw new RepositoryError('CONFLICT', '已存在非终态匹配');
        }
      }
      const match = {
        id: crypto.randomUUID(),
        runId: runId || null,
        userA: sorted[0],
        userB: sorted[1],
        status: 'pending_dialogue',
        score: typeof score === 'number' ? score : null,
        reasons: clone(reasons) || [],
        criteria: clone(criteria) || null,
        createdAt: iso(),
        publishedAt: null,
        decisionDueAt: null,
        closedAt: null
      };
      matches.set(match.id, match);
      return clone(match);
    },
    async getMatch(matchId) {
      const match = matches.get(matchId);
      return match ? clone(match) : null;
    },
    async listMatches({ userId, status, limit, cursor }) {
      let list = [...matches.values()].filter(match => isParticipant(match, userId));
      if (Array.isArray(status)) list = list.filter(match => status.includes(match.status));
      else if (status === 'active') list = list.filter(match => !TERMINAL_MATCH.has(match.status));
      else if (status === 'closed') list = list.filter(match => TERMINAL_MATCH.has(match.status));
      list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return paginate(clone(list), limit, cursor);
    },
    async getCurrentMatch(userId) {
      const list = [...matches.values()]
        .filter(match => isParticipant(match, userId))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const active = list.find(match => !TERMINAL_MATCH.has(match.status));
      if (active) return clone(active);
      const sevenDaysAgo = clock().getTime() - 7 * 24 * 3600_000;
      const recent = list.find(match => new Date(match.closedAt || match.createdAt).getTime() >= sevenDaysAgo);
      return recent ? clone(recent) : null;
    },
    async updateMatchStatus({ matchId, status, reason }) {
      const match = matches.get(matchId);
      if (!match) throw new RepositoryError('NOT_FOUND', '匹配不存在');
      if (TERMINAL_MATCH.has(match.status) && status !== match.status) {
        throw new RepositoryError('CONFLICT', '匹配已是终态');
      }
      match.status = status;
      match.closeReason = reason || match.closeReason || null;
      if (status === 'awaiting_decision' && !match.publishedAt) match.publishedAt = iso();
      if (TERMINAL_MATCH.has(status)) match.closedAt = iso();
      return clone(match);
    },
    async listExpiredMatches(now) {
      const at = now instanceof Date ? now : new Date(now || Date.now());
      return [...matches.values()]
        .filter(match => match.status === 'awaiting_decision' && match.decisionDueAt && new Date(match.decisionDueAt) <= at)
        .map(clone);
    },
    async setDecision({ matchId, userId, decision, reason, expiresAt }) {
      const match = matches.get(matchId);
      if (!match) throw new RepositoryError('NOT_FOUND', '匹配不存在');
      if (!isParticipant(match, userId)) throw new RepositoryError('NOT_FOUND', '匹配不存在');
      if (!['accept', 'decline'].includes(decision)) throw new RepositoryError('VALIDATION_ERROR', 'decision 不合法');
      let byUser = decisions.get(matchId);
      if (!byUser) {
        byUser = new Map();
        decisions.set(matchId, byUser);
      }
      const existing = byUser.get(userId);
      if (existing) {
        if (existing.decision === decision) return clone(existing);
        throw new RepositoryError('CONFLICT', '已提交不同表态');
      }
      const row = {
        matchId,
        userId,
        decision,
        reason: reason || null,
        decidedAt: iso(),
        expiresAt: expiresAt || null
      };
      byUser.set(userId, row);
      return clone(row);
    },
    async getDecisions(matchId) {
      const byUser = decisions.get(matchId);
      return byUser ? clone([...byUser.values()]) : [];
    },
    async countWeeklyPublished(userId, weekStart) {
      const start = weekStart instanceof Date ? weekStart.getTime() : new Date(weekStart || 0).getTime();
      return [...matches.values()].filter(match => {
        if (!isParticipant(match, userId) || !match.publishedAt) return false;
        return new Date(match.publishedAt).getTime() >= start;
      }).length;
    }
  };

  // ---------------- dialogue ----------------

  const dialogueApi = {
    async createSession({ matchId, plan }) {
      const existing = [...dialogueSessions.values()].find(session => session.matchId === matchId);
      if (existing) return clone(existing);
      const session = {
        id: crypto.randomUUID(),
        matchId,
        status: 'pending',
        roundCount: 0,
        plan: clone(plan) || null,
        verdict: null,
        startedAt: iso(),
        endedAt: null
      };
      dialogueSessions.set(session.id, session);
      return clone(session);
    },
    async getSession(matchId) {
      const session = [...dialogueSessions.values()].find(item => item.matchId === matchId);
      return session ? clone(session) : null;
    },
    async appendMessage({ sessionId, round, speaker, content }) {
      const message = { id: crypto.randomUUID(), sessionId, round, speaker, content, createdAt: iso() };
      const list = dialogueMessages.get(sessionId) || [];
      list.push(message);
      dialogueMessages.set(sessionId, list);
      return clone(message);
    },
    async listMessages({ sessionId, limit }) {
      const list = dialogueMessages.get(sessionId) || [];
      return clone(Number.isInteger(limit) ? list.slice(0, limit) : list);
    },
    async finishSession({ matchId, status, rounds, verdict }) {
      const session = [...dialogueSessions.values()].find(item => item.matchId === matchId);
      if (!session) throw new RepositoryError('NOT_FOUND', '对话会话不存在');
      session.status = status;
      session.roundCount = rounds === undefined ? session.roundCount : rounds;
      session.verdict = clone(verdict) || session.verdict;
      session.endedAt = iso();
      return clone(session);
    },
    async deleteSessionsForMatch(matchId) {
      let removed = 0;
      for (const [id, session] of [...dialogueSessions.entries()]) {
        if (session.matchId !== matchId) continue;
        dialogueSessions.delete(id);
        dialogueMessages.delete(id);
        removed += 1;
      }
      return { removed };
    }
  };

  // ---------------- dates ----------------

  function findDateByMatch(matchId) {
    for (const date of dates.values()) {
      if (date.matchId === matchId && !TERMINAL_DATE.has(date.status)) return date;
    }
    for (const date of dates.values()) {
      if (date.matchId === matchId) return date;
    }
    return null;
  }

  function createDatePlaceholder(matchId) {
    const date = {
      id: crypto.randomUUID(),
      matchId,
      status: 'proposed',
      proposerId: null,
      proposals: [],
      selectedProposalId: null,
      note: null,
      completionNote: null,
      createdAt: iso(),
      confirmedAt: null,
      completedAt: null,
      cancelledAt: null,
      cancelReason: null
    };
    dates.set(date.id, date);
    return date;
  }

  const datesApi = {
    async getByMatch(matchId) {
      const date = findDateByMatch(matchId);
      return date ? clone(date) : null;
    },
    async createProposals({ matchId, proposerId, proposals, note }) {
      let date = findDateByMatch(matchId);
      if (!date) date = createDatePlaceholder(matchId);
      if (date.proposals.length > 0) {
        throw new RepositoryError('CONFLICT', '已有约会方案');
      }
      if (!['proposed'].includes(date.status)) {
        throw new RepositoryError('STATE_INVALID', '当前约会状态不可提案');
      }
      date.proposerId = proposerId;
      date.note = note === undefined ? null : note;
      date.proposals = (proposals || []).map(proposal => ({
        id: crypto.randomUUID(),
        startAt: proposal.startAt,
        endAt: proposal.endAt,
        timezone: proposal.timezone || 'Asia/Shanghai',
        place: {
          name: proposal.placeName,
          area: proposal.placeArea,
          note: proposal.placeNote || null
        },
        status: 'proposed'
      }));
      return clone(date);
    },
    async selectProposal({ dateId, userId, proposalId }) {
      const date = dates.get(dateId);
      if (!date) throw new RepositoryError('NOT_FOUND', '约会不存在');
      if (date.status !== 'proposed') throw new RepositoryError('STATE_INVALID', '当前约会状态不可选择');
      const target = date.proposals.find(proposal => proposal.id === proposalId);
      if (!target) throw new RepositoryError('NOT_FOUND', '方案不存在');
      for (const proposal of date.proposals) proposal.status = proposal.id === proposalId ? 'selected' : 'rejected';
      date.selectedProposalId = proposalId;
      date.status = 'selected';
      return clone(date);
    },
    async confirmDate({ dateId }) {
      const date = dates.get(dateId);
      if (!date) throw new RepositoryError('NOT_FOUND', '约会不存在');
      if (date.status !== 'selected') throw new RepositoryError('STATE_INVALID', '当前约会状态不可确认');
      date.status = 'confirmed';
      date.confirmedAt = iso();
      return clone(date);
    },
    async completeDate({ dateId, occurred, note }) {
      const date = dates.get(dateId);
      if (!date) throw new RepositoryError('NOT_FOUND', '约会不存在');
      if (date.status !== 'confirmed') throw new RepositoryError('STATE_INVALID', '当前约会状态不可结案');
      date.status = occurred === false ? 'no_show' : 'completed';
      date.completedAt = iso();
      date.completionNote = note || null;
      return clone(date);
    },
    async cancelDate({ dateId, reason }) {
      const date = dates.get(dateId);
      if (!date) throw new RepositoryError('NOT_FOUND', '约会不存在');
      if (TERMINAL_DATE.has(date.status)) throw new RepositoryError('CONFLICT', '约会已结束');
      date.status = 'cancelled';
      date.cancelledAt = iso();
      date.cancelReason = reason || null;
      return clone(date);
    },
    // 扩展（PENDING_CONTRACT）：取消/过期后允许复用同一条 Date 重新提案
    async reopenForProposals({ dateId }) {
      const date = dates.get(dateId);
      if (!date) throw new RepositoryError('NOT_FOUND', '约会不存在');
      if (!['cancelled', 'expired'].includes(date.status)) {
        throw new RepositoryError('STATE_INVALID', '当前约会状态不可重新提案');
      }
      date.status = 'proposed';
      date.proposals = [];
      date.selectedProposalId = null;
      date.proposerId = null;
      date.note = null;
      date.cancelledAt = null;
      date.cancelReason = null;
      date.confirmedAt = null;
      date.updatedAt = iso();
      return clone(date);
    },
    async getDate(dateId) {
      const date = dates.get(dateId);
      return date ? clone(date) : null;
    },
    async listDates({ userId, scope, limit, cursor }) {
      const rows = [];
      for (const date of dates.values()) {
        const match = matches.get(date.matchId);
        if (!match || !isParticipant(match, userId)) continue;
        rows.push(date);
      }
      let filtered = rows;
      const now = clock().getTime();
      if (scope === 'upcoming') {
        filtered = rows.filter(date => date.status === 'confirmed' && startOf(date) && startOf(date) >= now);
      } else if (scope === 'completed') {
        filtered = rows.filter(date => date.status === 'completed' || date.status === 'no_show');
      } else if (scope === 'cancelled') {
        filtered = rows.filter(date => date.status === 'cancelled' || date.status === 'expired');
      }
      filtered.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return paginate(clone(filtered), limit, cursor);
    },
    async addCheckin({ dateId, userId, status, note }) {
      const checkin = {
        id: crypto.randomUUID(),
        dateId,
        userId,
        status,
        note: note === undefined ? null : note,
        createdAt: iso()
      };
      const list = checkins.get(dateId) || [];
      list.push(checkin);
      checkins.set(dateId, list);
      return clone(checkin);
    },
    async listProposals(dateId) {
      const date = dates.get(dateId);
      return date ? clone(date.proposals) : [];
    },
    // 扩展（PENDING_CONTRACT）：双方 accept 后创建 date 占位
    async ensureDateForMatch({ matchId }) {
      const existing = findDateByMatch(matchId);
      if (existing) return clone(existing);
      return clone(createDatePlaceholder(matchId));
    }
  };

  function startOf(date) {
    const proposal = (date.proposals || []).find(item => item.id === date.selectedProposalId);
    const value = proposal ? proposal.startAt : date.startAt;
    if (!value) return null;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? null : time;
  }

  // ---------------- feedback ----------------

  const feedbackApi = {
    async create(input) {
      const existing = [...feedbacks.values()].find(
        row => row.dateId === input.dateId && row.userId === input.userId
      );
      if (existing) throw new RepositoryError('CONFLICT', '已提交过反馈');
      const feedback = {
        id: crypto.randomUUID(),
        dateId: input.dateId,
        userId: input.userId,
        met: input.met,
        safety: input.safety,
        wouldMeetAgain: input.wouldMeetAgain === undefined ? null : input.wouldMeetAgain,
        rating: input.rating === undefined ? null : input.rating,
        note: input.note === undefined ? null : input.note,
        createdAt: iso()
      };
      feedbacks.set(feedback.id, feedback);
      return clone(feedback);
    },
    async getByDateAndUser({ dateId, userId }) {
      const row = [...feedbacks.values()].find(item => item.dateId === dateId && item.userId === userId);
      return row ? clone(row) : null;
    },
    async listByUser({ userId, limit, cursor }) {
      const rows = [...feedbacks.values()]
        .filter(item => item.userId === userId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return paginate(clone(rows), limit, cursor);
    }
  };

  // ---------------- safety ----------------

  const safetyApi = {
    async createReport(input) {
      const report = {
        id: crypto.randomUUID(),
        reporterId: input.reporterId,
        targetUserId: input.targetUserId,
        matchId: input.matchId || null,
        dateId: input.dateId || null,
        reason: input.reason,
        detail: input.detail || null,
        evidence: clone(input.evidence) || [],
        status: 'open',
        resolution: null,
        createdAt: iso(),
        updatedAt: iso()
      };
      reports.set(report.id, report);
      return clone(report);
    },
    async getOpenReport({ reporterId, targetUserId }) {
      for (const report of reports.values()) {
        if (report.reporterId === reporterId && report.targetUserId === targetUserId
          && (report.status === 'open' || report.status === 'reviewing')) {
          return clone(report);
        }
      }
      return null;
    },
    async listReports({ status, limit, cursor }) {
      let rows = [...reports.values()];
      if (status) rows = rows.filter(report => report.status === status);
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return paginate(clone(rows), limit, cursor);
    },
    async getReport(reportId) {
      const report = reports.get(reportId);
      return report ? clone(report) : null;
    },
    async resolveReport({ reportId, action, reason }) {
      const report = reports.get(reportId);
      if (!report) throw new RepositoryError('NOT_FOUND', '举报不存在');
      if (report.status === 'actioned' || report.status === 'dismissed') {
        throw new RepositoryError('CONFLICT', '举报已处置');
      }
      report.status = action === 'dismiss' ? 'dismissed' : 'actioned';
      report.resolution = { action, reason: reason || null, resolvedAt: iso() };
      report.updatedAt = iso();
      return clone(report);
    },
    async createBlock({ blockerId, blockedId, matchId, reason }) {
      const key = blockerId + ':' + blockedId;
      if (blocks.has(key)) return clone(blocks.get(key));
      const block = {
        id: crypto.randomUUID(),
        blockerId,
        blockedId,
        matchId: matchId || null,
        reason: reason || null,
        createdAt: iso(),
        revokedAt: null
      };
      blocks.set(key, block);
      return clone(block);
    },
    async getBlock({ blockerId, blockedId }) {
      const block = blocks.get(blockerId + ':' + blockedId);
      return block && !block.revokedAt ? clone(block) : null;
    },
    async isBlocked({ userIdA, userIdB }) {
      const forward = blocks.get(userIdA + ':' + userIdB);
      const backward = blocks.get(userIdB + ':' + userIdA);
      return Boolean((forward && !forward.revokedAt) || (backward && !backward.revokedAt));
    },
    async createBan({ userId, scope, reason, startsAt, endsAt, actorId }) {
      const ban = {
        id: crypto.randomUUID(),
        userId,
        scope: scope || 'matching',
        reason: reason || null,
        status: 'active',
        startsAt: startsAt || iso(),
        endsAt: endsAt || null,
        createdAt: iso(),
        liftedAt: null,
        actorId: actorId || null
      };
      const list = bans.get(userId) || [];
      list.push(ban);
      bans.set(userId, list);
      return clone(ban);
    },
    async getActiveBan(userId) {
      const list = bans.get(userId) || [];
      const now = clock().getTime();
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const ban = list[index];
        if (ban.status !== 'active') continue;
        if (ban.endsAt && new Date(ban.endsAt).getTime() <= now) {
          ban.status = 'expired';
          continue;
        }
        return clone(ban);
      }
      return null;
    },
    async listPendingReports({ limit, cursor }) {
      const rows = [...reports.values()]
        .filter(report => report.status === 'open' || report.status === 'reviewing')
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return paginate(clone(rows), limit, cursor);
    }
  };

  // ---------------- reviews（复核队列，P0 占位） ----------------

  const REVIEW_SOURCES = ['decision_support', 'moderation', 'report'];
  const REVIEW_STATUSES = ['pending', 'reviewed', 'dismissed', 'escalated'];
  const REVIEW_SEVERITIES = ['low', 'medium', 'high'];
  const REVIEW_DECISION_STATUS = { review: 'reviewed', dismiss: 'dismissed', escalate: 'escalated' };
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const reviewsApi = {
    async createItem(input) {
      const data = input || {};
      if (!REVIEW_SOURCES.includes(data.source)) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项source非法', { field: 'source' });
      }
      if (!UUID_RE.test(String(data.subjectUserId || ''))) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项subjectUserId非法', { field: 'subjectUserId' });
      }
      if (!data.dedupeKey || typeof data.dedupeKey !== 'string' || data.dedupeKey.length > 200) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项dedupeKey非法', { field: 'dedupeKey' });
      }
      if (!data.summary || typeof data.summary !== 'string' || data.summary.length > 500) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项summary非法', { field: 'summary' });
      }
      const severity = data.severity === undefined || data.severity === null ? 'medium' : data.severity;
      if (!REVIEW_SEVERITIES.includes(severity)) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项severity非法', { field: 'severity' });
      }
      const existingId = reviewDedupe.get(data.dedupeKey);
      if (existingId) {
        const existing = reviewItems.get(existingId);
        if (existing) return clone(existing);
      }
      const at = iso();
      const row = {
        id: crypto.randomUUID(),
        source: data.source,
        sourceId: data.sourceId || null,
        subjectUserId: data.subjectUserId,
        matchId: data.matchId || null,
        severity,
        summary: data.summary,
        payload: data.payload && typeof data.payload === 'object' ? clone(data.payload) : {},
        status: 'pending',
        decision: null,
        decisionReason: null,
        decidedBy: null,
        decidedAt: null,
        dedupeKey: data.dedupeKey,
        createdAt: at,
        updatedAt: at
      };
      reviewItems.set(row.id, row);
      reviewDedupe.set(row.dedupeKey, row.id);
      return clone(row);
    },
    async listItems({ status = 'pending', source, subjectUserId, limit, cursor } = {}) {
      if (!REVIEW_STATUSES.includes(status)) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项status非法', { field: 'status' });
      }
      if (source && !REVIEW_SOURCES.includes(source)) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项source非法', { field: 'source' });
      }
      if (subjectUserId && !UUID_RE.test(String(subjectUserId))) {
        throw new RepositoryError('VALIDATION_ERROR', '复核项subjectUserId非法', { field: 'subjectUserId' });
      }
      const rows = [...reviewItems.values()]
        .filter(item => item.status === status)
        .filter(item => (source ? item.source === source : true))
        .filter(item => (subjectUserId ? item.subjectUserId === subjectUserId : true))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return paginate(clone(rows), limit, cursor);
    },
    async getItem(id) {
      return clone(reviewItems.get(id) || null);
    },
    async resolveItem({ id, decision, reason, actorId } = {}) {
      if (!REVIEW_DECISION_STATUS[decision]) {
        throw new RepositoryError('VALIDATION_ERROR', '复核决定非法', { field: 'decision' });
      }
      if (reason !== undefined && reason !== null && String(reason).length > 500) {
        throw new RepositoryError('VALIDATION_ERROR', '复核理由过长', { field: 'reason' });
      }
      const row = reviewItems.get(id);
      if (!row) throw new RepositoryError('NOT_FOUND', '复核项不存在', { id });
      if (row.status !== 'pending') {
        throw new RepositoryError('STATE_INVALID', '复核项已处置', { status: row.status });
      }
      const at = iso();
      row.status = REVIEW_DECISION_STATUS[decision];
      row.decision = decision;
      row.decisionReason = reason === undefined || reason === null || reason === '' ? null : String(reason);
      row.decidedBy = actorId || null;
      row.decidedAt = at;
      row.updatedAt = at;
      return clone(row);
    }
  };

  // ---------------- notifications ----------------

  const notificationsApi = {
    async create({ userId, type, title, body, payload }) {
      const notification = {
        id: crypto.randomUUID(),
        userId,
        type,
        title,
        body,
        payload: clone(payload) || null,
        readAt: null,
        createdAt: iso()
      };
      notifications.set(notification.id, notification);
      return clone(notification);
    },
    async list({ userId, unread, limit, cursor }) {
      let rows = [...notifications.values()].filter(item => item.userId === userId);
      if (unread) rows = rows.filter(item => !item.readAt);
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return paginate(clone(rows), limit, cursor);
    },
    async markRead({ userId, ids, markAll }) {
      let updated = 0;
      for (const notification of notifications.values()) {
        if (notification.userId !== userId || notification.readAt) continue;
        if (markAll || (Array.isArray(ids) && ids.includes(notification.id))) {
          notification.readAt = iso();
          updated += 1;
        }
      }
      return { updated };
    },
    async countUnread(userId) {
      let count = 0;
      for (const notification of notifications.values()) {
        if (notification.userId === userId && !notification.readAt) count += 1;
      }
      return count;
    }
  };

  // ---------------- consents ----------------

  const consentsApi = {
    async upsert({ userId, type, version, granted }) {
      const list = consents.get(userId) || [];
      const record = {
        type,
        version,
        granted,
        grantedAt: granted ? iso() : null,
        revokedAt: granted ? null : iso(),
        updatedAt: iso()
      };
      list.push(record);
      consents.set(userId, list);
      return clone(record);
    },
    async list(userId) {
      const list = consents.get(userId) || [];
      return clone(list);
    },
    async has({ userId, type, version }) {
      const list = consents.get(userId) || [];
      const relevant = list.filter(item => item.type === type && (!version || item.version === version));
      if (relevant.length === 0) return false;
      const latest = relevant[relevant.length - 1];
      return latest.granted === true && !latest.revokedAt;
    }
  };

  // ---------------- agent（我的分身） ----------------

  const agentApi = {
    async listMemories({ userId, limit } = {}) {
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const items = [...agentMemories.values()]
        .filter((row) => row.userId === userId && !row.archivedAt)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, size);
      return { items: clone(items), nextCursor: null };
    },
    async createMemory({ userId, text, source = 'user' } = {}) {
      if (!text || !String(text).trim()) throw new RepositoryError('VALIDATION_ERROR', 'text 必填');
      const row = {
        id: crypto.randomUUID(),
        userId,
        text: String(text).trim(),
        source,
        archivedAt: null,
        createdAt: iso(),
        updatedAt: iso()
      };
      agentMemories.set(row.id, row);
      return clone(row);
    },
    async updateMemory({ userId, id, text } = {}) {
      const row = agentMemories.get(id);
      if (!row || row.userId !== userId) throw new RepositoryError('NOT_FOUND', '记忆不存在');
      row.text = String(text || '').trim();
      row.updatedAt = iso();
      return clone(row);
    },
    async deleteMemory({ userId, id } = {}) {
      const row = agentMemories.get(id);
      if (!row || row.userId !== userId) throw new RepositoryError('NOT_FOUND', '记忆不存在');
      agentMemories.delete(id);
      return { removed: 1 };
    },
    async archiveOldMemories({ userId, keep = 30 } = {}) {
      const active = [...agentMemories.values()]
        .filter((row) => row.userId === userId && !row.archivedAt)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const overflow = active.slice(Math.max(1, Number(keep) || 30));
      for (const row of overflow) {
        row.archivedAt = iso();
        row.archivedSummary = `${overflow.length} 条较早记忆已压缩归档`;
        row.updatedAt = iso();
      }
      return { archived: overflow.length };
    },
    async getInstruction({ userId } = {}) {
      const row = agentInstructions.get(userId);
      return row ? clone(row) : null;
    },
    async setInstruction({ userId, text } = {}) {
      const row = { userId, text: String(text || '').trim(), updatedAt: iso() };
      agentInstructions.set(userId, row);
      return clone(row);
    },
    async listKnowledge({ userId, limit } = {}) {
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const items = [...agentKnowledge.values()]
        .filter((row) => row.userId === userId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, size);
      return { items: clone(items), nextCursor: null };
    },
    async createKnowledge({ userId, name, kind, status, excerpt = null, sizeBytes = null } = {}) {
      const row = {
        id: crypto.randomUUID(),
        userId,
        name,
        kind,
        status,
        excerpt,
        sizeBytes,
        createdAt: iso()
      };
      agentKnowledge.set(row.id, row);
      return clone(row);
    },
    async deleteKnowledge({ userId, id } = {}) {
      const row = agentKnowledge.get(id);
      if (!row || row.userId !== userId) throw new RepositoryError('NOT_FOUND', '知识库条目不存在');
      agentKnowledge.delete(id);
      return { removed: 1 };
    },

    async listThreads({ userId, limit } = {}) {
      const size = Math.max(1, Math.min(100, Number(limit) || 30));
      const items = [...agentThreads.values()]
        .filter(row => row.userId === userId)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, size)
        .map(row => {
          const messages = agentThreadMessages.filter(message => message.threadId === row.id);
          const last = messages[messages.length - 1] || null;
          return Object.assign({}, row, {
            hasOwnerReply: messages.some(message => message.role === 'owner'),
            lastMessage: last ? { role: last.role, content: last.content, createdAt: last.createdAt } : null
          });
        });
      return { items: clone(items), nextCursor: null };
    },
    async getThread({ userId, threadId } = {}) {
      const row = agentThreads.get(threadId);
      if (!row || row.userId !== userId) throw new RepositoryError('NOT_FOUND', '对话不存在');
      const list = agentThreadMessages.filter(message => message.threadId === threadId);
      return { thread: clone(row), messages: clone(list) };
    },
    async findThreadByMatch({ userId, matchId } = {}) {
      for (const row of agentThreads.values()) {
        if (row.userId === userId && row.matchId === matchId && row.origin === 'match') return clone(row);
      }
      return null;
    },
    async createThread({ userId, matchId = null, origin = 'match', title } = {}) {
      if (!title || !String(title).trim()) throw new RepositoryError('VALIDATION_ERROR', 'title 必填');
      const row = {
        id: crypto.randomUUID(),
        userId,
        matchId: matchId === undefined ? null : matchId,
        origin,
        title: String(title).trim(),
        status: 'open',
        createdAt: iso(),
        updatedAt: iso()
      };
      agentThreads.set(row.id, row);
      return clone(row);
    },
    async appendThreadMessage({ userId, threadId, role = 'agent', content, meta = null } = {}) {
      const thread = agentThreads.get(threadId);
      if (!thread || thread.userId !== userId) throw new RepositoryError('NOT_FOUND', '对话不存在');
      if (thread.status !== 'open') throw new RepositoryError('CONFLICT', '对话已结束');
      if (!content || !String(content).trim()) throw new RepositoryError('VALIDATION_ERROR', 'content 必填');
      const row = {
        id: crypto.randomUUID(),
        threadId,
        role,
        content: String(content).trim(),
        meta: meta || null,
        createdAt: iso()
      };
      agentThreadMessages.push(row);
      thread.updatedAt = iso();
      return clone(row);
    },
    async closeThread({ userId, threadId } = {}) {
      const row = agentThreads.get(threadId);
      if (!row || row.userId !== userId) throw new RepositoryError('NOT_FOUND', '对话不存在');
      row.status = 'closed';
      row.updatedAt = iso();
      return clone(row);
    },
    async deleteThreads({ userId, ids } = {}) {
      if (!Array.isArray(ids) || !ids.length) throw new RepositoryError('VALIDATION_ERROR', 'ids 不能为空');
      let removed = 0;
      for (const id of ids) {
        const row = agentThreads.get(id);
        if (!row || row.userId !== userId || row.origin !== 'match') continue;
        agentThreads.delete(id);
        for (let i = agentThreadMessages.length - 1; i >= 0; i -= 1) {
          if (agentThreadMessages[i].threadId === id) agentThreadMessages.splice(i, 1);
        }
        removed += 1;
      }
      return { removed };
    }
  };

  // ---------------- config ----------------

  const configApi = {
    async get(key) {
      if (config.has(key)) return clone(config.get(key));
      const entry = PRODUCT_DEFAULTS[key];
      return entry ? clone(entry.value) : null;
    },
    async getMany(keys) {
      const out = {};
      for (const key of keys || []) out[key] = await configApi.get(key);
      return out;
    },
    async set({ key, value }) {
      config.set(key, clone(value));
      return clone(value);
    },
    async getPublic() {
      const minAnswered = (await configApi.get('onboarding.admission_min_answered')) || { min: 9 };
      const minConfidence = (await configApi.get('onboarding.admission_min_confidence')) || { min: 0.8 };
      const maxTurns = (await configApi.get('onboarding.max_turns')) || { max: 15 };
      const criteria = (await configApi.get('onboarding.min_criteria_answered')) || { min: 3, max: 5 };
      const cadence = (await configApi.get('matching.cadence')) || {};
      const weeklyQuota = (await configApi.get('matching.weekly_quota')) || PRODUCT_DEFAULTS['matching.weekly_quota'].value;
      const maleReview = (await configApi.get('matching.male_requires_review')) || { enabled: true };
      const proposalsMin = (await configApi.get('date.proposals_min')) || { min: 3 };
      const proposalsMax = (await configApi.get('date.proposals_max')) || { max: 5 };
      const checkinWindow = (await configApi.get('safety.checkin_window_hours')) || { hours: 24 };
      const candidateProjection = (await configApi.get('privacy.min_candidate_projection')) || {
        fields: ['display_name', 'age_band', 'city']
      };
      return {
        onboarding: {
          maxTurns: maxTurns.max,
          minAnswered: minAnswered.min,
          minConfidence: minConfidence.min,
          criteriaMin: criteria.min,
          criteriaMax: criteria.max
        },
        matching: {
          cadence,
          weeklyQuota: weeklyQuota.count,
          maleRequiresReview: Boolean(maleReview.enabled)
        },
        date: { proposalsMin: proposalsMin.min, proposalsMax: proposalsMax.max },
        safety: { checkinWindowHours: checkinWindow.hours },
        privacy: { candidateFields: candidateProjection.fields }
      };
    }
  };

  // ---------------- audit / idempotency ----------------

  const auditApi = {
    async write({ actorId, action, targetType, targetId, meta }) {
      const row = {
        id: crypto.randomUUID(),
        actorId: actorId || null,
        action,
        targetType: targetType || null,
        targetId: targetId || null,
        meta: clone(meta) || null,
        createdAt: iso()
      };
      auditLog.push(row);
      return clone(row);
    },
    // 扩展：测试与本地排查用
    async list({ limit } = {}) {
      return clone(auditLog.slice(-1 * (limit || 100)));
    }
  };

  const idempotencyApi = {
    async get({ scope, key, userId }) {
      const id = scope + ':' + key + ':' + userId;
      const row = idempotency.get(id);
      if (!row) return null;
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= clock().getTime()) {
        idempotency.delete(id);
        return null;
      }
      return clone(row);
    },
    async put(input) {
      const id = (input.scope || 'api') + ':' + input.key + ':' + input.userId;
      const row = {
        scope: input.scope || 'api',
        key: input.key,
        userId: input.userId,
        method: input.method,
        path: input.path,
        requestHash: input.requestHash,
        response: clone(input.response),
        status: input.status || 200,
        expiresAt: input.expiresAt instanceof Date ? input.expiresAt.toISOString() : input.expiresAt,
        createdAt: iso()
      };
      idempotency.set(id, row);
      return clone(row);
    },
    async purgeExpired(now) {
      const at = (now instanceof Date ? now : clock()).getTime();
      for (const [id, row] of idempotency) {
        if (row.expiresAt && new Date(row.expiresAt).getTime() <= at) idempotency.delete(id);
      }
    }
  };

  return {
    users: usersApi,
    profiles: profilesApi,
    onboarding: onboardingApi,
    matching: matchingApi,
    dialogue: dialogueApi,
    dates: datesApi,
    feedback: feedbackApi,
    safety: safetyApi,
    reviews: reviewsApi,
    notifications: notificationsApi,
    consents: consentsApi,
    agent: agentApi,
    config: configApi,
    audit: auditApi,
    idempotency: idempotencyApi
  };
}

module.exports = { createMemoryRepositories, RepositoryError, TERMINAL_MATCH };
