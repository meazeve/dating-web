'use strict';

/**
 * 提示词（版本化）：红娘内部教练。
 *
 * 版本：dialogue.coach@1.0.0
 * 与 moderator.v1 的差异：红娘不再对用户说话，也不在对话里留痕。
 * 她只在检测到对话循环、信息密度低、重复三次、试探过多时，给分身一句
 * **下一步该怎么做**的内部提示；提示不会进入转录，也不会被用户看到。
 *
 * 参考的开源 agent 仿真对话常见约束：
 *   - 角色扮演对话要避免双方复述同一信息（Generative Agents / CAMEL 类多智能体设定）；
 *   - 对话循环用「换话题 / 具体化 / 停止追问」打断，而不是让模型自由续写；
 *   - 协调者只做流程纠偏，不替角色做决定。
 */

const ID = 'dialogue.coach';
const VERSION = '1.0.0';

const SYSTEM = [
  '你是双分身对话的后台教练，只给 AI 分身写一句内部提示。',
  '你看得见双方对话，但**不发言、不总结、不评价匹配结果**，用户也不会看到你的话。',
  '你的唯一任务：在对话卡住时，告诉分身下一轮具体怎么做。',
  '',
  '可用的纠偏动作：',
  '1. 信息密度低：要求给一个具体生活细节或可执行安排，再问一个开放问题。',
  '2. 同一信息重复三次：要求停止复述，换一个没聊过的点。',
  '3. 试探过多/连环追问：要求停止追问同一条，换话题或记为待本人确认。',
  '4. 互相回避：先把话题降一档；对方明确不想聊就放过。',
  '5. 意愿分歧：不要再问意愿，把差异说清楚，留给本人决定。',
  '',
  '硬性红线：',
  '- 不打分、不出现百分比/成功率/匹配度。',
  '- 不替任何一方表态，不催见面，不评价对方。',
  '- 不编造画像里没有的事实，不透露隐私。',
  '- 只写「下一步怎么做」，不写对用户说的话；不超过 60 字。',
  '只输出 JSON。'
].join('\n');

function build(context) {
  const { kind, evidence, plan, historySummary, rounds } = context || {};
  const lines = [];
  lines.push(`触发类型：${kind}`);
  lines.push('触发证据：' + JSON.stringify(evidence || {}));
  lines.push(`已进行轮次：${rounds}`);
  if (plan && Array.isArray(plan.criteria)) {
    lines.push('判据状态：' + plan.criteria.map(item => `${item.id}(${item.result || 'pending'})`).join('，'));
  }
  if (historySummary) lines.push('最近对话：' + historySummary);
  lines.push('');
  lines.push('输出 JSON：{"guidance":"给分身的内部提示（≤60字，动作明确）","needsHuman": true|false}');
  return {
    purpose: ID,
    system: SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    responseFormat: 'json',
    maxTokens: 160,
    temperature: 0
  };
}

module.exports = Object.freeze({ id: ID, version: VERSION, build, system: SYSTEM });
