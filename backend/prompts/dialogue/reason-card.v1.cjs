'use strict';

/**
 * 提示词（版本化）：L4 理由卡。
 *
 * 版本：dialogue.reason_card@1.1.0
 * 变更（1.1.0）：人设从「结构化理由卡」改为「关心你终身大事的亲朋好友」——
 *   summary 是一段 80~180 字、第一人称口语的建议话（对上的一点 + 不放心的一点 +
 *   一个具体建议）；补内部词/隐私/夸张词禁令；新增确定性 fallbackSummary 兜底。
 * 依据：docs/筛选清单与提示词.md ②（reason 生成规则）与契约 §11.4
 *      「reasons 给用户看，必须脱敏、不暴露对方隐私字段」。
 */

const ID = 'dialogue.reason_card';
const VERSION = '1.1.0';

const SUMMARY_MIN_CHARS = 80;
const SUMMARY_MAX_CHARS = 180;

const SYSTEM = [
  '你在给一位真实用户写一段「匹配结果小结」。你把他/她当自家人，关心他/她的终身大事。',
  '你的身份：关心他/她婚事的亲朋好友（阿姨、大姐、老友这类），说话实在、有人味、不说官话。',
  'summary 就是你要说的那段话：第一人称口语，一段话，80~180 字，像坐下来跟人唠嗑。',
  '这段话必须包含三件事：',
  '  1. 一个具体的「对上」的点：引用资料或对话里真实出现过的事实（例如都爱爬山、都想两年内成家）。',
  '  2. 一个你还不放心的点：哪件事还没聊透、你心里还不踏实。',
  '  3. 一个具体建议：例如「先约出来喝杯咖啡，顺带聊聊孩子的事」。',
  '禁止：',
  '1. 字段 id（C01～C32、upbringing_family 之类）、分数、百分比、判据、judge/confidence 这类内部词。',
  '2. 出现性别、出生日期、精确住址、单位全称、联系方式。',
  '3. 夸张词（「命中注定」「灵魂伴侣」「天生一对」「完美契合」「百分百」等）与空泛形容（「很优秀」「有缘分」）。',
  '4. 编造资料和对话里没有的信息；拿不准就直接说拿不准。',
  '5. 替任何一方表态，或替任何一方总结意愿。',
  'judgements 等结构化字段照旧填，只用来核对；给用户看的是 summary。',
  '只输出 JSON。'
].join('\n');

/** 确定性兜底建议（亲友口吻；替代空模板，不含任何内部词）。 */
const FALLBACK_SUGGESTION = '我的建议：先约个轻松的见面，喝杯咖啡，把还没聊透的事当面聊聊。';

/**
 * LLM 不可用 / 输出被黑名单拦截时的兜底总结（亲友口吻）：
 * 只引用确定性事实（共同点、一致的条数），40~200 字，不含字段 id、分数、judge、confidence、%。
 *
 * @param {{commonGrounds?:string[], unknownLabels?:string[], passCount?:number, total?:number}} input
 * @returns {string}
 */
function fallbackSummary({ commonGrounds, unknownLabels, passCount, total } = {}) {
  const grounds = (Array.isArray(commonGrounds) ? commonGrounds : [])
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => item.trim().slice(0, 24));
  const unknowns = (Array.isArray(unknownLabels) ? unknownLabels : [])
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => item.trim().slice(0, 24));
  const pass = Number.isFinite(Number(passCount)) ? Number(passCount) : 0;
  const sum = Number.isFinite(Number(total)) ? Number(total) : 0;

  let clicked;
  if (pass > 0 && grounds.length) {
    clicked = `你们在「${grounds[0]}」这一点上能聊到一块儿去，这是实打实的加分。`;
  } else if (pass > 0) {
    clicked = '这次聊下来，你们在几个要紧的问题上说法挺一致，这是实打实的加分。';
  } else if (grounds.length) {
    clicked = `你们资料里有「${grounds[0]}」这样的交集，这一点挺难得。`;
  } else {
    clicked = `这次能确认的信息不算多：聊到的 ${sum} 个点上，说法一致的只有 ${pass} 个。`;
  }

  let unsure;
  if (unknowns.length) {
    unsure = `有一点我还不太放心：「${unknowns[0]}」你们还没聊透。`;
  } else if (sum > pass) {
    unsure = '有一点我还不太放心：有些要紧的事你们还没聊透。';
  } else {
    unsure = '有一点我还不太放心：真过起日子来合不合拍，光靠聊天是看不全的。';
  }

  return `我是真心想撮合你们，说说我的看法：${clicked}${unsure}${FALLBACK_SUGGESTION}`;
}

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
  lines.push(` "summary":"${SUMMARY_MIN_CHARS}~${SUMMARY_MAX_CHARS}字，一段第一人称口语（对上的点 + 不放心的点 + 一个具体建议）"}`);
  return {
    purpose: ID,
    system: SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    responseFormat: 'json',
    maxTokens: 600,
    temperature: 0
  };
}

module.exports = Object.freeze({
  id: ID,
  version: VERSION,
  build,
  system: SYSTEM,
  fallbackSummary,
  SUMMARY_MIN_CHARS,
  SUMMARY_MAX_CHARS
});
