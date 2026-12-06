'use strict';

const { createMemoryRepos } = require('./memory-repos.cjs');
const { createFakeLlm } = require('./fake-llm.cjs');
const { createOnboardingEngine } = require('../../index.cjs');

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const FIXED_NOW = '2026-12-04T10:00:00.000Z';
const CONSENT_VERSION = '2026-12-01';

function createIdFactory(prefix = 1) {
  let n = prefix * 1000;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

/** 把普通对象包成 app_config 仓储的 get(key) 形状（key 用点号路径）。 */
function createConfigSource(raw) {
  if (raw && typeof raw.get === 'function') return raw;
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    get(key) {
      if (!key) return undefined;
      let node = data;
      for (const part of String(key).split('.')) {
        if (!node || typeof node !== 'object' || !(part in node)) return undefined;
        node = node[part];
      }
      return node;
    }
  };
}

/** 固定 clock 的 harness：memory repos + fake llm + 捕获型 logger。 */
function createHarness(options = {}) {
  const user = options.user || USER;
  const clock = { now: () => new Date(options.now || FIXED_NOW) };
  const repos = createMemoryRepos({ config: options.config, clock });

  const grants = options.grants === undefined ? ['terms', 'privacy'] : options.grants;
  for (const type of grants) repos.debug.grant(user, type, CONSENT_VERSION);

  const llm = options.llm || createFakeLlm({ mode: options.llmMode, response: options.response, reply: options.reply });

  const logs = [];
  const logger = {
    info: (event, payload) => logs.push({ level: 'info', event, payload }),
    warn: (event, payload) => logs.push({ level: 'warn', event, payload }),
    error: (event, payload) => logs.push({ level: 'error', event, payload })
  };

  const engine = createOnboardingEngine({
    repos,
    llm,
    clock,
    logger,
    config: createConfigSource(options.engineConfig),
    requestId: options.requestId
  });

  const nextId = createIdFactory(options.userPrefix || 1);

  async function send(sessionId, content, extra = {}) {
    return engine.postMessage({
      userId: user,
      sessionId,
      clientMessageId: extra.clientMessageId || nextId(),
      content,
      intent: extra.intent
    });
  }

  async function chat(sessionId, contents) {
    const results = [];
    for (const content of contents) {
      try {
        results.push(await send(sessionId, content));
      } catch (error) {
        /* 5 项基础信息齐了会提前收敛到 S4，此后引擎按设计拒绝新消息：视为对话已完成。 */
        if (error && error.code === 'STATE_INVALID' && error.details && error.details.state === 'S4_confirm') break;
        throw error;
      }
    }
    return results;
  }

  return { user, clock, repos, llm, engine, logs, send, chat, nextId, consentVersion: CONSENT_VERSION };
}

/** 一段「5 项入池字段全齐（称呼/性别/出生日期/城市/职业）+ 部分选填并收敛」的中文对话（规则抽取为主，fake LLM 只回固定句）。 */
const GOOD_CONVERSATION = Object.freeze([
  '我叫阿岚',
  '我是女生',
  '我出生于1996年5月12日',
  '我在上海，做产品经理',
  '身高168，本科毕业',
  '想找男生',
  '希望长期稳定的关系，奔着结婚',
  '孩子的话，我暂时不想要'
]);

module.exports = Object.freeze({
  USER,
  OTHER_USER,
  FIXED_NOW,
  CONSENT_VERSION,
  createHarness,
  createIdFactory,
  GOOD_CONVERSATION
});
