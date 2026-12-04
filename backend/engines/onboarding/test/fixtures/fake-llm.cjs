'use strict';

/**
 * 确定性 fake LLM（Lane B 测试用）。
 * 只实现契约 §11.1 的 llm.complete 形状；所有模式都是同步确定的，不走网络。
 *
 * mode:
 *   ok           返回固定 JSON（默认 reply + 空字段，让规则抽取成为唯一来源）
 *   timeout      抛 UPSTREAM_LLM / kind=timeout
 *   http-error   抛 UPSTREAM_LLM / kind=http
 *   bad-json     返回不可解析文本（没有 json 字段）
 *   no-reply     返回合法 JSON 但缺少 reply
 *   response     由 options.response 指定（自定义抽取结果，用于测试幻觉过滤）
 */

function createFakeLlm(options = {}) {
  const calls = [];
  const mode = options.mode || 'ok';

  async function complete(req) {
    calls.push({
      purpose: req && req.purpose,
      system: req && req.system,
      messages: req && req.messages,
      jsonSchema: req && req.jsonSchema,
      responseFormat: req && req.responseFormat
    });

    if (mode === 'timeout') {
      const error = new Error('fake llm timeout');
      error.code = 'UPSTREAM_LLM';
      error.kind = 'timeout';
      throw error;
    }
    if (mode === 'http-error') {
      const error = new Error('fake llm 500');
      error.code = 'UPSTREAM_LLM';
      error.kind = 'http';
      throw error;
    }
    if (mode === 'bad-json') {
      return { text: '抱歉，这一轮我有点走神了，你刚才说到哪里？', model: 'fake-glm' };
    }
    if (mode === 'no-reply') {
      const json = { extractedFields: {}, openQuestions: [] };
      return { text: JSON.stringify(json), json, model: 'fake-glm' };
    }

    const json = options.response || {
      reply: options.reply || '好，记下了。那你平时周末一般怎么过？',
      extractedFields: {},
      nextQuestion: null,
      openQuestions: [],
      stateHint: null,
      kbGaps: []
    };
    return {
      text: JSON.stringify(json),
      json,
      usage: { total_tokens: 42 },
      model: 'fake-glm'
    };
  }

  return { calls, complete, mode };
}

module.exports = Object.freeze({ createFakeLlm });
