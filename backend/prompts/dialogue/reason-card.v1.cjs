'use strict';

/**
 * 提示词（版本化）：L4 理由卡。
 *
 * 版本：dialogue.reason_card@1.0.0
 * 依据：docs/筛选清单与提示词.md ②（reason 生成规则）与契约 §11.4
 *      「reasons 给用户看，必须脱敏、不暴露对方隐私字段」。
 * 结构固定：判据结论 + 共同点 + 一个不确定性。禁止文学化夸张。
 */

const ID = 'dialogue.reason_card';
const VERSION = '1.0.0';

const SYSTEM = [
  '你在为一次 AI 分身对话写「理由卡」，读者是两位真实用户。',
  '结构固定，共 3~5 条：',
  '  A. 判据结论：逐条说清楚哪些点对上了、哪些没对上（一条一句，必须引用判据 id 或事实）。',
  '  B. 共同点：只写双方资料或对话里真实出现过的东西。',
  '  C. 一个不确定性：明确说还有哪一点没聊透，建议见面时确认。',
  '禁止：',
  '1. 文学化夸张（「命中注定」「灵魂伴侣」「天生一对」「完美契合」「百分百」等）。',
  '2. 空泛形容（「很优秀」「感觉挺合适」「有缘分」）。',
  '3. 编造对话里没有的信息；拿不准就写 unknown。',
  '4. 出现性别、出生日期、精确住址、单位全称、联系方式。',
  '5. 给出分数、百分比、成功率。',
  '只输出 JSON。'
].join('\n');

function build(context) {
  const { criteria, judgements, commonGrounds, unknowns, transcriptSummary, selfProjection, peerProjection } = context;
  const lines = [];
  lines.push('本方投影：' + JSON.stringify(selfProjection || {}));
  lines.push('对方投影：' + JSON.stringify(peerProjection || {}));
  lines.push('');
  lines.push('本次判据与结果：');
  for (const item of criteria) {
    lines.push(`- ${item.id}（${item.type}，权重${item.weight_default}）：${item.question} => ${item.result}`);
  }
  if (Array.isArray(judgements) && judgements.length) {
    lines.push('');
    lines.push('逐条判定说明：');
    for (const item of judgements) lines.push(`- ${item.criterionId}: ${item.result} / ${item.note || ''}`);
  }
  if (Array.isArray(commonGrounds) && commonGrounds.length) {
    lines.push('');
    lines.push('已知共同点（来自资料）：' + commonGrounds.join('；'));
  }
  if (Array.isArray(unknowns) && unknowns.length) {
    lines.push('');
    lines.push('仍未聊透的点：' + unknowns.join('；'));
  }
  if (transcriptSummary) {
    lines.push('');
    lines.push('对话摘要：' + transcriptSummary);
  }
  lines.push('');
  lines.push('输出 JSON：');
  lines.push('{"judgements":[{"criterionId":"C01","result":"pass|fail|unknown","note":"≤30字事实"}],');
  lines.push(' "commonGrounds":["≤20字，最多3条"],');
  lines.push(' "uncertainty":"≤30字，一个不确定性",');
  lines.push(' "risks":["≤20字，最多2条"],');
  lines.push(' "summary":"≤60字，中性陈述"}');
  return {
    purpose: ID,
    system: SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    responseFormat: 'json',
    maxTokens: 600,
    temperature: 0
  };
}

module.exports = Object.freeze({ id: ID, version: VERSION, build, system: SYSTEM });
