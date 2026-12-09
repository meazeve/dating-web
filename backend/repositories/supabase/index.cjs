'use strict';

/**
 * Supabase 仓储实现（PostgREST + Node 内置 fetch）
 * ------------------------------------------------------------------
 * - 零第三方依赖；服务端专用，只使用 service_role key（从 env 读取，绝不打印/写盘）。
 * - 表结构见 supabase/p4_mvp/001_mvp.sql；RLS 对 service_role 全权。
 * - 时间一律 clock.now() 注入；所有写方法显式校验 userId 归属。
 * - 已知限制：PostgREST 没有跨请求事务，date+proposal 多步写入不是原子的（README 记录）。
 */

const constants = require('../../core/constants.cjs');

function createSupabaseRepositories(deps) {
  const { env, logger, clock, shared } = deps;
  const { repoError } = shared;
  const {
    clampLimit, decodeCursor, encodeCursor, isPlainObject, iso, makePage,
    normalizeProfileFields, normalizeTags, optionalDate, optionalString, optionalUuid,
    requireInt, requireOneOf, requireString, requireUuid, sanitizePayload
  } = shared;

  const baseUrl = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '').trim();
  const restUrl = baseUrl ? `${baseUrl}/rest/v1` : '';

  const now = () => clock.now();
  const nowIso = () => iso(now());

  function ensureConfigured() {
    if (!restUrl || !serviceKey) {
      throw repoError('UPSTREAM_DB', '数据服务未配置（缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY）');
    }
  }

  /** 统一 PostgREST 错误映射；不打印 key，也不回传 payload 原文。 */
  function mapError(status, payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const code = String(body.code || '');
    const message = String(body.message || '');
    const details = {
      pgCode: code || null,
      message: message.slice(0, 300) || null,
      httpStatus: status
    };

    if (status === 404 || code === 'P0002') {
      return repoError('NOT_FOUND', message || '资源不存在', details);
    }
    if (code === '23505' || status === 409) {
      return repoError('CONFLICT', message || '资源冲突', details);
    }
    if (code === '42501' || status === 403) {
      return repoError('FORBIDDEN', message || '无权访问', details);
    }
    if (status === 401) {
      return repoError('UPSTREAM_DB', '数据服务鉴权失败', details);
    }
    if (code === '23514' || code === '22023' || code === '22P02' || code === '23502'
      || status === 400 || status === 422) {
      return repoError('VALIDATION_ERROR', message || '请求参数不合法', details);
    }
    if (status >= 500) {
      return repoError('UPSTREAM_DB', '数据服务暂不可用', details);
    }
    return repoError('UPSTREAM_DB', message || '数据服务返回异常', details);
  }

  async function rest(method, path, { query, body, prefer, headers } = {}) {
    ensureConfigured();
    let url;
    try {
      url = new URL(restUrl + path);
    } catch {
      throw repoError('UPSTREAM_DB', '数据服务地址非法');
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
      }
    }
    const init = {
      method,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(prefer ? { Prefer: prefer } : {}),
        ...(headers || {})
      }
    };
    if (body !== undefined) init.body = JSON.stringify(body);

    let response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      logger.warn('repository.upstream_unreachable', { method, path: path.split('?')[0] });
      throw repoError('UPSTREAM_DB', '数据服务不可达', { reason: String(err && err.message).slice(0, 200) });
    }
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!response.ok) throw mapError(response.status, payload);
    return payload;
  }

  const enc = (value) => encodeURIComponent(String(value));
  const inList = (values) => `(${values.map((v) => String(v)).join(',')})`;

  // ---------------- 行映射 ----------------
  const map = {
    user(row) {
      if (!row) return null;
      return {
        userId: row.user_id,
        // 人类可读平台 ID（LP-######），由 007_platform_id.sql 的触发器分配；
        // 非敏感、可公开，用于运维/客服口头与工单定位。老库未迁移时为 null。
        platformId: row.platform_id === undefined ? null : row.platform_id,
        email: row.email,
        role: row.role,
        status: row.status,
        reviewStatus: row.review_status,
        reviewReason: row.review_reason,
        deletionRequestedAt: row.deletion_requested_at,
        purgeAfter: row.purge_after,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    },
    profile(row) {
      if (!row) return null;
      return {
        userId: row.user_id,
        displayName: row.display_name,
        gender: row.gender,
        birthDate: row.birth_date,
        city: row.city,
        heightCm: row.height_cm,
        educationLevel: row.education_level,
        occupation: row.occupation,
        relationshipStatus: row.relationship_status || [],
        wantsKids: row.wants_kids,
        bioText: row.intro,
        expectText: row.expect,
        genderPreference: row.gender_preference || [],
        tags: row.tags || [],
        onboardingCompleted: row.onboarding_completed,
        // 入池准入：p1_profiles 没有独立 admitted 列，onboarding_completed=true 只在
        // p4_confirm_onboarding 校验准入通过后写入，因此可等价作为 admitted 真源。
        admitted: row.onboarding_completed === true,
        profileVersion: row.profile_version,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ageBand: constants.deriveAgeBand(row.birth_date, now())
      };
    },
    session(row) {
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        state: row.state,
        mode: row.mode || 'standard',
        turnCount: row.turn_count,
        termsAcceptedAt: row.terms_accepted_at,
        termsVersion: row.terms_version,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        createdAt: row.created_time
      };
    },
    message(row) {
      if (!row) return null;
      return {
        id: Number(row.id),
        sessionId: row.session_id,
        userId: row.user_id,
        role: row.role,
        content: row.content,
        clientMessageId: row.client_message_id,
        intent: row.intent,
        extractedFields: row.extracted_fields || {},
        createdAt: row.created_time
      };
    },
    draft(row) {
      if (!row) return null;
      return {
        userId: row.user_id,
        sessionId: row.session_id,
        versionNo: row.version_no,
        fields: row.fields_jsonb || {},
        openQuestions: row.open_questions || [],
        updatedAt: row.updated_time
      };
    },
    version(row) {
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        sessionId: row.session_id,
        versionNo: row.version_no,
        fields: row.fields_jsonb || {},
        hardGates: row.hard_gates || [],
        softPrefs: row.soft_prefs || [],
        confirmIdempotencyKey: row.confirm_idempotency_key,
        termsVersion: row.terms_version,
        admitted: row.admitted,
        admissionReason: row.admission_reason,
        createdAt: row.created_time
      };
    },
    run(row) {
      if (!row) return null;
      return {
        id: row.id,
        scope: row.scope,
        status: row.status,
        requestedBy: row.requested_by,
        counts: row.counts || {},
        error: row.error,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        createdAt: row.created_at
      };
    },
    match(row) {
      if (!row) return null;
      return {
        id: row.id,
        runId: row.run_id,
        userA: row.user_a,
        userB: row.user_b,
        status: row.status,
        score: row.score === null || row.score === undefined ? null : Number(row.score),
        reasons: row.reasons || [],
        criteria: row.criteria || {},
        closeReason: row.close_reason,
        createdAt: row.created_at,
        publishedAt: row.published_at,
        decisionDueAt: row.decision_due_at,
        closedAt: row.closed_at,
        updatedAt: row.updated_at
      };
    },
    matchOptin(row) {
      if (!row) return null;
      return {
        userId: row.user_id,
        weekKey: row.week_key,
        optedInAt: row.opted_in_at
      };
    },
    matchOptinPref(row) {
      if (!row) return null;
      return {
        userId: row.user_id,
        autoWeekly: Boolean(row.auto_weekly),
        updatedAt: row.updated_at
      };
    },
    decision(row) {
      if (!row) return null;
      return {
        matchId: row.match_id,
        userId: row.user_id,
        decision: row.decision,
        reason: row.reason,
        decidedAt: row.decided_at,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    },
    dialogueSession(row) {
      if (!row) return null;
      return {
        id: row.id,
        matchId: row.match_id,
        status: row.status,
        roundCount: row.round_count,
        plan: row.plan || {},
        verdict: row.verdict,
        error: row.error,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    },
    dialogueMessage(row) {
      if (!row) return null;
      return {
        id: Number(row.id),
        sessionId: row.session_id,
        round: row.round,
        speaker: row.speaker,
        content: row.content,
        createdAt: row.created_at
      };
    },
    date(row) {
      if (!row) return null;
      return {
        id: row.id,
        matchId: row.match_id,
        status: row.status,
        selectedProposalId: row.selected_proposal_id,
        note: row.note,
        completionNote: row.completion_note,
        createdAt: row.created_at,
        confirmedAt: row.confirmed_at,
        completedAt: row.completed_at,
        cancelledAt: row.cancelled_at,
        cancelReason: row.cancel_reason,
        updatedAt: row.updated_at,
        proposals: []
      };
    },
    proposal(row) {
      if (!row) return null;
      return {
        id: row.id,
        dateId: row.date_id,
        proposerId: row.proposer_id,
        startAt: row.start_at,
        endAt: row.end_at,
        timezone: row.timezone,
        placeName: row.place_name,
        placeArea: row.place_area,
        placeNote: row.place_note,
        status: row.status,
        createdAt: row.created_at
      };
    },
    checkin(row) {
      if (!row) return null;
      return {
        id: row.id,
        dateId: row.date_id,
        userId: row.user_id,
        status: row.status,
        note: row.note,
        createdAt: row.created_at
      };
    },
    feedback(row) {
      if (!row) return null;
      return {
        id: row.id,
        dateId: row.date_id,
        userId: row.user_id,
        met: row.met,
        safety: row.safety,
        wouldMeetAgain: row.would_meet_again,
        rating: row.rating,
        note: row.note,
        createdAt: row.created_at
      };
    },
    report(row) {
      if (!row) return null;
      return {
        id: row.id,
        reporterId: row.reporter_id,
        targetUserId: row.target_user_id,
        matchId: row.match_id,
        dateId: row.date_id,
        reason: row.reason,
        detail: row.detail,
        evidence: row.evidence || [],
        status: row.status,
        resolution: row.resolution,
        resolutionAction: row.resolution_action,
        handledBy: row.handled_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    },
    block(row) {
      if (!row) return null;
      return {
        id: row.id,
        blockerId: row.blocker_id,
        blockedId: row.blocked_id,
        matchId: row.match_id,
        reason: row.reason,
        createdAt: row.created_at,
        revokedAt: row.revoked_at
      };
    },
    ban(row) {
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        scope: row.scope,
        reason: row.reason,
        status: row.status,
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        createdBy: row.created_by,
        createdAt: row.created_at,
        liftedAt: row.lifted_at
      };
    },
    notification(row) {
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        type: row.type,
        title: row.title,
        body: row.body,
        payload: row.payload || {},
        readAt: row.read_at,
        createdAt: row.created_at
      };
    },
    consent(row) {
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        type: row.type,
        version: row.version,
        granted: row.granted,
        grantedAt: row.granted_at,
        revokedAt: row.revoked_at,
        createdAt: row.created_at
      };
    },
    config(row) {
      if (!row) return null;
      return { key: row.key, value: row.value, description: row.description, confirmedAt: row.confirmed_at };
    },
    idempotency(row) {
      if (!row) return null;
      return {
        scope: row.scope,
        key: row.key,
        userId: row.user_id,
        method: row.method,
        path: row.path,
        requestHash: row.request_hash,
        response: row.response_json,
        status: row.status,
        createdAt: row.created_at,
        expiresAt: row.expires_at
      };
    },
    reviewItem(row) {
      if (!row) return null;
      return {
        id: row.id,
        source: row.source,
        sourceId: row.source_id,
        subjectUserId: row.subject_user_id,
        matchId: row.match_id,
        severity: row.severity,
        summary: row.summary,
        payload: row.payload,
        status: row.status,
        decision: row.decision,
        decisionReason: row.decision_reason,
        decidedBy: row.decided_by,
        decidedAt: row.decided_at,
        dedupeKey: row.dedupe_key,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    }
  };

  function pageFromRows(rows, offset, limit) {
    const list = Array.isArray(rows) ? rows : [];
    return makePage(list, offset, limit);
  }

  const PROFILE_WRITE_COLUMNS = Object.freeze({
    displayName: 'display_name',
    gender: 'gender',
    birthDate: 'birth_date',
    city: 'city',
    heightCm: 'height_cm',
    educationLevel: 'education_level',
    occupation: 'occupation',
    relationshipStatus: 'relationship_status',
    wantsKids: 'wants_kids',
    bioText: 'intro',
    expectText: 'expect',
    genderPreference: 'gender_preference'
  });

  function profileWriteColumns(normalized) {
    const out = {};
    for (const [key, column] of Object.entries(PROFILE_WRITE_COLUMNS)) {
      if (Object.prototype.hasOwnProperty.call(normalized, key)) out[column] = normalized[key];
    }
    return out;
  }

  async function selectOne(table, query) {
    const rows = await rest('GET', `/${table}`, { query: { ...query, limit: 1 } });
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async function patchOne(table, query, values) {
    const rows = await rest('PATCH', `/${table}`, {
      query, body: values, prefer: 'return=representation'
    });
    return Array.isArray(rows) ? rows[0] || null : rows;
  }

  async function insertOne(table, values) {
    const rows = await rest('POST', `/${table}`, { body: values, prefer: 'return=representation' });
    return Array.isArray(rows) ? rows[0] || null : rows;
  }

  async function rpc(fn, args) {
    return rest('POST', `/rpc/${fn}`, { body: args });
  }

  // ---------------- users ----------------
  const users = {
    async ensureUser({ userId, email, roleHint } = {}) {
      requireUuid(userId, 'userId');
      // roleHint 只保留签名兼容：角色真源是 mvp_app_user.role，只能由 DBA/运营 SQL 修改，
      // 仓储层不得把调用方提示写成 admin/ops（与 memory driver 行为一致）。
      void roleHint;
      const row = await rpc('ensure_user', {
        p_user_id: userId,
        p_email: email === undefined ? null : email,
        p_role_hint: null
      });
      return map.user(Array.isArray(row) ? row[0] : row);
    },

    async getUser(userId) {
      requireUuid(userId, 'userId');
      return map.user(await selectOne('mvp_app_user', { user_id: `eq.${userId}`, select: '*' }));
    },

    async setStatus({ userId, status } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(status, constants.USER_STATUSES, 'status');
      const row = await patchOne('mvp_app_user', { user_id: `eq.${userId}` }, { status });
      if (!row) throw repoError('NOT_FOUND', '用户不存在', { userId });
      await audit.write({ action: 'user.status', targetType: 'user', targetId: userId, meta: { status } });
      return map.user(row);
    },

    async setReviewStatus({ userId, reviewStatus, reason } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(reviewStatus, constants.REVIEW_STATUSES, 'reviewStatus');
      const row = await patchOne('mvp_app_user', { user_id: `eq.${userId}` }, {
        review_status: reviewStatus,
        review_reason: optionalString(reason, 'reason', { max: 500 })
      });
      if (!row) throw repoError('NOT_FOUND', '用户不存在', { userId });
      await audit.write({ action: 'user.review', targetType: 'user', targetId: userId, meta: { reviewStatus } });
      return map.user(row);
    },

    async listPendingReviews({ limit, cursor } = {}) {
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_app_user', {
        query: { review_status: 'eq.pending', select: '*', order: 'created_at.asc', limit: size, offset }
      });
      return pageFromRows((rows || []).map(map.user), offset, size);
    },

    async requestDeletion({ userId, reason } = {}) {
      requireUuid(userId, 'userId');
      const at = now();
      const purgeAfter = new Date(at.getTime() + 30 * 24 * 3600 * 1000);
      const row = await patchOne('mvp_app_user', { user_id: `eq.${userId}` }, {
        status: 'deletion_pending',
        deletion_requested_at: iso(at),
        purge_after: iso(purgeAfter)
      });
      if (!row) throw repoError('NOT_FOUND', '用户不存在', { userId });
      await audit.write({
        actorId: userId,
        action: 'user.delete_request',
        targetType: 'user',
        targetId: userId,
        meta: { reason: optionalString(reason, 'reason', { max: 500 }) }
      });
      return { status: row.status, purgeAfter: row.purge_after };
    }
  };

  // ---------------- profiles ----------------
  const profiles = {
    async getOwn(userId) {
      requireUuid(userId, 'userId');
      return map.profile(await selectOne('p1_profiles', { user_id: `eq.${userId}`, select: '*' }));
    },

    async getVersion({ userId, versionNo } = {}) {
      requireUuid(userId, 'userId');
      requireInt(versionNo, 'versionNo', { min: 1 });
      const row = await selectOne('onboarding_profile_version', {
        user_id: `eq.${userId}`, version_no: `eq.${versionNo}`, select: '*'
      });
      return map.version(row);
    },

    async getLatestVersion(userId) {
      requireUuid(userId, 'userId');
      const row = await selectOne('onboarding_profile_version', {
        user_id: `eq.${userId}`, select: '*', order: 'version_no.desc'
      });
      return map.version(row);
    },

    async saveProfile({ userId, expectedVersion, fields, tags, source } = {}) {
      requireUuid(userId, 'userId');
      const normalized = normalizeProfileFields(fields || {}, { today: now() });
      const normalizedTags = normalizeTags(tags);
      const columns = profileWriteColumns(normalized);
      if (normalizedTags !== undefined) columns.tags = normalizedTags;

      const existing = await selectOne('p1_profiles', { user_id: `eq.${userId}`, select: 'profile_version' });

      if (existing) {
        const current = existing.profile_version;
        if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== current) {
          throw repoError('CONFLICT', '资料版本冲突', { expectedVersion, actualVersion: current });
        }
        const row = await patchOne('p1_profiles', {
          user_id: `eq.${userId}`, profile_version: `eq.${current}`
        }, { ...columns, profile_version: current + 1 });
        if (!row) throw repoError('CONFLICT', '资料版本冲突', { expectedVersion, actualVersion: current });
        await audit.write({
          actorId: userId, action: 'profile.save', targetType: 'profile', targetId: userId,
          meta: { source: source || 'user_edit', version: row.profile_version }
        });
        return map.profile(row);
      }

      if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== 0 && expectedVersion !== 1) {
        throw repoError('CONFLICT', '资料版本冲突', { expectedVersion, actualVersion: 0 });
      }
      try {
        const row = await insertOne('p1_profiles', {
          user_id: userId,
          profile_version: 1,
          ...columns
        });
        await audit.write({
          actorId: userId, action: 'profile.save', targetType: 'profile', targetId: userId,
          meta: { source: source || 'user_edit', version: 1 }
        });
        return map.profile(row);
      } catch (err) {
        if (err instanceof shared.RepositoryError && err.code === 'CONFLICT') throw err;
        throw err;
      }
    },

    async getProjection({ viewerId, targetUserId, stage = 'match_card' } = {}) {
      requireUuid(viewerId, 'viewerId');
      requireUuid(targetUserId, 'targetUserId');
      if (!['match_card', 'after_mutual'].includes(stage)) {
        throw repoError('VALIDATION_ERROR', 'stage 非法', { field: 'stage' });
      }
      let rows;
      try {
        rows = await rpc('peer_projection', {
          p_viewer: viewerId, p_target: targetUserId, p_stage: stage
        });
      } catch (err) {
        if (err instanceof shared.RepositoryError) {
          const text = String(err.message || '');
          if (err.code === 'NOT_FOUND') throw err;
          if (/无权/.test(text)) throw repoError('FORBIDDEN', text);
          if (/需先完成表态|尚未互相接受/.test(text)) throw repoError('CONFLICT', text);
          if (/不支持|缺少/.test(text)) throw repoError('VALIDATION_ERROR', text);
        }
        throw err;
      }
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (!row) throw repoError('NOT_FOUND', '目标资料不存在', { targetUserId });
      const projection = {
        userId: row.user_id,
        displayName: row.display_name || '',
        ageBand: row.age_band === undefined ? constants.deriveAgeBand(row.birth_date, now()) : row.age_band,
        city: row.city || ''
      };
      if (stage === 'after_mutual') {
        projection.heightCm = row.height_cm === undefined ? null : row.height_cm;
        projection.educationLevel = row.education_level === undefined ? null : row.education_level;
        projection.occupation = row.occupation === undefined ? null : row.occupation;
        projection.relationshipStatus = row.relationship_status || [];
        projection.wantsKids = row.wants_kids === undefined ? null : row.wants_kids;
        projection.bioText = row.bio_text === undefined ? null : row.bio_text;
        projection.expectText = row.expect_text === undefined ? null : row.expect_text;
        projection.tags = row.tags || [];
      }
      // 双保险：高敏字段永不外泄
      delete projection.gender;
      delete projection.birthDate;
      delete projection.birth_date;
      delete projection.genderPreference;
      return projection;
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
      const size = clampLimit(limit, 50);
      const excluded = Array.isArray(excludeUserIds) ? excludeUserIds.map((id) => String(id).toLowerCase()) : [];
      const rows = await rest('GET', '/p1_profiles', {
        query: {
          onboarding_completed: 'eq.true',
          gender: 'not.is.null',
          gender_preference: 'neq.{}',
          select: '*',
          order: 'user_id.asc',
          limit: size + excluded.length
        }
      });
      const list = (rows || []).map(map.profile).filter((p) => !excluded.includes(p.userId));
      if (list.length === 0) return [];
      const ids = list.map((p) => p.userId);
      const userRows = await rest('GET', '/mvp_app_user', {
        query: { user_id: `in.${inList(ids)}`, select: 'user_id,status,review_status' }
      });
      const banRows = await rest('GET', '/mvp_ban', {
        query: { user_id: `in.${inList(ids)}`, status: 'eq.active', select: 'user_id,ends_at' }
      });
      const banned = new Set((banRows || [])
        .filter((ban) => !ban.ends_at || new Date(ban.ends_at).getTime() > now().getTime())
        .map((ban) => ban.user_id));
      const allowed = new Map((userRows || []).map((row) => [row.user_id, row]));
      return list
        .filter((profile) => {
          const user = allowed.get(profile.userId);
          return user && user.status === 'active'
            && user.review_status !== 'pending' && user.review_status !== 'rejected'
            && !banned.has(profile.userId);
        })
        .slice(0, size)
        .map((profile) => ({
          userId: profile.userId,
          displayName: profile.displayName || '',
          ageBand: profile.ageBand,
          // 仅供匹配引擎内部派生 age（18+ / 年龄偏好硬门）；对外投影永不下发 birthDate。
          birthDate: profile.birthDate || null,
          city: profile.city || '',
          gender: profile.gender,
          genderPreference: profile.genderPreference,
          heightCm: profile.heightCm,
          educationLevel: profile.educationLevel,
          occupation: profile.occupation,
          relationshipStatus: profile.relationshipStatus,
          wantsKids: profile.wantsKids,
          bioText: profile.bioText,
          expectText: profile.expectText,
          tags: profile.tags,
          profileVersion: profile.profileVersion,
          // 入池准入：仅匹配引擎消费，对外投影不下发
          admitted: profile.admitted === true
        }));
    }
  };

  // ---------------- onboarding ----------------
  /* 把 p4_onboarding_* RPC 抛出的业务异常（P0001 + 消息标记）映射成仓储错误码 */
  function mapTurnError(err) {
    if (!(err instanceof shared.RepositoryError)) return err;
    const msg = String((err.details && err.details.message) || err.message || '');
    if (/idempotency_conflict/.test(msg)) return repoError('IDEMPOTENCY_CONFLICT', '幂等键被用于不同请求', err.details);
    if (/draft_version_conflict/.test(msg)) return repoError('CONFLICT', '草稿版本冲突', err.details);
    if (/state_invalid/.test(msg)) return repoError('CONFLICT', '会话已结束', err.details);
    if (/not_found/.test(msg)) return repoError('NOT_FOUND', '会话不存在', err.details);
    if (/forbidden/.test(msg)) return repoError('FORBIDDEN', '无权访问该会话', err.details);
    return err;
  }

  function sessionBundle(sessionRow, messageRows, draftRow) {    return {
      session: map.session(sessionRow),
      messages: (messageRows || []).map(map.message),
      draft: map.draft(draftRow)
    };
  }

  const onboarding = {
    async startOrResume({ userId, forceNew = false, mode = 'standard' } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(mode, Object.values(constants.ONBOARDING_MODES), 'mode');
      if (!forceNew) {
        const active = await selectOne('onboarding_session', {
          user_id: `eq.${userId}`,
          state: `in.${inList(constants.ONBOARDING_ACTIVE_STATES)}`,
          select: '*'
        });
        if (active) return { session: map.session(active), reused: true };
      }
      const row = await rpc('p4_start_onboarding', { p_user_id: userId, p_force_new: Boolean(forceNew) });
      return { session: map.session(Array.isArray(row) ? row[0] : row), reused: false };
    },

    async getSession({ userId, sessionId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      const session = await selectOne('onboarding_session', { id: `eq.${sessionId}`, select: '*' });
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.user_id !== userId) throw repoError('FORBIDDEN', '无权访问该会话', { sessionId });
      const [messages, draft] = await Promise.all([
        rest('GET', '/onboarding_message', {
          query: { session_id: `eq.${sessionId}`, select: '*', order: 'id.asc', limit: 200 }
        }),
        selectOne('onboarding_profile_draft', { user_id: `eq.${userId}`, select: '*' })
      ]);
      return sessionBundle(session, messages || [], draft);
    },

    /* 资料收集历史：供「分身对话」归档以只读线程展示（不复制数据）。 */
    async listSessions({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(20, Number(limit) || 10));
      const rows = await rest('GET', '/onboarding_session', {
        query: {
          user_id: `eq.${userId}`,
          select: 'id,user_id,state,turn_count,terms_accepted_at,terms_version,started_at,completed_at,created_time',
          order: 'created_time.desc',
          limit: size
        }
      });
      return (rows || []).map(map.session);
    },

    /* 单轮合并：begin（幂等+读+写用户消息）→ 引擎调 LLM → finish（写草稿+分身消息+幂等） */
    async beginTurn({ userId, sessionId, clientMessageId, content, intent, requestHash } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireUuid(clientMessageId, 'clientMessageId');
      requireString(content, 'content', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      requireString(requestHash, 'requestHash', { min: 1, max: 128 });
      let payload;
      try {
        payload = await rpc('p4_onboarding_begin_turn', {
          p_user_id: userId,
          p_session_id: sessionId,
          p_client_message_id: clientMessageId,
          p_content: content,
          p_intent: optionalString(intent, 'intent', { max: 120 }) || null,
          p_request_hash: requestHash
        });
      } catch (err) {
        throw mapTurnError(err);
      }
      const out = Array.isArray(payload) ? payload[0] : payload;
      if (!out) throw repoError('UPSTREAM_DB', '单轮开始返回为空');
      if (out.replay) return { replay: out.replay };
      return {
        session: map.session(out.session),
        messages: (out.messages || []).map(map.message),
        draft: map.draft(out.draft),
        userMessage: map.message(out.userMessage)
      };
    },

    async finishTurn({ userId, sessionId, clientMessageId, requestHash, versionNo, fields, openQuestions, agentContent, result } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireUuid(clientMessageId, 'clientMessageId');
      requireString(requestHash, 'requestHash', { min: 1, max: 128 });
      requireString(agentContent, 'agentContent', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      let payload;
      try {
        payload = await rpc('p4_onboarding_finish_turn', {
          p_user_id: userId,
          p_session_id: sessionId,
          p_client_message_id: clientMessageId,
          p_request_hash: requestHash,
          p_version_no: versionNo === undefined || versionNo === null ? null : Number(versionNo),
          p_fields: isPlainObject(fields) ? fields : {},
          p_open_questions: Array.isArray(openQuestions) ? openQuestions : [],
          p_agent_content: agentContent,
          p_result: result
        });
      } catch (err) {
        throw mapTurnError(err);
      }
      const out = Array.isArray(payload) ? payload[0] : payload;
      return { draftVersion: out && out.draftVersion, agentMessage: out && map.message(out.agentMessage) };
    },

    async listMessages({ sessionId, afterMessageId, limit } = {}) {
      requireUuid(sessionId, 'sessionId');
      const after = afterMessageId === undefined || afterMessageId === null ? 0 : Number(afterMessageId);
      const rows = await rest('GET', '/onboarding_message', {
        query: {
          session_id: `eq.${sessionId}`,
          ...(after > 0 ? { id: `gt.${after}` } : {}),
          select: '*', order: 'id.asc', limit: clampLimit(limit, 100)
        }
      });
      return (rows || []).map(map.message);
    },

    async appendMessage({ sessionId, userId, role, content, clientMessageId, intent, extractedFields } = {}) {
      requireUuid(sessionId, 'sessionId');
      requireUuid(userId, 'userId');
      requireOneOf(role, ['agent', 'user'], 'role');
      requireString(content, 'content', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      const session = await selectOne('onboarding_session', { id: `eq.${sessionId}`, select: 'id,user_id,state,turn_count' });
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.user_id !== userId) throw repoError('FORBIDDEN', '无权写入该会话', { sessionId });
      if (!constants.ONBOARDING_ACTIVE_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已结束', { state: session.state });
      }
      const clientId = optionalUuid(clientMessageId, 'clientMessageId');
      if (role === 'user' && !clientId) {
        throw repoError('VALIDATION_ERROR', '用户消息必须带 clientMessageId', { field: 'clientMessageId' });
      }
      if (clientId) {
        const existing = await selectOne('onboarding_message', {
          session_id: `eq.${sessionId}`, client_message_id: `eq.${clientId}`, select: '*'
        });
        if (existing) return map.message(existing);
      }
      try {
        const row = await insertOne('onboarding_message', {
          session_id: sessionId,
          user_id: userId,
          role,
          content,
          client_message_id: clientId,
          intent: optionalString(intent, 'intent', { max: 120 }),
          extracted_fields: isPlainObject(extractedFields) ? extractedFields : {}
        });
        if (role === 'user') {
          await rest('PATCH', '/onboarding_session', {
            query: { id: `eq.${sessionId}` },
            body: { turn_count: Number(session.turn_count || 0) + 1 },
            prefer: 'return=minimal'
          });
        }
        return map.message(row);
      } catch (err) {
        if (err instanceof shared.RepositoryError && err.code === 'CONFLICT' && clientId) {
          const existing = await selectOne('onboarding_message', {
            session_id: `eq.${sessionId}`, client_message_id: `eq.${clientId}`, select: '*'
          });
          if (existing) return map.message(existing);
        }
        throw err;
      }
    },

    async getDraft(userId) {
      requireUuid(userId, 'userId');
      const row = await selectOne('onboarding_profile_draft', { user_id: `eq.${userId}`, select: '*' });
      if (!row) return null;
      const draft = map.draft(row);
      return {
        sessionId: draft.sessionId,
        versionNo: draft.versionNo,
        fields: draft.fields,
        openQuestions: draft.openQuestions
      };
    },

    async saveDraft({ userId, sessionId, versionNo, fields, openQuestions } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      const session = await selectOne('onboarding_session', { id: `eq.${sessionId}`, select: 'id,user_id,state' });
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.user_id !== userId) throw repoError('FORBIDDEN', '无权写入该草稿', { sessionId });
      if (!constants.ONBOARDING_ACTIVE_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已结束', { state: session.state });
      }
      const existing = await selectOne('onboarding_profile_draft', { user_id: `eq.${userId}`, select: '*' });
      if (existing && versionNo !== undefined && versionNo !== null && versionNo !== existing.version_no) {
        throw repoError('CONFLICT', '草稿版本冲突', { expectedVersion: versionNo, actualVersion: existing.version_no });
      }
      const nextVersion = existing ? existing.version_no + 1 : 1;
      const body = {
        user_id: userId,
        session_id: sessionId,
        version_no: nextVersion,
        fields_jsonb: isPlainObject(fields) ? fields : {},
        open_questions: Array.isArray(openQuestions) ? openQuestions : [],
        updated_time: nowIso()
      };
      let row;
      if (existing) {
        row = await patchOne('onboarding_profile_draft', { user_id: `eq.${userId}` }, {
          session_id: sessionId,
          version_no: nextVersion,
          fields_jsonb: body.fields_jsonb,
          open_questions: body.open_questions,
          updated_time: body.updated_time
        });
      } else {
        row = await insertOne('onboarding_profile_draft', body);
      }
      return {
        sessionId: row.session_id,
        versionNo: row.version_no,
        fields: row.fields_jsonb || {},
        openQuestions: row.open_questions || []
      };
    },

    async confirm({ userId, sessionId, confirmIdempotencyKey, draftVersion, fields, openQuestions, termsVersion } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireUuid(confirmIdempotencyKey, 'confirmIdempotencyKey');
      requireInt(draftVersion, 'draftVersion', { min: 0 });
      if (!isPlainObject(fields)) throw repoError('VALIDATION_ERROR', 'fields 必须是对象', { field: 'fields' });

      let result;
      try {
        result = await rpc('p4_confirm_onboarding', {
          p_session_id: sessionId,
          p_user_id: userId,
          p_confirm_idempotency_key: confirmIdempotencyKey,
          p_draft_version: draftVersion,
          p_fields: fields,
          p_open_questions: Array.isArray(openQuestions) ? openQuestions : [],
          p_terms_version: termsVersion === undefined ? null : termsVersion
        });
      } catch (err) {
        if (err instanceof shared.RepositoryError) {
          const text = String(err.message || '');
          if (/无权|未登录/.test(text)) throw repoError('FORBIDDEN', text);
          if (/草稿版本冲突/.test(text)) throw repoError('CONFLICT', text);
          if (/不存在/.test(text)) throw repoError('NOT_FOUND', text);
          if (/字段状态|结构|尚未进入|不可确认/.test(text)) {
            throw repoError(err.code === 'CONFLICT' ? 'CONFLICT' : 'VALIDATION_ERROR', text);
          }
        }
        throw err;
      }
      const payload = Array.isArray(result) ? result[0] : result;
      if (!payload) throw repoError('UPSTREAM_DB', '确认返回为空');

      if (!payload.replayed) {
        // 把 answered 字段落到 p1_profiles（唯一真源）；失败不回滚已确认版本
        const answered = {};
        for (const [key, entry] of Object.entries(fields)) {
          if (!entry || entry.status !== 'answered' || !constants.isFieldKey(key)) continue;
          answered[key] = entry.value;
        }
        if (Object.keys(answered).length > 0) {
          try {
            const normalized = normalizeProfileFields(answered, { today: now() });
            const columns = profileWriteColumns(normalized);
            const existing = await selectOne('p1_profiles', { user_id: `eq.${userId}`, select: 'profile_version' });
            if (existing) {
              await rest('PATCH', '/p1_profiles', {
                query: { user_id: `eq.${userId}` },
                body: { ...columns, onboarding_completed: Boolean(payload.admitted), profile_version: existing.profile_version + 1 },
                prefer: 'return=minimal'
              });
            } else {
              await insertOne('p1_profiles', {
                user_id: userId,
                profile_version: 1,
                onboarding_completed: Boolean(payload.admitted),
                ...columns
              });
            }
          } catch (err) {
            logger.warn('repository.confirm_profile_materialize_failed', { code: err.code || 'unknown' });
          }
        }
      }

      return {
        profileVersionId: payload.profile_version_id,
        versionNo: payload.version_no,
        admitted: payload.admitted,
        state: payload.state,
        admissionReason: payload.admission_reason,
        answeredFields: payload.answered_fields === undefined ? null : payload.answered_fields,
        replayed: Boolean(payload.replayed)
      };
    },

    async getLatestConfirmedVersion(userId) {
      return profiles.getLatestVersion(userId);
    },

    /**
     * 扩展方法（契约 §10.2 最小集之外，见 p4 README）：推进 S0→S4。
     * p2 触发器会拒绝回退/终态复活，这里先做同样检查，避免依赖数据库报错。
     */
    async updateSessionState({ userId, sessionId, state } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(sessionId, 'sessionId');
      requireOneOf(state, constants.ONBOARDING_STATE_LIST, 'state');
      const session = await selectOne('onboarding_session', { id: `eq.${sessionId}`, select: 'id,user_id,state' });
      if (!session) throw repoError('NOT_FOUND', '会话不存在', { sessionId });
      if (session.user_id !== userId) throw repoError('FORBIDDEN', '无权修改该会话', { sessionId });
      if (constants.ONBOARDING_TERMINAL_STATES.includes(session.state)) {
        throw repoError('CONFLICT', '会话已终态', { state: session.state });
      }
      const rank = (value) => constants.ONBOARDING_STATE_LIST.indexOf(value);
      if (state !== constants.ONBOARDING_STATES.ABANDONED && rank(state) < rank(session.state)) {
        throw repoError('CONFLICT', '会话状态不可回退', { from: session.state, to: state });
      }
      const row = await patchOne('onboarding_session', { id: `eq.${sessionId}` }, {
        state,
        ...(constants.ONBOARDING_TERMINAL_STATES.includes(state) ? { completed_at: nowIso() } : {})
      });
      return map.session(row);
    }
  };

  // ---------------- matching ----------------
  async function getMatchRow(matchId) {
    requireUuid(matchId, 'matchId');
    return selectOne('mvp_match', { id: `eq.${matchId}`, select: '*' });
  }

  function assertParticipant(row, userId) {
    if (row.user_a !== userId && row.user_b !== userId) {
      throw repoError('FORBIDDEN', '无权访问该匹配', { matchId: row.id });
    }
  }

  /** 周键：ISO 周一（UTC）的 YYYY-MM-DD，与 backend/core/constants.cjs isoWeekKey 对齐。 */
  function requireWeekKey(value, field) {
    requireString(value, field, { min: 10, max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw repoError('VALIDATION_ERROR', `${field} 必须是 YYYY-MM-DD`, { field });
    }
  }

  const matching = {
    async createRun({ scope = 'weekly', requestedBy } = {}) {
      requireOneOf(scope, ['weekly', 'manual', 'backfill'], 'scope');
      const row = await insertOne('mvp_matching_run', {
        scope,
        status: 'running',
        requested_by: optionalUuid(requestedBy, 'requestedBy'),
        counts: {}
      });
      return map.run(row);
    },

    async updateRun({ runId, status, counts, error } = {}) {
      requireUuid(runId, 'runId');
      requireOneOf(status, ['running', 'succeeded', 'failed'], 'status');
      const row = await patchOne('mvp_matching_run', { id: `eq.${runId}` }, {
        status,
        ...(isPlainObject(counts) ? { counts } : {}),
        error: optionalString(error, 'error', { max: 2000 }),
        ...(status !== 'running' ? { finished_at: nowIso() } : {})
      });
      if (!row) throw repoError('NOT_FOUND', '匹配运行不存在', { runId });
      return map.run(row);
    },

    async getRun(runId) {
      requireUuid(runId, 'runId');
      return map.run(await selectOne('mvp_matching_run', { id: `eq.${runId}`, select: '*' }));
    },

    async getLatestRunForUser(userId) {
      requireUuid(userId, 'userId');
      return map.run(await selectOne('mvp_matching_run', {
        requested_by: `eq.${userId}`, select: '*', order: 'created_at.desc'
      }));
    },

    async listEligiblePool({ limit } = {}) {
      return profiles.listEligible({ limit: limit === undefined ? 200 : limit });
    },

    // ---------------- 活跃匹配池（本周 opt-in） ----------------
    // 表：supabase/p4_mvp/003_match_optin.sql（mvp_match_optin）

    async optInWeekly({ userId, weekKey } = {}) {
      requireUuid(userId, 'userId');
      requireWeekKey(weekKey, 'weekKey');
      const query = { user_id: `eq.${userId}`, week_key: `eq.${weekKey}`, select: '*' };
      const existing = await selectOne('mvp_match_optin', query);
      if (existing) return map.matchOptin(existing);
      try {
        const row = await insertOne('mvp_match_optin', {
          user_id: userId,
          week_key: weekKey,
          opted_in_at: nowIso()
        });
        return map.matchOptin(row);
      } catch (error) {
        // 并发重复提交：主键冲突后回读已存在的行（幂等）
        if (error && (error.code === 'CONFLICT' || error.code === 'STATE_INVALID')) {
          const row = await selectOne('mvp_match_optin', query);
          if (row) return map.matchOptin(row);
        }
        throw error;
      }
    },

    async getWeeklyOptIn({ userId, weekKey } = {}) {
      requireUuid(userId, 'userId');
      requireWeekKey(weekKey, 'weekKey');
      const row = await selectOne('mvp_match_optin', {
        user_id: `eq.${userId}`, week_key: `eq.${weekKey}`, select: '*'
      });
      return map.matchOptin(row);
    },

    async listWeeklyOptInUserIds({ weekKey } = {}) {
      requireWeekKey(weekKey, 'weekKey');
      const rows = await rest('GET', '/mvp_match_optin', {
        query: { week_key: `eq.${weekKey}`, select: 'user_id', order: 'user_id.asc', limit: '2000' }
      });
      return (Array.isArray(rows) ? rows : []).map(row => row.user_id);
    },

    // ---------------- 自动每周报名偏好（新用户默认关闭） ----------------

    async getOptInPref({ userId } = {}) {
      requireUuid(userId, 'userId');
      const row = await selectOne('mvp_match_optin_pref', { user_id: `eq.${userId}`, select: '*' });
      return map.matchOptinPref(row);
    },

    async setOptInPref({ userId, autoWeekly } = {}) {
      requireUuid(userId, 'userId');
      if (typeof autoWeekly !== 'boolean') {
        throw repoError('VALIDATION_ERROR', 'autoWeekly 必须是布尔值', { field: 'autoWeekly' });
      }
      const existing = await selectOne('mvp_match_optin_pref', { user_id: `eq.${userId}`, select: 'user_id' });
      let row;
      if (existing) {
        row = await patchOne('mvp_match_optin_pref', { user_id: `eq.${userId}` }, {
          auto_weekly: autoWeekly,
          updated_at: nowIso()
        });
      } else {
        row = await insertOne('mvp_match_optin_pref', {
          user_id: userId,
          auto_weekly: autoWeekly,
          updated_at: nowIso()
        });
      }
      return map.matchOptinPref(row);
    },

    async listAutoWeeklyUserIds() {
      const rows = await rest('GET', '/mvp_match_optin_pref', {
        query: { auto_weekly: 'eq.true', select: 'user_id', order: 'user_id.asc', limit: '2000' }
      });
      return (Array.isArray(rows) ? rows : []).map(row => row.user_id);
    },

    async findExistingPair({ userId, candidateId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(candidateId, 'candidateId');
      const [a, b] = userId < candidateId ? [userId, candidateId] : [candidateId, userId];
      const row = await selectOne('mvp_match', {
        user_a: `eq.${a}`, user_b: `eq.${b}`, select: '*'
      });
      return map.match(row);
    },

    async createMatch({ runId, userA, userB, score, reasons, criteria } = {}) {
      requireUuid(userA, 'userA');
      requireUuid(userB, 'userB');
      if (userA === userB) throw repoError('VALIDATION_ERROR', '不能和自己匹配', { field: 'userB' });
      const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
      const existing = await selectOne('mvp_match', { user_a: `eq.${a}`, user_b: `eq.${b}`, select: 'id' });
      if (existing) throw repoError('CONFLICT', '该用户对已存在匹配', { userA: a, userB: b });

      let normalizedScore = null;
      if (score !== undefined && score !== null) {
        const n = Number(score);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw repoError('VALIDATION_ERROR', 'score 必须在 0-100', { field: 'score' });
        }
        normalizedScore = n;
      }
      const row = await insertOne('mvp_match', {
        run_id: optionalUuid(runId, 'runId'),
        user_a: a,
        user_b: b,
        status: constants.MATCH_STATUSES.PENDING_DIALOGUE,
        score: normalizedScore,
        reasons: Array.isArray(reasons) ? reasons : [],
        criteria: isPlainObject(criteria) ? criteria : {}
      });
      await audit.write({ action: 'match.create', targetType: 'match', targetId: row.id, meta: { userA: a, userB: b } });
      return map.match(row);
    },

    async getMatch(matchId) {
      requireUuid(matchId, 'matchId');
      return map.match(await getMatchRow(matchId));
    },

    async getMatches(matchIds) {
      if (!Array.isArray(matchIds)) throw repoError('VALIDATION_ERROR', 'matchIds 必须是数组', { field: 'matchIds' });
      const ids = matchIds.map(matchId => requireUuid(matchId, 'matchId'));
      if (ids.length === 0) return [];
      const rows = await rest('GET', '/mvp_match', {
        query: { id: `in.${inList(ids)}`, select: '*' }
      });
      const matches = new Map((rows || []).map(row => [row.id, map.match(row)]));
      return ids.map(id => matches.get(id) || null);
    },

    /**
     * 终态配对重开：同一对用户再来一轮（旧对话、旧表态一并清掉）。
     * 只有 declined/expired/cancelled/completed 这类终态可以重开；进行中的一律拒绝。
     */
    async reopenMatch({ matchId, runId, score, reasons, criteria } = {}) {
      requireUuid(matchId, 'matchId');
      const current = await getMatchRow(matchId);
      if (!current) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
      if (!constants.MATCH_TERMINAL_STATUSES.includes(current.status)) {
        throw repoError('CONFLICT', '匹配尚未结束，不能重开', { matchId, status: current.status });
      }
      let normalizedScore = null;
      if (score !== undefined && score !== null) {
        const n = Number(score);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw repoError('VALIDATION_ERROR', 'score 必须在 0-100', { field: 'score' });
        }
        normalizedScore = n;
      }
      // 旧会话/旧表态属于上一轮，重开即作废（消息随会话级联删除）。
      await rest('DELETE', '/mvp_dialogue_session', {
        query: { match_id: `eq.${matchId}`, select: 'id' }, prefer: 'return=minimal'
      });
      await rest('DELETE', '/mvp_match_decision', {
        query: { match_id: `eq.${matchId}`, select: 'id' }, prefer: 'return=minimal'
      });
      const row = await patchOne('mvp_match', { id: `eq.${matchId}` }, {
        run_id: optionalUuid(runId, 'runId'),
        status: constants.MATCH_STATUSES.PENDING_DIALOGUE,
        score: normalizedScore,
        reasons: Array.isArray(reasons) ? reasons : [],
        criteria: isPlainObject(criteria) ? criteria : {},
        close_reason: null,
        published_at: null,
        closed_at: null,
        decision_due_at: null
      });
      if (!row) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
      await audit.write({ action: 'match.reopen', targetType: 'match', targetId: matchId, meta: { userA: row.user_a, userB: row.user_b } });
      return map.match(row);
    },

    async listMatches({ userId, status, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const statuses = status === undefined || status === null || status === ''
        ? null : Array.isArray(status) ? status : [status];
      if (statuses) for (const s of statuses) requireOneOf(s, constants.MATCH_STATUS_LIST, 'status');
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_match', {
        query: {
          or: `(user_a.eq.${userId},user_b.eq.${userId})`,
          ...(statuses ? { status: `in.${inList(statuses)}` } : {}),
          select: '*', order: 'created_at.desc', limit: size, offset
        }
      });
      return pageFromRows((rows || []).map(map.match), offset, size);
    },

    async getCurrentMatch(userId) {
      requireUuid(userId, 'userId');
      const row = await selectOne('mvp_match', {
        or: `(user_a.eq.${userId},user_b.eq.${userId})`,
        status: `in.${inList(constants.MATCH_ACTIVE_STATUSES)}`,
        select: '*', order: 'created_at.desc'
      });
      return map.match(row);
    },

    // 贪心之前先排除「正在成对 / 冷却期内」的两人，避免把唯一名额耗在建不出来的配对上。
    // 终态（declined 等）过了一个月冷却期就允许再配（重开会清掉旧会话）。
    // 漏掉的旧对在 commit 时仍会被 findExistingPair 兜住。
    async listExistingPairKeys({ limit } = {}) {
      const size = Math.min(Math.max(Number(limit) || 1000, 1), 1000);
      const cutoffMs = now().getTime() - constants.MATCH_RETRY_COOLDOWN_DAYS * 24 * 3600 * 1000;
      const rows = await rest('GET', '/mvp_match', {
        query: { select: 'user_a,user_b,status,closed_at', order: 'created_at.desc', limit: size }
      });
      return (rows || [])
        .filter(row => row && row.user_a && row.user_b)
        .filter(row => constants.MATCH_ACTIVE_STATUSES.includes(row.status)
          || !row.closed_at || new Date(row.closed_at).getTime() > cutoffMs)
        .map(row => (row.user_a < row.user_b ? `${row.user_a}|${row.user_b}` : `${row.user_b}|${row.user_a}`));
    },

    async updateMatchStatus({ matchId, status, reason } = {}) {
      requireUuid(matchId, 'matchId');
      requireOneOf(status, constants.MATCH_STATUS_LIST, 'status');
      const current = await getMatchRow(matchId);
      if (!current) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
      if (constants.MATCH_TERMINAL_STATUSES.includes(current.status) && status !== current.status) {
        throw repoError('CONFLICT', '匹配已结束', { matchId, status: current.status });
      }
      const at = now();
      const patch = { status, close_reason: optionalString(reason, 'reason', { max: 500 }) };
      let ttlHours = null;
      if (status === constants.MATCH_STATUSES.AWAITING_DECISION && !current.published_at) {
        const configRow = await selectOne('app_config', { key: 'eq.decision.ttl_hours', select: 'value' });
        const hours = configRow && configRow.value && typeof configRow.value.hours === 'number'
          ? configRow.value.hours : constants.LIMITS.DECISION_TTL_HOURS;
        ttlHours = hours;
        patch.published_at = iso(at);
        patch.decision_due_at = iso(new Date(at.getTime() + hours * 3600 * 1000));
      }
      if (constants.MATCH_TERMINAL_STATUSES.includes(status)) patch.closed_at = iso(at);

      const row = await patchOne('mvp_match', { id: `eq.${matchId}` }, patch);
      if (!row) throw repoError('NOT_FOUND', '匹配不存在', { matchId });

      if (ttlHours !== null) {
        const expiresAt = iso(new Date(at.getTime() + ttlHours * 3600 * 1000));
        const decisions = [row.user_a, row.user_b].map((participant) => ({
          match_id: row.id,
          user_id: participant,
          decision: 'pending',
          expires_at: expiresAt
        }));
        await rest('POST', '/mvp_match_decision', {
          query: { on_conflict: 'match_id,user_id' },
          body: decisions,
          prefer: 'resolution=ignore-duplicates,return=minimal'
        }).catch((err) => {
          logger.warn('repository.publish_decisions_seed_failed', { code: err.code || 'unknown' });
        });
      }
      return map.match(row);
    },

    async listExpiredMatches(at) {
      const moment = at === undefined ? now() : optionalDate(at, 'now') || now();
      const rows = await rest('GET', '/mvp_match', {
        query: {
          status: 'eq.awaiting_decision',
          decision_due_at: `lte.${iso(moment)}`,
          select: '*', order: 'decision_due_at.asc', limit: 200
        }
      });
      return (rows || []).map(map.match);
    },

    // 分身对话从未跑完（失败/超时/预算）且从未发布给用户：这类 match 用户看不见，
    // 却属于「进行中」会把两人一直挡在配对池外，超过 hours 就该被巡检回收。
    async listStaleDialogueMatches({ at, hours = 24 } = {}) {
      const moment = at === undefined ? now() : optionalDate(at, 'now') || now();
      const window = Math.max(Number(hours) || 24, 1);
      const cutoff = iso(new Date(moment.getTime() - window * 3600 * 1000));
      const rows = await rest('GET', '/mvp_match', {
        query: {
          status: `in.${inList([constants.MATCH_STATUSES.PENDING_DIALOGUE, constants.MATCH_STATUSES.DIALOGUE_RUNNING])}`,
          published_at: 'is.null',
          created_at: `lt.${cutoff}`,
          select: '*', order: 'created_at.asc', limit: 200
        }
      });
      return (rows || []).map(map.match);
    },

    // 约会取消后长期无人重新提案 → 匹配自动结束（DB 内原子完成，含站内通知）。
    // 仅 service_role 可调用；返回被结束的匹配列表。
    async expireCancelledMatches({ hours = 72 } = {}) {
      const value = Number.isFinite(Number(hours)) ? Math.max(1, Math.trunc(Number(hours))) : 72;
      const rows = await rpc('p4_expire_cancelled_matches', { p_hours: value });
      return Array.isArray(rows) ? rows : [];
    },

    async setDecision({ matchId, userId, decision, reason, expiresAt } = {}) {
      requireUuid(matchId, 'matchId');
      requireUuid(userId, 'userId');
      requireOneOf(decision, ['accept', 'decline'], 'decision');
      const match = await getMatchRow(matchId);
      if (!match) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
      assertParticipant(match, userId);
      if (match.status !== constants.MATCH_STATUSES.AWAITING_DECISION) {
        throw repoError('MATCH_NOT_ACTIVE', '匹配不在可表态状态', { status: match.status });
      }
      const existing = await selectOne('mvp_match_decision', {
        match_id: `eq.${matchId}`, user_id: `eq.${userId}`, select: '*'
      });
      if (existing && existing.decision !== 'pending') {
        throw repoError('DECISION_CLOSED', '已表态，不可更改', { decision: existing.decision });
      }
      const at = nowIso();
      const row = await rest('POST', '/mvp_match_decision', {
        query: { on_conflict: 'match_id,user_id' },
        body: {
          match_id: matchId,
          user_id: userId,
          decision,
          reason: optionalString(reason, 'reason', { max: 500 }),
          decided_at: at,
          expires_at: optionalDate(expiresAt, 'expiresAt') ? iso(expiresAt) : (match.decision_due_at || null)
        },
        prefer: 'resolution=merge-duplicates,return=representation'
      });
      const decisionRow = map.decision(Array.isArray(row) ? row[0] : row);

      const all = await rest('GET', '/mvp_match_decision', {
        query: { match_id: `eq.${matchId}`, select: 'user_id,decision' }
      });
      const rows = all || [];
      const anyDecline = rows.some((d) => d.decision === 'decline');
      const allAccept = [match.user_a, match.user_b].every((participant) => {
        const found = rows.find((d) => d.user_id === participant);
        return found && found.decision === 'accept';
      });
      if (anyDecline) {
        await patchOne('mvp_match', { id: `eq.${matchId}` }, {
          status: constants.MATCH_STATUSES.DECLINED, closed_at: at
        });
      } else if (allAccept) {
        await patchOne('mvp_match', { id: `eq.${matchId}` }, { status: constants.MATCH_STATUSES.MUTUAL_YES });
      }
      await audit.write({ actorId: userId, action: 'match.decision', targetType: 'match', targetId: matchId, meta: { decision } });
      return decisionRow;
    },

    async getDecisions(matchId) {
      requireUuid(matchId, 'matchId');
      const rows = await rest('GET', '/mvp_match_decision', {
        query: { match_id: `eq.${matchId}`, select: '*', order: 'user_id.asc' }
      });
      return (rows || []).map(map.decision);
    },

    async countWeeklyPublished(userId, weekStart) {
      requireUuid(userId, 'userId');
      const from = optionalDate(weekStart, 'weekStart');
      if (!from) throw repoError('VALIDATION_ERROR', '缺少 weekStart', { field: 'weekStart' });
      const rows = await rest('GET', '/mvp_match', {
        query: {
          or: `(user_a.eq.${userId},user_b.eq.${userId})`,
          published_at: `gte.${iso(from)}`,
          select: 'id'
        }
      });
      return Array.isArray(rows) ? rows.length : 0;
    }
  };

  // ---------------- dialogue ----------------
  const dialogue = {
    async createSession({ matchId, plan } = {}) {
      requireUuid(matchId, 'matchId');
      const match = await getMatchRow(matchId);
      if (!match) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
      const row = await insertOne('mvp_dialogue_session', {
        match_id: matchId,
        plan: isPlainObject(plan) ? plan : {}
      });
      if (match.status === constants.MATCH_STATUSES.PENDING_DIALOGUE) {
        await patchOne('mvp_match', { id: `eq.${matchId}` }, { status: constants.MATCH_STATUSES.DIALOGUE_RUNNING });
      }
      return map.dialogueSession(row);
    },

    async getSession(matchId) {
      requireUuid(matchId, 'matchId');
      return map.dialogueSession(await selectOne('mvp_dialogue_session', {
        match_id: `eq.${matchId}`, select: '*'
      }));
    },

    async appendMessage({ sessionId, round, speaker, content } = {}) {
      requireUuid(sessionId, 'sessionId');
      requireInt(round, 'round', { min: 1, max: 20 });
      requireOneOf(speaker, ['a_agent', 'b_agent', 'moderator'], 'speaker');
      requireString(content, 'content', { min: 1, max: constants.LIMITS.DB_MESSAGE_MAX_CHARS });
      const session = await selectOne('mvp_dialogue_session', { id: `eq.${sessionId}`, select: 'id,round_count' });
      if (!session) throw repoError('NOT_FOUND', '对话会话不存在', { sessionId });
      const row = await insertOne('mvp_dialogue_message', {
        session_id: sessionId, round, speaker, content
      });
      if (round > Number(session.round_count || 0)) {
        await rest('PATCH', '/mvp_dialogue_session', {
          query: { id: `eq.${sessionId}` }, body: { round_count: round }, prefer: 'return=minimal'
        });
      }
      return map.dialogueMessage(row);
    },

    async listMessages({ sessionId, limit } = {}) {
      requireUuid(sessionId, 'sessionId');
      const rows = await rest('GET', '/mvp_dialogue_message', {
        query: { session_id: `eq.${sessionId}`, select: '*', order: 'id.asc', limit: clampLimit(limit, 200) }
      });
      return (rows || []).map(map.dialogueMessage);
    },

    async finishSession({ matchId, status, rounds, verdict } = {}) {
      requireUuid(matchId, 'matchId');
      requireOneOf(status, ['done', 'failed', 'paused'], 'status');
      if (rounds !== undefined && rounds !== null) requireInt(rounds, 'rounds', { min: 0, max: 20 });
      const row = await patchOne('mvp_dialogue_session', { match_id: `eq.${matchId}` }, {
        status,
        ...(rounds !== undefined && rounds !== null ? { round_count: rounds } : {}),
        verdict: verdict === undefined ? null : verdict,
        ended_at: nowIso()
      });
      if (!row) throw repoError('NOT_FOUND', '对话会话不存在', { matchId });
      return map.dialogueSession(row);
    },

    /* 暂停后续跑用：整场删掉重开，消息随外键级联删除。 */
    async deleteSessionsForMatch(matchId) {
      requireUuid(matchId, 'matchId');
      const rows = await rest('DELETE', '/mvp_dialogue_session', {
        query: { match_id: `eq.${matchId}`, select: 'id' },
        prefer: 'return=representation'
      });
      return { removed: Array.isArray(rows) ? rows.length : 0 };
    }
  };

  // ---------------- dates ----------------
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
      start_at: iso(startAt),
      end_at: iso(endAt),
      timezone: optionalString(input.timezone, 'timezone', { max: 64 }) || 'Asia/Shanghai',
      place_name: requireString(input.placeName || input.place_name, 'placeName', { min: 1, max: 120 }),
      place_area: optionalString(input.placeArea || input.place_area, 'placeArea', { max: 120 }),
      place_note: optionalString(input.placeNote || input.place_note, 'placeNote', { max: 500 })
    };
  }

  async function loadProposals(dateId) {
    const rows = await rest('GET', '/mvp_date_proposal', {
      query: { date_id: `eq.${dateId}`, select: '*', order: 'start_at.asc' }
    });
    return (rows || []).map(map.proposal);
  }

  async function withProposals(dateRow) {
    const date = map.date(dateRow);
    if (!date) return null;
    date.proposals = await loadProposals(date.id);
    return date;
  }

  async function requireDateRow(dateId) {
    requireUuid(dateId, 'dateId');
    const row = await selectOne('mvp_date', { id: `eq.${dateId}`, select: '*' });
    if (!row) throw repoError('NOT_FOUND', '约会不存在', { dateId });
    return row;
  }

  async function requireMatchParticipant(matchId, userId) {
    const match = await getMatchRow(matchId);
    if (!match) throw repoError('NOT_FOUND', '匹配不存在', { matchId });
    assertParticipant(match, userId);
    return match;
  }

  function configNumberFromRow(row, path, fallback) {
    const value = row && row.value;
    const n = value && path ? value[path] : undefined;
    return typeof n === 'number' ? n : fallback;
  }

  const dates = {
    async getByMatch(matchId) {
      requireUuid(matchId, 'matchId');
      const row = await selectOne('mvp_date', {
        match_id: `eq.${matchId}`, select: '*', order: 'created_at.desc'
      });
      return row ? withProposals(row) : null;
    },

    async createProposals({ matchId, proposerId, proposals, note } = {}) {
      requireUuid(matchId, 'matchId');
      requireUuid(proposerId, 'proposerId');
      const match = await requireMatchParticipant(matchId, proposerId);
      if (match.status !== constants.MATCH_STATUSES.MUTUAL_YES) {
        throw repoError('MATCH_NOT_ACTIVE', '只有互相接受后才能提约会方案', { status: match.status });
      }
      const open = await selectOne('mvp_date', {
        match_id: `eq.${matchId}`,
        status: `in.${inList(['proposed', 'selected', 'confirmed'])}`,
        select: 'id'
      });
      if (open) throw repoError('CONFLICT', '该匹配已有进行中的约会', { dateId: open.id });

      if (!Array.isArray(proposals)) throw repoError('VALIDATION_ERROR', 'proposals 必须是数组', { field: 'proposals' });
      const minRow = await selectOne('app_config', { key: 'eq.date.proposals_min', select: 'value' });
      const maxRow = await selectOne('app_config', { key: 'eq.date.proposals_max', select: 'value' });
      const min = configNumberFromRow(minRow, 'min', constants.LIMITS.DATE_PROPOSALS_MIN);
      const max = configNumberFromRow(maxRow, 'max', constants.LIMITS.DATE_PROPOSALS_MAX);
      if (proposals.length < min || proposals.length > max) {
        throw repoError('VALIDATION_ERROR', `提案数必须在 ${min}-${max} 之间`, { field: 'proposals', min, max });
      }
      const normalized = proposals.map(validateProposalInput);

      const dateRow = await insertOne('mvp_date', {
        match_id: matchId,
        status: 'proposed',
        note: optionalString(note, 'note', { max: 2000 })
      });
      try {
        await rest('POST', '/mvp_date_proposal', {
          body: normalized.map((proposal) => ({
            date_id: dateRow.id,
            proposer_id: proposerId,
            status: 'proposed',
            ...proposal
          })),
          prefer: 'return=minimal'
        });
      } catch (err) {
        // 无法回滚 date 行：把这次 date 取消，避免留下空约会
        await rest('PATCH', '/mvp_date', {
          query: { id: `eq.${dateRow.id}` },
          body: { status: 'cancelled', cancelled_at: nowIso(), cancel_reason: 'proposal_write_failed' },
          prefer: 'return=minimal'
        }).catch(() => {});
        throw err;
      }
      await audit.write({
        actorId: proposerId, action: 'date.propose', targetType: 'date', targetId: dateRow.id,
        meta: { matchId, count: proposals.length }
      });
      return withProposals(dateRow);
    },

    async selectProposal({ dateId, userId, proposalId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(proposalId, 'proposalId');
      const date = await requireDateRow(dateId);
      const match = await requireMatchParticipant(date.match_id, userId);
      if (date.status !== 'proposed') {
        throw repoError('CONFLICT', '约会不在可选方案状态', { status: date.status });
      }
      const proposal = await selectOne('mvp_date_proposal', {
        id: `eq.${proposalId}`, date_id: `eq.${dateId}`, select: '*'
      });
      if (!proposal) throw repoError('NOT_FOUND', '约会方案不存在', { proposalId });
      if (proposal.proposer_id === userId) {
        throw repoError('FORBIDDEN', '不能选择自己提出的方案', { proposalId });
      }
      const at = nowIso();
      await rest('PATCH', '/mvp_date_proposal', {
        query: { date_id: `eq.${dateId}`, id: `neq.${proposalId}` },
        body: { status: 'rejected' }, prefer: 'return=minimal'
      });
      await rest('PATCH', '/mvp_date_proposal', {
        query: { id: `eq.${proposalId}` }, body: { status: 'selected' }, prefer: 'return=minimal'
      });
      const row = await patchOne('mvp_date', { id: `eq.${dateId}` }, {
        status: 'selected', selected_proposal_id: proposalId, updated_at: at
      });
      await audit.write({
        actorId: userId, action: 'date.select', targetType: 'date', targetId: dateId, meta: { proposalId }
      });
      void match;
      return withProposals(row);
    },

    async confirmDate({ dateId, userId } = {}) {
      requireUuid(userId, 'userId');
      const date = await requireDateRow(dateId);
      await requireMatchParticipant(date.match_id, userId);
      if (date.status !== 'selected') {
        throw repoError('CONFLICT', '约会不在待确认状态', { status: date.status });
      }
      if (!date.selected_proposal_id) throw repoError('CONFLICT', '缺少已选方案', { dateId });
      const proposal = await selectOne('mvp_date_proposal', {
        id: `eq.${date.selected_proposal_id}`, select: 'proposer_id'
      });
      if (!proposal) throw repoError('CONFLICT', '缺少已选方案', { dateId });
      if (proposal.proposer_id !== userId) {
        throw repoError('FORBIDDEN', '只有提案方可确认', { dateId });
      }
      const row = await patchOne('mvp_date', { id: `eq.${dateId}` }, {
        status: 'confirmed', confirmed_at: nowIso()
      });
      await audit.write({ actorId: userId, action: 'date.confirm', targetType: 'date', targetId: dateId });
      return withProposals(row);
    },

    async completeDate({ dateId, userId, occurred = true, note } = {}) {
      requireUuid(userId, 'userId');
      if (typeof occurred !== 'boolean') throw repoError('VALIDATION_ERROR', 'occurred 必须是布尔值', { field: 'occurred' });
      const date = await requireDateRow(dateId);
      const match = await requireMatchParticipant(date.match_id, userId);
      if (!['selected', 'confirmed'].includes(date.status)) {
        throw repoError('CONFLICT', '约会不在可完成状态', { status: date.status });
      }
      const at = nowIso();
      const row = await patchOne('mvp_date', { id: `eq.${dateId}` }, {
        status: occurred ? 'completed' : 'no_show',
        completed_at: at,
        completion_note: optionalString(note, 'note', { max: 2000 })
      });
      if (constants.MATCH_ACTIVE_STATUSES.includes(match.status)) {
        await patchOne('mvp_match', { id: `eq.${match.id}` }, {
          status: constants.MATCH_STATUSES.COMPLETED, closed_at: at
        });
      }
      await audit.write({
        actorId: userId, action: 'date.complete', targetType: 'date', targetId: dateId, meta: { occurred }
      });
      return withProposals(row);
    },

    async cancelDate({ dateId, reason } = {}) {
      const date = await requireDateRow(dateId);
      if (['completed', 'no_show', 'cancelled', 'expired'].includes(date.status)) {
        throw repoError('CONFLICT', '约会已终态', { status: date.status });
      }
      const row = await patchOne('mvp_date', { id: `eq.${dateId}` }, {
        status: 'cancelled',
        cancelled_at: nowIso(),
        cancel_reason: optionalString(reason, 'reason', { max: 500 })
      });
      return withProposals(row);
    },

    async getDate(dateId) {
      requireUuid(dateId, 'dateId');
      const row = await selectOne('mvp_date', { id: `eq.${dateId}`, select: '*' });
      return row ? withProposals(row) : null;
    },

    async listDates({ userId, scope = 'all', limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(scope, ['all', 'upcoming', 'past'], 'scope');
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const matches = await rest('GET', '/mvp_match', {
        query: { or: `(user_a.eq.${userId},user_b.eq.${userId})`, select: 'id' }
      });
      const matchIds = (matches || []).map((row) => row.id);
      if (matchIds.length === 0) return { items: [], nextCursor: null };
      const rows = await rest('GET', '/mvp_date', {
        query: {
          match_id: `in.${inList(matchIds)}`,
          select: '*', order: 'created_at.desc', limit: size * 2 + 40, offset: scope === 'all' ? offset : 0
        }
      });
      let items = [];
      for (const row of rows || []) {
        items.push(await withProposals(row));
      }
      if (scope !== 'all') {
        const at = now().getTime();
        items = items.filter((date) => {
          const proposal = date.proposals.find((p) => p.id === date.selectedProposalId);
          const start = proposal ? new Date(proposal.startAt).getTime() : new Date(date.createdAt).getTime();
          return scope === 'upcoming' ? start >= at : start < at;
        });
      }
      return makePage(items, scope === 'all' ? offset : 0, size);
    },

    async addCheckin({ dateId, userId, status, note } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(status, constants.CHECKIN_STATUSES, 'status');
      const date = await requireDateRow(dateId);
      await requireMatchParticipant(date.match_id, userId);
      const row = await insertOne('mvp_date_checkin', {
        date_id: dateId,
        user_id: userId,
        status,
        note: optionalString(note, 'note', { max: 500 })
      });
      await audit.write({
        actorId: userId, action: 'date.checkin', targetType: 'date', targetId: dateId, meta: { status }
      });
      return map.checkin(row);
    }
  };

  // ---------------- feedback ----------------
  const feedback = {
    async create({ dateId, userId, met = true, safety, wouldMeetAgain, rating, note } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      if (typeof met !== 'boolean') throw repoError('VALIDATION_ERROR', 'met 必须是布尔值', { field: 'met' });
      const date = await requireDateRow(dateId);
      await requireMatchParticipant(date.match_id, userId);
      if (safety !== undefined && safety !== null) requireOneOf(safety, constants.FEEDBACK_SAFETY, 'safety');
      if (wouldMeetAgain !== undefined && wouldMeetAgain !== null) {
        requireOneOf(wouldMeetAgain, constants.WOULD_MEET_AGAIN, 'wouldMeetAgain');
      }
      const row = await insertOne('mvp_feedback', {
        date_id: dateId,
        user_id: userId,
        met,
        safety: safety || null,
        would_meet_again: wouldMeetAgain || null,
        rating: rating === undefined || rating === null ? null : requireInt(rating, 'rating', { min: 1, max: 5 }),
        note: optionalString(note, 'note', { max: 2000 })
      });
      await audit.write({
        actorId: userId, action: 'feedback.create', targetType: 'date', targetId: dateId
      });
      return map.feedback(row);
    },

    async getByDateAndUser({ dateId, userId } = {}) {
      requireUuid(dateId, 'dateId');
      requireUuid(userId, 'userId');
      return map.feedback(await selectOne('mvp_feedback', {
        date_id: `eq.${dateId}`, user_id: `eq.${userId}`, select: '*'
      }));
    },

    async listByUser({ userId, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_feedback', {
        query: { user_id: `eq.${userId}`, select: '*', order: 'created_at.desc', limit: size, offset }
      });
      return pageFromRows((rows || []).map(map.feedback), offset, size);
    }
  };

  // ---------------- safety ----------------
  const safety = {
    async createReport({ reporterId, targetUserId, matchId, dateId, reason, detail, evidence } = {}) {
      requireUuid(reporterId, 'reporterId');
      requireUuid(targetUserId, 'targetUserId');
      if (reporterId === targetUserId) throw repoError('VALIDATION_ERROR', '不能举报自己', { field: 'targetUserId' });
      requireOneOf(reason, constants.REPORT_REASONS, 'reason');
      const open = await safety.getOpenReport({ reporterId, targetUserId });
      if (open) return open;
      const row = await insertOne('mvp_report', {
        reporter_id: reporterId,
        target_user_id: targetUserId,
        match_id: optionalUuid(matchId, 'matchId'),
        date_id: optionalUuid(dateId, 'dateId'),
        reason,
        detail: optionalString(detail, 'detail', { max: constants.LIMITS.REPORT_DETAIL_MAX_CHARS }),
        evidence: Array.isArray(evidence) ? evidence : [],
        status: 'open'
      });
      await audit.write({
        actorId: reporterId, action: 'report.create', targetType: 'report', targetId: row.id, meta: { reason }
      });
      return map.report(row);
    },

    async getOpenReport({ reporterId, targetUserId } = {}) {
      requireUuid(reporterId, 'reporterId');
      requireUuid(targetUserId, 'targetUserId');
      return map.report(await selectOne('mvp_report', {
        reporter_id: `eq.${reporterId}`, target_user_id: `eq.${targetUserId}`,
        status: 'eq.open', select: '*'
      }));
    },

    async listReports({ status, limit, cursor } = {}) {
      if (status !== undefined && status !== null && status !== '') {
        requireOneOf(status, constants.REPORT_STATUSES, 'status');
      }
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_report', {
        query: {
          ...(status ? { status: `eq.${status}` } : {}),
          select: '*', order: 'created_at.desc', limit: size, offset
        }
      });
      return pageFromRows((rows || []).map(map.report), offset, size);
    },

    async resolveReport({ reportId, action, reason, actorId } = {}) {
      requireUuid(reportId, 'reportId');
      requireUuid(actorId, 'actorId');
      requireOneOf(action, constants.REPORT_ACTIONS, 'action');
      const current = await selectOne('mvp_report', { id: `eq.${reportId}`, select: '*' });
      if (!current) throw repoError('NOT_FOUND', '举报不存在', { reportId });
      if (['actioned', 'dismissed'].includes(current.status)) {
        throw repoError('CONFLICT', '举报已处理', { status: current.status });
      }
      const row = await patchOne('mvp_report', { id: `eq.${reportId}` }, {
        status: action === 'dismiss' ? 'dismissed' : 'actioned',
        resolution: optionalString(reason, 'reason', { max: 2000 }),
        resolution_action: action,
        handled_by: actorId
      });
      if (action === 'suspend') {
        await rest('PATCH', '/mvp_app_user', {
          query: { user_id: `eq.${current.target_user_id}` },
          body: { status: 'suspended' }, prefer: 'return=minimal'
        }).catch((err) => logger.warn('repository.suspend_failed', { code: err.code || 'unknown' }));
      }
      await audit.write({
        actorId, action: 'report.resolve', targetType: 'report', targetId: reportId, meta: { action }
      });
      return map.report(row);
    },

    async createBlock({ blockerId, blockedId, matchId, reason } = {}) {
      requireUuid(blockerId, 'blockerId');
      requireUuid(blockedId, 'blockedId');
      if (blockerId === blockedId) throw repoError('VALIDATION_ERROR', '不能拉黑自己', { field: 'blockedId' });
      const existing = await safety.getBlock({ blockerId, blockedId });
      if (existing && !existing.revokedAt) return existing;
      const row = await rest('POST', '/mvp_block', {
        query: { on_conflict: 'blocker_id,blocked_id' },
        body: {
          blocker_id: blockerId,
          blocked_id: blockedId,
          match_id: optionalUuid(matchId, 'matchId'),
          reason: optionalString(reason, 'reason', { max: 500 }),
          revoked_at: null,
          created_at: nowIso()
        },
        prefer: 'resolution=merge-duplicates,return=representation'
      });
      const match = await matching.findExistingPair({ userId: blockerId, candidateId: blockedId });
      if (match && constants.MATCH_ACTIVE_STATUSES.includes(match.status)) {
        await patchOne('mvp_match', { id: `eq.${match.id}` }, {
          status: constants.MATCH_STATUSES.CANCELLED, close_reason: 'blocked', closed_at: nowIso()
        });
      }
      await audit.write({
        actorId: blockerId, action: 'block.create', targetType: 'user', targetId: blockedId
      });
      return map.block(Array.isArray(row) ? row[0] : row);
    },

    async getBlock({ blockerId, blockedId } = {}) {
      requireUuid(blockerId, 'blockerId');
      requireUuid(blockedId, 'blockedId');
      return map.block(await selectOne('mvp_block', {
        blocker_id: `eq.${blockerId}`, blocked_id: `eq.${blockedId}`, select: '*'
      }));
    },

    async isBlocked({ userIdA, userIdB } = {}) {
      requireUuid(userIdA, 'userIdA');
      requireUuid(userIdB, 'userIdB');
      const forward = await safety.getBlock({ blockerId: userIdA, blockedId: userIdB });
      if (forward && !forward.revokedAt) return true;
      const backward = await safety.getBlock({ blockerId: userIdB, blockedId: userIdA });
      return Boolean(backward && !backward.revokedAt);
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
      await rest('PATCH', '/mvp_ban', {
        query: { user_id: `eq.${userId}`, status: 'eq.active' },
        body: { status: 'lifted', lifted_at: at }, prefer: 'return=minimal'
      });
      const row = await insertOne('mvp_ban', {
        user_id: userId,
        scope,
        reason,
        status: 'active',
        starts_at: iso(start),
        ends_at: end ? iso(end) : null,
        created_by: optionalUuid(actorId, 'actorId')
      });
      if (scope === 'login' || scope === 'all') {
        await rest('PATCH', '/mvp_app_user', {
          query: { user_id: `eq.${userId}` }, body: { status: 'suspended' }, prefer: 'return=minimal'
        }).catch((err) => logger.warn('repository.ban_status_failed', { code: err.code || 'unknown' }));
      }
      await audit.write({
        actorId: optionalUuid(actorId, 'actorId'), action: 'ban.create', targetType: 'user', targetId: userId, meta: { scope, reason }
      });
      return map.ban(row);
    },

    async getActiveBan(userId) {
      requireUuid(userId, 'userId');
      const row = await selectOne('mvp_ban', {
        user_id: `eq.${userId}`, status: 'eq.active', select: '*'
      });
      if (!row) return null;
      if (row.ends_at && new Date(row.ends_at).getTime() <= now().getTime()) {
        await rest('PATCH', '/mvp_ban', {
          query: { id: `eq.${row.id}` }, body: { status: 'expired' }, prefer: 'return=minimal'
        }).catch(() => {});
        return null;
      }
      return map.ban(row);
    },

    async listPendingReports({ limit, cursor } = {}) {
      return safety.listReports({ status: 'open', limit, cursor });
    }
  };

  // ---------------- reviews（复核队列，P0 占位） ----------------
  /** 迁移见 supabase/p4_mvp/005_review_item.sql（需人工 apply，本仓库不自动执行）。 */
  const reviews = {
    async createItem({ source, sourceId, subjectUserId, matchId, severity, summary, payload, dedupeKey } = {}) {
      requireOneOf(source, constants.REVIEW_ITEM_SOURCES, 'source');
      requireUuid(subjectUserId, 'subjectUserId');
      const severityValue = severity === undefined || severity === null ? 'medium' : severity;
      requireOneOf(severityValue, constants.REVIEW_ITEM_SEVERITIES, 'severity');
      requireString(summary, 'summary', { min: 1, max: 500 });
      requireString(dedupeKey, 'dedupeKey', { min: 1, max: 200 });

      const existing = await selectOne('mvp_review_item', {
        dedupe_key: `eq.${dedupeKey}`, select: '*'
      });
      if (existing) return map.reviewItem(existing);

      try {
        const row = await insertOne('mvp_review_item', {
          source,
          source_id: optionalString(sourceId, 'sourceId', { max: 200 }),
          subject_user_id: subjectUserId,
          match_id: optionalUuid(matchId, 'matchId'),
          severity: severityValue,
          summary,
          payload: isPlainObject(payload) ? sanitizePayload(payload) : {},
          status: 'pending',
          dedupe_key: dedupeKey
        });
        return map.reviewItem(row);
      } catch (err) {
        // 并发下唯一键冲突：回读已有行，保持幂等语义。
        if (err && err.code === 'CONFLICT') {
          const raced = await selectOne('mvp_review_item', {
            dedupe_key: `eq.${dedupeKey}`, select: '*'
          });
          if (raced) return map.reviewItem(raced);
        }
        throw err;
      }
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
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_review_item', {
        query: {
          status: `eq.${status}`,
          ...(source ? { source: `eq.${source}` } : {}),
          ...(subjectUserId ? { subject_user_id: `eq.${subjectUserId}` } : {}),
          select: '*', order: 'created_at.asc', limit: size, offset
        }
      });
      return pageFromRows((rows || []).map(map.reviewItem), offset, size);
    },

    async getItem(id) {
      requireUuid(id, 'id');
      return map.reviewItem(await selectOne('mvp_review_item', { id: `eq.${id}`, select: '*' }));
    },

    async resolveItem({ id, decision, reason, actorId } = {}) {
      requireUuid(id, 'id');
      requireUuid(actorId, 'actorId');
      requireOneOf(decision, constants.REVIEW_ITEM_DECISIONS, 'decision');
      const current = await selectOne('mvp_review_item', { id: `eq.${id}`, select: '*' });
      if (!current) throw repoError('NOT_FOUND', '复核项不存在', { id });
      if (current.status !== 'pending') {
        throw repoError('STATE_INVALID', '复核项已处置', { status: current.status });
      }
      // 条件更新：并发处置时只有一个能命中 pending，避免后写覆盖先写。
      const row = await patchOne('mvp_review_item', { id: `eq.${id}`, status: 'eq.pending' }, {
        status: constants.REVIEW_ITEM_DECISION_STATUS[decision],
        decision,
        decision_reason: optionalString(reason, 'reason', { max: 500 }),
        decided_by: actorId,
        decided_at: nowIso()
      });
      if (!row) throw repoError('STATE_INVALID', '复核项已处置');
      return map.reviewItem(row);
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
      const row = await insertOne('mvp_notification', {
        user_id: userId,
        type,
        title,
        body: text,
        payload: isPlainObject(payload) ? sanitizePayload(payload) : {}
      });
      return map.notification(row);
    },

    async list({ userId, unread, limit, cursor } = {}) {
      requireUuid(userId, 'userId');
      const offset = decodeCursor(cursor);
      const size = clampLimit(limit);
      const rows = await rest('GET', '/mvp_notification', {
        query: {
          user_id: `eq.${userId}`,
          ...(unread === true ? { read_at: 'is.null' } : {}),
          select: '*', order: 'created_at.desc', limit: size, offset
        }
      });
      return pageFromRows((rows || []).map(map.notification), offset, size);
    },

    async markRead({ userId, ids, markAll } = {}) {
      requireUuid(userId, 'userId');
      const targets = Array.isArray(ids) ? ids.map((id) => requireUuid(id, 'ids')) : [];
      if (markAll !== true && targets.length === 0) return { count: 0 };
      const rows = await rest('PATCH', '/mvp_notification', {
        query: {
          user_id: `eq.${userId}`,
          read_at: 'is.null',
          ...(markAll === true ? {} : { id: `in.${inList(targets)}` })
        },
        body: { read_at: nowIso() },
        prefer: 'return=representation'
      });
      return { count: Array.isArray(rows) ? rows.length : 0 };
    },

    async countUnread(userId) {
      requireUuid(userId, 'userId');
      const rows = await rest('GET', '/mvp_notification', {
        query: { user_id: `eq.${userId}`, read_at: 'is.null', select: 'id' }
      });
      return Array.isArray(rows) ? rows.length : 0;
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
      await rest('PATCH', '/mvp_consent', {
        query: { user_id: `eq.${userId}`, type: `eq.${type}`, granted: 'eq.true', revoked_at: 'is.null' },
        body: { revoked_at: at }, prefer: 'return=minimal'
      });
      const row = await insertOne('mvp_consent', {
        user_id: userId,
        type,
        version,
        granted,
        granted_at: granted ? at : null,
        revoked_at: granted ? null : at
      });
      return map.consent(row);
    },

    async list(userId) {
      requireUuid(userId, 'userId');
      const rows = await rest('GET', '/mvp_consent', {
        query: { user_id: `eq.${userId}`, select: '*', order: 'created_at.desc' }
      });
      return (rows || []).map(map.consent);
    },

    async has({ userId, type, version } = {}) {
      requireUuid(userId, 'userId');
      requireOneOf(type, constants.CONSENT_TYPES, 'type');
      const row = await selectOne('mvp_consent', {
        user_id: `eq.${userId}`,
        type: `eq.${type}`,
        granted: 'eq.true',
        revoked_at: 'is.null',
        ...(version === undefined || version === null ? {} : { version: `eq.${version}` }),
        select: 'id'
      });
      return Boolean(row);
    }
  };

  // ---------------- agent（我的分身） ----------------
  const AGENT_MEMORY_SOURCES = ['user', 'dialogue', 'onboarding'];
  const AGENT_KNOWLEDGE_KINDS = ['text', 'image', 'document'];
  const AGENT_KNOWLEDGE_STATUSES = ['parsed', 'received', 'pending_parse'];

  function mapAgentMemory(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      text: row.text,
      source: row.source,
      archivedAt: row.archived_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function mapAgentKnowledge(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      kind: row.kind,
      status: row.status,
      excerpt: row.excerpt || null,
      sizeBytes: row.size_bytes === undefined ? null : row.size_bytes,
      createdAt: row.created_at
    };
  }

  function mapAgentThread(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      matchId: row.match_id || null,
      origin: row.origin,
      title: row.title,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function mapAgentThreadMessage(row) {
    if (!row) return null;
    return {
      id: String(row.id),
      threadId: row.thread_id,
      role: row.role,
      content: row.content,
      meta: row.meta || null,
      createdAt: row.created_at
    };
  }

  const agent = {
    async listMemories({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const rows = await rest('GET', '/mvp_agent_memory', {
        query: {
          user_id: `eq.${userId}`,
          archived_at: 'is.null',
          select: '*', order: 'created_at.desc', limit: size
        }
      });
      return { items: (rows || []).map(mapAgentMemory), nextCursor: null };
    },

    async createMemory({ userId, text, source = 'user' } = {}) {
      requireUuid(userId, 'userId');
      requireString(text, 'text', { min: 1, max: 500 });
      requireOneOf(source, AGENT_MEMORY_SOURCES, 'source');
      const at = nowIso();
      const row = await insertOne('mvp_agent_memory', {
        user_id: userId,
        text: String(text).trim(),
        source,
        created_at: at,
        updated_at: at
      });
      return mapAgentMemory(row);
    },

    async updateMemory({ userId, id, text } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      requireString(text, 'text', { min: 1, max: 500 });
      const row = await patchOne('mvp_agent_memory', {
        id: `eq.${id}`, user_id: `eq.${userId}`, select: '*'
      }, { text: String(text).trim(), updated_at: nowIso() });
      if (!row) throw repoError('NOT_FOUND', '记忆不存在', { id });
      return mapAgentMemory(row);
    },

    async deleteMemory({ userId, id } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      const rows = await rest('DELETE', '/mvp_agent_memory', {
        query: { id: `eq.${id}`, user_id: `eq.${userId}`, select: 'id' },
        prefer: 'return=representation'
      });
      const removed = Array.isArray(rows) ? rows.length : 0;
      if (!removed) throw repoError('NOT_FOUND', '记忆不存在', { id });
      return { removed };
    },

    async archiveOldMemories({ userId, keep = 30 } = {}) {
      requireUuid(userId, 'userId');
      const rows = await rest('GET', '/mvp_agent_memory', {
        query: {
          user_id: `eq.${userId}`, archived_at: 'is.null',
          select: 'id', order: 'created_at.desc'
        }
      });
      const overflow = (rows || []).slice(Math.max(1, Number(keep) || 30)).map((row) => row.id);
      if (!overflow.length) return { archived: 0 };
      const at = nowIso();
      await rest('PATCH', '/mvp_agent_memory', {
        query: { user_id: `eq.${userId}`, id: `in.${inList(overflow)}` },
        body: { archived_at: at, archived_summary: `${overflow.length} 条较早记忆已压缩归档`, updated_at: at }
      });
      return { archived: overflow.length };
    },

    async getInstruction({ userId } = {}) {
      requireUuid(userId, 'userId');
      const row = await selectOne('mvp_agent_instruction', { user_id: `eq.${userId}`, select: '*' });
      return row ? { userId: row.user_id, text: row.text || '', updatedAt: row.updated_at } : null;
    },

    async setInstruction({ userId, text } = {}) {
      requireUuid(userId, 'userId');
      if (typeof text !== 'string') throw repoError('VALIDATION_ERROR', 'text 必须是字符串', { field: 'text' });
      const value = text.trim();
      if (value.length > 2000) throw repoError('VALIDATION_ERROR', '指令过长（≤2000 字）', { field: 'text' });
      const at = nowIso();
      const row = await rest('POST', '/mvp_agent_instruction', {
        query: { on_conflict: 'user_id' },
        body: { user_id: userId, text: value, updated_at: at },
        prefer: 'resolution=merge-duplicates,return=representation'
      });
      const saved = Array.isArray(row) ? row[0] : row;
      return { userId, text: (saved && saved.text) || value, updatedAt: (saved && saved.updated_at) || at };
    },

    async listKnowledge({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 50));
      const rows = await rest('GET', '/mvp_agent_knowledge', {
        query: { user_id: `eq.${userId}`, select: '*', order: 'created_at.desc', limit: size }
      });
      return { items: (rows || []).map(mapAgentKnowledge), nextCursor: null };
    },

    async createKnowledge({ userId, name, kind, status, excerpt = null, sizeBytes = null } = {}) {
      requireUuid(userId, 'userId');
      requireString(name, 'name', { min: 1, max: 120 });
      requireOneOf(kind, AGENT_KNOWLEDGE_KINDS, 'kind');
      requireOneOf(status, AGENT_KNOWLEDGE_STATUSES, 'status');
      const row = await insertOne('mvp_agent_knowledge', {
        user_id: userId,
        name: String(name).trim(),
        kind,
        status,
        excerpt: excerpt === null || excerpt === undefined ? null : String(excerpt).slice(0, 1200),
        size_bytes: sizeBytes === null || sizeBytes === undefined ? null : Number(sizeBytes),
        created_at: nowIso()
      });
      return mapAgentKnowledge(row);
    },

    async deleteKnowledge({ userId, id } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(id, 'id');
      const rows = await rest('DELETE', '/mvp_agent_knowledge', {
        query: { id: `eq.${id}`, user_id: `eq.${userId}`, select: 'id' },
        prefer: 'return=representation'
      });
      const removed = Array.isArray(rows) ? rows.length : 0;
      if (!removed) throw repoError('NOT_FOUND', '知识库条目不存在', { id });
      return { removed };
    },

    // ---- 用户 ↔ 本人分身的对话线程（配对缺资料回问） ----

    async listThreads({ userId, limit } = {}) {
      requireUuid(userId, 'userId');
      const size = Math.max(1, Math.min(100, Number(limit) || 30));
      const rows = await rest('GET', '/mvp_agent_thread', {
        query: { user_id: `eq.${userId}`, select: '*', order: 'updated_at.desc', limit: size }
      });
      const items = (rows || []).map(mapAgentThread);
      if (!items.length) return { items, nextCursor: null };
      // 每条线程带一句最后消息预览（一次批量查询，避免 N+1）。
      const latest = await rest('GET', '/mvp_agent_thread_message', {
        query: {
          thread_id: `in.${inList(items.map((item) => item.id))}`,
          select: 'thread_id,role,content,created_at',
          order: 'id.desc',
          limit: Math.min(500, items.length * 20)
        }
      });
      const lastByThread = new Map();
      const ownerReplied = new Set();
      for (const row of latest || []) {
        if (!lastByThread.has(row.thread_id)) lastByThread.set(row.thread_id, row);
        if (row.role === 'owner') ownerReplied.add(row.thread_id);
      }
      return {
        items: items.map((item) => {
          const row = lastByThread.get(item.id);
          return {
            ...item,
            hasOwnerReply: ownerReplied.has(item.id),
            lastMessage: row
              ? { role: row.role, content: row.content, createdAt: row.created_at }
              : null
          };
        }),
        nextCursor: null
      };
    },

    async getThread({ userId, threadId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      const row = await selectOne('mvp_agent_thread', {
        id: `eq.${threadId}`, user_id: `eq.${userId}`, select: '*'
      });
      if (!row) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      const messages = await rest('GET', '/mvp_agent_thread_message', {
        query: { thread_id: `eq.${threadId}`, select: '*', order: 'id.asc', limit: 200 }
      });
      return { thread: mapAgentThread(row), messages: (messages || []).map(mapAgentThreadMessage) };
    },

    async findThreadByMatch({ userId, matchId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(matchId, 'matchId');
      const row = await selectOne('mvp_agent_thread', {
        user_id: `eq.${userId}`, match_id: `eq.${matchId}`, origin: 'eq.match', select: '*'
      });
      const mapped = mapAgentThread(row);
      if (!mapped) return null;
      // 续跑判定需要 hasOwnerReply：本人回过「这点不回答」也算已回应
      const replied = await rest('GET', '/mvp_agent_thread_message', {
        query: { thread_id: `eq.${mapped.id}`, role: 'eq.owner', select: 'id', limit: 1 }
      });
      return { ...mapped, hasOwnerReply: Array.isArray(replied) && replied.length > 0 };
    },

    async createThread({ userId, matchId = null, origin = 'match', title } = {}) {
      requireUuid(userId, 'userId');
      if (matchId !== null && matchId !== undefined) requireUuid(matchId, 'matchId');
      requireOneOf(origin, ['match', 'manual'], 'origin');
      requireString(title, 'title', { min: 1, max: 120 });
      const at = nowIso();
      const row = await insertOne('mvp_agent_thread', {
        user_id: userId,
        match_id: matchId === undefined ? null : matchId,
        origin,
        title: String(title).trim(),
        status: 'open',
        created_at: at,
        updated_at: at
      });
      return mapAgentThread(row);
    },

    async appendThreadMessage({ userId, threadId, role = 'agent', content, meta = null } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      requireOneOf(role, ['owner', 'agent'], 'role');
      requireString(content, 'content', { min: 1, max: 2000 });
      const thread = await selectOne('mvp_agent_thread', {
        id: `eq.${threadId}`, user_id: `eq.${userId}`, select: 'id,status'
      });
      if (!thread) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      if (thread.status !== 'open') throw repoError('CONFLICT', '对话已结束', { threadId });
      const at = nowIso();
      const row = await insertOne('mvp_agent_thread_message', {
        thread_id: threadId,
        role,
        content: String(content).trim(),
        meta: meta || null,
        created_at: at
      });
      await rest('PATCH', '/mvp_agent_thread', {
        query: { id: `eq.${threadId}` },
        body: { updated_at: at }
      });
      return mapAgentThreadMessage(row);
    },

    async closeThread({ userId, threadId } = {}) {
      requireUuid(userId, 'userId');
      requireUuid(threadId, 'threadId');
      const row = await patchOne('mvp_agent_thread', {
        id: `eq.${threadId}`, user_id: `eq.${userId}`, select: '*'
      }, { status: 'closed', updated_at: nowIso() });
      if (!row) throw repoError('NOT_FOUND', '对话不存在', { threadId });
      return mapAgentThread(row);
    },

    /* 只删配对提问线程（origin=match）；消息随外键级联删除。 */
    async deleteThreads({ userId, ids } = {}) {
      requireUuid(userId, 'userId');
      if (!Array.isArray(ids) || ids.length === 0) {
        throw repoError('VALIDATION_ERROR', 'ids 不能为空', { field: 'ids' });
      }
      if (ids.length > 100) throw repoError('VALIDATION_ERROR', 'ids 过多', { field: 'ids' });
      ids.forEach((id) => requireUuid(id, 'id'));
      const rows = await rest('DELETE', '/mvp_agent_thread', {
        query: {
          user_id: `eq.${userId}`,
          id: `in.${inList(ids)}`,
          origin: 'eq.match',
          select: 'id'
        },
        prefer: 'return=representation'
      });
      return { removed: Array.isArray(rows) ? rows.length : 0 };
    }
  };

  // ---------------- config ----------------
  const config = {
    async get(key) {
      requireString(key, 'key', { min: 1, max: 120 });
      const row = await selectOne('app_config', { key: `eq.${key}`, select: 'value' });
      return row ? row.value : null;
    },

    async getMany(keys) {
      if (!Array.isArray(keys)) throw repoError('VALIDATION_ERROR', 'keys 必须是数组', { field: 'keys' });
      const out = {};
      if (keys.length === 0) return out;
      const rows = await rest('GET', '/app_config', {
        query: { key: `in.${inList(keys)}`, select: 'key,value' }
      });
      const found = new Map((rows || []).map((row) => [row.key, row.value]));
      for (const key of keys) out[key] = found.has(key) ? found.get(key) : null;
      return out;
    },

    async set({ key, value, description, confirmedAt } = {}) {
      requireString(key, 'key', { min: 1, max: 120 });
      if (value === undefined) throw repoError('VALIDATION_ERROR', '缺少 value', { field: 'value' });
      const row = await rest('POST', '/app_config', {
        query: { on_conflict: 'key' },
        body: {
          key,
          value,
          description: description === undefined ? null : description,
          confirmed_at: confirmedAt === undefined || confirmedAt === null ? nowIso() : iso(confirmedAt)
        },
        prefer: 'resolution=merge-duplicates,return=representation'
      });
      await audit.write({ action: 'config.set', targetType: 'config', targetId: key });
      return map.config(Array.isArray(row) ? row[0] : row);
    },

    async getPublic() {
      const values = await config.getMany(shared.PUBLIC_CONFIG_KEYS);
      const out = { demoMode: Boolean(values['demo.mode'] && values['demo.mode'].enabled) };
      for (const key of shared.PUBLIC_CONFIG_KEYS) {
        const camel = key.replace(/[._]([a-z])/g, (_all, ch) => ch.toUpperCase());
        out[camel] = values[key];
      }
      return out;
    }
  };

  // ---------------- llm 配置（主运行时路由） ----------------
  // 读 llm_model_config / llm_provider_registry 的启用行，供主运行时 refreshConfig 时
  // deriveOverrides + 动态 provider registry。只读；service_role 绕过 RLS。
  const llmConfig = {
    async getActive() {
      const modelConfig = await rest('GET', '/llm_model_config', {
        query: { is_active: 'eq.true', select: 'purpose,provider,model,params,is_active,budget_cny' }
      });
      const providerRegistry = await rest('GET', '/llm_provider_registry', {
        query: { is_active: 'eq.true', select: 'name,base_url,proxy,is_active' }
      });
      return {
        modelConfig: Array.isArray(modelConfig) ? modelConfig : [],
        providerRegistry: Array.isArray(providerRegistry) ? providerRegistry : []
      };
    }
  };

  // ---------------- audit ----------------
  const audit = {
    async write({ actorId, action, targetType, targetId, meta } = {}) {
      requireString(action, 'action', { min: 1, max: 80 });
      const row = await insertOne('mvp_audit_log', {
        actor_id: optionalUuid(actorId, 'actorId'),
        action,
        target_type: optionalString(targetType, 'targetType', { max: 60 }),
        target_id: targetId === undefined || targetId === null ? null : String(targetId),
        meta: isPlainObject(meta) ? sanitizePayload(meta) : {}
      });
      return {
        id: String(row.id),
        actorId: row.actor_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        meta: row.meta,
        createdAt: row.created_at
      };
    }
  };

  // ---------------- idempotency ----------------
  const idempotency = {
    async get({ scope, key, userId } = {}) {
      requireString(scope, 'scope', { min: 1, max: 64 });
      requireString(key, 'key', { min: 1, max: 128 });
      requireUuid(userId, 'userId');
      const row = await selectOne('mvp_idempotency', {
        scope: `eq.${scope}`, key: `eq.${key}`, user_id: `eq.${userId}`, select: '*'
      });
      if (!row) return null;
      if (new Date(row.expires_at).getTime() <= now().getTime()) {
        await rest('DELETE', '/mvp_idempotency', {
          query: { scope: `eq.${scope}`, key: `eq.${key}`, user_id: `eq.${userId}` },
          prefer: 'return=minimal'
        }).catch(() => {});
        return null;
      }
      return map.idempotency(row);
    },

    async put({ scope, key, userId, method, path, requestHash, response, status, expiresAt } = {}) {
      requireString(scope, 'scope', { min: 1, max: 64 });
      requireString(key, 'key', { min: 1, max: 128 });
      requireUuid(userId, 'userId');
      requireString(requestHash, 'requestHash', { min: 1, max: 128 });
      const expiry = optionalDate(expiresAt, 'expiresAt')
        || new Date(now().getTime() + constants.LIMITS.IDEMPOTENCY_TTL_HOURS * 3600 * 1000);
      const existing = await idempotency.get({ scope, key, userId });
      if (existing && existing.requestHash !== requestHash) {
        throw repoError('IDEMPOTENCY_CONFLICT', '幂等键被用于不同请求', { scope, key });
      }
      const row = await rest('POST', '/mvp_idempotency', {
        query: { on_conflict: 'scope,key,user_id' },
        body: {
          scope,
          key,
          user_id: userId,
          method: method === undefined ? null : method,
          path: path === undefined ? null : path,
          request_hash: requestHash,
          response_json: response === undefined ? null : response,
          status: status === undefined ? null : status,
          expires_at: iso(expiry)
        },
        prefer: 'resolution=merge-duplicates,return=representation'
      });
      return map.idempotency(Array.isArray(row) ? row[0] : row);
    },

    async purgeExpired(at) {
      const moment = at === undefined ? now() : optionalDate(at, 'now') || now();
      const rows = await rest('DELETE', '/mvp_idempotency', {
        query: { expires_at: `lte.${iso(moment)}` },
        prefer: 'return=representation'
      });
      return Array.isArray(rows) ? rows.length : 0;
    }
  };

  return {
    users, profiles, onboarding, matching, dialogue, dates, feedback, safety, reviews,
    notifications, consents, agent, config, llmConfig, audit, idempotency
  };
}

module.exports = { createSupabaseRepositories };
