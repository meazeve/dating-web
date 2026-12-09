'use strict';

function buildChatRequest(route, options, chatPath = 'chat/completions') {
  const responses = route.wireApi === 'responses';
  const body = { ...(options.extraBody || {}), model: route.model };
  if (responses) {
    delete body.messages;
    delete body.max_tokens;
    delete body.response_format;
    body.input = options.messages;
    body.store = false;
    body.stream = false;
    if (options.maxTokens !== undefined) body.max_output_tokens = options.maxTokens;
    if (options.responseFormat === 'json') body.text = { format: { type: 'json_object' } };
  } else {
    body.messages = options.messages;
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
    if (options.responseFormat === 'json') body.response_format = { type: 'json_object' };
  }
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (route.provider === 'zhipu' && /^glm-5/.test(route.model) && body.reasoning_effort === undefined) body.reasoning_effort = 'low';
  return { path: responses ? 'responses' : chatPath, body };
}

function readChatContent(route, json) {
  if (route.wireApi !== 'responses') {
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    return choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : null;
  }
  if (!json || json.error || !Array.isArray(json.output)) return null;
  const texts = [];
  for (const item of json.output) {
    if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part.type === 'output_text' && typeof part.text === 'string') texts.push(part.text);
    }
  }
  return texts.length ? texts.join('') : null;
}

function readUsage(json, wireApi = 'chat') {
  const raw = (json && json.usage) || {};
  const responses = wireApi === 'responses';
  const input = responses ? raw.input_tokens : raw.prompt_tokens;
  const output = responses ? raw.output_tokens : raw.completion_tokens;
  const promptTokens = Number(input) || 0;
  const completionTokens = Number(output) || 0;
  return {
    usageKnown: Number.isInteger(input) && input >= 0 && Number.isInteger(output) && output >= 0,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    reportedTotalTokens: raw.total_tokens === undefined || raw.total_tokens === null ? null : Number(raw.total_tokens) || 0,
    promptCacheHitTokens: Number(responses ? raw.input_tokens_details && raw.input_tokens_details.cached_tokens : raw.prompt_cache_hit_tokens) || 0,
    promptCacheMissTokens: responses || raw.prompt_cache_miss_tokens === undefined || raw.prompt_cache_miss_tokens === null ? null : Number(raw.prompt_cache_miss_tokens) || 0,
  };
}

module.exports = { buildChatRequest, readChatContent, readUsage };
