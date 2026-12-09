'use strict';

/**
 * 内存仓储实现（REPOSITORY_DRIVER=memory）
 * ------------------------------------------------------------------
 * - 纯 Map，无 I/O；用于单元测试与本地演示。
 * - 主动镜像 supabase/p4_mvp/001_mvp.sql 的关键约束：
 *     无序对唯一、user_a < user_b、一个 match 最多一个未终态 date、
 *     一个 date 最多一个 selected 提案、举报去重、每个用户最多一个 active 封禁、
 *     同一 user+type 只有一条有效 consent、feedback unique(date,user)。
 * - 时间一律来自 clock.now()，内部存 ISO 字符串（与 PostgREST 返回一致）。
 * - 所有写方法都显式校验 userId 归属；越权抛 FORBIDDEN，找不到抛 NOT_FOUND。
 */

const constants = require('../../core/constants.cjs');

/**
 * @param {{env:object, logger:object, clock:{now:()=>Date}, RepositoryError:Function, shared:object}} deps
 */
function createMemoryRepositories(deps) {
  const { clock, shared } = deps;
  const { repoError } = shared;
  const {
    clampLimit, decodeCursor, encodeCursor, isPlainObject, iso, makePage,
    normalizeProfileFields, normalizeTags, optionalDate, optionalString, optionalUuid,
    requireInt, requireOneOf, requireString, requireUuid, sanitizePayload, toProjection
  } = shared;

  // ---------------- 内部状态 ----------------
  const db = {
    users: new Map(),
    profiles: new Map(),
    versions: new Map(),
    sessions: new Map(),
    messages: [],
    drafts: new Map(),
    runs: new Map(),
    matches: new Map(),
    matchOptins: new Map(), // `${userId}|${weekKey}`：本周主动 opt-in 的用户
    matchOptinPrefs: new Map(), // userId -> { userId, autoWeekly, updatedAt }：自动每周报名偏好
    decisions: new Map(),
    dialogueSessions: new Map(), // matchId -> session
    dialogueMessages: [],
    dates: new Map(),
    proposals: new Map(),
    checkins: new Map(),
    feedback: new Map(),
    reports: new Map(),
    blocks: new Map(), // `${blocker}:${blocked}`
    bans: new Map(),
    reviewItems: new Map(), // id -> 复核项（人工队列，P0 占位）
    reviewDedupe: new Map(), // dedupeKey -> id（幂等去重）
    notifications: new Map(),
    consents: [],
    agentMemories: new Map(),
    agentInstructions: new Map(),
    agentKnowledge: new Map(),
    agentThreads: new Map(),
    agentThreadMessages: [],
    config: new Map(),
    audit: [],
    idempotency: new Map() // `${scope}|${key}|${userId}`
  };

  const seq = { message: 0, dialogueMessage: 0, audit: 0, platformId: 0, threadMessage: 0 };

  const now = () => clock.now();
  const nowIso = () => iso(now());
  const clone = (value) => (value === undefined || value === null ? value : structuredClone(value));
  const uuid = () => require('node:crypto').randomUUID();

  /**
   * 人类可读平台 ID（LP-######），镜像 supabase/p4_mvp/007_platform_id.sql 的触发器：
   * 前缀 LP- + 6 位零填充序号，序号来自自增计数器（并发安全在真实库由 sequence 保证）。
   */
  const nextPlatformId = () => `LP-${String((seq.platformId += 1)).padStart(6, '0')}`;

  /** 周键：ISO 周一（UTC）的 YYYY-MM-DD，与 backend/core/constants.cjs isoWeekKey 对齐。 */
  function requireWeekKey(value, field) {
    requireString(value, field, { min: 10, max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw repoError('VALIDATION_ERROR', `${field} 必须是 YYYY-MM-DD`, { field });
    }
  }

  function addMs(date, ms) {
    return new Date(date.getTime() + ms);
  }
  function addDays(date, days) {
    return addMs(date, days * 24 * 3600 * 1000);
  }

  function auditWrite(actorId, action, targetType, targetId, meta) {
    seq.audit += 1;
    const row = {
      id: String(seq.audit),
      actorId: actorId || null,
      action,
      targetType: targetType || null,
      targetId: targetId === undefined || targetId === null ? null : String(targetId),
      meta: meta ? sanitizePayload(meta) : {},
      createdAt: nowIso()
    };
    db.audit.push(row);
    return clone(row);
  }

  // 演示默认配置与 SQL demo bootstrap 对齐（便于 memory/supabase 行为一致）
  for (const [key, entry] of Object.entries(constants.PRODUCT_DEFAULTS)) {
    db.config.set(key, {
      key,
      value: clone(entry.value),
      description: entry.description,
      confirmedAt: nowIso()
    });
  }
  db.config.set('demo.mode', {
    key: 'demo.mode', value: { enabled: true }, description: 'demo bootstrap', confirmedAt: nowIso()
  });

  function getProfileInternal(userId) {
    return db.profiles.get(userId) || null;
  }

  function decorateProfile(profile) {
    if (!profile) return null;
    return {
      ...clone(profile),
      ageBand: constants.deriveAgeBand(profile.birthDate, now())
    };
  }

  function matchBetween(userIdA, userIdB) {
    const [a, b] = userIdA < userIdB ? [userIdA, userIdB] : [userIdB, userIdA];
    for (const match of db.matches.values()) {
      if (match.userA === a && match.userB === b) return match;
    }
    return null;
  }

  function requireMatch(matchId) {
    const match = db.matches.get(matchId);
    if (!match) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
    return match;
  }

  function requireParticipant(match, userId) {
    if (match.userA !== userId && match.userB !== userId) {
      throw repoError('FORBIDDEN', '无权访问该匹配', { matchId: match.id });
    }
  }

  function userActiveBan(userId) {
    for (const ban of db.bans.values()) {
      if (ban.userId !== userId || ban.status !== 'active') continue;
      if (ban.endsAt && new Date(ban.endsAt).getTime() <= now().getTime()) {
        ban.status = 'expired';
        continue;
      }
      return ban;
    }
    return null;
  }

  function requireActiveUser(userId) {
    const user = db.users.get(userId);
    if (!user) throw repoError('NOT_FOUND', '用户不存在', { userId });
    return user;
  }

  function profileSummary(profile) {
    // 仅供匹配引擎内部使用（不是对外投影）：引擎需要 birthDate 派生 age 做 18+ 与年龄偏好硬门。
    // API 对用户/匹配对象的投影仍由 profiles.getProjection 决定，永不下发 birthDate。
    return {
      userId: profile.userId,
      displayName: profile.displayName || '',
      ageBand: constants.deriveAgeBand(profile.birthDate, now()),
      birthDate: profile.birthDate || null,
      city: profile.city || '',
      gender: profile.gender || null,
      genderPreference: clone(profile.genderPreference || []),
      heightCm: profile.heightCm ?? null,
      educationLevel: profile.educationLevel ?? null,
      occupation: profile.occupation ?? null,
      relationshipStatus: clone(profile.relationshipStatus || []),
      wantsKids: profile.wantsKids ?? null,
      bioText: profile.bioText ?? null,
      expectText: profile.expectText ?? null,
      tags: clone(profile.tags || []),
      profileVersion: profile.profileVersion
    };
  }

  function configNumber(key, path, fallback) {
    const entry = db.config.get(key);
    const value = entry && entry.value;
    const n = value && path ? value[path] : undefined;
    return typeof n === 'number' ? n : fallback;
  }

  function applyConfirmedFields(userId, fieldsJson) {
    const answered = {};
    for (const [key, entry] of Object.entries(fieldsJson || {})) {
      if (!entry || entry.status !== 'answered') continue;
      answered[key] = entry.value;
    }
    if (Object.keys(answered).length === 0) return null;
    const normalized = normalizeProfileFields(answered, { today: now() });
    const existing = getProfileInternal(userId) || baseProfile(userId);
    const merged = {
      ...existing,
      ...normalized,
      profileVersion: (existing.profileVersion || 0) + 1,
      updatedAt: nowIso()
    };
    db.profiles.set(userId, merged);
    return merged;
  }

  function baseProfile(userId) {
    return {
      userId,
      displayName: '',
      gender: null,
      birthDate: null,
      city: '',
      heightCm: null,
      educationLevel: null,
      occupation: '',
      relationshipStatus: [],
      wantsKids: null,
      bioText: '',
      expectText: '',
      genderPreference: [],
      tags: [],
      onboardingCompleted: false,
      profileVersion: 1,
      createdAt: nowIso(),
      updatedAt: nowIso()
    };
  }

  function listEligibleInternal({ limit, excludeUserIds } = {}) {
    const excluded = new Set(Array.isArray(excludeUserIds) ? excludeUserIds.map((id) => String(id).toLowerCase()) : []);
    const rows = [];
    for (const profile of db.profiles.values()) {
      if (!profile.onboardingCompleted) continue;
      if (!profile.gender) continue;
      if (!Array.isArray(profile.genderPreference) || profile.genderPreference.length === 0) continue;
      if (excluded.has(profile.userId)) continue;
      const user = db.users.get(profile.userId);
      if (!user || user.status !== 'active') continue;
      if (user.reviewStatus === 'pending' || user.reviewStatus === 'rejected') continue;
      if (userActiveBan(profile.userId)) continue;
      rows.push(profileSummary(profile));
    }
    rows.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    return rows.slice(0, clampLimit(limit, 50));
  }

  // ---------------- users ----------------
  const users = {
    async ensureUser({ userId, email, roleHint } = {}) {
      requireUuid(userId, 'userId');
      const normalizedEmail = optionalString(email, 'email', { max: 320 });
      const existing = db.users.get(userId);
      if (existing) {
        if (normalizedEmail) existing.email = normalizedEmail;
        existing.updatedAt = nowIso();
        return clone(existing);
      }
      // roleHint 只来自 JWT/app_metadata，且是"首次建行提示"。
      // admin/ops 只能由 DBA 用 SQL 提升（契约 §7.3）；仓储层不接受任何自助提权。
      const role = 'user';
      const row = {
        userId,
        // 平台 ID 在首次建行时分配（对齐 SQL 的 BEFORE INSERT 触发器），之后不变。
        platformId: nextPlatformId(),
        email: normalizedEmail,
        role,
        status: 'active',
        reviewStatus: 'not_required',
        reviewReason: null,
        deletionRequestedAt: null,
        purgeAfter: null,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      db.users.set(userId, row);
      return clone(row);
    },

    async getUser(userId) {
      requireUuid(userId, 'userId');
      return clone(db.users.get(userId) || null);
    },

    async setStatus({ userId, status } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(status, constants.USER_STATUSES, 'status');
      const user = db.users.get(userId);
      if (!user) throw repoError('NOT_FOUND', '用户不存在', { userId });
      user.status = status;
      user.updatedAt = nowIso();
      auditWrite(null, 'user.status', 'user', userId, { status });
      return clone(user);
    },

    async setReviewStatus({ userId, reviewStatus, reason } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(reviewStatus, constants.REVIEW_STATUSES, 'reviewStatus');
      const user = db.users.get(userId);
      if (!user) throw repoError('NOT_FOUND', '用户不存在', { userId });
      user.reviewStatus = reviewStatus;
      user.reviewReason = optionalString(reason, 'reason', { max: 500 });
      user.updatedAt = nowIso();
      auditWrite(null, 'user.review', 'user', userId, { reviewStatus });
      return clone(user);
    },

    async listPendingReviews({ limit, cursor } = {}) {
      const offset = decodeCursor(cursor);
      const items = [...db.users.values()]
        .filter((user) => user.reviewStatus === 'pending')
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    },

    async requestDeletion({ userId, reason } = {}) {
      requireUuid(userId, 'userId');
      const user = db.users.get(userId);
      if (!user) throw repoError('NOT_FOUND', '用户不存在', { userId });
      const requestedAt = now();
      user.status = 'deletion_pending';
      user.deletionRequestedAt = iso(requestedAt);
      user.purgeAfter = iso(addDays(requestedAt, 30));
      user.updatedAt = nowIso();
      auditWrite(userId, 'user.delete_request', 'user', userId, { reason: optionalString(reason, 'reason', { max: 500 }) });
      return { status: user.status, purgeAfter: user.purgeAfter };
    }
  };

  // ---------------- profiles ----------------
  const profiles = {
    async getOwn(userId) {
      requireUuid(userId, 'userId');
      return decorateProfile(getProfileInternal(userId));
    },

    async getVersion({ userId, versionNo } = {}) {
      requireUuid(userId, 'userId');
      requireInt(versionNo, 'versionNo', { min: 1 });
      for (const version of db.versions.values()) {
        if (version.userId === userId && version.versionNo === versionNo) return clone(version);
      }
      return null;
    },

    async getLatestVersion(userId) {
      requireUuid(userId, 'userId');
      let latest = null;
      for (const version of db.versions.values()) {
        if (version.userId !== userId) continue;
        if (!latest || version.versionNo > latest.versionNo) latest = version;
      }
      return clone(latest);
    },

    async saveProfile({ userId, expectedVersion, fields, tags, source } = {}) {
      requireUuid(userId, 'userId');
      const normalized = normalizeProfileFields(fields || {}, { today: now() });
      const normalizedTags = normalizeTags(tags);
      const existing = getProfileInternal(userId);

      if (existing) {
        if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== existing.profileVersion) {
          throw repoError('CONFLICT', '资料版本冲突', {
            expectedVersion, actualVersion: existing.profileVersion
          });
        }
        const merged = {
          ...existing,
          ...normalized,
          ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
          profileVersion: existing.profileVersion + 1,
          updatedAt: nowIso()
        };
        db.profiles.set(userId, merged);
        auditWrite(userId, 'profile.save', 'profile', userId, { source: source || 'user_edit', version: merged.profileVersion });
        return decorateProfile(merged);
      }

      if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== 0 && expectedVersion !== 1) {
        throw repoError('CONFLICT', '资料版本冲突', { expectedVersion, actualVersion: 0 });
      }
      const row = {
        ...baseProfile(userId),
        ...normalized,
        ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
        updatedAt: nowIso()
      };
      db.profiles.set(userId, row);
      auditWrite(userId, 'profile.save', 'profile', userId, { source: source || 'user_edit', version: row.profileVersion });
      return decorateProfile(row);
    },

    async getProjection({ viewerId, targetUserId, stage = 'match_card' } = {}) {
      requireUuid(viewerId, 'viewerId');
      requireUuid(targetUserId, 'targetUserId');
      if (!['match_card', 'after_mutual'].includes(stage)) {
        throw repoError('VALIDATION_ERROR', 'stage 非法', { field: 'stage' });
      }
      const target = getProfileInternal(targetUserId);
      if (!target) throw repoError('NOT_FOUND', '目标资料不存在', { targetUserId });

      if (viewerId === targetUserId) {
        return toProjection(decorateProfile(target), stage);
      }

      const match = matchBetween(viewerId, targetUserId);
      const visible = match
        && match.publishedAt
        && ['awaiting_decision', 'mutual_yes', 'completed'].includes(match.status)
        ? match
        : null;
      if (!visible) throw repoError('NOT_FOUND', '无可见匹配', { targetUserId });

      // 产品决策（2026-12-04）：match_card 阶段即可见低敏投影（name/ageBand/city），
      // 用户需要先看到对方是谁才能决定见不见；扩展字段仍要求 mutual_yes/completed。
      const extra = ['mutual_yes', 'completed'].includes(visible.status);
      if (stage === 'after_mutual' && !extra) {
        throw repoError('CONFLICT', '尚未互相接受', { matchId: visible.id });
      }
      return toProjection(decorateProfile(target), stage === 'after_mutual' && extra ? 'after_mutual' : 'match_card');
    },

    async getProjections({ viewerId, targetUserIds, stage = 'match_card' } = {}) {
      requireUuid(viewerId, 'viewerId');
      if (!Array.isArray(targetUserIds)) throw repoError('VALIDATION_ERROR', 'targetUserIds 必须是数组', { field: 'targetUserIds' });
      return Promise.all(targetUserIds.map(async targetUserId => {
        try {
          return await profiles.getProjection({ viewerId, targetUserId, stage });
        } catch {
          return null;
        }
      }));
    },

    async listEligible({ limit, excludeUserIds } = {}) {
      return listEligibleInternal({ limit, excludeUserIds });
    }
  };

  // ---------------- onboarding ----------------
  const ACTIVE_STATES = constants.ONBOARDING_ACTIVE_STATES;

  function sessionBundle(session) {
    return {
      session: clone(session),
      messages: db.messages.filter((m) => m.sessionId === session.id).map(clone),
      draft: clone(db.drafts.get(session.userId) || null)
    };
  }

  const onboarding = {
    async startOrResume({ userId, forceNew = false, mode = 'standard' } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(mode, Object.values(constants.ONBOARDING_MODES), 'mode');
      if (!forceNew) {
        for (const session of db.sessions.values()) {
          if (session.userId === userId && ACTIVE_STATES.includes(session.state)) {
            return { session: clone(session), reused: true };
          }
        }
      }
      const session = {
        id: uuid(),
        userId,
        state: constants.ONBOARDING_STATES.S0_OPENING,
        mode,
        turnCount: 0,
        termsAcceptedAt: null,
        termsVersion: null,
        startedAt: nowIso(),
        completedAt: null,
        createdAt: nowIso()
      };
      db.sessions.set(session.id, session);
      return { session: clone(session), reused: false };
    },

    async getSession({ userId, sessionId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      const session = db.sessions.get(sessionId);
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.userId !== userId) throw repoError('FORBIDDEN', '无权访问该会话', { sessionId });
      return sessionBundle(session);
    },

    /* 资料收集历史：供「分身对话」归档以只读线程展示（不复制数据）。 */
    async listSessions({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(20, Number(limit) || 10));
      return [...db.sessions.values()]
        .filter((session) => session.userId === userId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, size)
        .map(clone);
    },

    async listMessages({ sessionId, afterMessageId, limit } = {}) {
      requireUuid(sessionId, 'sessionId');
      const after = afterMessageId === undefined || afterMessageId === null ? 0 : Number(afterMessageId);
      return db.messages
        .filter((m) => m.sessionId === sessionId && m.id > after)
        .sort((a, b) => a.id - b.id)
        .slice(0, clampLimit(limit, 100))
        .map(clone);
    },

    async appendMessage({ sessionId, userId, role, content, clientMessageId, intent, extractedFields } = {}) {
      requireUuid(sessionId, 'sessionId');
      requireUuid(userId, 'userId');
      requireOneOf(role, ['agent', 'user'], 'role');
      requireString(content, 'content', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      const session = db.sessions.get(sessionId);
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.userId !== userId) throw repoError('FORBIDDEN', '无权写入该会话', { sessionId });
      if (!ACTIVE_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已结束', { state: session.state });
      }
      const clientId = optionalUuid(clientMessageId, 'clientMessageId');
      if (role === 'user' && !clientId) {
        throw repoError('VALIDATION_ERROR', '用户消息必须带 clientMessageId', { field: 'clientMessageId' });
      }
      if (clientId) {
        const existing = db.messages.find((m) => m.sessionId === sessionId && m.clientMessageId === clientId);
        if (existing) return clone(existing);
      }
      seq.message += 1;
      const row = {
        id: seq.message,
        sessionId,
        userId,
        role,
        content,
        clientMessageId: clientId,
        intent: optionalString(intent, 'intent', { max: 120 }),
        extractedFields: isPlainObject(extractedFields) ? clone(extractedFields) : {},
        createdAt: nowIso()
      };
      db.messages.push(row);
      if (role === 'user') session.turnCount += 1;
      return clone(row);
    },

    async getDraft(userId) {
      requireUuid(userId, 'userId');
      const draft = db.drafts.get(userId);
      if (!draft) return null;
      return { sessionId: draft.sessionId, versionNo: draft.versionNo, fields: clone(draft.fields), openQuestions: clone(draft.openQuestions) };
    },

    async saveDraft({ userId, sessionId, versionNo, fields, openQuestions } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      const session = db.sessions.get(sessionId);
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.userId !== userId) throw repoError('FORBIDDEN', '无权写入该草稿', { sessionId });
      if (!ACTIVE_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已结束', { state: session.state });
      }
      const existing = db.drafts.get(userId);
      if (existing && versionNo !== undefined && versionNo !== null && versionNo !== existing.versionNo) {
        throw repoError('CONFLICT', '草稿版本冲突', { expectedVersion: versionNo, actualVersion: existing.versionNo });
      }
      const draft = {
        userId,
        sessionId,
        versionNo: existing ? existing.versionNo + 1 : 1,
        fields: isPlainObject(fields) ? clone(fields) : {},
        openQuestions: Array.isArray(openQuestions) ? clone(openQuestions) : [],
        updatedAt: nowIso()
      };
      db.drafts.set(userId, draft);
      return { sessionId: draft.sessionId, versionNo: draft.versionNo, fields: clone(draft.fields), openQuestions: clone(draft.openQuestions) };
    },

    async confirm({ userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireUuid(confirmIdempotencyKey, 'confirmIdempotencyKey');
      requireInt(draftVersion, 'draftVersion', { min: 0 });
      if (!isPlainObject(fields)) throw repoError('VALIDATION_ERROR', 'fields 必须是对象', { field: 'fields' });

      for (const version of db.versions.values()) {
        if (version.sessionId === sessionId && version.confirmIdempotencyKey === confirmIdempotencyKey) {
          return {
            profileVersionId: version.id,
            versionNo: version.versionNo,
            admitted: version.admitted,
            state: version.admitted ? constants.ONBOARDING_STATES.S5_POOL_ELIGIBLE : constants.ONBOARDING_STATES.S5_CONFIRMED_NOT_ELIGIBLE,
            admissionReason: version.admissionReason,
            replayed: true
          };
        }
      }

      const session = db.sessions.get(sessionId);
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.userId !== userId) throw repoError('FORBIDDEN', '无权确认该会话', { sessionId });
      if (constants.ONBOARDING_TERMINAL_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已终态', { state: session.state });
      }
      if (session.state !== constants.ONBOARDING_STATES.S4_CONFIRM) {
        throw repoError('CONFLICT', '尚未进入确认阶段', { state: session.state });
      }
      const draft = db.drafts.get(userId);
      if (draft && draft.sessionId === sessionId && draft.versionNo !== draftVersion) {
        throw repoError('CONFLICT', '草稿版本冲突', { expectedVersion: draftVersion, actualVersion: draft.versionNo });
      }

      let answered = 0;
      for (const [key, entry] of Object.entries(fields)) {
        if (!constants.isFieldKey(key)) continue;
        if (!isPlainObject(entry)) throw repoError('VALIDATION_ERROR', `字段 ${key} 结构非法`, { field: key });
        const status = entry.status;
        requireOneOf(status, Object.values(constants.FIELD_STATUSES), `fields.${key}.status`);
        const hasValue = Object.prototype.hasOwnProperty.call(entry, 'value') && entry.value !== undefined && entry.value !== null;
        if (status === 'answered' && !hasValue) {
          throw repoError('VALIDATION_ERROR', `字段 ${key} answered 必须带 value`, { field: key });
        }
        if (status !== 'answered' && hasValue) {
          throw repoError('VALIDATION_ERROR', `字段 ${key} 非 answered 不得带 value`, { field: key });
        }
        if (status === 'answered') answered += 1;
      }

      const minAnswered = configNumber('onboarding.admission_min_answered', 'min', constants.LIMITS.ONBOARDING_MIN_ANSWERED);
      const minConfidence = configNumber('onboarding.admission_min_confidence', 'min', constants.LIMITS.HARD_GATE_MIN_CONFIDENCE);

      session.termsAcceptedAt = session.termsAcceptedAt || nowIso();
      session.termsVersion = session.termsVersion || optionalString(termsVersion, 'termsVersion', { max: 40 });

      let admissionReason = 'pass';
      if (!session.termsAcceptedAt) admissionReason = 'term_not_accepted';
      else if (answered === 0) admissionReason = 'all_unknown';
      else if (answered < minAnswered) admissionReason = 'insufficient_fields';

      if (admissionReason === 'pass') {
        for (const gateKey of constants.HARD_GATE_FIELDS) {
          const entry = fields[gateKey];
          if (!entry || entry.status !== 'answered') continue;
          const confidence = typeof entry.confidence === 'number' ? entry.confidence : 0;
          if (confidence < minConfidence) {
            admissionReason = 'low_confidence_gates';
            break;
          }
        }
      }

      const admitted = admissionReason === 'pass';
      let versionNo = 0;
      for (const version of db.versions.values()) {
        if (version.userId === userId) versionNo = Math.max(versionNo, version.versionNo);
      }
      versionNo += 1;

      const hardGates = Object.keys(fields).filter((key) => constants.isFieldKey(key) && constants.FIELD_BY_KEY[key].type === constants.FIELD_TYPES.HARD_GATE);
      const softPrefs = Object.keys(fields).filter((key) => constants.isFieldKey(key) && constants.FIELD_BY_KEY[key].type === constants.FIELD_TYPES.SOFT_PREF);

      const versionRow = {
        id: uuid(),
        userId,
        sessionId,
        versionNo,
        fields: clone(fields),
        hardGates,
        softPrefs,
        confirmIdempotencyKey,
        termsVersion: session.termsVersion,
        admitted,
        admissionReason,
        createdAt: nowIso()
      };
      db.versions.set(versionRow.id, versionRow);

      session.state = admitted
        ? constants.ONBOARDING_STATES.S5_POOL_ELIGIBLE
        : constants.ONBOARDING_STATES.S5_CONFIRMED_NOT_ELIGIBLE;
      session.completedAt = nowIso();
      db.drafts.delete(userId);

      const materialized = applyConfirmedFields(userId, fields);
      if (materialized) materialized.onboardingCompleted = admitted;

      return {
        profileVersionId: versionRow.id,
        versionNo,
        admitted,
        state: session.state,
        admissionReason,
        answeredFields: answered,
        replayed: false
      };
    },

    async getLatestConfirmedVersion(userId) {
      return profiles.getLatestVersion(userId);
    },

    /**
     * 扩展方法（契约 §10.2 最小集之外，已在 p4 README 记录缺口）：
     * 引擎需要推进 S0→S4；仓储是唯一写入口，因此提供受控状态推进。
     * 镜像 p2 触发器：只前进、终态不可复活，abandoned 可从未终态进入。
     */
    async updateSessionState({ userId, sessionId, state } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireOneOf(state, constants.ONBOARDING_STATE_LIST, 'state');
      const session = db.sessions.get(sessionId);
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.userId !== userId) throw repoError('FORBIDDEN', '无权修改该会话', { sessionId });
      if (constants.ONBOARDING_TERMINAL_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已终态', { state: session.state });
      }
      const rank = (value) => constants.ONBOARDING_STATE_LIST.indexOf(value);
      if (state !== constants.ONBOARDING_STATES.ABANDONED && rank(state) < rank(session.state)) {
        throw repoError('CONFLICT', '会话状态不可回退', { from: session.state, to: state });
      }
      session.state = state;
      if (constants.ONBOARDING_TERMINAL_STATES.includes(state)) session.completedAt = nowIso();
      return clone(session);
    }
  };

  // ---------------- matching ----------------
  const matching = {
    async createRun({ scope = 'weekly', requestedBy } = {}) {
      requireOneOf(scope, ['weekly', 'manual', 'backfill'], 'scope');
      const run = {
        id: uuid(),
        scope,
        status: 'running',
        requestedBy: optionalUuid(requestedBy, 'requestedBy'),
        counts: {},
        error: null,
        startedAt: nowIso(),
        finishedAt: null,
        createdAt: nowIso()
      };
      db.runs.set(run.id, run);
      return clone(run);
    },

    async updateRun({ runId, status, counts, error } = {}) {
      requireUuid(runId, 'runId');
      const run = db.runs.get(runId);
      if (!run) throw repoError('NOT_FOUND', '匹配运行不存在', { runId });
      requireOneOf(status, ['running', 'succeeded', 'failed'], 'status');
      run.status = status;
      if (isPlainObject(counts)) run.counts = clone(counts);
      run.error = optionalString(error, 'error', { max: 2000 });
      if (status !== 'running') run.finishedAt = nowIso();
      return clone(run);
    },

    async getRun(runId) {
      requireUuid(runId, 'runId');
      return clone(db.runs.get(runId) || null);
    },

    async getLatestRunForUser(userId) {
      requireUuid(userId, 'userId');
      const latest = [...db.runs.values()].reverse()
        .filter(run => run.requestedBy === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return clone(latest || null);
    },

    async listEligiblePool({ limit } = {}) {
      return listEligibleInternal({ limit: limit === undefined ? 200 : limit });
    },

    // ---------------- 活跃匹配池（本周 opt-in） ----------------
    // 产品决策：本周主动点「开始匹配」的用户才进候选池。

    async optInWeekly({ userId, weekKey } = {}) {
      requireUuid(userId, 'userId');
      requireWeekKey(weekKey, 'weekKey');
      const key = `${userId}|${weekKey}`;
      let row = db.matchOptins.get(key);
      if (!row) {
        row = { userId, weekKey, optedInAt: nowIso() };
        db.matchOptins.set(key, row);
        auditWrite(null, 'match.optin', 'match_optin', key, { weekKey });
      }
      return clone(row);
    },

    async getWeeklyOptIn({ userId, weekKey } = {}) {
      requireUuid(userId, 'userId');
      requireWeekKey(weekKey, 'weekKey');
      return clone(db.matchOptins.get(`${userId}|${weekKey}`) || null);
    },

    async listWeeklyOptInUserIds({ weekKey } = {}) {
      requireWeekKey(weekKey, 'weekKey');
      return [...db.matchOptins.values()]
        .filter(row => row.weekKey === weekKey)
        .map(row => row.userId)
        .sort();
    },

    // ---------------- 自动每周报名偏好（新用户默认关闭） ----------------

    async getOptInPref({ userId } = {}) {
      requireUuid(userId, 'userId');
      return clone(db.matchOptinPrefs.get(userId) || null);
    },

    async setOptInPref({ userId, autoWeekly } = {}) {
      requireUuid(userId, 'userId');
      if (typeof autoWeekly !== 'boolean') {
        throw repoError('VALIDATION_ERROR', 'autoWeekly 必须是布尔值', { field: 'autoWeekly' });
      }
      const existing = db.matchOptinPrefs.get(userId);
      const row = {
        userId,
        autoWeekly,
        updatedAt: nowIso()
      };
      db.matchOptinPrefs.set(userId, row);
      auditWrite(null, 'match.optin_pref', 'match_optin_pref', userId, {
        autoWeekly,
        previous: existing ? existing.autoWeekly : null
      });
      return clone(row);
    },

    async listAutoWeeklyUserIds() {
      return [...db.matchOptinPrefs.values()]
        .filter(row => row.autoWeekly)
        .map(row => row.userId)
        .sort();
    },

    async findExistingPair({ userId, candidateId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(candidateId, 'candidateId');
      return clone(matchBetween(userId, candidateId));
    },

    async createMatch({ runId, userA, userB, score, reasons, criteria } = {}) {
      requireUuid(userA, 'userA');
      requireUuid(userB, 'userB');
      if (userA === userB) throw repoError('VALIDATION_ERROR', '不能和自己匹配', { field: 'userB' });
      const a = userA < userB ? userA : userB;
      const b = userA < userB ? userB : userA;
      if (db.matches.size > 0 && matchBetween(a, b)) {
        throw repoError('CONFLICT', '该用户对已存在匹配', { userA: a, userB: b });
      }

      let normalizedScore = null;
      if (score !== undefined && score !== null) {
        const n = Number(score);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw repoError('VALIDATION_ERROR', 'score 必须在 0-100', { field: 'score' });
        }
        normalizedScore = n;
      }

      const match = {
        id: uuid(),
        runId: optionalUuid(runId, 'runId'),
        userA: a,
        userB: b,
        status: constants.MATCH_STATUSES.PENDING_DIALOGUE,
        score: normalizedScore,
        reasons: Array.isArray(reasons) ? clone(reasons) : [],
        criteria: isPlainObject(criteria) ? clone(criteria) : {},
        closeReason: null,
        createdAt: nowIso(),
        publishedAt: null,
        decisionDueAt: null,
        closedAt: null,
        updatedAt: nowIso()
      };
      db.matches.set(match.id, match);
      auditWrite(null, 'match.create', 'match', match.id, { userA: a, userB: b, runId: match.runId });
      return clone(match);
    },

    async getMatch(matchId) {
      requireUuid(matchId, 'matchId');
      return clone(db.matches.get(matchId) || null);
    },

    async getMatches(matchIds) {
      if (!Array.isArray(matchIds)) throw repoError('VALIDATION_ERROR', 'matchIds 必须是数组', { field: 'matchIds' });
      const ids = matchIds.map(matchId => requireUuid(matchId, 'matchId'));
      return ids.map(matchId => clone(db.matches.get(matchId) || null));
    },

    /** 终态配对重开：同一对用户再来一轮（旧对话、旧表态一并清掉）。 */
    async reopenMatch({ matchId, runId, score, reasons, criteria } = {}) {
      requireUuid(matchId, 'matchId');
      const match = requireMatch(matchId);
      if (!constants.MATCH_TERMINAL_STATUSES.includes(match.status)) {
        throw repoError('CONFLICT', '匹配尚未结束，不能重开', { matchId, status: match.status });
      }
      let normalizedScore = null;
      if (score !== undefined && score !== null) {
        const n = Number(score);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw repoError('VALIDATION_ERROR', 'score 必须在 0-100', { field: 'score' });
        }
        normalizedScore = n;
      }
      const session = db.dialogueSessions.get(matchId);
      if (session) {
        db.dialogueMessages = db.dialogueMessages.filter((m) => m.sessionId !== session.id);
        db.dialogueSessions.delete(matchId);
      }
      for (const key of [...db.decisions.keys()]) {
        if (key.startsWith(`${matchId}:`)) db.decisions.delete(key);
      }
      Object.assign(match, {
        runId: optionalUuid(runId, 'runId'),
        status: constants.MATCH_STATUSES.PENDING_DIALOGUE,
        score: normalizedScore,
        reasons: Array.isArray(reasons) ? clone(reasons) : [],
        criteria: isPlainObject(criteria) ? clone(criteria) : {},
        closeReason: null,
        publishedAt: null,
        closedAt: null,
        decisionDueAt: null,
        updatedAt: nowIso()
      });
      auditWrite(null, 'match.reopen', 'match', matchId, { userA: match.userA, userB: match.userB });
      return clone(match);
    },

    async listMatches({ userId, status, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const statuses = status === undefined || status === null || status === '' ? null
        : Array.isArray(status) ? status : [status];
      if (statuses) {
        for (const s of statuses) requireOneOf(s, constants.MATCH_STATUS_LIST, 'status');
      }
      const offset = decodeCursor(cursor);
      const items = [...db.matches.values()]
        .filter((m) => m.userA === userId || m.userB === userId)
        .filter((m) => (statuses ? statuses.includes(m.status) : true))
        .sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    },

    async getCurrentMatch(userId) {
      requireUuid(userId, 'userId');
      const active = [...db.matches.values()]
        .filter((m) => (m.userA === userId || m.userB === userId) && constants.MATCH_ACTIVE_STATUSES.includes(m.status))
        .sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0));
      return clone(active[0] || null);
    },

    async listExistingPairKeys({ limit } = {}) {
      const size = Math.min(Math.max(Number(limit) || 1000, 1), 1000);
      const cutoff = new Date(now().getTime() - constants.MATCH_RETRY_COOLDOWN_DAYS * 24 * 3600 * 1000).toISOString();
      return [...db.matches.values()]
        .filter((m) => constants.MATCH_ACTIVE_STATUSES.includes(m.status) || !m.closedAt || m.closedAt > cutoff)
        .sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0))
        .slice(0, size)
        .map((m) => (m.userA < m.userB ? `${m.userA}|${m.userB}` : `${m.userB}|${m.userA}`));
    },

    async listStaleDialogueMatches({ at, hours = 24 } = {}) {
      const moment = at === undefined ? new Date(nowIso()) : new Date(at);
      const cutoff = new Date(moment.getTime() - Math.max(Number(hours) || 24, 1) * 3600 * 1000).toISOString();
      const stale = constants.MATCH_STATUSES;
      return [...db.matches.values()]
        .filter((m) => [stale.PENDING_DIALOGUE, stale.DIALOGUE_RUNNING].includes(m.status))
        .filter((m) => !m.publishedAt && m.createdAt < cutoff)
        .map(clone);
    },

    async updateMatchStatus({ matchId, status, reason } = {}) {
      requireUuid(matchId, 'matchId');
      requireOneOf(status, constants.MATCH_STATUS_LIST, 'status');
      const match = requireMatch(matchId);
      if (constants.MATCH_TERMINAL_STATUSES.includes(match.status) && status !== match.status) {
        throw repoError('CONFLICT', '匹配已结束', { matchId, status: match.status });
      }
      match.status = status;
      match.closeReason = optionalString(reason, 'reason', { max: 500 }) || match.closeReason;
      const at = nowIso();
      if (status === constants.MATCH_STATUSES.AWAITING_DECISION && !match.publishedAt) {
        match.publishedAt = at;
        const ttl = configNumber('decision.ttl_hours', 'hours', constants.LIMITS.DECISION_TTL_HOURS);
        match.decisionDueAt = iso(addMs(now(), ttl * 3600 * 1000));
        for (const participant of [match.userA, match.userB]) {
          const key = `${match.id}:${participant}`;
          if (!db.decisions.has(key)) {
            db.decisions.set(key, {
              matchId: match.id,
              userId: participant,
              decision: 'pending',
              reason: null,
              decidedAt: null,
              expiresAt: match.decisionDueAt,
              createdAt: at,
              updatedAt: at
            });
          }
        }
      }
      if (constants.MATCH_TERMINAL_STATUSES.includes(status)) match.closedAt = at;
      match.updatedAt = at;
      return clone(match);
    },

    async listExpiredMatches(at) {
      const moment = at === undefined ? now() : optionalDate(at, 'now') || now();
      const limit = moment.getTime();
      return [...db.matches.values()]
        .filter((m) => m.status === constants.MATCH_STATUSES.AWAITING_DECISION
          && m.decisionDueAt
          && new Date(m.decisionDueAt).getTime() <= limit)
        .sort((a, b) => (a.decisionDueAt < b.decisionDueAt ? -1 : 1))
        .map(clone);
    },

    async setDecision({ matchId, userId, decision, reason, expiresAt } = {}) {
      requireUuid(matchId, 'matchId');
      requireUuid(userId, 'userId');
      requireOneOf(decision, ['accept', 'decline'], 'decision');
      const match = requireMatch(matchId);
      requireParticipant(match, userId);
      if (match.status !== constants.MATCH_STATUSES.AWAITING_DECISION) {
        throw repoError('MATCH_NOT_ACTIVE', '匹配不在可表态状态', { status: match.status });
      }
      const key = `${matchId}:${userId}`;
      const existing = db.decisions.get(key);
      if (existing && existing.decision !== 'pending') {
        throw repoError('DECISION_CLOSED', '已表态，不可更改', { decision: existing.decision });
      }
      const at = nowIso();
      const row = {
        matchId,
        userId,
        decision,
        reason: optionalString(reason, 'reason', { max: 500 }),
        decidedAt: at,
        expiresAt: optionalDate(expiresAt, 'expiresAt') ? iso(expiresAt) : (existing ? existing.expiresAt : match.decisionDueAt),
        createdAt: existing ? existing.createdAt : at,
        updatedAt: at
      };
      db.decisions.set(key, row);

      const decisions = [...db.decisions.values()].filter((d) => d.matchId === matchId);
      const anyDecline = decisions.some((d) => d.decision === 'decline');
      const allAccept = [match.userA, match.userB].every((participant) => {
        const d = decisions.find((row2) => row2.userId === participant);
        return d && d.decision === 'accept';
      });
      if (anyDecline) {
        match.status = constants.MATCH_STATUSES.DECLINED;
        match.closedAt = at;
      } else if (allAccept) {
        match.status = constants.MATCH_STATUSES.MUTUAL_YES;
      }
      match.updatedAt = at;
      auditWrite(userId, 'match.decision', 'match', matchId, { decision });
      return clone(row);
    },

    async getDecisions(matchId) {
      requireUuid(matchId, 'matchId');
      return [...db.decisions.values()]
        .filter((d) => d.matchId === matchId)
        .map(clone);
    },

    async countWeeklyPublished(userId, weekStart) {
      requireUuid(userId, 'userId');
      const from = optionalDate(weekStart, 'weekStart');
      if (!from) throw repoError('VALIDATION_ERROR', '缺少 weekStart', { field: 'weekStart' });
      return [...db.matches.values()].filter((m) => (m.userA === userId || m.userB === userId)
        && m.publishedAt
        && new Date(m.publishedAt).getTime() >= from.getTime()).length;
    }
  };

  // ---------------- dialogue ----------------
  const dialogue = {
    async createSession({ matchId, plan } = {}) {
      requireUuid(matchId, 'matchId');
      const match = requireMatch(matchId);
      if (db.dialogueSessions.has(matchId)) {
        throw repoError('CONFLICT', '该匹配已有对话会话', { matchId });
      }
      const session = {
        id: uuid(),
        matchId,
        status: 'pending',
        roundCount: 0,
        plan: isPlainObject(plan) ? clone(plan) : {},
        verdict: null,
        error: null,
        startedAt: null,
        endedAt: null,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      db.dialogueSessions.set(matchId, session);
      if (match.status === constants.MATCH_STATUSES.PENDING_DIALOGUE) {
        match.status = constants.MATCH_STATUSES.DIALOGUE_RUNNING;
        match.updatedAt = nowIso();
      }
      return clone(session);
    },

    async getSession(matchId) {
      requireUuid(matchId, 'matchId');
      return clone(db.dialogueSessions.get(matchId) || null);
    },

    async appendMessage({ sessionId, round, speaker, content } = {}) {
      requireUuid(sessionId, 'sessionId');
      let session = null;
      for (const row of db.dialogueSessions.values()) {
        if (row.id === sessionId) session = row;
      }
      if (!session) throw repoError('NOT_FOUND', '对话会话不存在', { sessionId });
      requireInt(round, 'round', { min: 1, max: 20 });
      requireOneOf(speaker, ['a_agent', 'b_agent', 'moderator'], 'speaker');
      requireString(content, 'content', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      seq.dialogueMessage += 1;
      const row = {
        id: seq.dialogueMessage,
        sessionId,
        round,
        speaker,
        content,
        createdAt: nowIso()
      };
      db.dialogueMessages.push(row);
      session.roundCount = Math.max(session.roundCount, round);
      session.updatedAt = nowIso();
      return clone(row);
    },

    async listMessages({ sessionId, limit } = {}) {
      requireUuid(sessionId, 'sessionId');
      return db.dialogueMessages
        .filter((m) => m.sessionId === sessionId)
        .sort((a, b) => a.id - b.id)
        .slice(0, clampLimit(limit, 200))
        .map(clone);
    },

    async finishSession({ matchId, status, rounds, verdict } = {}) {
      requireUuid(matchId, 'matchId');
      const session = db.dialogueSessions.get(matchId);
      if (!session) throw repoError('NOT_FOUND', '对话会话不存在', { matchId });
      requireOneOf(status, ['done', 'failed', 'paused'], 'status');
      session.status = status;
      if (rounds !== undefined && rounds !== null) {
        requireInt(rounds, 'rounds', { min: 0, max: 20 });
        session.roundCount = rounds;
      }
      session.verdict = verdict === undefined ? null : clone(verdict);
      session.endedAt = nowIso();
      session.updatedAt = nowIso();
      return clone(session);
    },

    /* 暂停后续跑用：整场删掉重开，消息一并清掉。 */
    async deleteSessionsForMatch(matchId) {
      requireUuid(matchId, 'matchId');
      const session = db.dialogueSessions.get(matchId);
      const removed = session ? 1 : 0;
      db.dialogueSessions.delete(matchId);
      db.dialogueMessages = db.dialogueMessages.filter((m) => m.sessionId !== (session && session.id));
      return { removed };
    }
  };

  // ---------------- dates ----------------
  function attachProposals(date) {
    const row = clone(date);
    row.proposals = [...db.proposals.values()]
      .filter((p) => p.dateId === date.id)
      .sort((a, b) => (a.startAt < b.startAt ? -1 : 1))
      .map(clone);
    return row;
  }

  function requireDate(dateId) {
    const date = db.dates.get(dateId);
    if (!date) throw repoError('NOT_FOUND', '约会不存在', { dateId });
    return date;
  }

  function matchForDate(date) {
    const match = db.matches.get(date.matchId);
    if (!match) throw repoError('NOT_FOUND', '匹配不存在', { matchId: date.matchId });
    return match;
  }

  function validateProposalInput(input, index) {
    if (!isPlainObject(input)) throw repoError('VALIDATION_ERROR', `proposals[${index}] 必须是对象`, { field: 'proposals' });
    const startAt = optionalDate(input.startAt || input.start_at, `proposals[${index}].startAt`);
    const endAt = optionalDate(input.endAt || input.end_at, `proposals[${index}].endAt`);
    if (!startAt || !endAt) throw repoError('VALIDATION_ERROR', '方案需要 startAt/endAt', { field: 'proposals' });
    const minutes = (endAt.getTime() - startAt.getTime()) / 60000;
    if (minutes < constants.LIMITS.DATE_DURATION_MIN_MINUTES || minutes > constants.LIMITS.DATE_DURATION_MAX_MINUTES) {
      throw repoError('VALIDATION_ERROR', '约会时长必须在 30-240 分钟', { field: 'proposals', index });
    }
    return {
      startAt: iso(startAt),
      endAt: iso(endAt),
      timezone: optionalString(input.timezone, 'timezone', { max: 64 }) || 'Asia/Shanghai',
      placeName: requireString(input.placeName || input.place_name, 'placeName', { min: 1, max: 120 }),
      placeArea: optionalString(input.placeArea || input.place_area, 'placeArea', { max: 120 }),
      placeNote: optionalString(input.placeNote || input.place_note, 'placeNote', { max: 500 })
    };
  }

  const dates = {
    async getByMatch(matchId) {
      requireUuid(matchId, 'matchId');
      const rows = [...db.dates.values()]
        .filter((d) => d.matchId === matchId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return rows[0] ? attachProposals(rows[0]) : null;
    },

    async createProposals({ matchId, proposerId, proposals, note } = {}) {
      requireUuid(matchId, 'matchId');
      requireUuid(proposerId, 'proposerId');
      const match = requireMatch(matchId);
      requireParticipant(match, proposerId);
      if (match.status !== constants.MATCH_STATUSES.MUTUAL_YES) {
        throw repoError('MATCH_NOT_ACTIVE', '只有互相接受后才能提约会方案', { status: match.status });
      }
      const open = [...db.dates.values()].find((d) => d.matchId === matchId
        && ['proposed', 'selected', 'confirmed'].includes(d.status));
      if (open) throw repoError('CONFLICT', '该匹配已有进行中的约会', { dateId: open.id });

      if (!Array.isArray(proposals)) throw repoError('VALIDATION_ERROR', 'proposals 必须是数组', { field: 'proposals' });
      const min = configNumber('date.proposals_min', 'min', constants.LIMITS.DATE_PROPOSALS_MIN);
      const max = configNumber('date.proposals_max', 'max', constants.LIMITS.DATE_PROPOSALS_MAX);
      if (proposals.length < min || proposals.length > max) {
        throw repoError('VALIDATION_ERROR', `提案数必须在 ${min}-${max} 之间`, { field: 'proposals', min, max });
      }

      const at = nowIso();
      const date = {
        id: uuid(),
        matchId,
        status: 'proposed',
        selectedProposalId: null,
        note: optionalString(note, 'note', { max: 2000 }),
        completionNote: null,
        createdAt: at,
        confirmedAt: null,
        completedAt: null,
        cancelledAt: null,
        cancelReason: null,
        updatedAt: at
      };
      db.dates.set(date.id, date);
      proposals.forEach((input, index) => {
        const normalized = validateProposalInput(input, index);
        const proposal = {
          id: uuid(),
          dateId: date.id,
          proposerId,
          ...normalized,
          status: 'proposed',
          createdAt: at
        };
        db.proposals.set(proposal.id, proposal);
      });
      auditWrite(proposerId, 'date.propose', 'date', date.id, { matchId, count: proposals.length });
      return attachProposals(date);
    },

    async selectProposal({ dateId, userId, proposalId } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      requireUuid(proposalId, 'proposalId');
      const date = requireDate(dateId);
      const match = matchForDate(date);
      requireParticipant(match, userId);
      if (date.status !== 'proposed') {
        throw repoError('CONFLICT', '约会不在可选方案状态', { status: date.status });
      }
      const proposal = db.proposals.get(proposalId);
      if (!proposal || proposal.dateId !== dateId) {
        throw repoError('NOT_FOUND', '约会方案不存在', { proposalId });
      }
      if (proposal.proposerId === userId) {
        throw repoError('FORBIDDEN', '不能选择自己提出的方案', { proposalId });
      }
      const at = nowIso();
      for (const row of db.proposals.values()) {
        if (row.dateId !== dateId) continue;
        row.status = row.id === proposalId ? 'selected' : 'rejected';
        row.updatedAt = at;
      }
      date.selectedProposalId = proposalId;
      date.status = 'selected';
      date.updatedAt = at;
      auditWrite(userId, 'date.select', 'date', dateId, { proposalId });
      return attachProposals(date);
    },

    async confirmDate({ dateId, userId } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      const date = requireDate(dateId);
      const match = matchForDate(date);
      requireParticipant(match, userId);
      if (date.status !== 'selected') {
        throw repoError('CONFLICT', '约会不在待确认状态', { status: date.status });
      }
      const proposal = date.selectedProposalId ? db.proposals.get(date.selectedProposalId) : null;
      if (!proposal) throw repoError('CONFLICT', '缺少已选方案', { dateId });
      if (proposal.proposerId !== userId) {
        throw repoError('FORBIDDEN', '只有提案方可确认', { dateId });
      }
      const at = nowIso();
      date.status = 'confirmed';
      date.confirmedAt = at;
      date.updatedAt = at;
      auditWrite(userId, 'date.confirm', 'date', dateId, {});
      return attachProposals(date);
    },

    async completeDate({ dateId, userId, occurred = true, note } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      const date = requireDate(dateId);
      const match = matchForDate(date);
      requireParticipant(match, userId);
      if (!['selected', 'confirmed'].includes(date.status)) {
        throw repoError('CONFLICT', '约会不在可完成状态', { status: date.status });
      }
      if (typeof occurred !== 'boolean') throw repoError('VALIDATION_ERROR', 'occurred 必须是布尔值', { field: 'occurred' });
      const at = nowIso();
      date.status = occurred ? 'completed' : 'no_show';
      date.completedAt = at;
      date.completionNote = optionalString(note, 'note', { max: 2000 });
      date.updatedAt = at;
      if (constants.MATCH_ACTIVE_STATUSES.includes(match.status)) {
        match.status = occurred ? constants.MATCH_STATUSES.COMPLETED : constants.MATCH_STATUSES.COMPLETED;
        match.closedAt = at;
        match.updatedAt = at;
      }
      auditWrite(userId, 'date.complete', 'date', dateId, { occurred });
      return attachProposals(date);
    },

    async cancelDate({ dateId, reason } = {}) {
      requireUuid(dateId, 'dateId');
      const date = requireDate(dateId);
      if (['completed', 'no_show', 'cancelled', 'expired'].includes(date.status)) {
        throw repoError('CONFLICT', '约会已终态', { status: date.status });
      }
      const at = nowIso();
      date.status = 'cancelled';
      date.cancelledAt = at;
      date.cancelReason = optionalString(reason, 'reason', { max: 500 });
      date.updatedAt = at;
      return attachProposals(date);
    },

    async getDate(dateId) {
      requireUuid(dateId, 'dateId');
      const date = db.dates.get(dateId);
      return date ? attachProposals(date) : null;
    },

    async listDates({ userId, scope = 'all', limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(scope, ['all', 'upcoming', 'past'], 'scope');
      const offset = decodeCursor(cursor);
      const matchIds = new Set([...db.matches.values()]
        .filter((m) => m.userA === userId || m.userB === userId)
        .map((m) => m.id));
      let rows = [...db.dates.values()].filter((d) => matchIds.has(d.matchId));
      if (scope !== 'all') {
        const at = now().getTime();
        rows = rows.filter((d) => {
          const proposal = d.selectedProposalId ? db.proposals.get(d.selectedProposalId) : null;
          const start = proposal ? new Date(proposal.startAt).getTime() : new Date(d.createdAt).getTime();
          return scope === 'upcoming' ? start >= at : start < at;
        });
      }
      rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const items = rows.map(attachProposals);
      return makePage(items, offset, clampLimit(limit));
    },

    async addCheckin({ dateId, userId, status, note } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      requireOneOf(status, constants.CHECKIN_STATUSES, 'status');
      const date = requireDate(dateId);
      const match = matchForDate(date);
      requireParticipant(match, userId);
      const row = {
        id: uuid(),
        dateId,
        userId,
        status,
        note: optionalString(note, 'note', { max: 500 }),
        createdAt: nowIso()
      };
      db.checkins.set(row.id, row);
      auditWrite(userId, 'date.checkin', 'date', dateId, { status });
      return clone(row);
    }
  };

  // ---------------- feedback ----------------
  const feedback = {
    async create({ dateId, userId, met = true, safety, wouldMeetAgain, rating, note } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      const date = requireDate(dateId);
      const match = matchForDate(date);
      requireParticipant(match, userId);
      if (typeof met !== 'boolean') throw repoError('VALIDATION_ERROR', 'met 必须是布尔值', { field: 'met' });
      const key = `${dateId}:${userId}`;
      if (db.feedback.has(key)) throw repoError('CONFLICT', '该约会已提交反馈', { dateId, userId });
      if (safety !== undefined && safety !== null) requireOneOf(safety, constants.FEEDBACK_SAFETY, 'safety');
      if (wouldMeetAgain !== undefined && wouldMeetAgain !== null) {
        requireOneOf(wouldMeetAgain, constants.WOULD_MEET_AGAIN, 'wouldMeetAgain');
      }
      const row = {
        id: uuid(),
        dateId,
        userId,
        met,
        safety: safety || null,
        wouldMeetAgain: wouldMeetAgain || null,
        rating: rating === undefined || rating === null ? null : requireInt(rating, 'rating', { min: 1, max: 5 }),
        note: optionalString(note, 'note', { max: 2000 }),
        createdAt: nowIso()
      };
      db.feedback.set(key, row);
      auditWrite(userId, 'feedback.create', 'date', dateId, { rating: row.rating });
      return clone(row);
    },

    async getByDateAndUser({ dateId, userId } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      return clone(db.feedback.get(`${dateId}:${userId}`) || null);
    },

    async listByUser({ userId, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const offset = decodeCursor(cursor);
      const items = [...db.feedback.values()]
        .filter((f) => f.userId === userId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    }
  };

  // ---------------- safety ----------------
  const safety = {
    async createReport({ reporterId, targetUserId, matchId, dateId, reason, detail, evidence } = {}) {
      requireUuid(reporterId, 'reporterId');
      requireUuid(targetUserId, 'targetUserId');
      if (reporterId === targetUserId) throw repoError('VALIDATION_ERROR', '不能举报自己', { field: 'targetUserId' });
      requireOneOf(reason, constants.REPORT_REASONS, 'reason');
      const open = [...db.reports.values()].find((r) => r.reporterId === reporterId
        && r.targetUserId === targetUserId && r.status === 'open');
      if (open) return clone(open);
      const row = {
        id: uuid(),
        reporterId,
        targetUserId,
        matchId: optionalUuid(matchId, 'matchId'),
        dateId: optionalUuid(dateId, 'dateId'),
        reason,
        detail: optionalString(detail, 'detail', { max: constants.LIMITS.REPORT_DETAIL_MAX_CHARS }),
        evidence: Array.isArray(evidence) ? clone(evidence) : [],
        status: 'open',
        resolution: null,
        resolutionAction: null,
        handledBy: null,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      db.reports.set(row.id, row);
      auditWrite(reporterId, 'report.create', 'report', row.id, { reason });
      return clone(row);
    },

    async getOpenReport({ reporterId, targetUserId } = {}) {
      requireUuid(reporterId, 'reporterId');
      requireUuid(targetUserId, 'targetUserId');
      const row = [...db.reports.values()].find((r) => r.reporterId === reporterId
        && r.targetUserId === targetUserId && r.status === 'open');
      return clone(row || null);
    },

    async listReports({ status, limit, cursor } = {}) {
      if (status !== undefined && status !== null && status !== '') {
        requireOneOf(status, constants.REPORT_STATUSES, 'status');
      }
      const offset = decodeCursor(cursor);
      const items = [...db.reports.values()]
        .filter((r) => (status ? r.status === status : true))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    },

    async resolveReport({ reportId, action, reason, actorId } = {}) {
      requireUuid(reportId, 'reportId');
      requireUuid(actorId, 'actorId');
      requireOneOf(action, constants.REPORT_ACTIONS, 'action');
      const report = db.reports.get(reportId);
      if (!report) throw repoError('NOT_FOUND', '举报不存在', { reportId });
      if (['actioned', 'dismissed'].includes(report.status)) {
        throw repoError('CONFLICT', '举报已处理', { status: report.status });
      }
      report.status = action === 'dismiss' ? 'dismissed' : 'actioned';
      report.resolution = optionalString(reason, 'reason', { max: 2000 });
      report.resolutionAction = action;
      report.handledBy = actorId;
      report.updatedAt = nowIso();
      if (action === 'suspend') {
        const target = db.users.get(report.targetUserId);
        if (target) target.status = 'suspended';
      }
      auditWrite(actorId, 'report.resolve', 'report', reportId, { action });
      return clone(report);
    },

    async createBlock({ blockerId, blockedId, matchId, reason } = {}) {
      requireUuid(blockerId, 'blockerId');
      requireUuid(blockedId, 'blockedId');
      if (blockerId === blockedId) throw repoError('VALIDATION_ERROR', '不能拉黑自己', { field: 'blockedId' });
      const key = `${blockerId}:${blockedId}`;
      const existing = db.blocks.get(key);
      if (existing && !existing.revokedAt) return clone(existing);
      const at = nowIso();
      const row = existing ? { ...existing, revokedAt: null, matchId: optionalUuid(matchId, 'matchId') || existing.matchId, reason: optionalString(reason, 'reason', { max: 500 }), createdAt: at }
        : {
          id: uuid(),
          blockerId,
          blockedId,
          matchId: optionalUuid(matchId, 'matchId'),
          reason: optionalString(reason, 'reason', { max: 500 }),
          createdAt: at,
          revokedAt: null
        };
      db.blocks.set(key, row);
      // 拉黑即取消双方非终态匹配
      const match = matchBetween(blockerId, blockedId);
      if (match && constants.MATCH_ACTIVE_STATUSES.includes(match.status)) {
        match.status = constants.MATCH_STATUSES.CANCELLED;
        match.closeReason = 'blocked';
        match.closedAt = at;
        match.updatedAt = at;
      }
      auditWrite(blockerId, 'block.create', 'user', blockedId, {});
      return clone(row);
    },

    async getBlock({ blockerId, blockedId } = {}) {
      requireUuid(blockerId, 'blockerId');
      requireUuid(blockedId, 'blockedId');
      return clone(db.blocks.get(`${blockerId}:${blockedId}`) || null);
    },

    async isBlocked({ userIdA, userIdB } = {}) {
      requireUuid(userIdA, 'userIdA');
      requireUuid(userIdB, 'userIdB');
      const forward = db.blocks.get(`${userIdA}:${userIdB}`);
      const backward = db.blocks.get(`${userIdB}:${userIdA}`);
      return Boolean((forward && !forward.revokedAt) || (backward && !backward.revokedAt));
    },

    async createBan({ userId, scope = 'all', reason, startsAt, endsAt, actorId } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(scope, constants.BAN_SCOPES, 'scope');
      requireString(reason, 'reason', { min: 1, max: 500 });
      const start = optionalDate(startsAt, 'startsAt') || now();
      const end = optionalDate(endsAt, 'endsAt');
      if (end && end.getTime() <= start.getTime()) {
        throw repoError('VALIDATION_ERROR', 'endsAt 必须晚于 startsAt', { field: 'endsAt' });
      }
      const at = nowIso();
      // 一个用户最多一条 active：先结束旧封禁
      for (const ban of db.bans.values()) {
        if (ban.userId === userId && ban.status === 'active') {
          ban.status = 'lifted';
          ban.liftedAt = at;
        }
      }
      const row = {
        id: uuid(),
        userId,
        scope,
        reason,
        status: 'active',
        startsAt: iso(start),
        endsAt: end ? iso(end) : null,
        createdBy: optionalUuid(actorId, 'actorId'),
        createdAt: at,
        liftedAt: null
      };
      db.bans.set(row.id, row);
      if (scope === 'login' || scope === 'all') {
        const user = db.users.get(userId);
        if (user) user.status = 'suspended';
      }
      auditWrite(row.createdBy, 'ban.create', 'user', userId, { scope, reason });
      return clone(row);
    },

    async getActiveBan(userId) {
      requireUuid(userId, 'userId');
      const ban = userActiveBan(userId);
      return clone(ban || null);
    },

    async listPendingReports({ limit, cursor } = {}) {
      const offset = decodeCursor(cursor);
      const items = [...db.reports.values()]
        .filter((r) => r.status === 'open')
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    }
  };

  // ---------------- reviews（复核队列，P0 占位） ----------------
  /** 镜像 supabase/p4_mvp/005_review_item.sql：dedupe_key 唯一、只允许 pending 被处置。 */
  const reviews = {
    async createItem({ source, sourceId, subjectUserId, matchId, severity, summary, payload, dedupeKey } = {}) {
      requireOneOf(source, constants.REVIEW_ITEM_SOURCES, 'source');
      requireUuid(subjectUserId, 'subjectUserId');
      const severityValue = severity === undefined || severity === null ? 'medium' : severity;
      requireOneOf(severityValue, constants.REVIEW_ITEM_SEVERITIES, 'severity');
      requireString(summary, 'summary', { min: 1, max: 500 });
      requireString(dedupeKey, 'dedupeKey', { min: 1, max: 200 });

      const existingId = db.reviewDedupe.get(dedupeKey);
      if (existingId) {
        const existing = db.reviewItems.get(existingId);
        if (existing) return clone(existing);
      }

      const at = nowIso();
      const row = {
        id: uuid(),
        source,
        sourceId: optionalString(sourceId, 'sourceId', { max: 200 }),
        subjectUserId,
        matchId: optionalUuid(matchId, 'matchId'),
        severity: severityValue,
        summary,
        payload: isPlainObject(payload) ? clone(payload) : {},
        status: 'pending',
        decision: null,
        decisionReason: null,
        decidedBy: null,
        decidedAt: null,
        dedupeKey,
        createdAt: at,
        updatedAt: at
      };
      db.reviewItems.set(row.id, row);
      db.reviewDedupe.set(dedupeKey, row.id);
      auditWrite(null, 'review_item.create', 'review_item', row.id, { source, severity: severityValue });
      return clone(row);
    },

    async listItems({ status = 'pending', source, subjectUserId, limit, cursor } = {}) {
      requireOneOf(status, constants.REVIEW_ITEM_STATUSES, 'status');
      if (source !== undefined && source !== null && source !== '') {
        requireOneOf(source, constants.REVIEW_ITEM_SOURCES, 'source');
      }
      if (subjectUserId !== undefined && subjectUserId !== null && subjectUserId !== '') {
        requireUuid(subjectUserId, 'subjectUserId');
      }
      const offset = decodeCursor(cursor);
      const items = [...db.reviewItems.values()]
        .filter((row) => row.status === status)
        .filter((row) => (source ? row.source === source : true))
        .filter((row) => (subjectUserId ? row.subjectUserId === subjectUserId : true))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    },

    async getItem(id) {
      requireUuid(id, 'id');
      return clone(db.reviewItems.get(id) || null);
    },

    async resolveItem({ id, decision, reason, actorId } = {}) {
      requireUuid(id, 'id');
      requireUuid(actorId, 'actorId');
      requireOneOf(decision, constants.REVIEW_ITEM_DECISIONS, 'decision');
      const row = db.reviewItems.get(id);
      if (!row) throw repoError('NOT_FOUND', '复核项不存在', { id });
      if (row.status !== 'pending') {
        throw repoError('STATE_INVALID', '复核项已处置', { status: row.status });
      }
      const at = nowIso();
      row.status = constants.REVIEW_ITEM_DECISION_STATUS[decision];
      row.decision = decision;
      row.decisionReason = optionalString(reason, 'reason', { max: 500 });
      row.decidedBy = actorId;
      row.decidedAt = at;
      row.updatedAt = at;
      auditWrite(actorId, 'review_item.resolve', 'review_item', id, { decision });
      return clone(row);
    }
  };

  // ---------------- notifications ----------------
  const notifications = {
    async create({ userId, type, title, body, payload } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(type, constants.NOTIFICATION_TYPES, 'type');
      requireString(title, 'title', { min: 1, max: 120 });
      const text = body === undefined || body === null ? '' : String(body);
      if (text.length > 1000) throw repoError('VALIDATION_ERROR', 'body 过长', { field: 'body' });
      const row = {
        id: uuid(),
        userId,
        type,
        title,
        body: text,
        payload: isPlainObject(payload) ? sanitizePayload(payload) : {},
        readAt: null,
        createdAt: nowIso()
      };
      db.notifications.set(row.id, row);
      return clone(row);
    },

    async list({ userId, unread, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const offset = decodeCursor(cursor);
      const items = [...db.notifications.values()]
        .filter((n) => n.userId === userId)
        .filter((n) => (unread === true ? n.readAt === null : true))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map(clone);
      return makePage(items, offset, clampLimit(limit));
    },

    async markRead({ userId, ids, markAll } = {}) {
      requireUuid(userId, 'userId');
      const at = nowIso();
      let count = 0;
      const targets = new Set();
      if (Array.isArray(ids)) {
        for (const id of ids) targets.add(requireUuid(id, 'ids'));
      }
      for (const row of db.notifications.values()) {
        if (row.userId !== userId || row.readAt) continue;
        if (markAll === true || targets.has(row.id)) {
          row.readAt = at;
          count += 1;
        }
      }
      return { count };
    },

    async countUnread(userId) {
      requireUuid(userId, 'userId');
      let count = 0;
      for (const row of db.notifications.values()) {
        if (row.userId === userId && !row.readAt) count += 1;
      }
      return count;
    }
  };

  // ---------------- consents ----------------
  const consents = {
    async upsert({ userId, type, version, granted } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(type, constants.CONSENT_TYPES, 'type');
      requireString(version, 'version', { min: 1, max: 40 });
      if (typeof granted !== 'boolean') throw repoError('VALIDATION_ERROR', 'granted 必须是布尔值', { field: 'granted' });
      const at = nowIso();
      for (const row of db.consents) {
        if (row.userId === userId && row.type === type && row.granted && !row.revokedAt) {
          row.revokedAt = at;
        }
      }
      const row = {
        id: uuid(),
        userId,
        type,
        version,
        granted,
        grantedAt: granted ? at : null,
        revokedAt: granted ? null : at,
        createdAt: at
      };
      db.consents.push(row);
      return clone(row);
    },

    async list(userId) {
      requireUuid(userId, 'userId');
      return db.consents
        .filter((row) => row.userId === userId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map(clone);
    },

    async has({ userId, type, version } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(type, constants.CONSENT_TYPES, 'type');
      const target = version === undefined || version === null ? null : String(version);
      return db.consents.some((row) => row.userId === userId
        && row.type === type
        && row.granted
        && !row.revokedAt
        && (target === null || row.version === target));
    }
  };

  // ---------------- agent（我的分身） ----------------
  const AGENT_MEMORY_SOURCES = ['user', 'dialogue', 'onboarding'];
  const AGENT_KNOWLEDGE_KINDS = ['text', 'image', 'document'];
  const AGENT_KNOWLEDGE_STATUSES = ['parsed', 'received', 'pending_parse'];

  const agent = {
    async listMemories({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const items = [...db.agentMemories.values()]
        .filter((row) => row.userId === userId && !row.archivedAt)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, size)
        .map(clone);
      return { items, nextCursor: null };
    },

    async createMemory({ userId, text, source = 'user' } = {}) {
      requireUuid(userId, 'userId');
      requireString(text, 'text', { min: 1, max: 500 });
      requireOneOf(source, AGENT_MEMORY_SOURCES, 'source');
      const at = nowIso();
      const row = {
        id: uuid(),
        userId,
        text: String(text).trim(),
        source,
        archivedAt: null,
        createdAt: at,
        updatedAt: at
      };
      db.agentMemories.set(row.id, row);
      return clone(row);
    },

    async updateMemory({ userId, id, text } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      requireString(text, 'text', { min: 1, max: 500 });
      const row = db.agentMemories.get(id);
      if (!row || row.userId !== userId) throw repoError('NOT_FOUND', '记忆不存在', { id });
      row.text = String(text).trim();
      row.updatedAt = nowIso();
      return clone(row);
    },

    async deleteMemory({ userId, id } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      const row = db.agentMemories.get(id);
      if (!row || row.userId !== userId) throw repoError('NOT_FOUND', '记忆不存在', { id });
      db.agentMemories.delete(id);
      return { removed: 1 };
    },

    /** 远期记忆：只保留最近 keep 条对用户可见，其余归档（用户不可见）。 */
    async archiveOldMemories({ userId, keep = 30 } = {}) {
      requireUuid(userId, 'userId');
      const active = [...db.agentMemories.values()]
        .filter((row) => row.userId === userId && !row.archivedAt)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const overflow = active.slice(Math.max(1, Number(keep) || 30));
      if (!overflow.length) return { archived: 0 };
      const at = nowIso();
      for (const row of overflow) {
        row.archivedAt = at;
        row.archivedSummary = `${overflow.length} 条较早记忆已压缩归档`;
        row.updatedAt = at;
      }
      return { archived: overflow.length };
    },

    async getInstruction({ userId } = {}) {
      requireUuid(userId, 'userId');
      const row = db.agentInstructions.get(userId);
      return row ? clone(row) : null;
    },

    async setInstruction({ userId, text } = {}) {
      requireUuid(userId, 'userId');
      if (typeof text !== 'string') throw repoError('VALIDATION_ERROR', 'text 必须是字符串', { field: 'text' });
      const value = text.trim();
      if (value.length > 2000) throw repoError('VALIDATION_ERROR', '指令过长（≤2000 字）', { field: 'text' });
      const at = nowIso();
      const row = { userId, text: value, updatedAt: at };
      db.agentInstructions.set(userId, row);
      return clone(row);
    },

    async listKnowledge({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const items = [...db.agentKnowledge.values()]
        .filter((row) => row.userId === userId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, size)
        .map(clone);
      return { items, nextCursor: null };
    },

    async createKnowledge({ userId, name, kind, status, excerpt = null, sizeBytes = null } = {}) {
      requireUuid(userId, 'userId');
      requireString(name, 'name', { min: 1, max: 120 });
      requireOneOf(kind, AGENT_KNOWLEDGE_KINDS, 'kind');
      requireOneOf(status, AGENT_KNOWLEDGE_STATUSES, 'status');
      const row = {
        id: uuid(),
        userId,
        name: String(name).trim(),
        kind,
        status,
        excerpt: excerpt === null || excerpt === undefined ? null : String(excerpt).slice(0, 1200),
        sizeBytes: sizeBytes === null || sizeBytes === undefined ? null : Number(sizeBytes),
        createdAt: nowIso()
      };
      db.agentKnowledge.set(row.id, row);
      return clone(row);
    },

    async deleteKnowledge({ userId, id } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      const row = db.agentKnowledge.get(id);
      if (!row || row.userId !== userId) throw repoError('NOT_FOUND', '知识库条目不存在', { id });
      db.agentKnowledge.delete(id);
      return { removed: 1 };
    },

    // ---- 用户 ↔ 本人分身的对话线程（配对缺资料回问） ----

    async listThreads({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 30));
      const items = [...db.agentThreads.values()]
        .filter((row) => row.userId === userId)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        .slice(0, size)
        .map((row) => {
          const messages = db.agentThreadMessages
            .filter((m) => m.threadId === row.id)
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
          const last = messages[0];
          return clone({
            ...row,
            hasOwnerReply: messages.some((m) => m.role === 'owner'),
            lastMessage: last ? { role: last.role, content: last.content, createdAt: last.createdAt } : null
          });
        });
      return { items, nextCursor: null };
    },

    async getThread({ userId, threadId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      const row = db.agentThreads.get(threadId);
      if (!row || row.userId !== userId) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      const messages = db.agentThreadMessages
        .filter((m) => m.threadId === threadId)
        .sort((a, b) => (Number(a.id) - Number(b.id)))
        .map(clone);
      return { thread: clone(row), messages };
    },

    async findThreadByMatch({ userId, matchId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(matchId, 'matchId');
      for (const row of db.agentThreads.values()) {
        if (row.userId === userId && row.matchId === matchId && row.origin === 'match') return clone(row);
      }
      return null;
    },

    async createThread({ userId, matchId = null, origin = 'match', title } = {}) {
      requireUuid(userId, 'userId');
      if (matchId !== null && matchId !== undefined) requireUuid(matchId, 'matchId');
      requireOneOf(origin, ['match', 'manual'], 'origin');
      requireString(title, 'title', { min: 1, max: 120 });
      const at = nowIso();
      const row = {
        id: uuid(),
        userId,
        matchId: matchId === undefined ? null : matchId,
        origin,
        title: String(title).trim(),
        status: 'open',
        createdAt: at,
        updatedAt: at
      };
      db.agentThreads.set(row.id, row);
      return clone(row);
    },

    async appendThreadMessage({ userId, threadId, role = 'agent', content, meta = null } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      requireOneOf(role, ['owner', 'agent'], 'role');
      requireString(content, 'content', { min: 1, max: 2000 });
      const thread = db.agentThreads.get(threadId);
      if (!thread || thread.userId !== userId) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      if (thread.status !== 'open') throw repoError('CONFLICT', '对话已结束', { threadId });
      const at = nowIso();
      seq.threadMessage += 1;
      const row = {
        id: String(seq.threadMessage),
        threadId,
        role,
        content: String(content).trim(),
        meta: meta || null,
        createdAt: at
      };
      db.agentThreadMessages.push(row);
      thread.updatedAt = at;
      return clone(row);
    },

    async closeThread({ userId, threadId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      const row = db.agentThreads.get(threadId);
      if (!row || row.userId !== userId) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      row.status = 'closed';
      row.updatedAt = nowIso();
      return clone(row);
    },

    async deleteThreads({ userId, ids } = {}) {
      requireUuid(userId, 'userId');
      if (!Array.isArray(ids) || ids.length === 0) {
        throw repoError('VALIDATION_ERROR', 'ids 不能为空', { field: 'ids' });
      }
      let removed = 0;
      for (const id of ids) {
        const row = db.agentThreads.get(id);
        if (!row || row.userId !== userId || row.origin !== 'match') continue;
        db.agentThreads.delete(id);
        db.agentThreadMessages = db.agentThreadMessages.filter((m) => m.threadId !== id);
        removed += 1;
      }
      return { removed };
    }
  };

  // ---------------- config ----------------
  const config = {
    async get(key) {
      requireString(key, 'key', { min: 1, max: 120 });
      const row = db.config.get(key);
      return row ? clone(row.value) : null;
    },

    async getMany(keys) {
      if (!Array.isArray(keys)) throw repoError('VALIDATION_ERROR', 'keys 必须是数组', { field: 'keys' });
      const out = {};
      for (const key of keys) {
        const row = db.config.get(key);
        out[key] = row ? clone(row.value) : null;
      }
      return out;
    },

    async set({ key, value, description, confirmedAt } = {}) {
      requireString(key, 'key', { min: 1, max: 120 });
      if (value === undefined) throw repoError('VALIDATION_ERROR', '缺少 value', { field: 'value' });
      const row = {
        key,
        value: clone(value),
        description: description === undefined ? null : description,
        confirmedAt: confirmedAt === undefined || confirmedAt === null ? nowIso() : iso(confirmedAt)
      };
      db.config.set(key, row);
      auditWrite(null, 'config.set', 'config', key, {});
      return clone(row);
    },

    async getPublic() {
      const out = { demoMode: Boolean(db.config.get('demo.mode') && db.config.get('demo.mode').value.enabled) };
      for (const key of shared.PUBLIC_CONFIG_KEYS) {
        const row = db.config.get(key);
        if (!row) continue;
        const camel = key.replace(/[._]([a-z])/g, (_all, ch) => ch.toUpperCase());
        out[camel] = clone(row.value);
      }
      return out;
    }
  };

  // ---------------- llm 配置（主运行时路由） ----------------
  // 内存驱动无 DB，默认空；与 supabase 驱动保持同一接口形状。
  const llmConfig = {
    async getActive() {
      return { modelConfig: [], providerRegistry: [] };
    }
  };

  // ---------------- audit ----------------
  const audit = {
    async write({ actorId, action, targetType, targetId, meta } = {}) {
      requireString(action, 'action', { min: 1, max: 80 });
      return auditWrite(optionalUuid(actorId, 'actorId'), action, optionalString(targetType, 'targetType', { max: 60 }), targetId, meta);
    }
  };

  // ---------------- idempotency ----------------
  const idempotency = {
    async get({ scope, key, userId } = {}) {
      requireString(scope, 'scope', { min: 1, max: 64 });
      requireString(key, 'key', { min: 1, max: 128 });
      requireUuid(userId, 'userId');
      const mapKey = `${scope}|${key}|${userId}`;
      const row = db.idempotency.get(mapKey);
      if (!row) return null;
      if (new Date(row.expiresAt).getTime() <= now().getTime()) {
        db.idempotency.delete(mapKey);
        return null;
      }
      return clone(row);
    },

    async put({ scope, key, userId, method, path, requestHash, response, status, expiresAt } = {}) {
      requireString(scope, 'scope', { min: 1, max: 64 });
      requireString(key, 'key', { min: 1, max: 128 });
      requireUuid(userId, 'userId');
      requireString(requestHash, 'requestHash', { min: 1, max: 128 });
      const expiry = optionalDate(expiresAt, 'expiresAt') || addMs(now(), constants.LIMITS.IDEMPOTENCY_TTL_HOURS * 3600 * 1000);
      const mapKey = `${scope}|${key}|${userId}`;
      const existing = db.idempotency.get(mapKey);
      if (existing && existing.requestHash !== requestHash && new Date(existing.expiresAt).getTime() > now().getTime()) {
        throw repoError('IDEMPOTENCY_CONFLICT', '幂等键被用于不同请求', { scope, key });
      }
      const row = {
        scope,
        key,
        userId,
        method: method === undefined ? null : method,
        path: path === undefined ? null : path,
        requestHash,
        response: response === undefined ? null : clone(response),
        status: status === undefined ? null : status,
        createdAt: nowIso(),
        expiresAt: iso(expiry)
      };
      db.idempotency.set(mapKey, row);
      return clone(row);
    },

    async purgeExpired(at) {
      const moment = at === undefined ? now() : optionalDate(at, 'now') || now();
      let removed = 0;
      for (const [mapKey, row] of [...db.idempotency.entries()]) {
        if (new Date(row.expiresAt).getTime() <= moment.getTime()) {
          db.idempotency.delete(mapKey);
          removed += 1;
        }
      }
      return removed;
    }
  };

  return {
    users, profiles, onboarding, matching, dialogue, dates, feedback, safety, reviews,
    notifications, consents, agent, config, llmConfig, audit, idempotency,
    // 仅供测试/调试：不参与契约
    __internal: { db, nowIso }
  };
}

module.exports = { createMemoryRepositories };
