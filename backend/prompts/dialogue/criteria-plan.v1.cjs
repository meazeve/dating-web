'use strict';

/**
 * 提示词（版本化）：判据挑选 / 生成 dialogue_plan。
 *
 * 版本：dialogue.criteria_plan@1.0.0
 * 约束：判据只能从 kb/data/criteria.json 的已存在 ID 里挑，禁止自造 ID。
 */

const ID = 'dialogue.criteria_plan';
const VERSION = '1.0.0';

const SYSTEM = [
  '你是匹配产品的判据编排器。任务：为一次双 AI 分身对话，从给定的判据库里挑选 3~5 条判据。',
  '硬性规则：',
  '1. 只能使用给定清单里的 id，禁止发明新判据、禁止改写 id。',
  '2. 一方的判据条数必须是 3~5 条；超过 5 条会让对话变成审讯。',
  '3. gate 类（硬门槛）优先；V（价值）阶段优先于 R（角色）阶段，V 未覆盖 3 条不进 R。',
  '4. 优先挑「双方资料里信息不足、且差异风险高」的判据，不要重复问已经结构化字段里写明的事情。',
  '5. 不得在输出里出现对方的性别、出生日期、精确住址、单位全称。',
  '只输出 JSON，不要解释。'
].join('\n');

function build(context) {
  const { side, candidateCriteria, selfProjection, peerProjection, hints } = context;
  const lines = [];
  lines.push(`本次需要为「${side === 'b2a' ? 'B 的分身' : 'A 的分身'}」挑选判据（direction=${side}）。`);
  lines.push('');
  lines.push('本方画像投影（只读，禁止外传原值）：');
  lines.push(JSON.stringify(selfProjection || {}, null, 2));
  lines.push('');
  lines.push('对方画像投影（只读）：');
  lines.push(JSON.stringify(peerProjection || {}, null, 2));
  if (Array.isArray(hints) && hints.length) {
    lines.push('');
    lines.push('本方还没交代清楚的点：' + hints.join('；'));
  }
  lines.push('');
  lines.push('可选判据（id | 阶段 | 类型 | 权重 | 判据）：');
  for (const item of candidateCriteria) {
    lines.push(`- ${item.id} | ${item.svr_stage} | ${item.type} | ${item.weight_default} | ${item.question}`);
  }
  lines.push('');
  lines.push('输出 JSON：{"criteria":[{"id":"C01","why":"≤20字，为什么这对人需要问"}],"order":"gate_first"}');
  lines.push('条数 3~5。id 必须来自上面的清单。');
  return {
    purpose: ID,
    system: SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    responseFormat: 'json',
    maxTokens: 400,
    temperature: 0
  };
}

module.exports = Object.freeze({ id: ID, version: VERSION, build, system: SYSTEM });
