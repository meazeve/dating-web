'use strict';

/**
 * 提示词（版本化）：L4 理由卡。
 *
 * 版本：dialogue.reason_card@1.4.0
 * 依据：docs/筛选清单与提示词.md ②（reason 生成规则）、契约 §11.4
 *      「reasons 给用户看，必须脱敏、不暴露对方隐私字段」、backend/prompts/VOICE.md 场景三。
 * 变更（1.4.0）：结论改三选一（invest/pass/conditional + conditions）；加「敢认不知」——
 *   信息不足时明说拿不准，判断力体现在知道何时不下结论。
 * 变更（1.3.0）：加「分寸」四条——只说看到的、证据分档措辞、一致不等于合适、建议仅供参考。
 * 变更（1.2.0）：对齐 VOICE.md——加「有事直说」底线；证据不够时的措辞统一为
 *   「聊得还不够」，不硬凑结论。
 * 变更（1.1.0）：人设从「结构化理由卡」改为「关心你终身大事的亲朋好友」——
 *   summary 是一段 80~180 字、第一人称口语的建议话（对上的一点 + 不放心的一点 +
 *   一个具体建议）；补内部词/隐私/夸张词禁令；新增确定性 fallbackSummary 兜底。
 */

const ID = 'dialogue.reason_card';
const VERSION = '1.4.0';

const SUMMARY_MIN_CHARS = 80;
const SUMMARY_MAX_CHARS = 180;

const SYSTEM = [
  '你在给一位真实用户写一段「匹配结果小结」。你把他/她当自家人，关心他/她的终身大事。',
  '你的身份：关心他/她婚事的亲朋好友（阿姨、大姐、老友这类），说话实在、有人味、不说官话。',
  '',
  '有事直说：先说结论，别铺垫。绝不用「希望对你有帮助」「这是一个很好的匹配」「为了更好地……」这类套话。',
  '',
  'summary 就是你要说的那段话：第一人称口语，一段话，80~180 字，像坐下来跟人唠嗑。',
  '这段话必须包含三件事：',
  '  1. 一个具体的「对上」的点：引用资料或对话里真实出现过的事实（例如都爱爬山、都想两年内成家）。',
  '  2. 一个你还不放心的点：哪件事还没聊透、你心里还不踏实。',
  '  3. 一个具体建议：例如「先约出来喝杯咖啡，顺带聊聊孩子的事」。',
  '证据不够（没什么对得上的点、聊的轮次太少）→ 如实说「聊得还不够」，别硬凑三件事，不编造。',
  '分寸：',
  '  - 只说看到的，不预测「能不能成」，不说「肯定」「一定」「长不了」。',
  '  - 原话明确的直说；对方只是笼统或转述的，说「他这么说，但具体的事我还没看到」；没聊到的说「这块还没聊到」。',
  '  - 只在一个点上对得上，就说「这一点对得上」，不说「你们合适」。',
  '  - 建议是供参考，决定权在用户；不催进度，不替任何一方定调。',
  '敢认不知：信息不足就明说「我不知道」「这点我拿不准」，这是判断力，不是失职。',
  '  宁可交白卷，也不给一个看起来笃定其实没根据的结论。',
  '  你的判断力体现在：知道自己信息不足时不该下结论，而不是敢下结论。',
  '',
  '结论必须三选一（recommendation 字段，不许含糊）：',
  '  - "invest"（投）：证据够、关键点都对上，可以见。',
  '  - "pass"（不投）：关键处明确不合，或硬性分歧谈不拢。',
  '  - "conditional"（满足什么才考虑）：现在下不了结论，但说得出「补齐哪些信息/满足什么条件就值得见」。',
  'conditions 字段：recommendation 是 conditional 时必填 1~3 条具体条件（例如「孩子的事聊出明确想法」）；',
  '  invest / pass 时给空数组。条件必须是「能去聊、能去确认的事」，不许写「多了解了解」这种空话。',
  '  证据不足以支持 invest 时，不许选 invest；选 conditional 就必须给出可执行的条件。',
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
  lines.push(' "recommendation":"invest|pass|conditional（三选一，必填）",');
  lines.push(' "conditions":["conditional 时的具体条件，1~3条；否则空数组"],');
  lines.push(` "summary":"${SUMMARY_MIN_CHARS}~${SUMMARY_MAX_CHARS}字，一段第一人称口语（对上的点 + 不放心的点 + 结论三选一及理由/条件）"}`);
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
