'use strict';

/**
 * 决策辅助（decisionSupport）：只在 verdict 上追加「证据化推测 + 权衡提示」。
 *
 * 契约（方向 B）：不改 score / reasons / willingness / criteria / accept-decline / 匹配状态机。
 * 推断一律 notFact=true，敏感项只做 human_review_only 提示，不参与任何决策计算。
 * 本模块是纯函数（无 IO、无时钟、无随机数）：同输入必得同输出，便于快照与复跑。
 */

const VERSION = 1;
const DISCLAIMER = '以下是 AI 依据分身对话的推测，不是事实，仅供你本人判断，不影响是否见面。';
const DEFAULT_MAX_INFERENCES = 3;
const DEFAULT_MAX_TRADEOFFS = 2;
const MAX_EVIDENCE_PER_ITEM = 3;
const MAX_QUOTE_CHARS = 80;
const AGENT_SPEAKER = Object.freeze({ a: 'a_agent', b: 'b_agent' });

const { CONFIDENCE, SEVERITY, SENSITIVITY, DECISION_USE } = require('./constants.cjs');

/** 关键词组：顺序即优先级（越靠前越先占推断名额）。 */
const KEYWORD_GROUPS = Object.freeze([
  Object.freeze({
    key: 'career',
    label: '职业投入度',
    keywords: ['创业', '加班', '出差', '事业', '晋升', '工作很忙'],
    hypothesis: '可能把工作放在较高优先级（推测）'
  }),
  Object.freeze({
    key: 'family',
    label: '家庭观念',
    keywords: ['孩子', '父母', '家里', '抱俩', '结婚', '生育', '家庭分工'],
    hypothesis: '可能对家庭分工或生育节奏有较明确期待（推测）',
    sensitivity: 'high'
  }),
  Object.freeze({
    key: 'relocation',
    label: '异地与搬迁意愿',
    keywords: ['搬家', '换城市', '异地', '来上海', '去杭州', '离开当前城市'],
    hypothesis: '可能对搬迁持开放或保留态度（推测）'
  }),
  Object.freeze({
    key: 'finance',
    label: '消费与财务优先级',
    keywords: ['消费', '存钱', '花钱', '买房', '买车', '旅行预算'],
    hypothesis: '可能对消费与财务优先级有自己的排序（推测）'
  }),
  Object.freeze({
    key: 'conflict',
    label: '冲突处理方式',
    keywords: ['吵架', '冷战', '沟通', '生气', '矛盾'],
    hypothesis: '可能偏向沟通或回避（推测）'
  }),
  Object.freeze({
    key: 'boundary',
    label: '边界感',
    keywords: ['前任', '查手机', '报备', '隐私', '异性朋友'],
    hypothesis: '可能对边界有明确期待（推测）'
  })
]);

/** 敏感主题：命中即降级为「只给人看」，且不得出现具体数值。 */
const SENSITIVE_TOPICS = Object.freeze(['收入', '工资', '年薪', '健康', '疾病', '宗教', '民族', '性史', '怀孕']);

const CONTACT_PATTERNS = Object.freeze([
  /\b1[3-9]\d{9}\b/, // 手机号
  /\b\d{3,4}-\d{7,8}\b/, // 座机
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // 邮箱
  /微信|wechat|weixin|vx号|wx号/i,
  /电话|手机号|手机号码|联系方式|二维码|扫码|身份证/
]);

const FIRST_PERSON = /我|本人/;
const ABSOLUTE_OR_PLAN = /必须|一定|总是|计划|希望/;
const AMOUNT_PATTERN = /\d+(?:[.,]\d+)*\s*(?:元|块|万|千|k|K|w|W|RMB|rmb|人民币)/;
const SPECULATION_MARK = /推测|可能/;
const SUMMARY_BANNED = /匹配度|成功率|分值|打分|分数|百分|accept|decline|建议你/i;

const CONFIDENCE_VALUES = Object.freeze(Object.values(CONFIDENCE));
const SEVERITY_VALUES = Object.freeze(Object.values(SEVERITY));
const SENSITIVITY_VALUES = Object.freeze(Object.values(SENSITIVITY));
const DECISION_USE_VALUES = Object.freeze(Object.values(DECISION_USE));

function toDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value.getTime());
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return new Date();
}

function clampCount(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.floor(number);
}

function isAgentMessage(message) {
  return Boolean(message) && (message.speaker === AGENT_SPEAKER.a || message.speaker === AGENT_SPEAKER.b);
}

function normalizeRound(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function hasContactInfo(text) {
  if (typeof text !== 'string' || !text) return false;
  return CONTACT_PATTERNS.some(pattern => pattern.test(text));
}

function maskNumbers(text) {
  return String(text).replace(/\d+(?:[.,]\d+)*/g, '**');
}

function hitSensitiveTopic(text) {
  if (typeof text !== 'string' || !text) return false;
  return SENSITIVE_TOPICS.some(word => text.includes(word));
}

function confidenceOf(text) {
  const firstPerson = FIRST_PERSON.test(text);
  if (firstPerson && ABSOLUTE_OR_PLAN.test(text)) return 'high';
  return 'medium';
}

function criterionLabel(criterion) {
  return criterion.group || criterion.question || criterion.id;
}

/**
 * 启发式：从 transcript 里抽取可引用的隐性推断 + 由判据结果生成权衡提示。
 * @param {{messages?:Array,criteria?:Array,verdict?:object,at?:Date|string,maxInferences?:number,maxTradeoffs?:number}} input
 * @returns {object|null}
 */
function buildHeuristicDecisionSupport(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const criteria = Array.isArray(input.criteria) ? input.criteria : [];
  const at = toDate(input.at);
  const maxInferences = clampCount(input.maxInferences, DEFAULT_MAX_INFERENCES);
  const maxTradeoffs = clampCount(input.maxTradeoffs, DEFAULT_MAX_TRADEOFFS);

  const raw = {
    version: VERSION,
    disclaimer: DISCLAIMER,
    source: 'heuristic',
    generatedAt: at.toISOString(),
    inferences: [],
    tradeoffs: buildHeuristicTradeoffs(criteria, messages)
  };

  const used = new Set();
  for (const message of messages) {
    if (!isAgentMessage(message)) continue;
    const content = String(message.content || '');
    if (!content || hasContactInfo(content)) continue;
    const subject = message.speaker === AGENT_SPEAKER.a ? 'a' : 'b';
    for (const group of KEYWORD_GROUPS) {
      if (raw.inferences.length >= maxInferences) break;
      const key = `${subject}:${group.key}`;
      if (used.has(key)) continue;
      if (!group.keywords.some(word => content.includes(word))) continue;
      used.add(key);

      const quote = content.slice(0, MAX_QUOTE_CHARS);
      const amount = group.key === 'finance' && /\d/.test(quote);
      const high = group.sensitivity === 'high' || amount || hitSensitiveTopic(quote);
      raw.inferences.push({
        id: `inf_${raw.inferences.length + 1}`,
        subject,
        label: group.label,
        hypothesis: amount ? `${group.hypothesis}（涉及金额已打码为 **）` : group.hypothesis,
        evidence: [{ round: normalizeRound(message.round), speaker: message.speaker, quote }],
        confidence: confidenceOf(content),
        sensitivity: high ? 'high' : 'normal',
        decisionUse: high ? 'human_review_only' : 'informational',
        notFact: true
      });
    }
  }

  return validateDecisionSupport(raw, {
    messages,
    criteria,
    at,
    source: 'heuristic',
    maxInferences,
    maxTradeoffs
  });
}

/** 权衡提示：只描述冲突/信息缺口/补偿性契合，不出现分数、百分比、match 建议。 */
function buildHeuristicTradeoffs(criteria, messages) {
  const items = [];
  const push = (type, severity, summary, criteriaIds) => {
    items.push({
      id: `td_${items.length + 1}`,
      type,
      severity,
      summary,
      criteriaIds,
      evidence: evidenceForCriteria(criteriaIds, criteria, messages),
      notFact: true
    });
  };

  const gateFails = criteria.filter(item => item.type === 'gate' && item.result === 'fail');
  for (const item of gateFails) {
    push('conflict', 'high',
      `「${criterionLabel(item)}」是硬性条件，两边说法对不上，能不能接受只能由你自己判断。`,
      [item.id]);
  }

  const softFails = criteria.filter(item => item.type !== 'gate' && item.result === 'fail');
  for (const item of softFails) {
    push('conflict', 'medium',
      `「${criterionLabel(item)}」上两边说法不一致，怎么取舍 AI 不替你决定。`,
      [item.id]);
  }

  const unknown = criteria.filter(item => item.result === null || item.result === undefined || item.result === 'unknown');
  if (unknown.length >= 2) {
    push('information_gap', 'medium',
      '还有多条关键信息没聊清楚，见面之前建议先把这些问明白。',
      unknown.map(item => item.id));
  } else if (unknown.length === 1) {
    push('information_gap', 'low',
      '还有一条关键信息没聊清楚，可以先问清楚再定。',
      [unknown[0].id]);
  }

  const passes = criteria.filter(item => item.result === 'pass');
  const strongPasses = passes.filter(item => Number(item.weight) >= 0.7);
  if (strongPasses.length >= 2) {
    push('compensating_strength', 'medium',
      '在高权重的问题上双方说法一致，但这不能抵消上面提到的冲突或缺口。',
      strongPasses.map(item => item.id));
  } else if (passes.length) {
    push('compensating_strength', 'low',
      '至少有一处双方说法一致，可以作为判断的参考之一。',
      passes.map(item => item.id));
  }

  return items;
}

/** 权衡证据只引用「判据说明原文出现过的消息」，找不到就留空数组（不编造）。 */
function evidenceForCriteria(criteriaIds, criteria, messages) {
  const transcript = messages.filter(isAgentMessage);
  for (const id of criteriaIds) {
    const criterion = criteria.find(item => item.id === id);
    const note = criterion && typeof criterion.note === 'string' ? criterion.note.trim() : '';
    if (!note) continue;
    const hit = transcript.find(item => {
      const content = String(item.content || '');
      return content.includes(note) && !hasContactInfo(content);
    });
    if (hit) {
      return [{ round: normalizeRound(hit.round), speaker: hit.speaker, quote: String(hit.content).slice(0, MAX_QUOTE_CHARS) }];
    }
  }
  return [];
}

/**
 * 校验/归一化任意（LLM 或启发式）输出：条数上限、枚举归一、notFact 强制 true、
 * 证据必须是 transcript 子串、敏感项强制 high/human_review_only、数字打码、丢弃联系方式。
 * 空对话（无 a_agent/b_agent 消息）返回 null。
 * @param {object} raw
 * @param {{messages?:Array,criteria?:Array,at?:Date|string,source?:string,maxInferences?:number,maxTradeoffs?:number}} options
 * @returns {object|null}
 */
function validateDecisionSupport(raw, options = {}) {
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const criteria = Array.isArray(options.criteria) ? options.criteria : [];
  const at = toDate(options.at);
  const maxInferences = clampCount(options.maxInferences, DEFAULT_MAX_INFERENCES);
  const maxTradeoffs = clampCount(options.maxTradeoffs, DEFAULT_MAX_TRADEOFFS);
  const transcript = messages.filter(isAgentMessage);
  if (!transcript.length) return null;
  if (!raw || typeof raw !== 'object') return null;

  const source = raw.source === 'llm' || raw.source === 'heuristic'
    ? raw.source
    : (options.source === 'llm' ? 'llm' : 'heuristic');
  const generatedAt = validIso(raw.generatedAt) ? new Date(raw.generatedAt).toISOString() : at.toISOString();

  const inferences = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.inferences) ? raw.inferences : []) {
    if (inferences.length >= maxInferences) break;
    const normalized = normalizeInference(item, transcript);
    if (!normalized) continue;
    const key = `${normalized.subject}|${normalized.label}|${normalized.evidence[0].quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    inferences.push({ ...normalized, id: `inf_${inferences.length + 1}` });
  }

  const tradeoffs = [];
  for (const item of Array.isArray(raw.tradeoffs) ? raw.tradeoffs : []) {
    if (tradeoffs.length >= maxTradeoffs) break;
    const normalized = normalizeTradeoff(item, transcript, criteria);
    if (!normalized) continue;
    tradeoffs.push({ ...normalized, id: `td_${tradeoffs.length + 1}` });
  }

  return deepFreeze({
    version: VERSION,
    disclaimer: DISCLAIMER,
    source,
    generatedAt,
    inferences,
    tradeoffs
  });
}

function validIso(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(new Date(value).getTime());
}

function normalizeInference(item, transcript) {
  if (!item || typeof item !== 'object') return null;
  const subject = item.subject === 'b' ? 'b' : item.subject === 'a' ? 'a' : null;
  if (!subject) return null;
  const label = typeof item.label === 'string' ? item.label.trim().slice(0, 20) : '';
  let hypothesis = typeof item.hypothesis === 'string' ? item.hypothesis.trim().slice(0, 120) : '';
  if (!label || !hypothesis) return null;
  // 事实与推测必须能分开：模型漏写「推测/可能」时补上，避免被读成事实。
  if (!SPECULATION_MARK.test(hypothesis)) hypothesis = `${hypothesis}（推测）`.slice(0, 120);

  const speaker = AGENT_SPEAKER[subject];
  const evidence = [];
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    if (evidence.length >= MAX_EVIDENCE_PER_ITEM) break;
    const normalized = normalizeEvidence(entry, transcript, speaker);
    if (normalized) evidence.push(normalized);
  }
  if (!evidence.length) return null;

  const sensitiveText = [label, hypothesis, ...evidence.map(entry => entry.quote)].join('\n');
  let sensitivity = SENSITIVITY_VALUES.includes(item.sensitivity) ? item.sensitivity : 'normal';
  if (hitSensitiveTopic(sensitiveText) || evidence.some(entry => AMOUNT_PATTERN.test(entry.quote))) {
    sensitivity = 'high';
  }
  if (sensitivity === 'high') hypothesis = maskNumbers(hypothesis);
  else if (AMOUNT_PATTERN.test(hypothesis)) {
    // 金额数字不落到「仅供参考」之外的地方：出现金额即按敏感处理。
    sensitivity = 'high';
    hypothesis = maskNumbers(hypothesis);
  }

  const confidence = CONFIDENCE_VALUES.includes(item.confidence) ? item.confidence : 'low';
  const decisionUse = sensitivity === 'high'
    ? 'human_review_only'
    : (DECISION_USE_VALUES.includes(item.decisionUse) ? item.decisionUse : 'informational');

  return {
    id: null, // 由调用方按顺序重排
    subject,
    label,
    hypothesis,
    evidence,
    confidence,
    sensitivity,
    decisionUse,
    notFact: true
  };
}

function normalizeTradeoff(item, transcript, criteria) {
  if (!item || typeof item !== 'object') return null;
  const type = item.type === 'conflict' || item.type === 'information_gap' || item.type === 'compensating_strength'
    ? item.type
    : null;
  if (!type) return null;
  const severity = SEVERITY_VALUES.includes(item.severity) ? item.severity : 'low';
  const summary = maskNumbers(typeof item.summary === 'string' ? item.summary.trim().slice(0, 120) : '');
  if (!summary || SUMMARY_BANNED.test(summary)) return null;

  const knownIds = new Set(criteria.map(entry => entry && entry.id).filter(Boolean));
  const criteriaIds = (Array.isArray(item.criteriaIds) ? item.criteriaIds : [])
    .filter(id => typeof id === 'string' && knownIds.has(id))
    .slice(0, 5);

  const evidence = [];
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    if (evidence.length >= MAX_EVIDENCE_PER_ITEM) break;
    const normalized = normalizeEvidence(entry, transcript, null);
    if (normalized) evidence.push(normalized);
  }

  return { id: null, type, severity, summary, criteriaIds, evidence, notFact: true };
}

/** 证据必须能在 transcript 中按 round+speaker 找到并是 content 的子串；联系方式一律丢弃。 */
function normalizeEvidence(entry, transcript, expectedSpeaker) {
  if (!entry || typeof entry !== 'object') return null;
  const speaker = entry.speaker;
  if (speaker !== AGENT_SPEAKER.a && speaker !== AGENT_SPEAKER.b) return null;
  if (expectedSpeaker && speaker !== expectedSpeaker) return null;
  const round = Number(entry.round);
  if (!Number.isFinite(round)) return null;
  const quote = typeof entry.quote === 'string' ? entry.quote.trim() : '';
  if (!quote || hasContactInfo(quote)) return null;
  const source = transcript.find(item => normalizeRound(item.round) === normalizeRound(round) &&
    item.speaker === speaker && String(item.content || '').includes(quote));
  if (!source) return null;
  if (hasContactInfo(String(source.content || ''))) return null;
  return { round: normalizeRound(round), speaker, quote };
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/**
 * 从决策辅助结果中挑出需要人工复核的推断，转成复核队列条目（纯函数）。
 * 只有 sensitivity==='high' 或 decisionUse==='human_review_only' 的推断才入队；
 * subject 'a' → userA，'b' → userB；用户缺失则跳过。
 * @param {{matchId:string,userA:string,userB:string,decisionSupport:object}} input
 * @returns {Array<object>}
 */
function decisionSupportReviewItems({ matchId, userA, userB, decisionSupport } = {}) {
  if (!matchId || !decisionSupport || !Array.isArray(decisionSupport.inferences)) return [];
  const owner = { a: userA, b: userB };
  const items = [];
  for (const inference of decisionSupport.inferences) {
    if (!inference || typeof inference !== 'object') continue;
    const subjectSide = inference.subject === 'b' ? 'b' : inference.subject === 'a' ? 'a' : null;
    if (!subjectSide || !inference.id) continue;
    if (inference.sensitivity !== 'high' && inference.decisionUse !== 'human_review_only') continue;
    const subjectUserId = owner[subjectSide];
    if (!subjectUserId) continue;
    const summary = `${inference.label || '敏感推断'}：${inference.hypothesis || ''}`.trim().slice(0, 500);
    if (!summary) continue;
    items.push({
      source: 'decision_support',
      sourceId: inference.id,
      subjectUserId,
      matchId,
      severity: inference.sensitivity === 'high' ? 'high' : 'medium',
      summary,
      dedupeKey: `decision_support:${matchId}:${inference.id}`,
      payload: {
        label: inference.label || null,
        hypothesis: inference.hypothesis || null,
        confidence: inference.confidence || null,
        sensitivity: inference.sensitivity || null,
        decisionUse: inference.decisionUse || null,
        evidence: Array.isArray(inference.evidence) ? inference.evidence : [],
        subjectSide,
        matchId
      }
    });
  }
  return items;
}

module.exports = Object.freeze({
  DISCLAIMER,
  buildHeuristicDecisionSupport,
  decisionSupportReviewItems,
  validateDecisionSupport
});
