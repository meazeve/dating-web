'use strict';

/**
 * onboarding engine（Lane B）——契约 §11.2
 * ------------------------------------------------------------------
 * 工厂：createOnboardingEngine({ repos, llm, config, clock, logger, requestId })
 * 返回：startSession / getSession / postMessage / confirm
 *
 * 关键不变量：
 *   1. 状态只前进（S0→S1→S2→S3→S4）；终态不可复活；S4 可补资料，完成仍须 confirm。
 *   2. 15 轮硬上限由引擎强制（不依赖前端），到点强制 S4 并把缺口写进 openQuestions。
 *   3. clientMessageId 幂等：重复提交返回首次结果，不重复计轮、不重复写。
 *   4. 没提到就是 unknown；unknown 不算通过。
 *   5. 敏感字段（gender/birth_date/gender_preference）单独记录，不写日志、不进投影。
 *   6. confirm 不可跳过：只有 S4 可确认；默认严格门槛（9/12 + 硬门 0.8 + terms/privacy）。
 *
 * 局部策略见 policy.cjs（PENDING_CONTRACT 汇总）。
 */

const constants = require('../../core/constants.cjs');
const prompts = require('../../prompts/onboarding/manifest.cjs');
const { createHash } = require('node:crypto');
const { OnboardingError, wrapError } = require('./errors.cjs');
const { POLICY } = require('./policy.cjs');
const fieldsUtil = require('./fields.cjs');
const stateMachine = require('./state.cjs');
const { evaluateConfirmGate, describeGate } = require('./gate.cjs');
const projection = require('./projection.cjs');
const kb = require('./kb.cjs');
const {
  detectBoundary,
  detectSkip,
  extractRules,
  sanitizeLlmFields,
  mergeExtractions
} = require('./extract.cjs');

const S = constants.ONBOARDING_STATES;
const STATUS = constants.FIELD_STATUSES;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/* 分任务温度：对话采集偏"像人"，抽取类偏"稳定"。 */
const TURN_TEMPERATURE = 0.7;
const EXTRACT_TEMPERATURE = 0.2;

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * 幂等请求指纹：userId + 路由（method+path+scope）+ 规范化请求体（content+intent）。
 * 同一个 clientMessageId 下，内容相同 → 同一 hash（重放）；内容不同 → 不同 hash（409）。
 * clientMessageId 本身不进 hash —— 它已是 (scope,key,user_id) 主键的一部分，hash 只描述内容。
 */
function messageRequestHash({ userId, sessionId, content, intent }) {
  const canonical = JSON.stringify({
    scope: 'onboarding_message',
    method: 'POST',
    path: `/api/onboarding/sessions/${sessionId}/messages`,
    userId,
    body: { content, intent: intent || null }
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function iso(value, fallback) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) return value;
  return fallback || null;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min || i > max) return fallback;
  return i;
}

function clampFloat(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) return fallback;
  return n;
}

function normalizeSession(raw) {
  const row = raw || {};
  return {
    id: row.id || row.sessionId || row.session_id || null,
    userId: row.userId || row.user_id || null,
    state: row.state || S.S0_OPENING,
    turnCount: Number(row.turnCount ?? row.turn_count ?? 0) || 0,
    termsAcceptedAt: row.termsAcceptedAt || row.terms_accepted_at || null,
    termsVersion: row.termsVersion || row.terms_version || null,
    createdAt: row.createdAt || row.created_time || row.started_at || null
  };
}

function mapMessage(raw) {
  const row = raw || {};
  const out = {
    id: row.id === undefined || row.id === null ? null : String(row.id),
    role: row.role || 'agent',
    content: typeof row.content === 'string' ? row.content : '',
    createdAt: iso(row.createdAt || row.created_time)
  };
  const clientMessageId = row.clientMessageId || row.client_message_id;
  if (clientMessageId) out.clientMessageId = clientMessageId;
  if (row.intent) out.intent = row.intent;
  return out;
}

function normalizeMode(mode) {
  return mode === constants.ONBOARDING_MODES.DEEP ? constants.ONBOARDING_MODES.DEEP : constants.ONBOARDING_MODES.STANDARD;
}

function labelOf(key) {
  const def = constants.FIELD_BY_KEY[key];
  return def ? def.label : key;
}

function createOnboardingEngine(options = {}) {
  // 契约 §11.1 写 repos，本 lane 任务书写 repositories；两个别名都接受。
  const repos = options.repos || options.repositories;
  const { llm } = options;
  if (!repos || !repos.onboarding || typeof repos.onboarding !== 'object') {
    throw new Error('createOnboardingEngine 需要 repos.onboarding（或 repositories.onboarding）');
  }
  const onboarding = repos.onboarding;
  const clock = options.clock && typeof options.clock.now === 'function' ? options.clock : { now: () => new Date() };
  const rawLogger = options.logger || {};
  const logger = {
    info: typeof rawLogger.info === 'function' ? rawLogger.info.bind(rawLogger) : () => {},
    warn: typeof rawLogger.warn === 'function' ? rawLogger.warn.bind(rawLogger) : () => {},
    error: typeof rawLogger.error === 'function' ? rawLogger.error.bind(rawLogger) : () => {}
  };
  const requestId = options.requestId || null;

  const now = () => {
    const value = clock.now();
    return value instanceof Date ? value : new Date(value);
  };

  function logWarn(event, extra) {
    try {
      logger.warn(event, projection.redact(Object.assign({ requestId }, extra || {})));
    } catch (error) {
      /* 日志失败不得影响业务 */
    }
  }

  // ---------------- 配置（app_config > PRODUCT_DEFAULTS > 局部默认） ----------------
  function configGet(key) {
    try {
      if (options.config && typeof options.config.get === 'function') {
        const value = options.config.get(key);
        if (value !== undefined && value !== null) return value;
      }
    } catch (error) {
      logWarn('onboarding.config_read_failed', { key, error: error && error.message });
    }
    const fallback = constants.PRODUCT_DEFAULTS[key];
    return fallback ? fallback.value : undefined;
  }

  const maxTurnsCfg = configGet('onboarding.max_turns');
  const maxTurns = clampInt(maxTurnsCfg && maxTurnsCfg.max, constants.LIMITS.ONBOARDING_MAX_TURNS, 1, 50);

  const minAnsweredCfg = configGet('onboarding.admission_min_answered');
  const minAnswered = clampInt(minAnsweredCfg && minAnsweredCfg.min, constants.LIMITS.ONBOARDING_MIN_ANSWERED, 0, 12);

  const minConfidenceCfg = configGet('onboarding.admission_min_confidence');
  const minConfidence = clampFloat(minConfidenceCfg && minConfidenceCfg.min, constants.LIMITS.HARD_GATE_MIN_CONFIDENCE);

  const strictCfg = configGet('onboarding.strict_confirm_gate');
  const strictConfirm = typeof (strictCfg && strictCfg.enabled) === 'boolean'
    ? strictCfg.enabled
    : POLICY.STRICT_CONFIRM_GATE;

  // 仓储可能没有 updateSession（契约 §10.2 未列），用覆盖层兜底，保证「只前进」在本进程内成立
  const overrides = new Map();
  const modes = new Map();
  const localIdempotency = new Map();

  function overrideOf(sessionId) {
    return overrides.get(sessionId) || null;
  }

  function effectiveState(session) {
    const override = overrideOf(session.id);
    let state = session.state;
    let turnCount = session.turnCount;
    if (override) {
      if (stateMachine.rank(override.state) > stateMachine.rank(state)) state = override.state;
      if (Number.isFinite(override.turnCount) && override.turnCount > turnCount) turnCount = override.turnCount;
    }
    if (turnCount >= maxTurns && stateMachine.canAcceptMessage(state)) state = S.S4_CONFIRM;
    return { state, turnCount };
  }

  function gapTurnsOf(session, state, turnCount) {
    const override = overrideOf(session.id);
    if (state !== S.S3_GAPS) return 0;
    if (!override || !Number.isFinite(override.gapSinceTurn)) return 0;
    return Math.max(0, turnCount - override.gapSinceTurn);
  }

  async function persistProgress(session, patch) {
    const previous = overrideOf(session.id) || { state: session.state, turnCount: session.turnCount };
    const next = Object.assign({}, previous, patch);
    overrides.set(session.id, next);
    if (typeof onboarding.updateSession === 'function') {
      try {
        await onboarding.updateSession({
          sessionId: session.id,
          userId: session.userId,
          state: next.state,
          turnCount: next.turnCount,
          termsAcceptedAt: next.termsAcceptedAt,
          termsVersion: next.termsVersion
        });
      } catch (error) {
        logWarn('onboarding.update_session_failed', { code: error && error.code, error: error && error.message });
      }
    }
  }

  // ---------------- 读取 ----------------
  async function loadBundle(userId, sessionId) {
    let bundle;
    try {
      bundle = await onboarding.getSession({ userId, sessionId });
    } catch (error) {
      throw wrapError(error, 'UPSTREAM_DB');
    }
    if (!bundle) throw new OnboardingError('NOT_FOUND', '会话不存在');
    const session = normalizeSession(bundle.session || bundle);
    if (!session.id) throw new OnboardingError('NOT_FOUND', '会话不存在');
    if (session.userId && session.userId !== userId) {
      throw new OnboardingError('FORBIDDEN', '无权访问该会话');
    }
    const messages = Array.isArray(bundle.messages) ? bundle.messages.map(mapMessage) : [];
    return { session, messages };
  }

  async function listMessages(sessionId) {
    if (typeof onboarding.listMessages !== 'function') return [];
    try {
      const rows = await onboarding.listMessages({ sessionId, afterMessageId: 0, limit: 200 });
      if (Array.isArray(rows)) return rows.map(mapMessage);
      if (rows && Array.isArray(rows.items)) return rows.items.map(mapMessage);
      return [];
    } catch (error) {
      logWarn('onboarding.list_messages_failed', { code: error && error.code });
      return [];
    }
  }

  /* 注册引导写入 p1_profiles 的基础资料只有这里才有，草稿表不会自带。
     不回填的话收集对话会把"注册时已经填过的性别/城市"再问一遍。 */
  const PROFILE_SEED_MAP = Object.freeze({
    display_name: p => p.displayName,
    gender: p => p.gender,
    birth_date: p => p.birthDate,
    city: p => p.city,
    height_cm: p => p.heightCm,
    education_level: p => p.educationLevel,
    occupation: p => p.occupation,
    relationship_status: p => (Array.isArray(p.relationshipStatus) && p.relationshipStatus.length ? p.relationshipStatus : null),
    wants_kids: p => p.wantsKids,
    bio_text: p => p.bioText,
    expect_text: p => p.expectText,
    gender_preference: p => (Array.isArray(p.genderPreference) && p.genderPreference.length ? p.genderPreference : null)
  });

  async function readProfileSeed(userId) {
    const profiles = repos.profiles;
    if (!profiles || typeof profiles.getOwn !== 'function') return null;
    try {
      return await profiles.getOwn(userId);
    } catch (error) {
      /* 回填失败不能挡住收集流程：退化为只用草稿。 */
      logWarn('onboarding.profile_seed_failed', { code: error && error.code });
      return null;
    }
  }

  /** 只补草稿里没有答案的字段；对话里抓到的答案永远优先。 */
  function seedFieldsFromProfile(fields, profile) {
    if (!profile) return fields;
    for (const [key, pick] of Object.entries(PROFILE_SEED_MAP)) {
      const current = fields[key];
      if (current && current.status === STATUS.ANSWERED) continue;
      let raw = pick(profile);
      if (raw === undefined || raw === null || raw === '') continue;
      /* pg numeric 走 REST 会以字符串返回；milestone 字段按整数收。 */
      if (key === 'height_cm') {
        const n = Number(raw);
        if (!Number.isFinite(n)) continue;
        raw = n;
      }
      const checked = fieldsUtil.validateValue(key, raw);
      if (!checked.ok) continue;
      fields[key] = {
        status: STATUS.ANSWERED,
        type: (fields[key] && fields[key].type) || (fieldsUtil.def(key) || {}).type,
        sensitivity: (fields[key] && fields[key].sensitivity) || (fieldsUtil.def(key) || {}).sensitivity,
        value: checked.value,
        confidence: 1,
        source: constants.FIELD_SOURCES.P1_IMPORT
      };
    }
    return fields;
  }

  async function loadDraft(userId, sessionId) {
    let draft = null;
    if (typeof onboarding.getDraft === 'function') {
      try {
        draft = await onboarding.getDraft(userId);
      } catch (error) {
        throw wrapError(error, 'UPSTREAM_DB');
      }
    }
    if (draft && (draft.sessionId || draft.session_id) && (draft.sessionId || draft.session_id) !== sessionId) {
      draft = null;
    }
    const rawFields = (draft && (draft.fields || draft.fields_jsonb)) || null;
    const rawQuestions = (draft && (draft.openQuestions || draft.open_questions)) || [];
    const fields = fieldsUtil.normalizeFields(rawFields);
    return {
      versionNo: Number(draft && (draft.versionNo ?? draft.version_no)) || 0,
      fields: seedFieldsFromProfile(fields, await readProfileSeed(userId)),
      openQuestions: Array.isArray(rawQuestions) ? rawQuestions.filter(item => typeof item === 'string') : []
    };
  }

  async function saveDraft(userId, sessionId, versionNo, fields, openQuestions) {
    if (typeof onboarding.saveDraft !== 'function') return versionNo;
    const payload = fieldsUtil.buildConfirmPayload(fields);
    try {
      // 仓储层以「当前版本」做乐观锁、内部自增；返回值是落库后的新版本。
      const saved = await onboarding.saveDraft({ userId, sessionId, versionNo, fields: payload, openQuestions });
      const savedVersion = saved && (saved.versionNo !== undefined ? saved.versionNo : saved.version_no);
      return Number.isFinite(savedVersion) ? savedVersion : versionNo + 1;
    } catch (error) {
      throw wrapError(error, 'UPSTREAM_DB');
    }
  }

  function buildSessionView(session, effective, fields, mode) {
    const answered = fieldsUtil.answeredCount(fields);
    return {
      id: session.id,
      userId: session.userId,
      state: effective.state,
      turnCount: effective.turnCount,
      maxTurns,
      mode: mode || modes.get(session.id) || constants.ONBOARDING_MODES.STANDARD,
      canConfirm: effective.state === S.S4_CONFIRM,
      canAcceptMessage: stateMachine.canAcceptMessage(effective.state),
      progress: { answered, minAnswered, total: constants.FIELD_KEYS.length },
      createdAt: iso(session.createdAt, iso(now())),
      updatedAt: iso(now())
    };
  }

  // ---------------- 追问选择 ----------------
  function focusFields(fields, state, sessionId) {
    const order = prompts.orderFor(state);
    const skipped = sessionId ? skipNowOf(sessionId) : new Set();
    // 明确拒答（skipped）或被红娘临时跳过的字段不再追问，换下一条（00_system.md 硬规则 6）
    const isOpen = key => (!fields[key]
      || (fields[key].status !== STATUS.ANSWERED && fields[key].status !== STATUS.SKIPPED))
      && !skipped.has(key);
    const ordered = [...new Set([...fieldsUtil.pendingKeys(fields), ...order, ...constants.FIELD_KEYS])];
    return ordered.filter(isOpen);
  }

  /** 本会话被红娘临时跳过的字段（问过 ≥2 次仍无答案；用户不可见）。 */
  function skipNowOf(sessionId) {
    return new Set((overrideOf(sessionId) || {}).skipNow || []);
  }
  function askedCountsOf(sessionId) {
    return (overrideOf(sessionId) || {}).askedCounts || {};
  }
  function noteAsked(sessionId, fieldKey) {
    if (!sessionId || !fieldKey) return;
    const o = overrideOf(sessionId) || {};
    const counts = Object.assign({}, o.askedCounts || {});
    counts[fieldKey] = (counts[fieldKey] || 0) + 1;
    overrides.set(sessionId, { ...o, askedCounts: counts });
  }

  function chooseNextQuestion(fields, state, turnCount, openQuestions, sessionId) {
    const counts = askedCountsOf(sessionId);
    let focus = focusFields(fields, state, sessionId);
    let target = focus[0];
    if (!target) return null;

    /* 红娘监督（用户不可见）：两种情况跳过，避免「反复问同一句」的循环——
       ① 同一字段问过 ≥2 次仍没拿到答案；
       ② 部分答案（如只说了年月）已针对追问过一次，仍不补全。 */
    const used = new Set((overrideOf(sessionId) || {}).followUpUsed || []);
    while (target && ((counts[target] || 0) >= 2 || (fields[target] && fields[target].status === STATUS.PENDING && used.has(target)))) {
      const o = overrideOf(sessionId) || {};
      const nextSkip = new Set(o.skipNow || []);
      nextSkip.add(target);
      overrides.set(sessionId, { ...o, skipNow: [...nextSkip], moderatorCount: (o.moderatorCount || 0) + 1 });
      logWarn('onboarding.moderator_intervention', {
        field: target, asked: counts[target] || 0, turn: turnCount,
        action: fields[target] && fields[target].status === STATUS.PENDING ? 'skip_partial_stuck' : 'skip_field'
      });
      focus = focusFields(fields, state, sessionId);
      target = focus[0];
      if (!target) return null;
    }

    const asked = counts[target] || 0;
    let question = null;
    /* 部分答案（如只说了年份/月份）→ 优先针对性追问，且只追问这一点（每字段仅一次）。 */
    if (fields[target] && fields[target].status === STATUS.PENDING && !used.has(target)) {
      question = prompts.followUpFor(target);
      if (question) {
        const o = overrideOf(sessionId) || {};
        overrides.set(sessionId, { ...o, followUpUsed: [...new Set([...(o.followUpUsed || []), target])] });
      }
    }
    if (!question) question = prompts.questionFor(target, turnCount + asked);
    if (!question) {
      const gap = (openQuestions || [])[0];
      if (gap) return { fieldKey: target, question: gap, sensitive: fieldsUtil.HIGH_SENSITIVE.includes(target), topic: null };
      question = `再聊聊${labelOf(target)}？`;
    }
    let topic = null;
    if (state === S.S3_GAPS) {
      const probe = kb.pickProbe(state, turnCount);
      if (probe) topic = probe.id;
    }
    return {
      fieldKey: target,
      question,
      sensitive: fieldsUtil.HIGH_SENSITIVE.includes(target),
      topic
    };
  }

  function deriveOpenQuestions(fields, state, sessionId) {
    return focusFields(fields, state, sessionId)
      .map(key => prompts.questionFor(key))
      .filter(Boolean)
      .slice(0, POLICY.MAX_OPEN_QUESTIONS);
  }

  function templateReply({ fields, state, turnCount, nextQuestion, forced, boundary, missing, captured }) {
    if (boundary) {
      return prompts.render('boundary', {
        topic: boundary.topic,
        question: (nextQuestion && nextQuestion.question) || '我们继续聊资料吧。'
      });
    }
    if (state === S.S4_CONFIRM && !nextQuestion) {
      return prompts.render('converge', {
        answered: fieldsUtil.answeredCount(fields),
        total: constants.FIELD_KEYS.length,
        missing: (missing || []).map(labelOf).join('、') || '无',
        forced_note: forced ? '（已经到 15 轮上限，先整理成资料页，你可以在那里补。）' : ''
      });
    }
    const question = (nextQuestion && nextQuestion.question) || '先整理到这里，跳过的内容不会再追问，你可以核对资料后确认。';
    /* 有新增信息时先回显一条「XX 记下了」，让用户看到状态在推进；没有则用轮换的确认词。 */
    const firstCaptured = Array.isArray(captured) && captured.length ? captured[0] : null;
    const ack = firstCaptured
      ? `${labelOf(firstCaptured)}记下了。`
      : prompts.ackFor(turnCount);
    return prompts.render('probe', { ack, question });
  }

  /**
   * 敏感字段清单：只回「标记」，不回原值（原值只走 fields / 确认写入）。
   * 输出数组而不是对象，方便客户端逐项渲染「仅用于匹配，不展示」。
   */
  function sensitiveList(fields) {
    const snapshot = fieldsUtil.sensitiveSnapshot(fields);
    return snapshot.keys.map(field => ({ field, ...snapshot.entries[field] }));
  }

  function buildSummary(fields, openQuestions) {
    const lines = constants.FIELD_KEYS.map(key => {
      const entry = fields[key] || fieldsUtil.emptyState(key);
      const label = labelOf(key);
      if (entry.status !== STATUS.ANSWERED) {
        return `- ${label}：${entry.status === STATUS.SKIPPED ? '已跳过' : '待补充'}`;
      }
      if (fieldsUtil.HIGH_SENSITIVE.includes(key)) return `- ${label}：已填写（仅用于匹配，不展示）`;
      const value = Array.isArray(entry.value)
        ? prompts.labelValues(key, entry.value)
        : prompts.labelValue(key, entry.value);
      return `- ${label}：${value}`;
    });
    return prompts.render('confirmSummary', {
      summary_lines: lines.join('\n'),
      open_questions: (openQuestions || []).length > 0 ? openQuestions.join('；') : '暂无'
    });
  }

  // ---------------- LLM 调用（只用适配器，绝不直接 fetch） ----------------
  /* 人设默认值：取自用户「我想认识的人」中的性别偏好时再按此反选，缺省为男生人设。 */
  const DEFAULT_PERSONA = Object.freeze({
    gender: 'male',
    age: 28,
    hometown: '安徽',
    city: '上海',
    job: '做互联网',
    hobbies: '听音乐、逛街'
  });

  function personaVars(fields) {
    const pref = fields && fields.gender_preference;
    const want = pref && Array.isArray(pref.value) && pref.value.length ? pref.value[0] : null;
    const gender = want === 'female' ? 'male' : (want === 'male' ? 'female' : DEFAULT_PERSONA.gender);
    const p = Object.assign({}, DEFAULT_PERSONA, { gender });
    return {
      persona_intro: `${p.gender === 'female' ? '女生' : '男生'}，${p.age} 岁，老家${p.hometown}，在${p.city}${p.job}，平时喜欢${p.hobbies}。`,
      persona_gender: p.gender,
      persona_age: p.age,
      persona_city: p.city,
      persona_job: p.job,
      persona_hobbies: p.hobbies
    };
  }

  /** 已答字段的简表：只给字段名与值，让模型知道"别再问了"。 */
  function knownFieldLines(fields) {
    const lines = [];
    for (const key of constants.FIELD_KEYS) {
      const entry = fields[key];
      if (!entry || entry.status !== STATUS.ANSWERED) continue;
      const label = labelOf(key);
      /* 敏感字段不回原值，只标"已填"，避免提示词/日志出现敏感值。 */
      if (fieldsUtil.HIGH_SENSITIVE.includes(key)) { lines.push(`${label}：已填`); continue; }
      const value = Array.isArray(entry.value) ? prompts.labelValues(key, entry.value) : prompts.labelValue(key, entry.value);
      lines.push(`${label}：${value}`);
    }
    return lines.length ? lines.join('；') : '无';
  }

  async function callLlm({ history, content, state, fields, sessionId, boundaryTopic, requestId: rid }) {
    if (!llm || typeof llm.complete !== 'function') {
      throw new OnboardingError('UPSTREAM_LLM', '未注入 LLM 适配器');
    }
    const focus = focusFields(fields, state, sessionId).slice(0, 3);
    const focusLabels = focus.map(labelOf).join('、') || '无';
    const refs = kb.promptRefs(state);
    const system = prompts.render('system', {
      state,
      answered: fieldsUtil.answeredCount(fields),
      total: constants.FIELD_KEYS.length,
      focus_fields: focusLabels,
      known_fields: knownFieldLines(fields),
      kb_criteria: refs.criteria,
      kb_topics: refs.topics,
      ...personaVars(fields)
    }) + (boundaryTopic ? '\n\n' + prompts.render('boundaryTurn', { topic: boundaryTopic }) : '');
    const extractSystem = prompts.render('extractSystem', { state, focus_fields: focusLabels });
    const messages = [
      { role: 'system', content: extractSystem },
      ...history.slice(-POLICY.MAX_CONTEXT_MESSAGES).map(message => ({
        role: message.role === 'user' ? 'user' : 'assistant',
        content: message.content
      })),
      { role: 'user', content }
    ];
    const response = await llm.complete({
      purpose: 'onboarding_turn',
      system,
      messages,
      responseFormat: 'json',
      jsonSchema: prompts.schema(),
      /* glm-5.3-flash 是推理型：思考过程也占 max_tokens，700 会被截断成非法 JSON，实测 2000 稳定。 */
      maxTokens: 2000,
      /* 采集话术要像人说话，0.4 太板正；抽取仍走 0.2（见 extract 调用）。 */
      temperature: TURN_TEMPERATURE,
      requestId: rid || requestId || undefined
    });
    const json = coerceJson(response);
    if (!json) throw new OnboardingError('UPSTREAM_LLM', 'LLM 输出不可解析');
    const reply = typeof json.reply === 'string' ? json.reply.trim() : '';
    if (reply.length === 0) throw new OnboardingError('UPSTREAM_LLM', 'LLM 输出缺少 reply');
    return {
      json,
      reply: reply.slice(0, POLICY.MAX_REPLY_CHARS),
      usage: response && response.usage ? response.usage : null,
      model: (response && response.model) || null
    };
  }

  function coerceJson(response) {
    if (!response) return null;
    if (response.json && typeof response.json === 'object') return response.json;
    if (typeof response.text !== 'string') return null;
    const text = response.text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start === -1 || end <= start) return null;
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch (inner) {
        return null;
      }
    }
  }

  // ---------------- 幂等 ----------------
  function idemKey(userId, clientMessageId) {
    return `${userId}|${clientMessageId}`;
  }

  async function lookupIdempotent(userId, clientMessageId, requestHash) {
    const key = idemKey(userId, clientMessageId);
    const local = localIdempotency.get(key);
    if (local) {
      const storedHash = local.requestHash || null;
      if (storedHash && requestHash && storedHash !== requestHash) {
        throw new OnboardingError('IDEMPOTENCY_CONFLICT', '幂等键被用于不同请求', { field: 'clientMessageId' });
      }
      return local.response === undefined ? local : local.response;
    }
    if (repos.idempotency && typeof repos.idempotency.get === 'function') {
      let row = null;
      try {
        row = await repos.idempotency.get({ scope: 'onboarding_message', key: clientMessageId, userId });
      } catch (error) {
        logWarn('onboarding.idempotency_read_failed', { code: error && error.code });
        return null;
      }
      const stored = row && (row.response || row.response_json);
      if (stored && typeof stored === 'object') {
        const storedHash = row.requestHash || row.request_hash || null;
        localIdempotency.set(key, { requestHash: storedHash, response: stored });
        if (storedHash && requestHash && storedHash !== requestHash) {
          throw new OnboardingError('IDEMPOTENCY_CONFLICT', '幂等键被用于不同请求', { field: 'clientMessageId' });
        }
        return stored;
      }
    }
    return null;
  }

  async function storeIdempotent(userId, clientMessageId, requestHash, result) {
    const key = idemKey(userId, clientMessageId);
    if (repos.idempotency && typeof repos.idempotency.put === 'function') {
      try {
        await repos.idempotency.put({
          scope: 'onboarding_message',
          key: clientMessageId,
          userId,
          method: 'POST',
          path: `/api/onboarding/sessions/${result.session.id}/messages`,
          requestHash,
          response: result,
          // mvp_idempotency.status 是 int（建表即如此）；1 = 已完成。
          status: 1,
          expiresAt: new Date(now().getTime() + constants.LIMITS.IDEMPOTENCY_TTL_HOURS * 3600 * 1000)
        });
      } catch (error) {
        if (error && error.code === 'IDEMPOTENCY_CONFLICT') {
          throw wrapError(error, 'IDEMPOTENCY_CONFLICT');
        }
        logWarn('onboarding.idempotency_write_failed', { code: error && error.code });
      }
    }
    // 进程内兜底缓存：仓储不可用时同进程重放仍成立（与请求指纹一起存，保证冲突语义一致）
    localIdempotency.set(key, { requestHash, response: result });
  }

  // ---------------- 校验 ----------------
  function assertUserId(userId) {
    if (!isUuid(userId)) throw new OnboardingError('VALIDATION_ERROR', 'userId 必须是 UUID', { field: 'userId' });
  }

  function assertSessionId(sessionId) {
    if (!isUuid(sessionId)) throw new OnboardingError('VALIDATION_ERROR', 'sessionId 必须是 UUID', { field: 'sessionId' });
  }

  // ---------------- API ----------------
  async function startSession(input = {}) {
    const { userId, forceNew } = input;
    assertUserId(userId);
    const mode = normalizeMode(input.mode);

    let response;
    try {
      response = await onboarding.startOrResume({ userId, forceNew: !!forceNew, mode });
    } catch (error) {
      throw wrapError(error, 'UPSTREAM_DB');
    }

    const session = normalizeSession(response && (response.session || response));
    if (!session.id) throw new OnboardingError('INTERNAL', '仓储未返回会话');
    const reused = !!(response && response.reused);
    modes.set(session.id, mode);

    if (!overrideOf(session.id)) {
      overrides.set(session.id, {
        state: session.state,
        turnCount: session.turnCount,
        gapSinceTurn: session.state === S.S3_GAPS ? session.turnCount : null,
        admissionReason: null
      });
    }

    let messages = Array.isArray(response && response.messages) ? response.messages.map(mapMessage) : [];
    if (messages.length === 0) messages = await listMessages(session.id);

    if (messages.length === 0 && session.state === S.S0_OPENING) {
      const text = prompts.render('s0Opening', {
        question: prompts.questionFor('display_name') || '怎么称呼你？'
      });
      let saved;
      try {
        saved = await onboarding.appendMessage({
          sessionId: session.id,
          userId,
          role: 'agent',
          content: text,
          clientMessageId: null,
          intent: 'opening',
          extractedFields: {}
        });
      } catch (error) {
        throw wrapError(error, 'UPSTREAM_DB');
      }
      messages = [mapMessage(saved)];
    }

    const draft = await loadDraft(userId, session.id);
    const effective = effectiveState(session);
    const view = buildSessionView(session, effective, draft.fields, mode);
    const openingMessage = messages.find(message => message.role === 'agent') || messages[0] || null;
    return {
      session: view,
      openingMessage,
      state: view.state,
      messages,
      reused,
      promptVersion: prompts.PROMPT_VERSION,
      settings: { maxTurns, minAnswered, minConfidence }
    };
  }

  async function getSession(input = {}) {
    const { userId, sessionId } = input;
    assertUserId(userId);
    assertSessionId(sessionId);

    const bundle = await loadBundle(userId, sessionId);
    const effective = effectiveState(bundle.session);
    const draft = await loadDraft(userId, sessionId);
    const openQuestions = deriveOpenQuestions(draft.fields, effective.state, sessionId);
    const nextQuestion = chooseNextQuestion(draft.fields, effective.state, effective.turnCount, openQuestions, sessionId);
    const view = buildSessionView(bundle.session, effective, draft.fields, modes.get(sessionId));

    const consents = await readConsents(userId, bundle.session, null);
    const gate = evaluateConfirmGate({ fields: draft.fields, consents, minAnswered, minConfidence });
    const override = overrideOf(sessionId);
    const terminalReason = override && override.admissionReason
      ? override.admissionReason
      : (effective.state === S.S5_POOL_ELIGIBLE ? 'pass' : gate.admissionReason);

    return {
      session: view,
      messages: bundle.messages,
      fields: fieldsUtil.toOwnerFields(draft.fields, now()),
      draftVersion: draft.versionNo,
      draft: {
        versionNo: draft.versionNo,
        fields: fieldsUtil.buildConfirmPayload(draft.fields),
        openQuestions
      },
      openQuestions,
      nextQuestion,
      progress: view.progress,
      admission: {
        eligible: effective.state === S.S5_POOL_ELIGIBLE,
        reason: effective.state === S.S4_CONFIRM ? gate.admissionReason : terminalReason,
        canConfirm: gate.canConfirm,
        reasons: gate.reasons
      },
      confirmGate: gate,
      summary: effective.state === S.S4_CONFIRM ? buildSummary(draft.fields, openQuestions) : null,
      sensitiveFields: sensitiveList(draft.fields),
      promptVersion: prompts.PROMPT_VERSION
    };
  }

  async function postMessage(input = {}) {
    const { userId, sessionId, clientMessageId, intent } = input;
    const t0 = Date.now();
    const timings = {};
    const mark = (name) => { timings[name] = Date.now() - t0; };
    const phase = async (name, fn) => { const p = Date.now(); try { return await fn(); } finally { timings[name] = (timings[name] || 0) + (Date.now() - p); } };
    const emitTiming = () => {
      if (!logger || typeof logger.info !== 'function') return;
      const total = Date.now() - t0;
      logger.info('onboarding.turn_timing', {
        requestId, sessionId, clientMessageId,
        timings: Object.assign({ total }, timings)
      });
    };
    // 契约 §9.5 用 content；本 lane 任务书用 text，两个都接受
    const content = input.content !== undefined ? input.content : input.text;
    assertUserId(userId);
    assertSessionId(sessionId);
    if (!isUuid(clientMessageId)) {
      throw new OnboardingError('VALIDATION_ERROR', 'clientMessageId 必须是 UUID', { field: 'clientMessageId' });
    }
    if (typeof content !== 'string') {
      throw new OnboardingError('VALIDATION_ERROR', 'content 必须是字符串', { field: 'content' });
    }
    const text = content.trim();
    if (text.length === 0 || text.length > constants.LIMITS.MESSAGE_MAX_CHARS) {
      throw new OnboardingError('VALIDATION_ERROR', `content 长度需在 1-${constants.LIMITS.MESSAGE_MAX_CHARS} 字`, { field: 'content' });
    }

    const requestHash = messageRequestHash({ userId, sessionId, content: text, intent: intent || null });

    /* 快路径：仓储支持 beginTurn 时，幂等查+读会话/消息/草稿+写用户消息合并成 1 次 RPC */
    const fastPath = typeof onboarding.beginTurn === 'function' && typeof onboarding.finishTurn === 'function';
    let bundle;
    let draft;
    let draftVersion;
    let saved = null;
    if (fastPath) {
      let began;
      try {
        began = await phase('beginTurn', () => onboarding.beginTurn({ userId, sessionId, clientMessageId, content: text, intent: intent || null, requestHash }));
      } catch (error) {
        throw wrapError(error, 'UPSTREAM_DB');
      }
      if (began && began.replay) { emitTiming(); return { ...began.replay, replayed: true }; }
      saved = began.userMessage ? mapMessage(began.userMessage) : null;
      const messages = (began.messages || []).map(mapMessage);
      const includesCurrent = message => message.role === 'user'
        && ((saved && saved.id && message.id === saved.id) || message.clientMessageId === clientMessageId);
      const session = normalizeSession(began.session);
      if (messages.some(includesCurrent)) session.turnCount = Math.max(0, session.turnCount - 1);
      bundle = { session, messages: messages.filter(message => !includesCurrent(message)) };
      const rawDraft = began.draft || null;
      const rawFields = (rawDraft && (rawDraft.fields || rawDraft.fields_jsonb)) || null;
      const rawQuestions = (rawDraft && (rawDraft.openQuestions || rawDraft.open_questions)) || [];
      draft = {
        versionNo: Number(rawDraft && (rawDraft.versionNo ?? rawDraft.version_no)) || 0,
        fields: seedFieldsFromProfile(fieldsUtil.normalizeFields(rawFields), await readProfileSeed(userId)),
        openQuestions: Array.isArray(rawQuestions) ? rawQuestions.filter(item => typeof item === 'string') : []
      };
      draftVersion = (draft.versionNo || 0) + 1;
    } else {
      const replay = await phase('idempotency.get', () => lookupIdempotent(userId, clientMessageId, requestHash));
      if (replay) { emitTiming(); return { ...replay, replayed: true }; }

      bundle = await phase('loadBundle', () => loadBundle(userId, sessionId));
      if (!stateMachine.canAcceptMessage(effectiveState(bundle.session).state)) {
        throw new OnboardingError('STATE_INVALID', '会话已结束，不能继续补资料', { state: effectiveState(bundle.session).state });
      }

      try {
        saved = await phase('appendMessage.user', () => onboarding.appendMessage({
          sessionId,
          userId,
          role: 'user',
          content: text,
          clientMessageId,
          intent: intent || null,
          extractedFields: {}
        }));
      } catch (error) {
        if (error && (error.code === 'CONFLICT' || error.code === 'IDEMPOTENCY_CONFLICT')) {
          const prior = await phase('idempotency.get', () => lookupIdempotent(userId, clientMessageId, requestHash));
          if (prior) { emitTiming(); return { ...prior, replayed: true }; }
        }
        throw wrapError(error, 'UPSTREAM_DB');
      }
      void saved;

      draft = await loadDraft(userId, sessionId);
      draftVersion = draft.versionNo + 1;
    }

    const effective = effectiveState(bundle.session);

    if (stateMachine.isTerminal(effective.state)) {
      throw new OnboardingError('STATE_INVALID', `会话已结束：${effective.state}`, { state: effective.state });
    }
    if (!stateMachine.canAcceptMessage(effective.state)) {
      throw new OnboardingError('STATE_INVALID', `当前状态不接受消息：${effective.state}`, { state: effective.state });
    }

    const priorTurns = Math.max(
      effective.turnCount,
      bundle.messages.filter(message => message.role === 'user').length
    );
    const turnCount = priorTurns + 1;

    const boundary = detectBoundary(text);
    const skipped = detectSkip(text);
    const ruleResult = extractRules(text, { state: effective.state, now: now() });
    const ruleFields = ruleResult.fields;

    const previousQuestion = (overrideOf(sessionId) || {}).lastQuestion;
    const focus = previousQuestion && focusFields(draft.fields, effective.state, sessionId).includes(previousQuestion)
      ? previousQuestion : focusFields(draft.fields, effective.state, sessionId)[0];
    if (skipped && focus && !ruleFields[focus] && draft.fields[focus].status !== STATUS.ANSWERED) {
      ruleFields[focus] = {
        status: STATUS.SKIPPED,
        confidence: 0,
        type: constants.FIELD_BY_KEY[focus].type,
        source: constants.FIELD_SOURCES.AGENT_EXTRACT,
        quote: text.slice(0, 2000)
      };
    }

    const history = bundle.messages.map(message => ({ role: message.role, content: message.content }));
    let llmOut = null;
    let degraded = null;
    let kbGaps = [];

    if (boundary) {
      kbGaps = [{ question: `越界话题：${boundary.topic}（"${boundary.quote}"）`, reason: 'out_of_scope', topic: boundary.topic }];
      degraded = 'boundary_redirect';
      /* 越界话题也交给模型自然回应（boundary_turn 约束婉拒口径），拿不到回复再退回固定模板 */
      try {
        llmOut = await phase('llm', () => callLlm({
          history,
          content: text,
          state: effective.state,
          fields: fieldsUtil.applyPatch(draft.fields, ruleFields),
          sessionId,
          boundaryTopic: boundary.topic,
          requestId: options.requestId
        }));
      } catch (error) {
        logWarn('onboarding.boundary_llm_failed', { reason: error && (error.kind || error.code) ? (error.kind || error.code) : 'llm_error' });
      }
    } else {
      try {
        llmOut = await phase('llm', () => callLlm({
          history,
          content: text,
          state: effective.state,
          fields: fieldsUtil.applyPatch(draft.fields, ruleFields),
          sessionId,
          requestId: options.requestId
        }));
      } catch (error) {
        const reason = error && (error.kind || error.code) ? (error.kind || error.code) : 'llm_error';
        const hasRuleSignal = Object.keys(ruleFields).length > 0;
        if (!hasRuleSignal) {
          // 契约 §11.2：输出不可解析且无任何可落库信息 → 用户消息已保存，返回 502，不写脏草稿
          throw new OnboardingError('UPSTREAM_LLM', '模型服务暂不可用，请重试', {
            reason,
            messageId: saved && saved.id !== undefined ? String(saved.id) : null,
            saved: true
          });
        }
        degraded = reason;
      }
    }

    let llmFields = {};
    let llmNext = null;
    let reply = null;
    let usage = null;
    if (llmOut) {
      const sanitized = sanitizeLlmFields(llmOut.json.extractedFields, text, { now: now(), state: effective.state, focusField: focus });
      llmFields = sanitized.fields;
      if (sanitized.dropped.length > 0) {
        logWarn('onboarding.llm_fields_dropped', { dropped: sanitized.dropped.map(item => item.key), reasons: sanitized.dropped.map(item => item.reason) });
      }
      llmNext = llmOut.json.nextQuestion && typeof llmOut.json.nextQuestion === 'object' ? llmOut.json.nextQuestion : null;
      if (Array.isArray(llmOut.json.kbGaps)) {
        kbGaps = kbGaps.concat(llmOut.json.kbGaps
          .filter(item => item && typeof item.question === 'string')
          .map(item => ({ question: item.question.slice(0, 500), reason: 'llm_flagged' })));
      }
      reply = llmOut.reply;
      usage = llmOut.usage;
    }

    const patch = mergeExtractions(ruleFields, llmFields);
    const mergedFields = fieldsUtil.applyPatch(draft.fields, patch);

    // 状态推进
    const gapTurns = gapTurnsOf(bundle.session, effective.state, turnCount);
    const transition = stateMachine.nextState({
      state: effective.state,
      turnCount,
      maxTurns,
      fields: mergedFields,
      gapTurns
    });

    let nextState = transition.state;
    if (!stateMachine.isAllowedTransition(effective.state, nextState)) {
      logWarn('onboarding.transition_rejected', { from: effective.state, to: nextState });
      nextState = effective.state;
    }

    let effectiveGapSince = (overrideOf(sessionId) || {}).gapSinceTurn;
    if (nextState === S.S3_GAPS && effective.state !== S.S3_GAPS) effectiveGapSince = turnCount;

    await persistProgress(bundle.session, {
      state: nextState,
      turnCount,
      gapSinceTurn: effectiveGapSince === undefined ? null : effectiveGapSince
    });

    const openQuestions = deriveOpenQuestions(mergedFields, nextState, sessionId);
    const nextQuestion = chooseNextQuestion(mergedFields, nextState, turnCount, openQuestions, sessionId);
    const missing = fieldsUtil.missingKeys(mergedFields);
    /* 本轮新纳入的字段（用于回显「XX 记下了」，让用户感到状态在推进）。 */
    const capturedKeys = Object.keys(patch).filter(key => patch[key] && patch[key].status === STATUS.ANSWERED);

    const questionTerms = {
      display_name: /称呼|昵称|名字|叫你/, gender: /性别/, birth_date: /出生|生日|哪年哪月|哪一天/,
      city: /城市|哪座城/, occupation: /工作|职业|行业/, height_cm: /身高|多高/,
      education_level: /学历|学位/, relationship_status: /关系|交往/, wants_kids: /孩子|生育/,
      bio_text: /爱好|兴趣|周末|喜欢做|自我介绍|性格|日常/, expect_text: /对象|什么样的人|相处方式|期待认识/,
      gender_preference: /性别|男生还是女生/
    };
    const aligned = value => typeof value === 'string' && nextQuestion
      && questionTerms[nextQuestion.fieldKey].test(value)
      && !/(还有什么|补充什么|你是.*吧|说说我|我先说|我(?:是|在|常住|今年|本科|以后|想认识|平时|周末))/.test(value)
      && (value.match(/[？?]/g) || []).length === 1;
    if (llmNext && nextQuestion && llmNext.fieldKey === nextQuestion.fieldKey && aligned(llmNext.question)) {
      nextQuestion.question = llmNext.question.slice(0, POLICY.MAX_LLM_QUESTION_CHARS);
    }
    const replyQuestion = reply && reply.match(/[^。！？!?\n]*[？?]/g);
    const alignedReply = aligned(reply) && replyQuestion && aligned(replyQuestion[0]);
    if (alignedReply) nextQuestion.question = replyQuestion[0].trim();
    /* 越界轮的模型回复要过防漏闸：复述了越界原话或话题名就退回固定模板 */
    const boundaryReplySafe = !boundary || !reply
      || (!reply.includes(boundary.quote) && !reply.includes(boundary.topic));
    const finalReply = String(alignedReply && boundaryReplySafe ? reply : templateReply({
      fields: mergedFields, state: nextState, turnCount, nextQuestion,
      forced: transition.forced, boundary, missing, captured: capturedKeys
    })).slice(0, POLICY.MAX_REPLY_CHARS);

    if (nextQuestion && nextQuestion.fieldKey) noteAsked(sessionId, nextQuestion.fieldKey);
    overrides.set(sessionId, { ...(overrideOf(sessionId) || {}), lastQuestion: nextQuestion && nextQuestion.fieldKey });

    let savedDraftVersion = draftVersion;
    let agentMessage = null;
    if (!fastPath) {
      savedDraftVersion = await phase('saveDraft', () => saveDraft(userId, sessionId, draft.versionNo, mergedFields, openQuestions));
      try {
        agentMessage = await phase('appendMessage.agent', () => onboarding.appendMessage({
          sessionId,
          userId,
          role: 'agent',
          content: finalReply,
          clientMessageId: null,
          intent: transition.forced ? 'forced_confirm' : 'onboarding_reply',
          extractedFields: {}
        }));
      } catch (error) {
        throw wrapError(error, 'UPSTREAM_DB');
      }
    }

    // 只回传本次变化过的字段（附带 quote 作为证据；这是本人会话，允许）
    const extracted = Object.create(null);
    for (const key of Object.keys(patch)) {
      const before = draft.fields[key];
      const after = mergedFields[key];
      if (!after) continue;
      if (before && before.status === after.status && before.value === after.value
        && before.confidence === after.confidence) continue;
      const item = { status: after.status, confidence: after.confidence, type: after.type };
      if (after.status === STATUS.ANSWERED) item.value = after.value;
      if (after.quote) item.quote = after.quote;
      if (fieldsUtil.HIGH_SENSITIVE.includes(key)) item.sensitivity = constants.SENSITIVITY.HIGH;
      extracted[key] = item;
    }

    const view = buildSessionView(bundle.session, { state: nextState, turnCount }, mergedFields, modes.get(sessionId));
    const result = {
      message: agentMessage ? mapMessage(agentMessage) : null,
      reply: finalReply,
      session: view,
      state: view.state,
      turnCount: view.turnCount,
      canConfirm: view.canConfirm,
      extracted,
      extractedFields: extracted,
      draftVersion: savedDraftVersion,
      draft: {
        versionNo: savedDraftVersion,
        fields: fieldsUtil.buildConfirmPayload(mergedFields),
        openQuestions
      },
      nextQuestion,
      openQuestions,
      kbGaps,
      progress: view.progress,
      usage: usage ? { model: llmOut ? llmOut.model : null, usage } : { model: null },
      degraded,
      forced: transition.forced,
      transition: { from: effective.state, to: nextState, reason: transition.reason },
      sensitiveFields: sensitiveList(mergedFields),
      promptVersion: prompts.PROMPT_VERSION,
      replayed: false
    };

    if (fastPath) {
      let fin;
      try {
        fin = await phase('finishTurn', () => onboarding.finishTurn({
          userId,
          sessionId,
          clientMessageId,
          requestHash,
          versionNo: draft.versionNo,
          fields: fieldsUtil.buildConfirmPayload(mergedFields),
          openQuestions,
          agentContent: finalReply,
          result
        }));
      } catch (error) {
        throw wrapError(error, 'UPSTREAM_DB');
      }
      result.message = fin && fin.agentMessage ? fin.agentMessage : result.message;
      const finVersion = fin && (typeof fin.draftVersion === 'number' ? fin.draftVersion : (fin.draftVersion && fin.draftVersion.versionNo));
      if (Number.isFinite(finVersion) && finVersion > 0) {
        result.draftVersion = finVersion;
        result.draft.versionNo = finVersion;
      }
    } else {
      await phase('idempotency.put', () => storeIdempotent(userId, clientMessageId, requestHash, result));
    }
    emitTiming();
    return result;
  }

  async function readConsents(userId, session, termsVersion) {
    const check = async type => {
      if (repos.consents && typeof repos.consents.has === 'function') {
        try {
          const ok = await repos.consents.has({ userId, type, version: termsVersion });
          if (ok) return true;
        } catch (error) {
          logWarn('onboarding.consent_read_failed', { type, code: error && error.code });
        }
      }
      if (type === 'terms') {
        if (session.termsAcceptedAt) return true;
        if (session.termsVersion && termsVersion && session.termsVersion === termsVersion) return true;
      }
      return false;
    };
    return { terms: await check('terms'), privacy: await check('privacy') };
  }

  async function confirm(input = {}) {
    const { userId, sessionId, termsVersion } = input;
    // 契约 §9.5 用 confirmIdempotencyKey；本 lane 任务书用 idempotencyKey
    const confirmIdempotencyKey = input.confirmIdempotencyKey || input.idempotencyKey;
    assertUserId(userId);
    assertSessionId(sessionId);
    if (!isUuid(confirmIdempotencyKey)) {
      throw new OnboardingError('VALIDATION_ERROR', 'confirmIdempotencyKey 必须是 UUID', { field: 'confirmIdempotencyKey' });
    }

    const bundle = await loadBundle(userId, sessionId);
    const effective = effectiveState(bundle.session);
    const draft = await loadDraft(userId, sessionId);

    if (input.draftVersion !== undefined && input.draftVersion !== null) {
      const expected = draft.versionNo;
      const actual = Number(input.draftVersion);
      if (Number.isFinite(actual) && actual !== expected) {
        throw new OnboardingError('CONFLICT', '草稿版本冲突，请重新加载资料', { expected, actual });
      }
    }

    // 终态：只可能是网络重试；交给仓储用幂等键重放（p2 在状态校验之前查幂等）
    if (stateMachine.isTerminal(effective.state)) {
      let replayed;
      try {
        replayed = await onboarding.confirm({
          userId,
          sessionId,
          confirmIdempotencyKey,
          draftVersion: draft.versionNo,
          fields: fieldsUtil.buildConfirmPayload(draft.fields),
          openQuestions: draft.openQuestions,
          termsVersion
        });
      } catch (error) {
        throw new OnboardingError('STATE_INVALID', `会话已结束：${effective.state}`, { state: effective.state });
      }
      return {
        ...normalizeConfirmResult(replayed),
        confirmed: true,
        blocked: false,
        eligible: !!normalizeConfirmResult(replayed).admitted,
        profile: projection.projectOwnProfile({ userId, fields: draft.fields }, { now: now() }),
        gate: null,
        draftVersion: draft.versionNo,
        ignoredFields: [],
        replayed: true
      };
    }

    // 确认不可跳过：只有 S4 能 confirm（哪怕 15 轮强制收敛，也先到 S4 再确认）
    if (effective.state !== S.S4_CONFIRM) {
      throw new OnboardingError('STATE_INVALID', '尚未进入确认阶段，不能跳过确认', {
        state: effective.state,
        reason: 'confirm_not_allowed'
      });
    }

    // 用户编辑：覆盖式写入（与消息抽取的「不倒退」合并规则不同）
    const ignoredFields = [];
    const userFields = Object.create(null);
    if (input.fields && typeof input.fields === 'object') {
      for (const [key, raw] of Object.entries(input.fields)) {
        if (!fieldsUtil.isFieldKey(key)) {
          ignoredFields.push(key);
          continue;
        }
        const clean = fieldsUtil.sanitizeState(key, {
          ...raw,
          source: raw && raw.source ? raw.source : constants.FIELD_SOURCES.USER_EDIT,
          confidence: raw && raw.confidence !== undefined ? raw.confidence : 1
        }, { now: now() });
        if (!clean) {
          ignoredFields.push(key);
          continue;
        }
        userFields[key] = clean;
      }
    }

    const mergedFields = { ...draft.fields };
    for (const [key, clean] of Object.entries(userFields)) mergedFields[key] = clean;
    const nameEdit = input.fields && input.fields.display_name;
    const explicitNameEdit = nameEdit && (nameEdit.status === STATUS.ANSWERED
      || nameEdit.status === STATUS.SKIPPED || nameEdit.source === constants.FIELD_SOURCES.USER_EDIT);
    let recoveredName = false;
    if (!explicitNameEdit && mergedFields.display_name.status !== STATUS.ANSWERED
      && mergedFields.display_name.status !== STATUS.SKIPPED) {
      let latestName = null;
      let userIndex = 0;
      let nameQuestion = false;
      for (const message of bundle.messages) {
        if (message.role !== 'user') {
          nameQuestion = /(?:怎么称呼|什么昵称|称呼.*[？?]|名字.*[？?])/.test(message.content);
          continue;
        }
        const state = userIndex++ === 0 || nameQuestion ? S.S0_OPENING : S.S4_CONFIRM;
        const result = extractRules(message.content, { state, now: now() });
        if (detectSkip(message.content) && (nameQuestion || /(?:昵称|称呼|名字)/.test(message.content))) latestName = null;
        else if (result.fields.display_name) latestName = result.fields.display_name;
        nameQuestion = false;
      }
      if (latestName) {
        mergedFields.display_name = fieldsUtil.sanitizeState('display_name', latestName, { now: now() });
        recoveredName = true;
      }
    }

    const mergedOpenQuestions = Array.isArray(input.openQuestions)
      ? input.openQuestions.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().slice(0, 500)).slice(0, POLICY.MAX_OPEN_QUESTIONS)
      : draft.openQuestions;

    const consents = await readConsents(userId, bundle.session, termsVersion);
    const gate = evaluateConfirmGate({ fields: mergedFields, consents, minAnswered, minConfidence });

    const allowPartial = input.allowPartial === true;
    const strict = allowPartial ? false : strictConfirm;

    if (!strict && !gate.canConfirm) {
      logWarn('onboarding.confirm_partial', { answered: gate.answered, reason: gate.admissionReason });
    }

    if (strict && !gate.canConfirm) {
      // 阻断：不写版本；但如果用户在确认页改了字段，先把编辑存回草稿，避免用户白改
      let keptVersion = draft.versionNo;
      if (Object.keys(userFields).length > 0 || recoveredName) {
        keptVersion = await saveDraft(userId, sessionId, draft.versionNo, mergedFields, mergedOpenQuestions);
      }
      // 停在 S4，给最多 3 条待补问题（问句由 prompts 题库生成，不暴露敏感原值）
      const pendingFields = [...new Set([...gate.missingFields, ...gate.lowConfidenceGates.map(item => item.field)])]
        .filter(key => mergedFields[key].status !== STATUS.SKIPPED && !skipNowOf(sessionId).has(key))
        .slice(0, POLICY.MAX_CONFIRM_QUESTIONS);
      const pendingQuestions = pendingFields.map(key => prompts.questionFor(key)).filter(Boolean);
      return {
        confirmed: false,
        blocked: true,
        admitted: false,
        eligible: false,
        state: effective.state,
        admissionReason: gate.admissionReason,
        message: describeGate(gate),
        gate,
        reasons: gate.reasons,
        missingFields: gate.missingFields,
        lowConfidenceGates: gate.lowConfidenceGates,
        answeredFields: gate.answered,
        openQuestions: pendingQuestions,
        pendingFields,
        canConfirm: false,
        profile: projection.projectOwnProfile({ userId, fields: mergedFields }, { now: now() }),
        draftVersion: keptVersion,
        ignoredFields,
        profileVersionId: null,
        versionNo: null,
        replayed: false
      };
    }

    // 用户在确认页的编辑先落草稿，使 draftVersion 与即将写入的版本一致
    let draftVersionForConfirm = draft.versionNo;
    if (Object.keys(userFields).length > 0 || recoveredName) {
      draftVersionForConfirm = await saveDraft(userId, sessionId, draft.versionNo, mergedFields, mergedOpenQuestions);
    }

    let raw;
    try {
      raw = await onboarding.confirm({
        userId,
        sessionId,
        confirmIdempotencyKey,
        draftVersion: draftVersionForConfirm,
        fields: fieldsUtil.buildConfirmPayload(mergedFields),
        openQuestions: mergedOpenQuestions,
        termsVersion
      });
    } catch (error) {
      throw wrapError(error, 'UPSTREAM_DB');
    }

    const normalized = normalizeConfirmResult(raw);
    const finalState = normalized.state || (normalized.admitted ? S.S5_POOL_ELIGIBLE : S.S5_CONFIRMED_NOT_ELIGIBLE);
    overrides.set(sessionId, {
      state: finalState,
      turnCount: Math.max(effective.turnCount, (overrideOf(sessionId) || {}).turnCount || 0),
      gapSinceTurn: null,
      admissionReason: normalized.admissionReason
    });

    return {
      ...normalized,
      profile: projection.projectOwnProfile({ userId, fields: mergedFields }, { now: now() }),
      eligible: normalized.admitted,
      confirmed: true,
      blocked: false,
      canConfirm: false,
      gate,
      reasons: gate.reasons,
      draftVersion: draftVersionForConfirm,
      ignoredFields,
      detail: {
        answeredFields: normalized.answeredFields === null ? gate.answered : normalized.answeredFields,
        eligible: normalized.admitted
      }
    };
  }

  function normalizeConfirmResult(raw) {
    const row = raw || {};
    const admissionReason = row.admissionReason || row.admission_reason
      || (row.admitted ? 'pass' : 'insufficient_fields');
    return {
      profileVersionId: row.profileVersionId || row.profile_version_id || null,
      versionNo: row.versionNo ?? row.version_no ?? null,
      admitted: !!row.admitted,
      state: row.state || null,
      admissionReason,
      answeredFields: row.answeredFields ?? row.answered_fields ?? null,
      replayed: !!row.replayed
    };
  }

  /**
   * 任务书别名：handleMessage = postMessage，并补一个「本轮结果」视图。
   * 返回 {reply, extractedFields, state, turnCount, draft, canConfirm, openQuestions} + 契约字段。
   */
  async function handleMessage(input = {}) {
    const result = await postMessage(input);
    return {
      ...result,
      reply: result.reply || (result.message && result.message.content) || '',
      extractedFields: result.extracted,
      state: result.session.state,
      turnCount: result.session.turnCount,
      canConfirm: result.session.canConfirm,
      draft: result.draft,
      openQuestions: result.openQuestions
    };
  }

  /**
   * 任务书别名：resume = 可续聊快照。
   * 不传 sessionId 时等价于 startSession(reuse)；传了则读该会话（必须属于本人）。
   */
  async function resume(input = {}) {
    const { userId, sessionId } = input;
    if (!sessionId) {
      const started = await startSession({ userId, forceNew: false, mode: input.mode });
      return { ...started, resumed: started.reused };
    }
    const view = await getSession({ userId, sessionId });
    return {
      session: view.session,
      state: view.session.state,
      openingMessage: (view.messages || []).find(message => message.role === 'agent') || null,
      messages: view.messages,
      draft: view.draft,
      canConfirm: view.session.canConfirm,
      openQuestions: view.openQuestions,
      nextQuestion: view.nextQuestion,
      admission: view.admission,
      fields: view.fields,
      progress: view.progress,
      reused: true,
      resumed: true,
      promptVersion: prompts.PROMPT_VERSION
    };
  }

  return Object.freeze({
    startSession,
    getSession,
    postMessage,
    confirm,
    handleMessage,
    resume,
    // 只读辅助（便于 API 层展示，不参与状态推进）
    getConfirmGate: async ({ userId, sessionId }) => {
      const bundle = await loadBundle(userId, sessionId);
      const draft = await loadDraft(userId, sessionId);
      const consents = await readConsents(userId, bundle.session, null);
      return evaluateConfirmGate({ fields: draft.fields, consents, minAnswered, minConfidence });
    },
    settings: () => ({ maxTurns, minAnswered, minConfidence, strictConfirm, promptVersion: prompts.PROMPT_VERSION })
  });
}

module.exports = Object.freeze({
  createOnboardingEngine,
  OnboardingError,
  projection,
  prompts,
  stateMachine,
  fields: fieldsUtil,
  POLICY,
  kb
});
