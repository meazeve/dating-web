'use strict';

/**
 * 统一调用入口。OpenAI 兼容格式，provider 可切换（由 config 决定 baseUrl / apiKey）。
 *
 * 重试策略刻意克制：
 *   - 429（限流）、5xx、网络错误：有限次指数退避重试（默认最多 2 次重试）
 *   - 4xx（非 429）：不重试 —— 请求本身有问题，重试只是烧钱
 *   - 超时：不重试 —— 单轮预算只有 LLM_TIMEOUT_MS，重试会直接击穿业务侧的时延约束
 *
 * 两层超时：
 *   - LLM_TIMEOUT_MS（默认 30000）：**单次 HTTP 尝试**的超时
 *   - LLM_TOTAL_TIMEOUT_MS（默认 45000）：**首次尝试 + 全部重试 + 退避等待**的总墙钟上限。
 *     默认值以 config.cjs 的 DEFAULT_* 为准，这里只是速览。
 *     超了抛 kind='timeout'。退避等待前会先检查剩余时间：不够完成下一次尝试就直接按
 *     timeout 失败，不开一个注定跑不完的请求。
 */

const { randomUUID } = require('node:crypto');
const {
  PURPOSES,
  PURPOSE_KIND,
  ERROR_KINDS,
  isRegistered,
  isDeprecated,
  getModel,
  unknownModelHint,
} = require('./models.cjs');

const BASE_BACKOFF_MS = 500;
const JITTER_MS = 250;
const MAX_RETRY_AFTER_MS = 30_000;

// 取值表以 models.cjs 为准（落库契约的 check 约束镜像它），这里只做转出
module.exports.ERROR_KINDS = ERROR_KINDS;

class LlmError extends Error {
  /**
   * @param {string} kind 见 ERROR_KINDS
   * @param {string} message
   * @param {Object} [details] status / attempts / requestId / body 等
   */
  constructor(kind, message, details = {}) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
    this.attempts = details.attempts === undefined ? 1 : details.attempts;
    this.status = details.status === undefined ? null : details.status;
    this.requestId = details.requestId === undefined ? null : details.requestId;
    this.body = details.body === undefined ? null : details.body;
    this.cause = details.cause;
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function endpointUrl(baseUrl, path) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return new URL(path, base);
}

/** 429 / 5xx / 网络错误才重试。 */
function isRetryable(kind) {
  return kind === 'rate_limited' || kind === 'server_error' || kind === 'network';
}

function classifyStatus(status) {
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'client_error';
  if (status >= 500) return 'server_error';
  return 'invalid_response';
}

/** Retry-After: 秒数或 HTTP 日期。解析不出来返回 null。 */
function parseRetryAfterMs(headerValue, nowMs) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (raw === '') return null;
  if (/^\d+$/.test(raw)) return Math.min(Number(raw) * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return null;
  return Math.min(Math.max(0, date - nowMs), MAX_RETRY_AFTER_MS);
}

/** fetch 抛出的异常 → 错误分类。超时（AbortSignal.timeout）优先识别。 */
function classifyThrown(error) {
  const name = error && error.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  if (name === 'LlmError' && error.kind) return error.kind;
  return 'network';
}

/**
 * @param {Object} config 由 config.cjs 的 loadConfig() 产出
 * @param {Object} [deps]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {(ms:number)=>Promise<void>} [deps.sleep]
 * @param {ReturnType<import('./usage.cjs').createUsageTracker>} [deps.usage]
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.random]
 * @param {() => string} [deps.newRequestId] 幂等 request id 生成器（默认 randomUUID）
 */
function createClient(config, deps = {}) {
  if (!config || typeof config !== 'object') {
    throw new LlmError('config', 'createClient requires a config object from loadConfig()');
  }
  const {
    fetchImpl = fetch,
    sleep = defaultSleep,
    usage = null,
    now = () => Date.now(),
    random = Math.random,
    newRequestId = randomUUID,
  } = deps;

  const maxRetries = config.maxRetries === undefined ? 0 : config.maxRetries;
  const timeoutMs = config.timeoutMs;
  // 总墙钟上限：首次尝试 + 全部重试 + 退避等待。缺省时退化为单次超时。
  const totalTimeoutMs =
    config.totalTimeoutMs === undefined || config.totalTimeoutMs === null
      ? timeoutMs
      : config.totalTimeoutMs;
  const endpoints = config.endpoints || {
    chat: 'chat/completions',
    embedding: 'embeddings',
  };

  function assertKnownPurpose(purpose) {
    if (!PURPOSES.includes(purpose)) {
      throw new LlmError(
        'config',
        `Unknown purpose: ${JSON.stringify(purpose)}. Known: ${PURPOSES.join(', ')}`
      );
    }
  }

  /**
   * 解析用途的路由：`{ provider, model, baseUrl, apiKey }`。
   * 路由是 per-purpose 的 —— chat 用途可以走 DeepSeek，embedding 同时走智谱。
   * @param {string} purpose
   * @param {string} [modelOverride] 只覆盖 model，provider 沿用路由
   */
  function resolveRoute(purpose, modelOverride) {
    assertKnownPurpose(purpose);
    const route = config.routes && config.routes[purpose];
    if (!route || !route.model) {
      throw new LlmError('config', `No model routed for purpose "${purpose}"`);
    }
    const modelId = modelOverride || route.model;
    if (isDeprecated(modelId)) {
      throw new LlmError('unknown_model', unknownModelHint(modelId));
    }
    if (!isRegistered(modelId) && !config.allowUnregisteredModels) {
      throw new LlmError(
        'unknown_model',
        `${unknownModelHint(modelId)} Register it in backend/llm/models.cjs ` +
          `with a verified price, or set LLM_ALLOW_UNREGISTERED_MODELS=true.`
      );
    }
    const credentials = (config.providers && config.providers[route.provider]) || null;
    if (!credentials) {
      throw new LlmError(
        'config',
        `No credentials resolved for provider "${route.provider}" (purpose "${purpose}"). ` +
          `loadConfig() should have rejected this.`
      );
    }
    return {
      provider: route.provider,
      model: modelId,
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
    };
  }

  function assertMaxTokens(modelId, maxTokens) {
    if (maxTokens === undefined || maxTokens === null) return;
    if (!isRegistered(modelId)) return;
    const spec = getModel(modelId);
    if (spec.maxOutputTokens !== null && maxTokens > spec.maxOutputTokens) {
      throw new LlmError(
        'config',
        `maxTokens=${maxTokens} exceeds maxOutputTokens=${spec.maxOutputTokens} for ${modelId}`
      );
    }
  }

  function buildHeaders(apiKey) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return headers;
  }

  /**
   * 发送一次 HTTP（不做重试决策），返回 { status, ok, json, text, headers }。
   * @param {number} attemptTimeoutMs 本次尝试的超时（已被总时长上限裁剪）
   */
  async function sendOnce(url, body, attemptTimeoutMs, apiKey) {
    const signal = AbortSignal.timeout(attemptTimeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: buildHeaders(apiKey),
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: response.status, ok: response.ok, json, text, headers: response.headers };
  }

  async function call({ purpose, kind, route, body, requestId, userId }) {
    // 两道熔断，**或**关系。必须在发请求前判定 —— 熔断的意义就是不要再花钱。
    if (usage) {
      const reason = usage.overBudgetReason();
      if (reason === 'cost') {
        throw new LlmError(
          'budget_exceeded',
          `LLM cost budget exceeded: spent ${usage.totalCostCny()} CNY >= budget ${usage.budgetCny} CNY`,
          { attempts: 0, requestId }
        );
      }
      if (reason === 'unpriced_calls') {
        // 明确说是「未计价调用数超限」而不是成本超限：运维看到成本远低于预算却被熔断时，
        // 若文案写成成本超限会直接误判成记账 bug。
        throw new LlmError(
          'budget_exceeded',
          'LLM unpriced-call limit exceeded: ' +
            `${usage.unpricedCalls()} calls have no cost recorded (cost_cny is null) ` +
            `>= limit ${usage.budgetMaxUnpricedCalls}. ` +
            'This is NOT a cost-budget breach — the affected models have no registered price ' +
            'or the calls failed. Register their price or raise LLM_BUDGET_MAX_UNPRICED_CALLS.',
          { attempts: 0, requestId }
        );
      }
    }

    const path = endpoints[kind];
    const url = endpointUrl(route.baseUrl, path);
    const startedAt = now();
    // 总墙钟截止点：覆盖首次尝试 + 全部重试 + 退避等待（项目文档：单轮 8s）
    const deadline = startedAt + totalTimeoutMs;
    let attempts = 0;
    let lastError = null;

    const totalTimeoutError = () =>
      new LlmError(
        'timeout',
        `${path} exceeded the total timeout of ${totalTimeoutMs}ms ` +
          `(first attempt + all retries + backoff)`,
        { attempts, requestId }
      );

    while (attempts <= maxRetries) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        lastError = totalTimeoutError();
        break;
      }
      attempts += 1;

      let outcome;
      try {
        outcome = await sendOnce(url, body, Math.min(timeoutMs, remaining), route.apiKey);
      } catch (error) {
        const kindOfError = classifyThrown(error);
        const message = (error && error.message) || String(error);
        lastError = new LlmError(kindOfError, `${path} request failed: ${message}`, {
          attempts,
          requestId,
          cause: error,
        });
        if (!isRetryable(kindOfError) || attempts > maxRetries) break;
        if (!await waitBeforeRetry(deadline, backoffMs(attempts - 1, null), lastError)) {
          lastError = totalTimeoutError();
          break;
        }
        continue;
      }

      if (!outcome.ok) {
        const kindOfError = classifyStatus(outcome.status);
        const detail =
          (outcome.json && (outcome.json.error?.message || outcome.json.message)) ||
          outcome.text ||
          '';
        lastError = new LlmError(
          kindOfError,
          `${path} failed with HTTP ${outcome.status}${detail ? `: ${detail}` : ''}`,
          { attempts, status: outcome.status, requestId, body: outcome.json || outcome.text }
        );
        if (!isRetryable(kindOfError) || attempts > maxRetries) break;
        const retryAfter = parseRetryAfterMs(
          outcome.headers && typeof outcome.headers.get === 'function'
            ? outcome.headers.get('retry-after')
            : null,
          now()
        );
        if (!await waitBeforeRetry(deadline, backoffMs(attempts - 1, retryAfter), lastError)) {
          lastError = totalTimeoutError();
          break;
        }
        continue;
      }

      if (!outcome.json || typeof outcome.json !== 'object') {
        lastError = new LlmError('invalid_response', `${path} returned a non-JSON body`, {
          attempts,
          status: outcome.status,
          requestId,
          body: outcome.text,
        });
        break; // 响应体不可解析，重试没有意义
      }

      return { json: outcome.json, attempts, latencyMs: now() - startedAt };
    }

    const failure = lastError || new LlmError('network', `${path} failed`, { attempts, requestId });
    failure.attempts = attempts;
    if (usage) {
      await usage.record({
        purpose,
        provider: route.provider,
        model: route.model,
        endpoint: path,
        status: 'error',
        errorKind: failure.kind,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: now() - startedAt,
        attempts,
        requestId: newRequestId(),
        userId,
      });
    }
    throw failure;
  }

  /**
   * 退避等待，但不允许超出总时长上限。
   * @returns {Promise<boolean>} true = 可以继续下一次尝试；false = 总时长已不够，调用方应按 timeout 失败
   */
  async function waitBeforeRetry(deadline, delayMs) {
    const remaining = deadline - now();
    // 剩余时间连退避都撑不住，就不要开一个注定跑不完的尝试
    if (remaining <= 0 || delayMs >= remaining) return false;
    await sleep(delayMs);
    return true;
  }

  function backoffMs(attemptIndex, retryAfterMs) {
    if (retryAfterMs !== null && retryAfterMs !== undefined) return retryAfterMs;
    return BASE_BACKOFF_MS * 2 ** attemptIndex + Math.floor(random() * JITTER_MS);
  }

  /**
   * 归一化 provider 的 usage。
   *
   * `totalTokens` 一律由 prompt + completion 推导，**不使用** provider 报的 total_tokens ——
   * 因为落库契约（supabase/p3_admin）有硬约束 total_tokens = prompt_tokens + completion_tokens，
   * 报的值一旦不一致会被 DB 拒。provider 报的值保留在 `reportedTotalTokens` 供数据质量排查。
   *
   * `promptCacheHitTokens` 仅供人工参考，**不参与 cost 计算**
   * （输入一律按缓存未命中计价，保守方向，见 models.cjs 文件头）。
   */
  function readUsage(json) {
    const raw = (json && json.usage) || {};
    const promptTokens = Number(raw.prompt_tokens) || 0;
    const completionTokens = Number(raw.completion_tokens) || 0;
    const reportedTotalTokens =
      raw.total_tokens === undefined || raw.total_tokens === null
        ? null
        : Number(raw.total_tokens) || 0;
    // DeepSeek 在 usage 里带 prompt_cache_hit_tokens / prompt_cache_miss_tokens
    const promptCacheHitTokens = Number(raw.prompt_cache_hit_tokens) || 0;
    const promptCacheMissTokens =
      raw.prompt_cache_miss_tokens === undefined || raw.prompt_cache_miss_tokens === null
        ? null
        : Number(raw.prompt_cache_miss_tokens) || 0;
    return {
      usageKnown: Boolean(json && json.usage && Number.isInteger(raw.prompt_tokens) && raw.prompt_tokens >= 0 && Number.isInteger(raw.completion_tokens) && raw.completion_tokens >= 0),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      reportedTotalTokens,
      promptCacheHitTokens,
      promptCacheMissTokens,
    };
  }

  async function recordSuccess({
    purpose,
    route,
    path,
    json,
    attempts,
    latencyMs,
    requestId,
    userId,
  }) {
    const tokens = readUsage(json);
    if (!usage) return tokens;
    await usage.record({
      purpose,
      provider: route.provider,
      model: route.model,
      endpoint: path,
      status: 'ok',
      usageKnown: tokens.usageKnown,
      promptTokens: tokens.promptTokens,
      completionTokens: tokens.completionTokens,
      totalTokens: tokens.totalTokens,
      reportedTotalTokens: tokens.reportedTotalTokens,
      promptCacheHitTokens: tokens.promptCacheHitTokens,
      promptCacheMissTokens: tokens.promptCacheMissTokens,
      latencyMs,
      attempts,
      requestId,
      providerRequestId: (json && json.id) || null,
      userId,
    });
    return tokens;
  }

  async function recordShapeError({
    purpose,
    route,
    path,
    json,
    attempts,
    latencyMs,
    requestId,
    userId,
    message,
  }) {
    if (usage) {
      await usage.record({
        purpose,
        provider: route.provider,
        model: route.model,
        endpoint: path,
        status: 'error',
        errorKind: 'invalid_response',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs,
        attempts,
        requestId,
        providerRequestId: (json && json.id) || null,
        userId,
      });
    }
    return new LlmError('invalid_response', message, {
      attempts,
      requestId,
      body: json,
    });
  }

  return {
    config,

    /**
     * chat/completions 调用。
     * @param {Object} options
     * @param {string} [options.purpose] extract / dialogue / reason_card
     * @param {Array<{role:string,content:string}>} options.messages
     * @param {string} [options.model] 覆盖用途路由
     * @param {number} [options.temperature]
     * @param {number} [options.maxTokens]
     * @param {'text'|'json'} [options.responseFormat] 'json' → response_format.type=json_object
     * @param {string} [options.requestId] 幂等 id；缺省自动生成 UUID（落库契约要求非空唯一）
     * @param {string} [options.userId] 业务用户 id，透传给 usage（可空）
     * @param {Object} [options.extraBody] 透传给 provider 的额外字段
     */
    async chat(options) {
      const purpose = options.purpose || 'dialogue';
      assertKnownPurpose(purpose);
      const kind = PURPOSE_KIND[purpose];
      if (kind !== 'chat') {
        throw new LlmError('config', `Purpose "${purpose}" is not a chat purpose; use embed()`);
      }
      if (!Array.isArray(options.messages) || options.messages.length === 0) {
        throw new LlmError('config', 'chat() requires a non-empty messages array');
      }
      const route = resolveRoute(purpose, options.model);
      assertMaxTokens(route.model, options.maxTokens);
      // 落库契约要求 request_id 非空且唯一，所以缺省就生成一个
      const requestId = options.requestId || newRequestId();
      const userId = options.userId === undefined ? null : options.userId;

      const body = { model: route.model, messages: options.messages };
      if (options.temperature !== undefined) body.temperature = options.temperature;
      if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
      if (options.responseFormat === 'json') body.response_format = { type: 'json_object' };
      if (options.extraBody) Object.assign(body, options.extraBody);
      /* glm-5.x 是推理型：默认思考常 20s+ 且挤占 max_tokens；实测低思考 ~3s，JSON 与回复质量一致。 */
      if (route.provider === 'zhipu' && /^glm-5/.test(route.model) && body.reasoning_effort === undefined) {
        body.reasoning_effort = 'low';
      }

      const path = endpoints.chat;
      let result;
      let effectiveRoute = route;
      try {
        result = await call({
          purpose,
          kind: 'chat',
          route,
          body,
          requestId,
          userId,
        });
      } catch (primaryError) {
        // 跨 provider 故障转移：按 LLM_FALLBACK_CHAIN 顺序尝试备用，第一个成功即止。
        const failoverKinds = ['timeout', 'rate_limited', 'server_error', 'network'];
        if (!failoverKinds.includes(primaryError && primaryError.kind)) throw primaryError;
        const chain = Array.isArray(config.fallbacks) && config.fallbacks.length
          ? config.fallbacks
          : (config.fallback ? [config.fallback] : []);
        const candidates = chain.filter(fb => fb && fb.provider && fb.model && fb.provider !== route.provider);
        if (!candidates.length) throw primaryError;
        let lastFallbackError = null;
        let recovered = false;
        for (const fb of candidates) {
          const fbRoute = { provider: fb.provider, model: fb.model, baseUrl: fb.baseUrl, apiKey: fb.apiKey };
          const fbBody = Object.assign({}, body, { model: fb.model });
          // reasoning_effort 是智谱专有参数，备用 provider 不认
          if (fbRoute.provider !== 'zhipu') delete fbBody.reasoning_effort;
          try {
            result = await call({
              purpose,
              kind: 'chat',
              route: fbRoute,
              body: fbBody,
              requestId,
              userId,
            });
            effectiveRoute = fbRoute;
            recovered = true;
            break;
          } catch (fallbackError) {
            lastFallbackError = fallbackError;
          }
        }
        if (!recovered) {
          // 全部备用也失败：抛出主错误（保留原始原因），并标注已尝试备用
          if (lastFallbackError && typeof lastFallbackError === 'object') {
            lastFallbackError.failoverAttempted = true;
          }
          throw primaryError;
        }
      }
      const { json, attempts, latencyMs } = result;

      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      const rawContent = choice && choice.message ? choice.message.content : undefined;
      if (typeof rawContent !== 'string') {
        throw await recordShapeError({
          purpose,
          route: effectiveRoute,
          path,
          json,
          attempts,
          latencyMs,
          requestId,
          userId,
          message: 'chat response is missing choices[0].message.content',
        });
      }
      // TokenHub 的推理型模型会把思维链写进正文（<think>…</think>），不能直接展示给用户。
      const content = /^tokenhub/.test(effectiveRoute.provider)
        ? rawContent.replace(/^\s*<think>[\s\S]*?(<\/think>|$)/i, '').trim()
        : rawContent;

      const tokens = await recordSuccess({
        purpose,
        route: effectiveRoute,
        path,
        json,
        attempts,
        latencyMs,
        requestId,
        userId,
      });

      return {
        content,
        model: json.model || effectiveRoute.model,
        provider: effectiveRoute.provider,
        requestId,
        finishReason: choice.finish_reason === undefined ? null : choice.finish_reason,
        usage: tokens,
        attempts,
        latencyMs,
        raw: json,
      };
    },

    /**
     * embeddings 调用。
     * @param {Object} options
     * @param {string|string[]} options.input
     * @param {number} [options.dimensions] 指定输出维度（embedding-3 支持）
     * @param {string} [options.requestId] 幂等 id；缺省自动生成 UUID
     * @param {string} [options.userId] 业务用户 id，透传给 usage（可空）
     */
    async embed(options) {
      const purpose = options.purpose || 'embedding';
      assertKnownPurpose(purpose);
      if (PURPOSE_KIND[purpose] !== 'embedding') {
        throw new LlmError('config', `Purpose "${purpose}" is not an embedding purpose; use chat()`);
      }
      const input = options.input;
      const validInput =
        (typeof input === 'string' && input.length > 0) ||
        (Array.isArray(input) && input.length > 0 && input.every(item => typeof item === 'string' && item.length > 0));
      if (!validInput) {
        throw new LlmError('config', 'embed() requires a non-empty string or a non-empty array of non-empty strings');
      }
      const route = resolveRoute(purpose, options.model);
      const requestId = options.requestId || newRequestId();
      const userId = options.userId === undefined ? null : options.userId;

      const body = { model: route.model, input };
      if (options.dimensions !== undefined) body.dimensions = options.dimensions;
      if (options.extraBody) Object.assign(body, options.extraBody);

      const path = endpoints.embedding;
      const { json, attempts, latencyMs } = await call({
        purpose,
        kind: 'embedding',
        route,
        body,
        requestId,
        userId,
      });

      const rows = Array.isArray(json.data) ? json.data : null;
      if (!rows || rows.length === 0 || !Array.isArray(rows[0].embedding)) {
        throw await recordShapeError({
          purpose,
          route,
          path,
          json,
          attempts,
          latencyMs,
          requestId,
          userId,
          message: 'embedding response is missing data[].embedding',
        });
      }

      const tokens = await recordSuccess({
        purpose,
        route,
        path,
        json,
        attempts,
        latencyMs,
        requestId,
        userId,
      });

      return {
        vectors: rows.map(row => row.embedding),
        model: json.model || route.model,
        provider: route.provider,
        requestId,
        usage: tokens,
        attempts,
        latencyMs,
        raw: json,
      };
    },
  };
}

module.exports = { createClient, LlmError, ERROR_KINDS, isRetryable, classifyStatus, parseRetryAfterMs };
