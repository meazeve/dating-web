'use strict';

/**
 * 对话提示词注册表（版本化）。
 *
 * 约定：每次调用 LLM 都带 `purpose = <id>`，且把 `version` 一起写进
 * dialogue session 的 plan/verdict，便于回溯「这次对话用的是哪版提示词」。
 * 改提示词必须新增 v2 文件，不要原地改 v1（否则历史对话不可复现）。
 */

const criteriaPlan = require('./criteria-plan.v1.cjs');
const agentTurn = require('./agent-turn.v2.cjs');
const innerJudge = require('./inner-judge.v4.cjs');
const outerExpress = require('./outer-express.v2.cjs');
const moderator = require('./moderator.v1.cjs');
const coach = require('./coach.v1.cjs');
const reasonCard = require('./reason-card.v1.cjs');
const decisionSupport = require('./decision-support.v1.cjs');

const PROMPTS = Object.freeze({
  [criteriaPlan.id]: criteriaPlan,
  [agentTurn.id]: agentTurn,
  [innerJudge.id]: innerJudge,
  [outerExpress.id]: outerExpress,
  [moderator.id]: moderator,
  [coach.id]: coach,
  [reasonCard.id]: reasonCard,
  [decisionSupport.id]: decisionSupport
});

const PROMPT_VERSIONS = Object.freeze(
  Object.keys(PROMPTS).reduce((acc, key) => {
    acc[key] = PROMPTS[key].version;
    return acc;
  }, Object.create(null))
);

function getPrompt(id) {
  const prompt = PROMPTS[id];
  if (!prompt) throw new Error(`unknown dialogue prompt: ${id}`);
  return prompt;
}

module.exports = Object.freeze({
  PROMPTS,
  PROMPT_VERSIONS,
  getPrompt,
  criteriaPlan,
  agentTurn,
  innerJudge,
  outerExpress,
  moderator,
  coach,
  reasonCard,
  decisionSupport
});
