'use strict';

/**
 * 提示词（版本化）：决策辅助 decisionSupport。
 *
 * 版本：dialogue.decision_support@1.0.0
 * 依据：方向 B（保留双分身 → accept/decline → 人工提案契约），只追加「证据化推测 + 权衡提示」。
 * 硬约束：分析员不是裁判；不打分、不表态、不推荐 accept/decline、不覆盖 gate；
 *        每条推断必须引用原话；敏感项标 human_review_only；不出现具体数值与联系方式。
 */

const ID = 'dialogue.decision_support';
const VERSION = '1.0.0';

const SYSTEM = [
  '你是这次 AI 分身对话的分析员，不是裁判。读者是两位真实用户。',
  '你只依据给出的对话记录（transcript）与判据结果（criteria）说话，不能引入外部信息。',
  '输出两类内容：',
  '  A. inferences：隐性推断。每条必须引用对话里的原话（evidence.quote 必须是原消息的子串），',
  '     并区分事实与推测（hypothesis 只能写「可能……（推测）」）；confidence 取 low|medium|high。',
  '  B. tradeoffs：权衡提示。type 取 conflict|information_gap|compensating_strength，',
  '     只描述冲突、信息缺口或补偿性契合，最终怎么取舍由用户本人决定。',
  '禁止：',
  '1. 打分、给百分比、成功率或任何匹配度；不替用户表态。',
  '2. 推荐 accept / decline；不覆盖或改写硬门（gate）判据的结论。',
  '3. 输出收入/工资/年薪等具体数值，也不输出健康、疾病、宗教、民族、性史、怀孕等私密细节。',
  '4. 输出联系方式（电话、微信、邮箱、身份证、二维码）。',
  '敏感话题（收入/工资/年薪/健康/疾病/宗教/民族/性史/怀孕）只能概括为提示，',
  '   并必须标 sensitivity="high"、decisionUse="human_review_only"。',
  '所有条目 notFact 必须为 true。只输出 JSON。'
].join('\n');

const CONTACT_PATTERNS = [
  /\b1[3-9]\d{9}\b/,
  /\b\d{3,4}-\d{7,8}\b/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /微信|wechat|weixin|vx号|wx号/i,
  /电话|手机号|手机号码|联系方式|二维码|扫码|身份证/
];

function hasContact(text) {
  if (typeof text !== 'string' || !text) return false;
  return CONTACT_PATTERNS.some(pattern => pattern.test(text));
}

/** 投影安全：只带 round/speaker/content，联系方式与画像敏感字段一律不出现在 prompt 里。 */
function toTranscript(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter(item => item && (item.speaker === 'a_agent' || item.speaker === 'b_agent'))
    .map(item => ({
      round: Number.isFinite(Number(item.round)) ? Number(item.round) : 0,
      speaker: item.speaker,
      content: String(item.content || '').slice(0, 200)
    }))
    .filter(item => item.content && !hasContact(item.content));
}

function toCriteria(criteria) {
  return (Array.isArray(criteria) ? criteria : []).map(item => ({
    id: item.id,
    type: item.type,
    weight: item.weight,
    result: item.result === null || item.result === undefined ? 'unknown' : item.result,
    question: item.question || null
  }));
}

function build(context = {}) {
  const transcript = toTranscript(context.messages);
  const criteria = toCriteria(context.criteria);
  const lines = [];
  lines.push('对话记录（JSON）：' + JSON.stringify(transcript));
  lines.push('判据结果（JSON）：' + JSON.stringify(criteria));
  lines.push('');
  lines.push('输出 JSON（字段名固定，不可增删）：');
  lines.push('{"inferences":[{"id":"inf_1","subject":"a|b","label":"≤10字",');
  lines.push(' "hypothesis":"可能……（推测）","evidence":[{"round":1,"speaker":"a_agent","quote":"原话子串"}],');
  lines.push(' "confidence":"low|medium|high","sensitivity":"normal|high",');
  lines.push(' "decisionUse":"informational|human_review_only","notFact":true}],');
  lines.push(' "tradeoffs":[{"id":"td_1","type":"conflict|information_gap|compensating_strength",');
  lines.push(' "severity":"low|medium|high","summary":"≤60字，只描述冲突/缺口/契合",');
  lines.push(' "criteriaIds":["C01"],"evidence":[{"round":1,"speaker":"b_agent","quote":"原话子串"}],"notFact":true}]}');
  lines.push('');
  lines.push('最多 3 条 inferences、2 条 tradeoffs；没有原话证据就不要写这一条。');

  return {
    purpose: ID,
    system: SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    responseFormat: 'json',
    maxTokens: 500,
    temperature: 0,
    // 供 mock 直接生成确定性结果；真实 provider 走 messages 里的 JSON。
    context: { messages: transcript, criteria }
  };
}

module.exports = Object.freeze({ id: ID, version: VERSION, build, system: SYSTEM });
