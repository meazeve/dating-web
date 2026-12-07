'use strict';

/**
 * 真实 provider 适配器：把 backend/llm 的 client 适配成引擎的 llm.complete 契约。
 * ------------------------------------------------------------------
 * 引擎只认 `llm.complete({ purpose, system, messages, responseFormat, maxTokens, temperature })`
 * 并期望返回 `{ text, json, usage, model }`（与 backend/llm/mock.cjs 完全同形）。
 *
 * 引擎 purpose → LLM 层 purpose 映射：
 *   onboarding_turn           → extract
 *   dialogue.criteria_plan    → dialogue
 *   dialogue.agent_turn       → dialogue（旧：一次调用，保留兼容）
 *   dialogue.inner_judge      → dialogue_judge（两次调用的第 1 次）
 *   dialogue.outer_express    → dialogue_express（两次调用的第 2 次）
 *   dialogue.moderator        → dialogue
 *   dialogue.reason_card      → reason_card
 *   dialogue.decision_support → dialogue
 *   其他                      → dialogue
 *
 * 安全：不打印、不落盘密钥；密钥只在 client 的请求头里使用。
 * 缺密钥时 loadConfig 会抛出 `[llm/config] ...` 错误，由启动自检转成清晰报错。
 */

const { loadConfig } = require('./config.cjs');
const { createClient } = require('./client.cjs');

const PURPOSE_MAP = Object.freeze({
  onboarding_turn: 'extract',
  'dialogue.criteria_plan': 'dialogue',
  'dialogue.agent_turn': 'dialogue',
  'dialogue.inner_judge': 'dialogue_judge',
  'dialogue.outer_express': 'dialogue_express',
  'dialogue.moderator': 'dialogue',
  'dialogue.reason_card': 'reason_card',
  'dialogue.decision_support': 'dialogue'
});

/** 容错 JSON 解析：裸 JSON / ```json 围栏 / 前后带说明文字。 */
function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    // 继续尝试截取首个 {...} 片段
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function mapPurpose(purpose) {
  return PURPOSE_MAP[purpose] || 'dialogue';
}

/**
 * @param {object} env 环境变量（含 ZHIPU_API_KEY / LLM_PROVIDER 等）
 * @param {{logger?:object, fetchImpl?:Function, deps?:object}} [options]
 * @returns {{provider:string, model:string|null, complete:Function, describe:Function}}
 */
function createEngineLlm(env, options = {}) {
  const config = loadConfig(env || {}, options.overrides || null, options.registry || []);
  const deps = Object.assign({}, options.deps || {});
  if (typeof options.fetchImpl === 'function') deps.fetchImpl = options.fetchImpl;
  if (!deps.usage) {
    deps.usage = require('./usage.cjs').createUsageTracker({
      sink: options.usageSink || require('./ledger-sink.cjs').createLedgerSink(env || {}, deps.fetchImpl),
      budgetCny: config.budgetCny,
      budgetMaxUnpricedCalls: config.budgetMaxUnpricedCalls,
      retainEntries: false
    });
  }
  const client = createClient(config, deps);
  const logger = options.logger || null;

  async function complete(request) {
    const input = request || {};
    const messages = Array.isArray(input.messages) ? input.messages.slice() : [];
    if (typeof input.system === 'string' && input.system) {
      messages.unshift({ role: 'system', content: input.system });
    }
    const result = await client.chat({
      purpose: mapPurpose(input.purpose),
      messages,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      responseFormat: input.responseFormat === 'json' ? 'json' : undefined,
      requestId: require('node:crypto').randomUUID(),
      userId: input.userId
    });
    const json = parseJsonLoose(result.content);
    if (logger && typeof logger.debug === 'function') {
      logger.debug('llm.engine_call', {
        purpose: input.purpose,
        mapped: mapPurpose(input.purpose),
        model: result.model,
        json: Boolean(json)
      });
    }
    // client 的 usage 是 camelCase；引擎契约（与 mock 一致）用 snake_case。
    const rawUsage = result.usage || {};
    const usage = {
      prompt_tokens: rawUsage.promptTokens ?? rawUsage.prompt_tokens ?? 0,
      completion_tokens: rawUsage.completionTokens ?? rawUsage.completion_tokens ?? 0,
      total_tokens: rawUsage.totalTokens ?? rawUsage.total_tokens ?? 0
    };
    return {
      text: result.content,
      json,
      usage,
      model: result.model,
      provider: result.provider,
      requestId: result.requestId || null
    };
  }

  return {
    provider: config.provider,
    model: (config.routes && config.routes.dialogue && config.routes.dialogue.model) || null,
    complete,
    /** 诊断用（不含密钥）。 */
    describe() {
      return { provider: config.provider, routes: config.routes };
    }
  };
}

module.exports = { createEngineLlm, mapPurpose, parseJsonLoose, PURPOSE_MAP };
