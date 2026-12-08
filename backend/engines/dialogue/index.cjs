'use strict';

/**
 * 双分身对话引擎（Lane C）。
 * 契约：docs/MVP_CONTRACT.md §11.4、§4.2、§4.7；docs/筛选清单与提示词.md ③。
 *
 * 状态机（显式，不是自由聊天）：
 *   pending → running → (round 1..N，N≥9) → verdict → done | failed
 * 预算：每对 80000 token（可配），单轮 30s 超时（clock/llm 注入，测试可用假实现）。
 * 超限语义（与契约 §11.4「对话失败/超时：返回失败，不伪造 verdict」一致）：
 *   - 预算超限：立即停止，status='budget_exceeded'，verdict=null；
 *   - 单轮超时：该轮记 timeout 继续；连续 2 轮超时或全部轮次超时 → status='timeout'，verdict=null。
 * 红娘：不打分、不替用户表态、每次介入写 intervention_log（落 verdict + moderator 消息）。
 */

const { MATCH_STATUSES } = require('../../core/constants.cjs');
const { toProfile, projectPeer } = require('../matching/profile.cjs');
const kb = require('./kb.cjs');
const { buildPlan, validatePlan, applyPlanSuggestion, selectCriteria } = require('./plan.cjs');
const {
  RUN_STATUS, SESSION_STATUS, CRITERION_RESULT, SPEAKERS, INTERVENTION_KIND,
  numberConfig, readConfig
} = require('./constants.cjs');
const { detectDialogueIssue, guardCoachReply, coachLogEntry } = require('./moderator.cjs');
const { buildVerdict, buildReasonCard, sanitizeText } = require('./verdict.cjs');
const { buildHeuristicDecisionSupport, decisionSupportReviewItems, validateDecisionSupport } = require('./decision-support.cjs');
const prompts = require('../../prompts/dialogue/index.cjs');

const DEFAULT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
const SENSITIVE_FIELDS = ['birth_date', 'birthDate', 'gender', 'gender_preference', 'genderPreference'];

function assertProjectionSafe(value, path = 'projection') {
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (SENSITIVE_FIELDS.includes(key)) {
      throw new Error(`sensitive field leaked into prompt: ${path}.${key}`);
    }
    const child = value[key];
    if (child && typeof child === 'object') assertProjectionSafe(child, `${path}.${key}`);
  }
}

function parseJson(response) {
  if (!response) return null;
  if (response.json && typeof response.json === 'object') return response.json;
  if (typeof response.text === 'string') {
    const cleaned = response.text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    if (!cleaned) return null;
    try {
      return JSON.parse(cleaned);
    } catch (error) {
      return null;
    }
  }
  return null;
}

/** 对话原文只做截断，不套用理由卡黑名单（那是给用户看的结论，不是聊天）。 */
function clipText(text, maxChars) {
  if (typeof text !== 'string') return null;
  const value = text.trim().replace(/\s+/g, ' ');
  return value ? value.slice(0, maxChars) : null;
}

/** 缺资料主题：清洗、去重；每场每人最多记 3 个（回问不刷屏）。 */
function mergeMissingTopics(target, value) {
  if (!Array.isArray(value)) return target;
  for (const item of value) {
    if (target.length >= 3) break;
    const text = clipText(item, 20);
    if (text && !target.includes(text)) target.push(text);
  }
  return target;
}

function estimateTokens(request, response) {  const usage = response && response.usage;
  if (usage) {
    const total = usage.totalTokens ?? usage.total_tokens ?? usage.total;
    if (Number.isFinite(Number(total))) return Number(total);
    const input = Number(usage.promptTokens ?? usage.prompt_tokens ?? 0);
    const output = Number(usage.completionTokens ?? usage.completion_tokens ?? 0);
    if (input + output > 0) return input + output;
  }
  const inputChars = [request.system || '', ...(request.messages || []).map(item => item.content || '')].join('').length;
  const outputChars = response && typeof response.text === 'string' ? response.text.length : 0;
  return Math.ceil((inputChars + outputChars) / 2);
}

function normalizeWillingness(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  if (number >= 0.75) return 1;
  if (number >= 0.25) return 0.5;
  return 0;
}

function normalizeResult(value) {
  if (value === CRITERION_RESULT.PASS || value === CRITERION_RESULT.FAIL || value === CRITERION_RESULT.UNKNOWN) return value;
  return CRITERION_RESULT.UNKNOWN;
}

/** 外层表达失败时的兜底：按内层 next_action 拼一句，不编造内层没给的信息。 */
const EXPRESS_FALLBACK = Object.freeze({
  followup: '这一点我想再确认一下，能说个具体例子吗？',
  next_topic: '这个先记下了，我们换个角度聊聊。',
  confirm: '这点我记下了，先按你说的理解。',
  need_human: '这个我答不了，转给她本人。'
});

/**
 * 内层 JSON → 外层输入。只取内层契约里允许进外层的四个字段，
 * 其余（extracted / judged 明细 / confidence）一律不传，避免外层泄露判定。
 */
function toExpressInner(parsed) {
  const inner = parsed && typeof parsed === 'object' ? parsed : {};
  const judged = Array.isArray(inner.judged)
    ? inner.judged
      .filter(item => item && typeof item === 'object' && typeof item.id === 'string')
      .map(item => ({ id: item.id, judge: normalizeResult(item.judge) }))
    : [];
  return {
    next_action: typeof inner.next_action === 'string' ? inner.next_action : 'followup',
    open_questions: Array.isArray(inner.open_questions)
      ? inner.open_questions.filter(item => typeof item === 'string' && item).slice(0, 3)
      : [],
    missing_self: Array.isArray(inner.missing_self)
      ? inner.missing_self.filter(item => typeof item === 'string' && item).slice(0, 3)
      : [],
    intervention: typeof inner.intervention === 'string' ? inner.intervention : null,
    judged
  };
}

/**
 * 本人文字（bio/expect）→ 外层表达的风格提示：只用来模仿语气用词，不是判定信息；
 * 没写过时不传（外层按中性温暖处理）。截断到 120 字，避免把长文本灌进提示词。
 */
function expressStyle(selfProjection) {
  const source = selfProjection && typeof selfProjection === 'object' ? selfProjection : null;
  if (!source) return null;
  const bioText = typeof source.bioText === 'string' ? source.bioText.trim().slice(0, 120) : '';
  const expectText = typeof source.expectText === 'string' ? source.expectText.trim().slice(0, 120) : '';
  if (!bioText && !expectText) return null;
  return { bioText, expectText };
}

/** 外层请求的输入：内层契约字段 + speaker（只用于区分 A/B 分身）+ 本人文字风格。 */
function expressPayload(inner, speaker, utterance, selfProjection) {
  return {
    inner: { ...inner, speaker: speaker === 'b_agent' ? 'b_agent' : 'a_agent' },
    utterance,
    style: expressStyle(selfProjection)
  };
}

/** 外层表达失败时的兜底话术（按内层 next_action 选，未知动作按 followup）。 */
function expressFallback(inner) {
  const action = inner && typeof inner.next_action === 'string' ? inner.next_action : 'followup';
  return EXPRESS_FALLBACK[action] || EXPRESS_FALLBACK.followup;
}

/** 外层返回值的文本提取：只取 text，绝不解析外层输出。 */
function expressText(response) {
  if (!response) return null;
  if (typeof response.text === 'string') return response.text;
  if (typeof response.content === 'string') return response.content;
  return null;
}

function createDialogueEngine(options = {}) {
  const repos = options.repositories || options.repos || null;
  if (repos && (!repos.dialogue || !repos.matching)) {
    throw new TypeError('repositories.dialogue and repositories.matching are required when repositories are injected');
  }
  const llm = options.llm;
  if (!llm || typeof llm.complete !== 'function') throw new TypeError('createDialogueEngine requires llm.complete');
  const config = options.config || { get: () => undefined };
  const clock = options.clock || { now: () => new Date() };
  const logger = options.logger || DEFAULT_LOGGER;
  const schedule = typeof clock.setTimeout === 'function' ? clock.setTimeout.bind(clock) : setTimeout;
  const cancel = typeof clock.clearTimeout === 'function' ? clock.clearTimeout.bind(clock) : clearTimeout;
  /** 注入 clock 的定时器不 unref：否则测试进程可能在超时回调前就退出。 */
  const injectedTimers = typeof clock.setTimeout === 'function';

  // 产品硬约束：至少 9 轮；上限 12 只给运维调参留余量，不改算法。
  const maxRounds = Math.max(3, Math.min(12, numberConfig(config, 'dialogue.max_rounds', 9)));
  const minRounds = Math.min(maxRounds, Math.max(3, numberConfig(config, 'dialogue.min_rounds', 9)));
  const tokenBudget = Math.max(1000, numberConfig(config, 'dialogue.token_budget', 80000));
  const roundTimeoutMs = Math.max(1, numberConfig(config, 'dialogue.round_timeout_ms', 30000));
  const maxInterventions = Math.max(0, numberConfig(config, 'dialogue.max_interventions', 3));
  const coachMaxNotes = Math.max(0, numberConfig(config, 'dialogue.coach.max_notes', 2));
  const historyChars = Math.max(120, numberConfig(config, 'dialogue.history_summary_chars', 600));
  const decisionSupportEnabled = readConfig(config, 'dialogue.decision_support.enabled', true) !== false;
  const decisionMaxInferences = Math.max(0, numberConfig(config, 'dialogue.decision_support.max_inferences', 3));
  const decisionMaxTradeoffs = Math.max(0, numberConfig(config, 'dialogue.decision_support.max_tradeoffs', 2));
  const decisionMaxTokens = Math.max(100, numberConfig(config, 'dialogue.decision_support.max_tokens', 500));

  function now() {
    const value = clock.now();
    return value instanceof Date ? value : new Date(value);
  }

  function asProfile(raw, at) {
    if (raw && typeof raw === 'object' && Array.isArray(raw.genderPreference) &&
        Array.isArray(raw.answeredKeys) && raw.ageBand !== undefined) {
      return raw;
    }
    return toProfile(raw, { now: at || now() });
  }

  function qualityWeight(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0 || number > 1) return fallback;
    return number;
  }

  /** kb 判据 → 可判定条目（judge 是 kb 的枚举串；同时给 pass/fail 信号）。 */
  function toJudgeable(criterion, weightOverride) {
    return Object.freeze({
      id: criterion.id,
      group: criterion.group,
      type: criterion.type,
      svrStage: criterion.svr_stage,
      question: criterion.question,
      judge: criterion.judge,
      weight: qualityWeight(weightOverride, Number(criterion.weight_default)),
      probe: criterion.probe,
      passSignal: criterion.pass_signal,
      failSignal: criterion.fail_signal,
      unknownHandling: criterion.unknown_handling
    });
  }

  function criteriaFromPlan(plan, label) {
    if (!Array.isArray(plan)) throw new TypeError(`${label} must be an array of criteria`);
    const seen = new Set();
    const entries = [];
    for (const item of plan) {
      const id = typeof item === 'string' ? item : item && item.id;
      if (!kb.hasCriterion(id)) throw new TypeError(`${label} contains unknown criterion id: ${id}`);
      if (seen.has(id)) continue;
      seen.add(id);
      const criterion = kb.getCriterion(id);
      entries.push(toJudgeable(criterion, item && item.weight));
    }
    if (entries.length < 3 || entries.length > 5) {
      throw new RangeError(`${label} must contain 3-5 distinct criteria from kb (got ${entries.length})`);
    }
    return entries;
  }

  function requireRepos(feature) {
    if (!repos) {
      const error = new Error(`${feature} requires injected repositories`);
      error.code = 'VALIDATION_ERROR';
      throw error;
    }
  }

  function createBudget() {
    let used = 0;
    let calls = 0;
    return {
      add(tokens) { used += tokens; calls += 1; },
      get used() { return used; },
      get calls() { return calls; },
      exceeded() { return used >= tokenBudget; },
      snapshot() { return { tokens: used, calls, budget: tokenBudget }; }
    };
  }

  /** 单轮 LLM 调用：超时不抛异常，返回 {ok:false, reason}。 */
  async function callWithTimeout(request) {
    const started = Date.now();
    let timer = null;
    const timeout = new Promise(resolve => {
      timer = schedule(() => resolve({ ok: false, reason: 'timeout' }), roundTimeoutMs);
      if (!injectedTimers && timer && typeof timer.unref === 'function') timer.unref();
    });
    const call = Promise.resolve()
      .then(() => llm.complete(request))
      .then(value => ({ ok: true, value }))
      .catch(error => ({ ok: false, reason: 'error', error }));
    try {
      const outcome = await Promise.race([call, timeout]);
      if (timer) cancel(timer);
      logger.info('dialogue.llm_call', {
        purpose: request.purpose,
        ok: outcome.ok,
        elapsedMs: Date.now() - started
      });
      return outcome;
    } catch (error) {
      if (timer) cancel(timer);
      return { ok: false, reason: 'error', error };
    }
  }

  /**
   * 双分身单轮生成（两次调用，只替换「生成一句话」这一段）。
   *
   *   1) 内层判断 dialogue.inner_judge：temperature 0.2，responseFormat=json，
   *      产出 {extracted, judged, next_action, open_questions, intervention}；
   *   2) 外层表达 dialogue.outer_express：temperature 0.75，纯文本，
   *      把内层判定翻译成本轮说出口的话。
   *
   * 降级：内层失败 → 返回 {ok:false, reason}，由调用方按原有 consecutiveFailures 处理
   * （连续 2 次 → failed/timeout，verdict 为 null，不伪造结论）；
   * 外层失败 → 用内层 next_action 对应的兜底话术，本轮照常推进，不中断整轮。
   *
   * @returns {Promise<{ok:boolean, reason?:string,
   *   inner?:object, parsed?:object, utterance?:string,
   *   expressDegraded?:boolean, tokens?:number}>}
   */
  async function generateTurn({ context, pending, requestId, budget }) {
    const judgeRequest = prompts.innerJudge.build(context);
    const outJudge = await callWithTimeout({ ...judgeRequest, requestId });
    if (!outJudge.ok) return { ok: false, reason: outJudge.reason };

    const parsed = parseJson(outJudge.value) || {};
    const inner = toExpressInner(parsed);
    let tokens = estimateTokens(judgeRequest, outJudge.value);
    if (budget) budget.add(tokens);

    const peerUtterance = pending && typeof pending.answer === 'string' ? pending.answer : '';
    const expressRequest = prompts.outerExpress.build(
      expressPayload(inner, context.speaker, peerUtterance, context.selfProjection)
    );
    // 内层这一次可能刚好把预算顶爆：此时不再发外层请求（省一次真金白银），
    // 直接按「外层失败」降级为兜底话术，由调用方按 budget_exceeded 收尾。
    const overBudget = Boolean(budget && typeof budget.exceeded === 'function' && budget.exceeded());
    const outExpress = overBudget
      ? { ok: false, reason: 'budget' }
      : await callWithTimeout({ ...expressRequest, requestId });
    let utterance = outExpress.ok ? clipText(expressText(outExpress.value), 200) : null;
    let expressDegraded = false;
    if (outExpress.ok) {
      const expressTokens = estimateTokens(expressRequest, outExpress.value);
      tokens += expressTokens;
      if (budget) budget.add(expressTokens);
    }
    if (!utterance) {
      // 外层失败（超时/报错/空文本/预算已超）：回退到内层 next_action 的兜底话术，不崩整轮。
      expressDegraded = true;
      utterance = expressFallback(inner);
      logger.warn('dialogue.express_degraded', {
        reason: outExpress.ok ? 'empty_text' : outExpress.reason
      });
    }
    return { ok: true, inner, parsed, utterance, expressDegraded, tokens };
  }

  /**
   * 决策辅助的确定性兜底：任何异常都吞掉并返回 null，绝不影响 verdict 主链路。
   */
  function heuristicDecisionSupport({ messages, criteria, verdict, at } = {}) {
    if (!decisionSupportEnabled) return null;
    try {
      return buildHeuristicDecisionSupport({
        messages,
        criteria,
        verdict,
        at: at || now(),
        maxInferences: decisionMaxInferences,
        maxTradeoffs: decisionMaxTradeoffs
      });
    } catch (error) {
      logger.warn('dialogue.decision_support_heuristic_failed', { message: error && error.message });
      return null;
    }
  }

  /**
   * 决策辅助：LLM 优先，失败/预算不足/输出不合法一律回退 heuristic。
   * 只读 transcript + criteria，不参与 score / willingness / criteria 计算。
   */
  async function resolveDecisionSupport({ messages, criteria, verdict, budget, requestId, allowLlm = false } = {}) {
    if (!decisionSupportEnabled) return null;
    const fallback = () => heuristicDecisionSupport({ messages, criteria, verdict });
    if (!allowLlm) return fallback();
    if (!budget || typeof budget.exceeded !== 'function' || budget.exceeded()) {
      logger.info('dialogue.decision_support_budget_fallback');
      return fallback();
    }
    try {
      const request = {
        ...prompts.decisionSupport.build({ messages, criteria, verdict }),
        maxTokens: decisionMaxTokens
      };
      const outcome = await callWithTimeout({ ...request, requestId });
      if (!outcome.ok) {
        logger.warn('dialogue.decision_support_llm_failed', { reason: outcome.reason });
        return fallback();
      }
      budget.add(estimateTokens(request, outcome.value));
      const validated = validateDecisionSupport(parseJson(outcome.value), {
        messages,
        criteria,
        at: now(),
        source: 'llm',
        maxInferences: decisionMaxInferences,
        maxTradeoffs: decisionMaxTradeoffs
      });
      return validated || fallback();
    } catch (error) {
      logger.warn('dialogue.decision_support_failed', { message: error && error.message });
      return fallback();
    }
  }

  /** 只在非空时追加字段，保持旧 verdict 的深比较不变（无对话时不伪造 decisionSupport）。 */
  function withDecisionSupport(verdict, decisionSupport) {
    if (!verdict) return verdict;
    if (!decisionSupport) return verdict;
    return Object.freeze({ ...verdict, decisionSupport });
  }

  async function loadProfile(userId, fallback) {
    if (repos.profiles && typeof repos.profiles.getOwn === 'function') {
      const raw = await repos.profiles.getOwn(userId);
      if (raw) return toProfile(raw, { now: now() });
    }
    if (fallback) return toProfile(fallback, { now: now() });
    throw new Error(`profile not found for ${userId}`);
  }

  /**
   * 本人私有资料：近期记忆 + 指令 + 知识库摘录。
   * 仓储未实现时返回 null，对话照常跑（不因为新功能缺表而中断）。
   */
  async function loadOwnerContext(userId) {
    if (!repos.agent) return null;
    try {
      const unwrap = value => (Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : []));
      const [memories, instruction, knowledge] = await Promise.all([
        typeof repos.agent.listMemories === 'function'
          ? repos.agent.listMemories({ userId, limit: 8 })
          : [],
        typeof repos.agent.getInstruction === 'function' ? repos.agent.getInstruction({ userId }) : null,
        typeof repos.agent.listKnowledge === 'function'
          ? repos.agent.listKnowledge({ userId, limit: 3 })
          : []
      ]);
      const context = {
        memories: unwrap(memories)
          .map(item => (typeof item === 'string' ? item : item && item.text))
          .filter(text => typeof text === 'string' && text.trim())
          .slice(0, 8),
        instruction: instruction && typeof instruction.text === 'string' ? instruction.text.trim() : null,
        // 知识库只有解析完成的文本摘录才可注入；图片/文档未解析前不参与
        knowledge: unwrap(knowledge)
          .filter(item => item && item.status === 'parsed' && item.excerpt)
          .map(item => ({ name: item.name || '知识库文件', excerpt: String(item.excerpt).slice(0, 300) }))
          .slice(0, 3)
      };
      if (!context.memories.length && !context.instruction && !context.knowledge.length) return null;
      return context;
    } catch (error) {
      logger.warn('dialogue.owner_context_failed', { code: error && error.code });
      return null;
    }
  }

  /** 本人是否已在「我的分身 → 对话记录」里回了话（同一 match 的回问线程）。 */
  async function ownerHasAnswered(matchId, userId) {
    const agentRepo = repos.agent;
    if (!agentRepo || typeof agentRepo.findThreadByMatch !== 'function') return false;
    try {
      const thread = await agentRepo.findThreadByMatch({ userId, matchId });
      return Boolean(thread && thread.hasOwnerReply);
    } catch (error) {
      logger.warn('dialogue.owner_thread_check_failed', { matchId, code: error && error.code });
      return false;
    }
  }

  /**
   * 配对中分身缺本人资料 → 给本人留一条提问线程（「我的分身 → 对话记录」）。
   * 同匹配幂等；任何失败只记日志，不影响对话主链路。
   */
  async function enqueueOwnerQuestions({ matchId, userId, peerName, topics } = {}) {
    if (!Array.isArray(topics) || !topics.length) return null;
    const agentRepo = repos.agent;
    if (!agentRepo
      || typeof agentRepo.createThread !== 'function'
      || typeof agentRepo.appendThreadMessage !== 'function') return null;
    try {
      if (typeof agentRepo.findThreadByMatch === 'function') {
        const existing = await agentRepo.findThreadByMatch({ userId, matchId });
        if (existing) return existing;
      }
      const peer = peerName ? String(peerName).slice(0, 20) : '对方';
      const list = topics.slice(0, 3);
      const thread = await agentRepo.createThread({
        userId,
        matchId,
        origin: 'match',
        title: `和${peer}匹配时，分身想问你`
      });
      const content = `刚才和${peer}的分身聊到「${list.join('」「')}」，对方问得挺具体。可你之前没跟我提过这块，我没敢替你编。`
        + '直接跟我说你的真实想法就行；如果一个字都不想提，就回我「这点不回答」，我按你的意思处理。';
      await agentRepo.appendThreadMessage({
        userId,
        threadId: thread.id,
        role: 'agent',
        content,
        meta: { matchId, topics: list }
      });
      return thread;
    } catch (error) {
      logger.warn('dialogue.owner_questions_failed', {
        matchId, code: error && error.code, message: error && error.message ? String(error.message).slice(0, 120) : undefined
      });
      return null;
    }
  }

  function normalizeConsent(value, willingness) {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    // 旧提示词没有 consent：用最后一轮明确意愿（1）兜底，含糊不算同意。
    return willingness === 1;
  }

  function historySummary(messages) {
    if (!messages.length) return null;
    const parts = messages.slice(-8).map(item => {
      const who = item.speaker === 'a_agent' ? 'A' : item.speaker === 'b_agent' ? 'B' : '红娘';
      return `${who}: ${String(item.content || '').slice(0, 60)}`;
    });
    return parts.join(' | ').slice(0, historyChars);
  }

  function mergeJudgement(criteria, judgement) {
    if (!judgement || typeof judgement !== 'object') return false;
    const target = criteria.find(item => item.id === judgement.criterionId);
    if (!target) return false;
    if (target.result !== null && target.result !== undefined) return false; // 不覆盖已有结论
    target.result = normalizeResult(judgement.result);
    const note = sanitizeText(judgement.note, 40);
    if (note) target.note = note;
    return true;
  }

  async function runPair({ matchId, requestId } = {}) {
    requireRepos('runPair');
    if (!matchId) throw new Error('matchId is required');
    const match = await repos.matching.getMatch(matchId);
    if (!match) {
      const error = new Error('match not found');
      error.code = 'NOT_FOUND';
      throw error;
    }
    const userA = match.user_a || match.userA;
    const userB = match.user_b || match.userB;
    const criteriaSnapshot = match.criteria || {};
    const fallbackA = criteriaSnapshot.profiles && criteriaSnapshot.profiles.a ? criteriaSnapshot.profiles.a : null;
    const fallbackB = criteriaSnapshot.profiles && criteriaSnapshot.profiles.b ? criteriaSnapshot.profiles.b : null;
    const profileA = await loadProfile(userA, fallbackA);
    const profileB = await loadProfile(userB, fallbackB);
    const ownerA = await loadOwnerContext(userA);
    const ownerB = await loadOwnerContext(userB);

    const existing = await repos.dialogue.getSession(matchId);
    if (existing && existing.status === SESSION_STATUS.DONE && existing.verdict) {
      return {
        status: RUN_STATUS.DONE,
        rounds: existing.round_count || existing.roundCount || 0,
        verdict: existing.verdict,
        summary: existing.verdict.summary || null,
        agentConsent: existing.verdict.agentConsent || null,
        reused: true
      };
    }

    let plan = existing && existing.plan ? existing.plan : buildPlan({
      a: profileA,
      b: profileB,
      config,
      promptVersions: prompts.PROMPT_VERSIONS
    });
    const budget = createBudget();

    // 判据生成提示词：只用来在 kb 既有 ID 里调整顺序/裁剪，非法输出直接忽略。
    if (!existing && readConfig(config, 'dialogue.plan_via_llm', true) !== false) {
      const request = prompts.criteriaPlan.build({
        side: 'a2b',
        candidateCriteria: kb.orderedCriteria().slice(0, 10).map(item => ({
          id: item.id,
          svr_stage: item.svr_stage,
          type: item.type,
          weight_default: item.weight_default,
          question: item.question
        })),
        selfProjection: projectPeer(profileA, 'after_mutual'),
        peerProjection: projectPeer(profileB, 'after_mutual')
      });
      const outcome = await callWithTimeout({ ...request, requestId });
      if (outcome.ok) budget.add(estimateTokens(request, outcome.value));
      const parsed = outcome.ok ? parseJson(outcome.value) : null;
      if (parsed && Array.isArray(parsed.criteria)) {
        plan = applyPlanSuggestion(plan, parsed.criteria.map(item => item && item.id).filter(Boolean), {
          a: profileA,
          b: profileB
        });
      }
    }

    const validation = validatePlan(plan);
    if (!validation.ok) {
      const error = new Error(`invalid dialogue plan: ${validation.errors.join('; ')}`);
      error.code = 'INTERNAL';
      throw error;
    }

    const session = existing || await repos.dialogue.createSession({ matchId, plan });
    const sessionId = session.id || session.sessionId;
    if (typeof repos.matching.updateMatchStatus === 'function') {
      try {
        await repos.matching.updateMatchStatus({ matchId, status: MATCH_STATUSES.DIALOGUE_RUNNING, reason: null });
      } catch (error) {
        logger.warn('dialogue.match_status_failed', { code: error && error.code });
      }
    }

    const criteria = plan.criteria.map(item => ({ ...item, result: null, note: null }));
    const roundRecords = [];
    const interventions = [];
    const messages = [];
    const startedAt = now();
    let stopReason = null;
    let consecutiveFailures = 0;
    let lastFailureKind = null;
    let timedOutRounds = 0;

    // 判定配对：谁在上一轮问了哪条判据，这一轮就该由谁判对方的回答（asker 判回答）
    let lastAskedByA = null;
    let lastAskedByB = null;
    let lastAnswerFromB = null;
    let willingnessA = null;
    let willingnessB = null;
    let consentA = null;
    let consentB = null;
    const thinkingA = [];
    const thinkingB = [];
    const missingA = [];
    const missingB = [];
    const coachNotes = [];

    const selfA = projectPeer(profileA, 'after_mutual');
    const selfB = projectPeer(profileB, 'after_mutual');
    assertProjectionSafe(selfA);
    assertProjectionSafe(selfB);

    for (let round = 1; round <= maxRounds; round += 1) {
      if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }
      const criterionForA = criteria[(round - 1) % criteria.length];
      const criterionForB = criteria[round % criteria.length];
      const topicPlan = (plan.rounds || []).find(item => item.round === round);
      const topic = topicPlan && topicPlan.topicId ? kb.getTopic(topicPlan.topicId) : null;
      const summary = historySummary(messages);
      const record = { round, a: null, b: null };

      // A 分身：判定 B 上一轮对本方问题的回答（若有）+ 回答 B 上一问 + 提出本轮问题
      const pendingForA = lastAskedByA ? { criterionId: lastAskedByA, answer: lastAnswerFromB || '' } : null;
      lastAskedByA = criterionForA.id;
      const requestA = prompts.agentTurn.build({
        speaker: 'a_agent',
        round,
        selfProjection: selfA,
        peerProjection: selfB,
        criterion: criterionForA,
        topic,
        historySummary: summary,
        pending: pendingForA,
        ownerContext: ownerA,
        coachNotes
      });
      const outA = await generateTurn({
        context: {
          speaker: 'a_agent',
          round,
          selfProjection: selfA,
          peerProjection: selfB,
          criterion: criterionForA,
          topic,
          historySummary: summary,
          pending: pendingForA,
          ownerContext: ownerA,
          coachNotes
        },
        pending: pendingForA,
        requestId,
        budget
      });
      if (!outA.ok) {
        consecutiveFailures += 1;
        lastFailureKind = outA.reason === 'error' ? 'error' : 'timeout';
        if (lastFailureKind === 'timeout') timedOutRounds += 1;
        record.a = { timedOut: lastFailureKind === 'timeout', failed: lastFailureKind === 'error', signal: 'no_info', willingness: willingnessA };
        budget.add(Math.ceil((requestA.system.length + requestA.messages[0].content.length) / 2));
        if (consecutiveFailures >= 2) stopReason = lastFailureKind === 'error' ? RUN_STATUS.FAILED : RUN_STATUS.TIMEOUT;
      } else {
        consecutiveFailures = 0;
        const parsed = outA.parsed || {};
        const judgement = parseJudgement(parsed, criteria, pendingForA);
        if (judgement) mergeJudgement(criteria, judgement);
        mergeMissingTopics(missingA, parsed.missing_self);
        willingnessA = normalizeWillingness(parsed.willingness) ?? willingnessA;
        consentA = normalizeConsent(parsed.consent, willingnessA);
        const thinking = sanitizeText(parsed.thinking, 50);
        if (thinking) thinkingA.push({ round, text: thinking });
        const utterance = clipText(outA.utterance, 200) || '（本轮没有产出可读内容）';
        await repos.dialogue.appendMessage({ sessionId, round, speaker: SPEAKERS[0], content: utterance });
        messages.push({ round, speaker: SPEAKERS[0], content: utterance });
        record.a = {
          signal: parsed.signal || 'new_info',
          willingness: willingnessA,
          deflection: parsed.signal === 'deflect',
          utterance,
          criterionId: criterionForA.id,
          unresolved: sanitizeText(parsed.unresolved, 30)
        };
      }
      if (stopReason === RUN_STATUS.TIMEOUT || stopReason === RUN_STATUS.FAILED) break;
      if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }

      // B 分身：判定 A 本轮对本方上一问的回答（若有）+ 回答 A 本轮问题 + 提出本轮问题
      const pendingForB = lastAskedByB ? { criterionId: lastAskedByB, answer: record.a && record.a.utterance ? record.a.utterance : '' } : null;
      const requestB = prompts.agentTurn.build({
        speaker: 'b_agent',
        round,
        selfProjection: selfB,
        peerProjection: selfA,
        criterion: criterionForB,
        topic,
        historySummary: historySummary(messages),
        pending: pendingForB,
        ownerContext: ownerB,
        coachNotes
      });
      const outB = await generateTurn({
        context: {
          speaker: 'b_agent',
          round,
          selfProjection: selfB,
          peerProjection: selfA,
          criterion: criterionForB,
          topic,
          historySummary: historySummary(messages),
          pending: pendingForB,
          ownerContext: ownerB,
          coachNotes
        },
        pending: pendingForB,
        requestId,
        budget
      });
      if (!outB.ok) {
        consecutiveFailures += 1;
        lastFailureKind = outB.reason === 'error' ? 'error' : 'timeout';
        if (lastFailureKind === 'timeout') timedOutRounds += 1;
        record.b = { timedOut: lastFailureKind === 'timeout', failed: lastFailureKind === 'error', signal: 'no_info', willingness: willingnessB };
        budget.add(Math.ceil((requestB.system.length + requestB.messages[0].content.length) / 2));
        if (consecutiveFailures >= 2) stopReason = lastFailureKind === 'error' ? RUN_STATUS.FAILED : RUN_STATUS.TIMEOUT;
      } else {
        consecutiveFailures = 0;
        const parsed = outB.parsed || {};
        const judgement = parseJudgement(parsed, criteria, pendingForB);
        if (judgement) mergeJudgement(criteria, judgement);
        mergeMissingTopics(missingB, parsed.missing_self);
        willingnessB = normalizeWillingness(parsed.willingness) ?? willingnessB;
        consentB = normalizeConsent(parsed.consent, willingnessB);
        const thinking = sanitizeText(parsed.thinking, 50);
        if (thinking) thinkingB.push({ round, text: thinking });
        const utterance = clipText(outB.utterance, 200) || '（本轮没有产出可读内容）';
        await repos.dialogue.appendMessage({ sessionId, round, speaker: SPEAKERS[1], content: utterance });
        messages.push({ round, speaker: SPEAKERS[1], content: utterance });
        record.b = {
          signal: parsed.signal || 'new_info',
          willingness: willingnessB,
          deflection: parsed.signal === 'deflect',
          utterance,
          criterionId: criterionForB.id,
          unresolved: sanitizeText(parsed.unresolved, 30)
        };
        lastAskedByB = criterionForB.id;
        lastAnswerFromB = utterance;
      }
      if (stopReason === RUN_STATUS.TIMEOUT || stopReason === RUN_STATUS.FAILED) break;
      if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }

      roundRecords.push(record);

      // 缺本人资料 → 黑箱对话当场中断：先回问本人，拿到答复（包括「这点不回答」）再续。
      // 已经在「我的分身 → 对话记录」里回过话的一侧不再暂停，避免同一场反复卡住。
      const pendingOwners = [];
      if (missingA.length && !(await ownerHasAnswered(matchId, userA))) {
        pendingOwners.push({ userId: userA, peerName: profileB.displayName, topics: missingA.slice() });
      }
      if (missingB.length && !(await ownerHasAnswered(matchId, userB))) {
        pendingOwners.push({ userId: userB, peerName: profileA.displayName, topics: missingB.slice() });
      }
      if (pendingOwners.length) {
        await repos.dialogue.finishSession({
          matchId,
          status: SESSION_STATUS.PAUSED,
          rounds: roundRecords.length,
          verdict: null
        });
        for (const item of pendingOwners) {
          await enqueueOwnerQuestions({ matchId, userId: item.userId, peerName: item.peerName, topics: item.topics });
        }
        logger.info('dialogue.paused_waiting_owner', {
          matchId,
          round: roundRecords.length,
          owners: pendingOwners.map(item => (item.userId === userA ? 'a' : 'b')).join(',')
        });
        return {
          status: RUN_STATUS.PAUSED,
          rounds: roundRecords.length,
          verdict: null,
          summary: null,
          ownerQuestions: pendingOwners.map(item => ({ topics: item.topics })),
          tokens: budget.snapshot(),
          interventions: interventions.map(item => ({ ...item }))
        };
      }

      // 红娘静默监测：只在循环/低密度/重复三次/试探过多时给分身内部提示。
      // 不发言、不写对话记录；guidance 只注入后续轮次。
      const issue = detectDialogueIssue({ rounds: roundRecords, criteria, interventions });
      if (issue && interventions.length < maxInterventions && !budget.exceeded()) {
        const requestC = prompts.coach.build({
          kind: issue.kind,
          evidence: issue.evidence,
          plan: { criteria: criteria.map(item => ({ id: item.id, result: item.result })) },
          historySummary: historySummary(messages),
          rounds: round
        });
        const outC = await callWithTimeout({ ...requestC, requestId });
        if (outC.ok) budget.add(estimateTokens(requestC, outC.value));
        const coached = guardCoachReply(outC.ok ? parseJson(outC.value) : null, issue.kind);
        const entry = coachLogEntry({
          kind: issue.kind,
          evidence: issue.evidence,
          guidance: coached.guidance,
          needsHuman: coached.needsHuman,
          round,
          at: now()
        });
        interventions.push(entry);
        coachNotes.push(coached.guidance);
        while (coachNotes.length > coachMaxNotes) coachNotes.shift();
      }
    }

    const roundsPlayed = roundRecords.length;
    if (!stopReason && timedOutRounds >= maxRounds) stopReason = RUN_STATUS.TIMEOUT;
    if (!stopReason && roundsPlayed < minRounds) stopReason = RUN_STATUS.FAILED;

    if (stopReason === RUN_STATUS.BUDGET_EXCEEDED || stopReason === RUN_STATUS.TIMEOUT || stopReason === RUN_STATUS.FAILED) {
      await repos.dialogue.finishSession({
        matchId,
        status: SESSION_STATUS.FAILED,
        rounds: roundsPlayed,
        verdict: null
      });
      return {
        status: stopReason,
        rounds: roundsPlayed,
        verdict: null,
        summary: null,
        tokens: budget.snapshot(),
        interventions: interventions.map(item => ({ ...item })),
        reason: stopReason === RUN_STATUS.BUDGET_EXCEEDED ? 'token_budget_exceeded'
          : stopReason === RUN_STATUS.TIMEOUT ? 'round_timeout' : 'llm_failed'
      };
    }

    // 分身独立表态：双方都同意才触发红娘总结（各自理由不落 verdict，也不给对方看）。
    const mutualConsent = consentA === true && consentB === true;

    // 终局：只有双方都同意才让红娘做总结/理由卡；否则 summary 留空，不伪造结论。
    let verdictSource = 'llm';
    let parsedVerdict = null;
    if (mutualConsent && !budget.exceeded()) {
      const requestV = prompts.reasonCard.build({
        criteria: criteria.map(item => ({ ...item })),
        judgements: criteria.filter(item => item.note).map(item => ({ criterionId: item.id, result: item.result, note: item.note })),
        commonGrounds: profileCommonGrounds(profileA, profileB),
        unknowns: criteria.filter(item => item.result === null || item.result === undefined).map(item => item.id),
        transcriptSummary: historySummary(messages),
        selfProjection: selfA,
        peerProjection: selfB
      });
      const outV = await callWithTimeout({ ...requestV, requestId });
      if (outV.ok) {
        budget.add(estimateTokens(requestV, outV.value));
        parsedVerdict = parseJson(outV.value);
      } else {
        verdictSource = 'template';
      }
    } else {
      verdictSource = 'template';
    }

    if (parsedVerdict) {
      for (const judgement of parsedVerdict.judgements || []) mergeJudgement(criteria, judgement);
      if (typeof parsedVerdict.willingnessA === 'number' || typeof parsedVerdict.willingnessB === 'number') {
        // 判据层不允许模型改意愿分：只接受对话轮次里给出的 willingness
        logger.warn('dialogue.verdict_willingness_ignored');
      }
    }
    // 未判定的判据一律 unknown（不默认通过）
    for (const item of criteria) {
      if (item.result === null || item.result === undefined) item.result = CRITERION_RESULT.UNKNOWN;
    }

    const commonGrounds = [
      ...profileCommonGrounds(profileA, profileB),
      ...((parsedVerdict && Array.isArray(parsedVerdict.commonGrounds)) ? parsedVerdict.commonGrounds : [])
    ];

    const verdict = buildVerdict({
      criteria,
      willingness: { a: willingnessA, b: willingnessB },
      judgements: criteria.filter(item => item.note).map(item => ({ criterionId: item.id, result: item.result, note: item.note })),
      commonGrounds,
      uncertainty: parsedVerdict ? parsedVerdict.uncertainty : null,
      risks: parsedVerdict && Array.isArray(parsedVerdict.risks) ? parsedVerdict.risks : [],
      recommendation: parsedVerdict ? parsedVerdict.recommendation : null,
      conditions: parsedVerdict && Array.isArray(parsedVerdict.conditions) ? parsedVerdict.conditions : [],
      // 理由卡 LLM 失败（verdictSource=template）时用亲友口吻的确定性兜底，不让 summary 变成空模板。
      summary: parsedVerdict && typeof parsedVerdict.summary === 'string' && parsedVerdict.summary.trim()
        ? parsedVerdict.summary
        : (mutualConsent
          ? prompts.reasonCard.fallbackSummary({
            commonGrounds,
            unknownLabels: criteria
              .filter(item => item.result === CRITERION_RESULT.UNKNOWN)
              .map(item => item.question || item.group || item.id),
            passCount: criteria.filter(item => item.result === CRITERION_RESULT.PASS).length,
            total: criteria.length
          })
          : null),
      summarySuppressed: !mutualConsent,
      agentConsent: { a: consentA === true, b: consentB === true, mutual: mutualConsent },
      privateThinking: { a: thinkingA, b: thinkingB },
      meta: {
        verdictSource,
        rounds: roundsPlayed,
        tokens: budget.snapshot(),
        startedAt: startedAt.toISOString(),
        promptVersions: prompts.PROMPT_VERSIONS,
        kb: plan.kb || null,
        ownerQuestions: { a: missingA.slice(), b: missingB.slice() },
        interventions: interventions.map(item => ({ ...item }))
      }
    });

    // 决策辅助只追加字段：score / reasons / willingness / criteria 一律沿用上面的 verdict。
    // 只有双方分身都同意、红娘已触发总结时才生成，避免把未成立的匹配包装成结论。
    const decisionSupport = mutualConsent
      ? await resolveDecisionSupport({
        messages,
        criteria,
        verdict,
        budget,
        requestId,
        allowLlm: true
      })
      : null;
    const enrichedVerdict = withDecisionSupport(verdict, decisionSupport);

    await repos.dialogue.finishSession({
      matchId,
      status: SESSION_STATUS.DONE,
      rounds: roundsPlayed,
      verdict: enrichedVerdict
    });

    // P0 复核队列占位：只登记高风险/仅人工使用的推断；失败不影响对话主链路。
    try {
      if (repos.reviews && typeof repos.reviews.createItem === 'function') {
        const items = decisionSupportReviewItems({ matchId, userA, userB, decisionSupport });
        for (const item of items) await repos.reviews.createItem(item);
      }
    } catch (error) {
      logger.warn('dialogue.review_item_enqueue_failed', {
        matchId, code: (error && error.code) || 'unknown'
      });
    }

    // 缺资料回问本人：只在「分身确实没资料可答」时生成，软提示、不拦截约会。
    await enqueueOwnerQuestions({ matchId, userId: userA, peerName: profileB.displayName, topics: missingA });
    await enqueueOwnerQuestions({ matchId, userId: userB, peerName: profileA.displayName, topics: missingB });

    return {
      status: RUN_STATUS.DONE,
      rounds: roundsPlayed,
      verdict: enrichedVerdict,
      summary: mutualConsent ? enrichedVerdict.summary : null,
      tokens: budget.snapshot(),
      interventions: interventions.map(item => ({ ...item })),
      degraded: verdictSource !== 'llm',
      agentConsent: { a: consentA === true, b: consentB === true, mutual: mutualConsent }
    };
  }

  /**
   * 暂停后续跑：清掉本次暂停留下的会话与消息，重新开一场。
   * 本人的补充/拒答已经写进记忆，下一场会被 loadOwnerContext 带进去。
   */
  async function restartPair({ matchId, requestId } = {}) {
    requireRepos('restartPair');
    if (!matchId) throw new Error('matchId is required');
    if (typeof repos.dialogue.deleteSessionsForMatch !== 'function') {
      const error = new Error('dialogue repository does not support restart');
      error.code = 'NOT_IMPLEMENTED';
      throw error;
    }
    await repos.dialogue.deleteSessionsForMatch(matchId);
    return runPair({ matchId, requestId });
  }

  /**
   * 内层判定 → 判据结论（mergeJudgement 用）。
   * 内层契约用 judged[]（id + judge），这里兼容旧 judgmentOfPrevious 形态。
   */
  function parseJudgement(parsed, criteria, pending) {
    if (!parsed || typeof parsed !== 'object') return null;
    if (!pending || !pending.criterionId) return null;
    let raw = parsed.judgementOfPrevious;
    if (!raw || typeof raw !== 'object') {
      const entry = (Array.isArray(parsed.judged) ? parsed.judged : [])
        .find(item => item && typeof item === 'object' && item.id === pending.criterionId);
      raw = entry ? { criterionId: entry.id, result: entry.judge, note: null } : null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const criterionId = raw.criterionId || pending.criterionId;
    if (!criteria.some(item => item.id === criterionId)) return null;
    return { criterionId, result: normalizeResult(raw.result), note: raw.note };
  }

  async function getTranscript({ userId, matchId } = {}) {
    requireRepos('getTranscript');
    if (!userId) throw new Error('userId is required');
    const match = await repos.matching.getMatch(matchId);
    if (!match) {
      const error = new Error('match not found');
      error.code = 'NOT_FOUND';
      throw error;
    }
    const userA = match.user_a || match.userA;
    const userB = match.user_b || match.userB;
    if (userId !== userA && userId !== userB) {
      const error = new Error('not a participant');
      error.code = 'FORBIDDEN';
      throw error;
    }
    const session = await repos.dialogue.getSession(matchId);
    if (!session) return { messages: [], summary: null, thinking: [] };
    const rows = await repos.dialogue.listMessages({ sessionId: session.id, limit: 200 });
    const viewerSide = userId === userA ? 'a' : 'b';
    const verdict = session.verdict || null;
    return {
      // 红娘默认不出现在对话里；旧会话里残留的 moderator 消息也在这里过滤掉。
      messages: (rows || [])
        .filter(item => item.speaker !== 'moderator')
        .map(item => ({
          round: item.round,
          speaker: item.speaker,
          content: item.content,
          createdAt: item.created_at || item.createdAt || null
        })),
      summary: verdict ? verdict.summary : null,
      status: session.status,
      agentConsent: verdict && verdict.agentConsent ? verdict.agentConsent : null,
      thinking: verdict && verdict.privateThinking && Array.isArray(verdict.privateThinking[viewerSide])
        ? verdict.privateThinking[viewerSide]
        : []
    };
  }

  async function evaluate({ matchId } = {}) {
    requireRepos('evaluate');
    if (!matchId) throw new Error('matchId is required');
    const session = await repos.dialogue.getSession(matchId);
    if (!session) return null;
    return session.verdict || null;
  }

  /**
   * 判据前置（任务书 §2 planCriteria）：从 kb 判据库为「本方想看对方」挑 3~5 条可判定判据。
   * 每条含 {id, question, judge, weight}，judge 使用 kb 原样的枚举串，另附 pass/fail 信号。
   * @param {{selfProfile:object,targetProfile:object,config?:object}} input
   */
  function planCriteria({ selfProfile, targetProfile, config: overrideConfig } = {}) {
    if (!selfProfile || !targetProfile) throw new TypeError('planCriteria requires selfProfile and targetProfile');
    const at = now();
    const self = asProfile(selfProfile, at);
    const target = asProfile(targetProfile, at);
    const selected = selectCriteria({ a: self, b: target, config: overrideConfig || config }).slice(0, 5);
    if (selected.length < 3) throw new Error('kb criteria insufficient for a dialogue plan');
    return Object.freeze(selected.map(criterion => toJudgeable(criterion)));
  }

  /**
   * 双分身对话（纯函数式，可无仓储）：默认 9 轮（至少 min_rounds），A/B 各一次 + 红娘最多一次/类。
   * - 判据来自 planA/planB（各自 3~5 条，必须存在于 kb/data/criteria.json）；
   * - unknown 不通过；红娘不打分、不替用户表态、每次介入写 interventionLog；
   * - 预算 80000 token/对、单轮 30s（clock 驱动）；超预算立即出 verdict；
   * - 结果卡最多 3 条，含判据通过项 + 一个不确定项。
   *
   * @param {{a:object,b:object,planA?:Array,planB?:Array,matchId?:string,requestId?:string}} input
   */
  async function run({ a, b, planA, planB, matchId = null, requestId } = {}) {
    if (!a || !b) throw new TypeError('run requires a and b');
    const at = now();
    const profileA = asProfile(a, at);
    const profileB = asProfile(b, at);
    if (profileA.userId === profileB.userId) throw new TypeError('run requires two different users');

    const selfA = projectPeer(profileA, 'after_mutual');
    const selfB = projectPeer(profileB, 'after_mutual');
    assertProjectionSafe(selfA);
    assertProjectionSafe(selfB);

    const criteriaA = planA
      ? criteriaFromPlan(planA, 'planA')
      : planCriteria({ selfProfile: profileA, targetProfile: profileB });
    const criteriaB = planB
      ? criteriaFromPlan(planB, 'planB')
      : planCriteria({ selfProfile: profileB, targetProfile: profileA });

    // 结果集 = 双方判据的并集，上限 5；结果按判据 id 归档。
    const criteria = [];
    const byId = new Map();
    for (const entry of [...criteriaA, ...criteriaB]) {
      if (byId.has(entry.id) || criteria.length >= 5) continue;
      const record = {
        id: entry.id,
        group: entry.group,
        type: entry.type,
        question: entry.question,
        judge: entry.judge,
        weight: entry.weight,
        result: null,
        note: null
      };
      criteria.push(record);
      byId.set(entry.id, record);
    }
    const askA = criteriaA.filter(entry => byId.has(entry.id));
    const askB = criteriaB.filter(entry => byId.has(entry.id));
    // 并集被截到 5 条时，某一方的判据可能全部落在截断之外：退回用对方清单，避免空提问。
    const effAskA = askA.length ? askA : criteriaA;
    const effAskB = askB.length ? askB : (askA.length ? askA : criteriaB);

    const budget = createBudget();
    const turns = [];
    const roundRecords = [];
    const interventionLog = [];
    const messages = [];
    const commonGrounds = profileCommonGrounds(profileA, profileB);
    let willingnessA = null;
    let willingnessB = null;
    let consentA = null;
    let consentB = null;
    const thinkingA = [];
    const thinkingB = [];
    const missingA = [];
    const missingB = [];
    const coachNotes = [];
    const ownerA = a.ownerContext || null;
    const ownerB = b.ownerContext || null;
    let lastAskedByA = null;
    let lastAskedByB = null;
    let lastAnswerFromB = null;
    let stopReason = null;
    let consecutiveFailures = 0;
    let timedOutRounds = 0;
    let willingnessGapSeen = false;
    const startedAt = at;

    function recordJudgement(judgement) {
      if (!judgement || typeof judgement !== 'object') return null;
      const criterionId = judgement.criterionId;
      const target = byId.get(criterionId);
      if (!target || target.result !== null) return null;
      target.result = normalizeResult(judgement.result);
      const note = sanitizeText(judgement.note, 40);
      if (note) target.note = note;
      return { criterionId, result: target.result, note: target.note };
    }

    function parseTurnPayload(response, pending, criterion, speaker) {
      const parsed = parseJson(response) || {};
      // 兼容两种判定形态：旧 judgmentOfPrevious 与内层契约 judged[]
      let rawJudge = parsed.judgementOfPrevious;
      if ((!rawJudge || typeof rawJudge !== 'object') && pending && pending.criterionId) {
        const entry = (Array.isArray(parsed.judged) ? parsed.judged : [])
          .find(item => item && typeof item === 'object' && item.id === pending.criterionId);
        if (entry) rawJudge = { criterionId: entry.id, result: entry.judge, note: null };
      }
      const judgement = pending && pending.criterionId && rawJudge && typeof rawJudge === 'object' ? {
        criterionId: rawJudge.criterionId || pending.criterionId,
        result: rawJudge.result,
        note: rawJudge.note
      } : null;
      const merged = recordJudgement(judgement);
      const willingness = normalizeWillingness(parsed.willingness);
      const utterance = clipText(parsed.utterance, 200);
      return {
        speaker,
        content: utterance,
        criterionId: criterion.id,
        judgement: merged,
        willingness,
        consent: normalizeConsent(parsed.consent, willingness),
        thinking: sanitizeText(parsed.thinking, 50),
        signal: typeof parsed.signal === 'string' ? parsed.signal : 'new_info'
      };
    }

    async function callLlm(request) {
      let timer = null;
      const timeout = new Promise(resolve => {
        timer = schedule(() => resolve({ ok: false, reason: 'timeout' }), roundTimeoutMs);
        if (!injectedTimers && timer && typeof timer.unref === 'function') timer.unref();
      });
      const call = Promise.resolve()
        .then(() => llm.complete(request))
        .then(value => ({ ok: true, value }))
        .catch(error => ({ ok: false, reason: 'error', error }));
      try {
        return await Promise.race([call, timeout]);
      } finally {
        if (timer) cancel(timer);
      }
    }

    for (let round = 1; round <= maxRounds; round += 1) {
      if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }
      const criterionForA = effAskA[(round - 1) % effAskA.length];
      const criterionForB = effAskB[round % effAskB.length];
      const stageTopics = kb.topicsForStage(round <= 2 ? 'S' : 'V', { maxSensitive: 1 });
      const topic = stageTopics.length ? stageTopics[(round - 1) % stageTopics.length] : null;
      const roundRecord = { round, a: null, b: null };
      const summary = historySummary(messages);

      // A：判定 B 上一轮对本方问题的回答，再回答 B 上一问并提出本轮问题
      const pendingForA = lastAskedByA ? { criterionId: lastAskedByA, answer: lastAnswerFromB || '' } : null;
      lastAskedByA = criterionForA.id;
      const requestA = prompts.agentTurn.build({
        speaker: 'a_agent',
        round,
        selfProjection: selfA,
        peerProjection: selfB,
        criterion: criterionForA,
        topic,
        historySummary: summary,
        pending: pendingForA,
        ownerContext: ownerA,
        coachNotes
      });
      const outA = await generateTurn({
        context: {
          speaker: 'a_agent',
          round,
          selfProjection: selfA,
          peerProjection: selfB,
          criterion: criterionForA,
          topic,
          historySummary: summary,
          pending: pendingForA,
          ownerContext: ownerA,
          coachNotes
        },
        pending: pendingForA,
        requestId,
        budget
      });
      if (!outA.ok) {
        consecutiveFailures += 1;
        budget.add(Math.ceil((requestA.system.length + requestA.messages[0].content.length) / 2));
        turns.push({ round, speaker: 'a_agent', content: null, criterionId: criterionForA.id, judgement: null, signal: 'no_info', willingness: willingnessA, timedOut: outA.reason === 'timeout', failed: outA.reason === 'error' });
        roundRecord.a = { signal: 'no_info', timedOut: outA.reason === 'timeout', failed: outA.reason === 'error' };
        if (outA.reason === 'timeout') timedOutRounds += 1;
        if (consecutiveFailures >= 2) stopReason = outA.reason === 'timeout' ? RUN_STATUS.TIMEOUT : RUN_STATUS.FAILED;
      } else {
        consecutiveFailures = 0;
        const turn = parseTurnPayload({ json: outA.parsed }, pendingForA, criterionForA, 'a_agent');
        turn.content = outA.utterance;
        if (turn.willingness !== null) willingnessA = turn.willingness;
        if (typeof turn.consent === 'boolean') consentA = turn.consent;
        if (turn.thinking) thinkingA.push({ round, text: turn.thinking });
        turns.push({ round, speaker: 'a_agent', ...turn, timedOut: false, failed: false });
        messages.push({ round, speaker: SPEAKERS[0], content: turn.content || '（本轮没有产出可读内容）' });
        roundRecord.a = { signal: turn.signal, willingness: willingnessA, utterance: turn.content, criterionId: criterionForA.id };
      }
      if (stopReason) break;
      if (budget.exceeded()) { roundRecords.push(roundRecord); stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }

      // B：判定 A 本轮对本方上一问的回答，再回答 A 本轮问题
      const pendingForB = lastAskedByB ? { criterionId: lastAskedByB, answer: (roundRecord.a && roundRecord.a.utterance) || '' } : null;
      lastAskedByB = criterionForB.id;
      const requestB = prompts.agentTurn.build({
        speaker: 'b_agent',
        round,
        selfProjection: selfB,
        peerProjection: selfA,
        criterion: criterionForB,
        topic,
        historySummary: historySummary(messages),
        pending: pendingForB,
        ownerContext: ownerB,
        coachNotes
      });
      const outB = await generateTurn({
        context: {
          speaker: 'b_agent',
          round,
          selfProjection: selfB,
          peerProjection: selfA,
          criterion: criterionForB,
          topic,
          historySummary: historySummary(messages),
          pending: pendingForB,
          ownerContext: ownerB,
          coachNotes
        },
        pending: pendingForB,
        requestId,
        budget
      });
      if (!outB.ok) {
        consecutiveFailures += 1;
        budget.add(Math.ceil((requestB.system.length + requestB.messages[0].content.length) / 2));
        turns.push({ round, speaker: 'b_agent', content: null, criterionId: criterionForB.id, judgement: null, signal: 'no_info', willingness: willingnessB, timedOut: outB.reason === 'timeout', failed: outB.reason === 'error' });
        roundRecord.b = { signal: 'no_info', timedOut: outB.reason === 'timeout', failed: outB.reason === 'error' };
        if (outB.reason === 'timeout') timedOutRounds += 1;
        if (consecutiveFailures >= 2) stopReason = outB.reason === 'timeout' ? RUN_STATUS.TIMEOUT : RUN_STATUS.FAILED;
      } else {
        consecutiveFailures = 0;
        const turn = parseTurnPayload({ json: outB.parsed }, pendingForB, criterionForB, 'b_agent');
        turn.content = outB.utterance;
        if (turn.willingness !== null) willingnessB = turn.willingness;
        if (typeof turn.consent === 'boolean') consentB = turn.consent;
        if (turn.thinking) thinkingB.push({ round, text: turn.thinking });
        turns.push({ round, speaker: 'b_agent', ...turn, timedOut: false, failed: false });
        messages.push({ round, speaker: SPEAKERS[1], content: turn.content || '（本轮没有产出可读内容）' });
        roundRecord.b = { signal: turn.signal, willingness: willingnessB, utterance: turn.content, criterionId: criterionForB.id };
        lastAnswerFromB = turn.content;
      }
      if (stopReason) break;

      roundRecords.push(roundRecord);
      if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }

      // 红娘静默监测：只给分身内部提示，不进入 turns/messages。
      const issue = detectDialogueIssue({ rounds: roundRecords, criteria, interventions: interventionLog });
      if (issue && interventionLog.length < maxInterventions) {
        const requestC = prompts.coach.build({
          kind: issue.kind,
          evidence: issue.evidence,
          plan: { criteria: criteria.map(item => ({ id: item.id, result: item.result })) },
          historySummary: historySummary(messages),
          rounds: round
        });
        const outC = await callLlm({ ...requestC, requestId });
        if (outC.ok) budget.add(estimateTokens(requestC, outC.value));
        const coached = guardCoachReply(outC.ok ? parseJson(outC.value) : null, issue.kind);
        const entry = coachLogEntry({ kind: issue.kind, evidence: issue.evidence, guidance: coached.guidance, needsHuman: coached.needsHuman, round, at: now() });
        interventionLog.push(entry);
        coachNotes.push(coached.guidance);
        while (coachNotes.length > coachMaxNotes) coachNotes.shift();
        if (issue.kind === INTERVENTION_KIND.WILLINGNESS_GAP) willingnessGapSeen = true;
        if (budget.exceeded()) { stopReason = RUN_STATUS.BUDGET_EXCEEDED; break; }
      }

      // 意愿分歧：聊满 min_rounds（默认 9）再终止判定（5.2「终止判定」），避免提前下结论
      if (willingnessGapSeen && round >= minRounds) {
        stopReason = 'willingness_gap';
        break;
      }

      // 判据全部有结论且已满 min_rounds：可以收敛，不必耗满 maxRounds
      if (round >= minRounds && criteria.every(item => item.result !== null)) break;
    }

    // 未判定一律 unknown（不默认通过）
    for (const item of criteria) {
      if (item.result === null || item.result === undefined) item.result = CRITERION_RESULT.UNKNOWN;
    }

    const roundsPlayed = roundRecords.length;
    const infraFailure = stopReason === RUN_STATUS.TIMEOUT || stopReason === RUN_STATUS.FAILED;
    if (!stopReason && roundsPlayed < minRounds) stopReason = RUN_STATUS.TIMEOUT;
    if (!stopReason && timedOutRounds >= maxRounds) stopReason = RUN_STATUS.TIMEOUT;

    const tokens = budget.snapshot();
    const criteriaResults = criteria.map(item => Object.freeze({
      id: item.id,
      question: item.question,
      judge: item.judge,
      weight: item.weight,
      type: item.type,
      result: item.result,
      note: item.note
    }));
    const unresolved = criteria
      .filter(item => item.result === CRITERION_RESULT.UNKNOWN)
      .map(item => Object.freeze({ id: item.id, question: item.question, handling: kb.getCriterion(item.id).unknown_handling }));

    // 只有双方分身都同意，红娘才触发总结；否则不给 summary / 理由卡。
    const mutualConsent = consentA === true && consentB === true;
    let verdict = null;
    let reasonCard = null;
    if (!infraFailure) {
      // 给用户看的叙事 summary 走亲友口吻的确定性兜底模板（此路径不调 LLM），
      // 经 verdict.summary 一路带到 API 的 dialogue.summary。
      const summaryText = mutualConsent
        ? prompts.reasonCard.fallbackSummary({
          commonGrounds,
          unknownLabels: criteria
            .filter(item => item.result === CRITERION_RESULT.UNKNOWN)
            .map(item => item.question || item.group || item.id),
          passCount: criteria.filter(item => item.result === CRITERION_RESULT.PASS).length,
          total: criteria.length
        })
        : null;
      verdict = buildVerdict({
        criteria,
        willingness: { a: willingnessA, b: willingnessB },
        judgements: criteria.filter(item => item.note).map(item => ({ criterionId: item.id, result: item.result, note: item.note })),
        commonGrounds,
        uncertainty: null,
        risks: [],
        summary: summaryText,
        summarySuppressed: !mutualConsent,
        agentConsent: { a: consentA === true, b: consentB === true, mutual: mutualConsent },
        privateThinking: { a: thinkingA, b: thinkingB },
        meta: {
          source: 'deterministic',
          rounds: roundsPlayed,
          tokens,
          startedAt: startedAt.toISOString(),
          promptVersions: prompts.PROMPT_VERSIONS,
          kb: kb.meta(),
          interventions: interventionLog.map(item => ({ ...item }))
        }
      });
      reasonCard = mutualConsent ? buildReasonCard({ criteria, verdict, commonGrounds }) : null;
      // 确定性路径只挂 heuristic（不调 LLM），保证同输入同输出。
      if (mutualConsent) {
        verdict = withDecisionSupport(verdict, heuristicDecisionSupport({ messages, criteria, verdict, at: startedAt }));
      }
    }

    let status = RUN_STATUS.DONE;
    if (stopReason === RUN_STATUS.BUDGET_EXCEEDED) status = RUN_STATUS.BUDGET_EXCEEDED;
    else if (stopReason === RUN_STATUS.TIMEOUT) status = RUN_STATUS.TIMEOUT;
    else if (stopReason === RUN_STATUS.FAILED) status = RUN_STATUS.FAILED;

    return {
      status,
      matchId,
      rounds: roundsPlayed,
      turns,
      criteriaResults,
      criteria: criteriaResults,
      verdict,
      reasonCard,
      interventionLog,
      unresolved,
      tokens,
      reasonCardSource: reasonCard ? 'template' : null,
      promptVersions: prompts.PROMPT_VERSIONS,
      plan: Object.freeze({
        a: Object.freeze(criteriaA.map(item => ({ ...item }))),
        b: Object.freeze(criteriaB.map(item => ({ ...item })))
      })
    };
  }

  return Object.freeze({
    run,
    planCriteria,
    runPair,
    restartPair,
    getTranscript,
    evaluate,
    _internals: Object.freeze({ maxRounds, minRounds, tokenBudget, roundTimeoutMs, maxInterventions })
  });
}

/** 从画像投影里取可核对的共同点（不含高敏字段）。 */
function profileCommonGrounds(a, b) {
  const out = [];
  if (a.city && a.city === b.city) out.push(`都在${a.city}`);
  const sharedTags = a.tags.filter(tag => b.tags.includes(tag)).slice(0, 2);
  if (sharedTags.length) out.push(`共同标签：${sharedTags.join('、')}`);
  const sharedRelationship = a.relationshipStatus.filter(item => b.relationshipStatus.includes(item));
  if (sharedRelationship.length) out.push(`都写了${sharedRelationship[0]}`);
  return out;
}

module.exports = Object.freeze({ createDialogueEngine, profileCommonGrounds, estimateTokens, parseJson, assertProjectionSafe, clipText });
