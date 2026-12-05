'use strict';

/**
 * 确定性 mock LLM（集成线）
 * ------------------------------------------------------------------
 * 只实现契约 §11.1 的 `llm.complete({ messages, purpose, ... })`，按 purpose
 * 返回合法 JSON。**绝不联网**、不读环境密钥、不写文件、不使用随机数与当前时间，
 * 同一输入永远得到同一输出（E2E 可复跑）。
 *
 * 启用方式：`LLM_PROVIDER=mock`（见 backend/bootstrap/runtime.cjs）。
 *
 * purpose 覆盖：
 *   - onboarding_turn       资料收集单轮（reply + 空 extractedFields，抽取交给 Lane B 规则）
 *   - dialogue.criteria_plan 判据排序建议（返回空数组 = 保留 Lane C 的确定性 plan）
 *   - dialogue.agent_turn   双分身单轮（旧：一次调用，保留兼容）
 *   - dialogue.inner_judge  双分身内层判断（两次调用的第 1 次，结构化 JSON）
 *   - dialogue.outer_express 双分身外层表达（两次调用的第 2 次，纯文本）
 *   - dialogue.moderator    红娘介入（不含分数、不使用夸张词，能过 guard）
 *   - dialogue.reason_card  理由卡（逐条判据结论 + 共同点 + 一个不确定性）
 *   - dialogue.decision_support 决策辅助（引用原话的推测 + 一条权衡提示）
 *   - 其他 purpose          返回 `{ ok: true }`，不抛错、不编造业务数据
 *
 * 返回值形状与 backend/llm/client.cjs 一致：{ text, json, usage, model }。
 */

const MODEL = 'mock-llm@1';
const DEFAULT_USAGE = Object.freeze({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 32 });

const ONBOARDING_REPLIES = Object.freeze([
  '好，记下了。再多说一点具体的例子会更好，比如你平时一周大概怎么安排？',
  '明白。那你希望对方在哪些事情上和你比较接近？',
  '了解。还有什么是你不太想妥协的？说一条最关键的就够。',
  '收到。工作之外，你最近的精力主要花在什么上面？',
  '好的。到这里差不多了，如果还有想补充的可以直接说，否则我们可以去确认资料。'
]);

function hash(text) {
  let h = 0;
  const value = String(text || '');
  for (let index = 0; index < value.length; index += 1) {
    h = (h * 31 + value.charCodeAt(index)) % 1000003;
  }
  return h;
}

function json(payload, usage) {
  return {
    text: JSON.stringify(payload),
    json: payload,
    usage: Object.assign({}, DEFAULT_USAGE, usage || {}),
    model: MODEL
  };
}

function firstUserContent(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index] && messages[index].role === 'user' && typeof messages[index].content === 'string') {
      return messages[index].content;
    }
  }
  return typeof (request && request.system) === 'string' ? request.system : '';
}

function criteriaIdsIn(text) {
  const ids = new Set();
  const regex = /(C\d{2})/g;
  let match = regex.exec(text);
  while (match) {
    ids.add(match[1]);
    match = regex.exec(text);
  }
  return [...ids];
}

function parseRound(text) {
  const match = /第\s*(\d+)\s*轮/.exec(text);
  return match ? Number(match[1]) : 1;
}

function parseAsksCriterion(text) {
  const match = /本轮要问的判据：(C\d{2})/.exec(text);
  return match ? match[1] : null;
}

function parsePending(text) {
  const match = /上一轮对方对判据 (C\d{2}) 的回答：([^\n]*)/.exec(text);
  if (!match) return null;
  return { criterionId: match[1], answer: match[2] || '' };
}

function parseCommonGrounds(text) {
  const match = /已知共同点（来自资料）：([^\n]*)/.exec(text);
  if (!match || !match[1]) return [];
  return match[1].split('；').map(item => item.trim()).filter(Boolean).slice(0, 3);
}

function onboardingTurn(request) {
  const content = firstUserContent(request);
  const reply = ONBOARDING_REPLIES[hash(content) % ONBOARDING_REPLIES.length];
  // 抽取完全交给 Lane B 的规则抽取；mock 不编造字段，避免污染草稿。
  return json({
    reply,
    extractedFields: {},
    nextQuestion: null,
    openQuestions: [],
    stateHint: null,
    kbGaps: []
  }, { total_tokens: 60 });
}

function agentTurn(request) {
  const content = firstUserContent(request);
  const isA = content.includes('你是 A 的分身');
  const side = isA ? 'A' : 'B';
  const round = parseRound(content);
  const asksCriterion = parseAsksCriterion(content);
  const pending = parsePending(content);

  const asks = asksCriterion || (round % 2 === 0 ? 'C04' : 'C02');
  const utterance = isA
    ? `第${round}轮：${asks} 这点我平时会提前说清楚计划，临时变化也会先讲一声。你遇到变动一般怎么处理？`
    : `第${round}轮：${asks} 我这边也差不多，重要的事情会先说，不会临时消失。那你会提前多久约定？`;

  return json({
    utterance,
    asksCriterion: asks,
    judgementOfPrevious: pending
      ? { criterionId: pending.criterionId, result: 'pass', note: '对方给了具体做法' }
      : null,
    willingness: 1,
    signal: 'new_info',
    unresolved: null,
    side
  }, { total_tokens: 80 });
}

/**
 * 内层判断（两次调用的第 1 次）：只产出结构化判定，不产出话术。
 * 从 prompt 文本解析轮次 / 待判定判据 / 说话人，保证 E2E 可复跑。
 */
function innerJudge(request) {
  const content = firstUserContent(request);
  const isA = content.includes('你是 A 的分身');
  const round = parseRound(content);
  const pending = parsePending(content);
  return json({
    extracted: [],
    judged: pending
      ? [{
        id: pending.criterionId,
        judge: 'pass',
        weight: 0.9,
        evidence: `第${round}轮｜对方给了具体做法`,
        confidence: 'mid',
        performance_risk: false
      }]
      : [],
    next_action: 'followup',
    open_questions: ['临时变动一般怎么处理'],
    intervention: null,
    side: isA ? 'A' : 'B'
  }, { total_tokens: 90 });
}

/**
 * 外层表达（两次调用的第 2 次）：只返回纯文本。
 * 刻意不用 json() —— 外层输出就是字符串，工程侧不解析。
 */
function outerExpress(request) {
  const content = firstUserContent(request);
  const isA = !content.includes('"speaker":"b_agent"');
  const round = parseRound(content) || 1;
  const reply = isA
    ? `第${round}轮：我平时会提前说清楚计划，临时变化也会先讲一声。你遇到变动一般怎么处理？`
    : `第${round}轮：我这边也差不多，重要的事情会先说。那你会提前多久约定？`;
  return {
    text: reply,
    json: null,
    usage: Object.assign({}, DEFAULT_USAGE, { total_tokens: 70 }),
    model: MODEL
  };
}

function moderator(request) {
  const content = firstUserContent(request);
  const ids = criteriaIdsIn(content);
  const focus = ids[0] || '这一点';
  return json({
    message: `关于 ${focus}，两边都还没说到具体做法，先记为待确认，见面时再核对一次。`,
    followUp: '见面时确认一次具体安排',
    needsHuman: true
  }, { total_tokens: 70 });
}

function reasonCard(request) {
  const content = firstUserContent(request);
  const judgementSection = (/- (C\d{2}):\s*([a-z]+)/g);
  const judgements = [];
  let match = judgementSection.exec(content);
  while (match) {
    judgements.push({ criterionId: match[1], result: match[2] === 'fail' ? 'fail' : 'pass', note: '双方说法一致' });
    match = judgementSection.exec(content);
  }
  if (judgements.length === 0) {
    for (const id of criteriaIdsIn(content)) {
      judgements.push({ criterionId: id, result: 'pass', note: '双方说法一致' });
    }
  }
  const commonGrounds = parseCommonGrounds(content);
  return json({
    judgements,
    commonGrounds: commonGrounds.length > 0 ? commonGrounds : ['都愿意把安排提前说清楚'],
    uncertainty: '对家庭安排的细节还没聊透，建议见面时确认',
    risks: [],
    summary: '几个关键问题上双方说法一致，细节仍待见面确认'
  }, { total_tokens: 90 });
}

/** 解析 prompt 里「标签（JSON）：<单行 JSON>」。 */
function parseJsonLine(text, label) {
  const match = new RegExp(label + '（JSON）：([^\\n]+)').exec(text);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 决策辅助：优先用 request.context（引擎直接传），否则从 prompt 文本里解出 transcript/criteria。 */
function decisionSupport(request) {
  const ctx = request && request.context ? request.context : {};
  let criteria = Array.isArray(ctx.criteria) ? ctx.criteria : null;
  let messages = Array.isArray(ctx.messages) ? ctx.messages : null;
  if (!messages) {
    const content = firstUserContent(request);
    messages = parseJsonLine(content, '对话记录') || [];
    criteria = criteria || parseJsonLine(content, '判据结果') || [];
  }
  const agents = messages.filter(item => item
    && (item.speaker === 'a_agent' || item.speaker === 'b_agent')
    && typeof item.content === 'string' && item.content);

  const inferences = [];
  const seenSubject = new Set();
  for (const message of agents) {
    if (inferences.length >= 2) break;
    const subject = message.speaker === 'a_agent' ? 'a' : 'b';
    if (seenSubject.has(subject)) continue;
    seenSubject.add(subject);
    const round = Number.isFinite(Number(message.round)) ? Number(message.round) : 0;
    inferences.push({
      id: `inf_${inferences.length + 1}`,
      subject,
      label: '表达方式',
      hypothesis: '可能倾向于把具体安排说清楚（推测）',
      evidence: [{ round, speaker: message.speaker, quote: message.content.slice(0, 80) }],
      confidence: 'medium',
      sensitivity: 'normal',
      decisionUse: 'informational',
      notFact: true
    });
  }

  const unknown = criteria.filter(item => item && (item.result === 'unknown' || item.result === null || item.result === undefined));
  const passes = criteria.filter(item => item && item.result === 'pass');
  const tradeoffs = [];
  if (unknown.length) {
    tradeoffs.push({
      id: 'td_1',
      type: 'information_gap',
      severity: unknown.length >= 2 ? 'medium' : 'low',
      summary: '还有关键信息没聊清楚，见面之前建议先确认。',
      criteriaIds: unknown.map(item => item.id).filter(Boolean).slice(0, 5),
      evidence: [],
      notFact: true
    });
  } else if (passes.length) {
    tradeoffs.push({
      id: 'td_1',
      type: 'compensating_strength',
      severity: 'low',
      summary: '至少有一处双方说法一致，可以作为参考之一。',
      criteriaIds: passes.map(item => item.id).filter(Boolean).slice(0, 5),
      evidence: [],
      notFact: true
    });
  }

  return json({ inferences, tradeoffs }, { total_tokens: 100 });
}

/**
 * @param {{logger?:object, model?:string}} [options]
 * @returns {{complete:Function, calls:Array, reset:Function, provider:'mock'}}
 */
function createMockLlm(options) {
  const opts = options || {};
  const logger = opts.logger || null;
  const calls = [];

  async function complete(request) {
    const input = request || {};
    const purpose = typeof input.purpose === 'string' ? input.purpose : 'unknown';
    if (calls.length < 5000) {
      calls.push({ purpose, at: calls.length });
    }
    let response;
    if (purpose === 'onboarding_turn') response = onboardingTurn(input);
    else if (purpose === 'dialogue.criteria_plan') response = json({ criteria: [] }, { total_tokens: 40 });
    else if (purpose === 'dialogue.agent_turn') response = agentTurn(input);
    else if (purpose === 'dialogue.inner_judge') response = innerJudge(input);
    else if (purpose === 'dialogue.outer_express') response = outerExpress(input);
    else if (purpose === 'dialogue.moderator') response = moderator(input);
    else if (purpose === 'dialogue.reason_card') response = reasonCard(input);
    else if (purpose === 'dialogue.decision_support') response = decisionSupport(input);
    else response = json({ ok: true }, { total_tokens: 8 });

    if (logger && typeof logger.debug === 'function') {
      logger.debug('llm.mock', { purpose, model: MODEL });
    }
    return response;
  }

  return {
    provider: 'mock',
    model: MODEL,
    calls,
    complete,
    reset() { calls.length = 0; }
  };
}

module.exports = { createMockLlm, MODEL, ONBOARDING_REPLIES };
