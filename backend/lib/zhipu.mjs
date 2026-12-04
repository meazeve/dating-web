/**
 * =============================================================================
 *  lib/zhipu.mjs —— 智谱 GLM 客户端封装（零第三方依赖）
 * =============================================================================
 *
 *  已核实的官方规格（照此实现，不编造）：
 *   · OpenAI 兼容 base_url：https://open.bigmodel.cn/api/paas/v4
 *   · 鉴权：请求头 Authorization: Bearer <API_KEY>
 *   · 对话：POST {baseUrl}/chat/completions
 *   · 向量：POST {baseUrl}/embeddings        （model=embedding-3，维度 256–2048 自定义）
 *
 *  设计要点：
 *   1. fetch 可注入（fetchImpl），离线单测只需传假 fetch，不发任何真实请求。
 *   2. 超时用 AbortSignal.timeout()；超时后立刻放弃，不在后台继续挂连接。
 *   3. 重试仅针对 429 / 5xx / 网络错误 / 超时；4xx（除 429）立即失败，不烧钱重试。
 *   4. 指数退避 base_delay * backoff^(attempt-1)，有上限；429 优先解析 Retry-After。
 *   5. 抛出的 ZhipuError 只含：status / code / message / latencyMs / attempt。
 *      完整 key 永不出现在任何字段或 message 中（构造时先过 redactText）。
 *
 *  返回约定：
 *   · chat()/embed() 成功 → { ok: true, data, usage, latencyMs, attempts }
 *   · 失败 → 抛 ZhipuError（带 status / code / retryable）
 *
 * =============================================================================
 */

import { redactText, redact } from './env.mjs';
import { modelsConfig } from '../config/models.config.mjs';

/** 出错时抛出的错误类型；字段白名单见下 */
export class ZhipuError extends Error {
  /**
   * @param {string} message 已脱敏的人类可读信息
   * @param {{status?: number|null, code?: string|null, retryable?: boolean, latencyMs?: number|null, attempt?: number|null, cause?: unknown}} [options]
   */
  constructor(message, options = {}) {
    super(redactText(message));
    this.name = 'ZhipuError';
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.retryable = Boolean(options.retryable);
    this.latencyMs = options.latencyMs ?? null;
    this.attempt = options.attempt ?? null;
    // 不透传原始 cause 对象：底层错误对象可能带 request headers / 完整 key
    this.causeSummary = options.cause ? redactText(options.cause?.message ?? String(options.cause)) : null;
  }

  /** 序列化给日志/CLI 用（已脱敏） */
  toJSON() {
    return {
      name: this.name,
      status: this.status,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      latencyMs: this.latencyMs,
      attempt: this.attempt,
      causeSummary: this.causeSummary,
    };
  }
}

/** 默认不做真实等待的重试延迟；测试可注入 sleepImpl 立即返回 */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 可重试的 HTTP 状态码（来自配置，缺省 429/5xx） */
const DEFAULT_RETRY_STATUS = [429, 500, 502, 503, 504];

/**
 * 截断字符串，避免把超长第三方报错整段打印
 * @param {unknown} value
 * @param {number} limit
 * @returns {string}
 */
function safeText(value, limit = 500) {
  if (value === undefined || value === null) return '';
  const text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 解析 Retry-After 头（秒数或 HTTP 日期）
 * @param {Response | { headers?: { get(name: string): string | null } }} response
 * @returns {number | null} 毫秒
 */
function parseRetryAfter(response) {
  let value = null;
  try {
    value = response?.headers?.get?.('retry-after') ?? null;
  } catch {
    value = null;
  }
  if (!value) return null;
  const trimmed = String(value).trim();
  // 纯数字：秒
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number.parseFloat(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    return null;
  }
  // HTTP 日期：目标时间 - 当前时间
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

/**
 * 创建智谱客户端
 * @param {{apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch, retry?: Partial<typeof modelsConfig.retry>, sleepImpl?: (ms:number)=>Promise<void>}} options
 */
export function createZhipuClient(options = {}) {
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  const baseUrl = (options.baseUrl ?? modelsConfig.baseUrl).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleepImpl ?? defaultSleep;
  const retry = { ...modelsConfig.retry, ...(options.retry ?? {}) };

  if (typeof fetchImpl !== 'function') {
    throw new ZhipuError('当前运行时没有可用的 fetch（需要 Node 18+）', { retryable: false });
  }

  const redactedKey = redact(apiKey);

  /** 构造请求头；空 key（本地模型）不带 Authorization */
  function buildHeaders(extra = {}) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', ...extra };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return headers;
  }

  /**
   * 单次尝试（不含重试逻辑）
   * @returns {Promise<{status:number, ok:boolean, body:any, retryAfterMs:number|null, latencyMs:number}>}
   */
  async function attemptOnce(pathName, payload, timeoutMs) {
    const url = `${baseUrl}${pathName}`;
    const startedAt = Date.now();
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const isAbort =
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' ||
        error?.cause?.name === 'TimeoutError' ||
        signal?.aborted === true;
      // 错误 message 里可能带完整 URL，但绝不含 Authorization 头；仍统一过一层脱敏
      const detail = safeText(error?.message ?? String(error), 200);
      throw new ZhipuError(
        isAbort
          ? `请求超时（${timeoutMs}ms）：POST ${pathName}`
          : `网络错误：POST ${pathName} — ${redactText(detail)}`,
        {
          status: null,
          // 超时归为网络类错误；用 TIME 前缀与 HTTP code 区分
          code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
          retryable: retry.retryOnNetworkError !== false,
          latencyMs,
          cause: error,
        },
      );
    }

    const latencyMs = Date.now() - startedAt;
    let body = null;
    let rawText = '';
    try {
      rawText = await response.text();
      body = rawText ? JSON.parse(rawText) : null;
    } catch {
      // 非 JSON 响应（例如网关 HTML 错误页）：保留前 200 字符供排查，且脱敏
      body = { error: { message: redactText(safeText(rawText, 200)) } };
    }

    return {
      status: response.status,
      ok: response.ok,
      body,
      retryAfterMs: parseRetryAfter(response),
      latencyMs,
    };
  }

  /**
   * 带重试的 POST
   * @param {string} pathName
   * @param {object} payload
   * @param {number} timeoutMs
   * @returns {Promise<{data:any, latencyMs:number, attempts:number}>}
   */
  async function postWithRetry(pathName, payload, timeoutMs) {
    const maxAttempts = Math.max(1, Number(retry.max_attempts) || 1);
    const retryStatus = Array.isArray(retry.retryOn) && retry.retryOn.length > 0 ? retry.retryOn : DEFAULT_RETRY_STATUS;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const result = await attemptOnce(pathName, payload, timeoutMs);

        if (result.ok) {
          return { data: result.body, latencyMs: result.latencyMs, attempts: attempt };
        }

        // 解析智谱错误体：{ error: { code, message } }
        const errorCode = result.body?.error?.code ?? result.body?.code ?? `HTTP_${result.status}`;
        const errorMessage = result.body?.error?.message ?? result.body?.message ?? result.body?.msg ?? '';
        const retryable = retryStatus.includes(result.status) || result.status >= 500;

        lastError = new ZhipuError(
          `智谱接口返回 ${result.status}${errorCode ? ` [${errorCode}]` : ''}${errorMessage ? `：${safeText(redactText(errorMessage), 300)}` : ''}`,
          {
            status: result.status,
            // 智谱业务错误码原样保留（不含密钥）
            code: errorCode === null || errorCode === undefined ? null : String(errorCode),
            retryable,
            latencyMs: result.latencyMs,
            attempt,
          },
        );

        if (!retryable || attempt >= maxAttempts) throw lastError;

        // 退避等待：429 优先用 Retry-After，否则指数退避
        const backoffMs = Math.round((Number(retry.base_delay_ms) || 0) * (Number(retry.backoff) || 2) ** (attempt - 1));
        const waitMs = Math.min(result.retryAfterMs ?? backoffMs, Number(retry.max_delay_ms) || 30000);
        await sleep(waitMs);
      } catch (error) {
        const zhipuError =
          error instanceof ZhipuError
            ? error
            : new ZhipuError(`未知错误：${redactText(error?.message ?? String(error))}`, {
                retryable: false,
                attempt,
                cause: error,
              });

        if (!zhipuError.retryable || attempt >= maxAttempts) throw zhipuError;

        lastError = zhipuError;
        const backoffMs = Math.round((Number(retry.base_delay_ms) || 0) * (Number(retry.backoff) || 2) ** (attempt - 1));
        await sleep(Math.min(backoffMs, Number(retry.max_delay_ms) || 30000));
      }
    }

    throw lastError ?? new ZhipuError('未知错误', { retryable: false });
  }

  /** 把 OpenAI 兼容 usage 归一化 */
  function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const promptTokens = Number(usage.prompt_tokens ?? 0);
    const completionTokens = Number(usage.completion_tokens ?? 0);
    return {
      promptTokens,
      completionTokens,
      totalTokens: Number(usage.total_tokens ?? promptTokens + completionTokens),
    };
  }

  /** 客户端对象；health 内部通过 client.chat 调用，不依赖 this 绑定 */
  const client = {
    /** 当前客户端元信息（密钥已脱敏，安全可打印） */
    info: {
      baseUrl,
      apiKey: redactedKey,
      hasApiKey: apiKey !== '',
    },

    /**
     * 对话补全
     * @param {{messages: Array<{role:string, content:string}>, model: string, temperature?: number, maxTokens?: number, timeoutMs?: number, responseFormat?: 'json'|'text'|{type:string}, extra?: Record<string, any>}} params
     * @returns {Promise<{ok:true, data:any, usage:ReturnType<typeof normalizeUsage>, latencyMs:number, attempts:number}>}
     */
    async chat(params = {}) {
      const { messages, model, temperature, maxTokens, timeoutMs, responseFormat, extra } = params;
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new ZhipuError('chat: messages 必须是非空数组', { retryable: false });
      }
      if (typeof model !== 'string' || model === '') {
        throw new ZhipuError('chat: 缺少 model', { retryable: false });
      }

      const payload = { model, messages, stream: false };
      if (Number.isFinite(temperature)) payload.temperature = temperature;
      if (Number.isInteger(maxTokens) && maxTokens > 0) payload.max_tokens = maxTokens;
      if (responseFormat === 'json') payload.response_format = { type: 'json_object' };
      else if (responseFormat && typeof responseFormat === 'object') payload.response_format = responseFormat;
      if (extra && typeof extra === 'object') Object.assign(payload, extra);

      const effectiveTimeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000;
      const result = await postWithRetry('/chat/completions', payload, effectiveTimeout);

      return {
        ok: true,
        data: result.data,
        usage: normalizeUsage(result.data?.usage),
        latencyMs: result.latencyMs,
        attempts: result.attempts,
      };
    },

    /**
     * 文本向量
     * @param {{input: string | string[], model?: string, dimensions?: number, timeoutMs?: number, extra?: Record<string, any>}} params
     * @returns {Promise<{ok:true, data:any, usage:any, latencyMs:number, attempts:number}>}
     */
    async embed(params = {}) {
      const { input, extra } = params;
      const model = params.model ?? modelsConfig.embedding.model;
      const dimensions = params.dimensions ?? modelsConfig.embedding.dimensions;
      const timeoutMs = Number.isInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : modelsConfig.embedding.timeoutMs;

      const isText = typeof input === 'string' && input.trim() !== '';
      const isTextList = Array.isArray(input) && input.length > 0 && input.every((item) => typeof item === 'string' && item !== '');
      if (!isText && !isTextList) {
        throw new ZhipuError('embed: input 必须是非空字符串或字符串数组', { retryable: false });
      }
      if (!Number.isInteger(dimensions) || dimensions < 256 || dimensions > 2048) {
        throw new ZhipuError(`embed: dimensions=${dimensions} 非法（embedding-3 仅支持 256–2048）`, { retryable: false });
      }

      const payload = { model, input, dimensions };
      if (extra && typeof extra === 'object') Object.assign(payload, extra);

      const result = await postWithRetry('/embeddings', payload, timeoutMs);
      const vectors = Array.isArray(result.data?.data) ? result.data.data : [];

      return {
        ok: true,
        data: {
          vectors: vectors.map((item) => item.embedding ?? []),
          raw: result.data,
        },
        usage: normalizeUsage(result.data?.usage),
        latencyMs: result.latencyMs,
        attempts: result.attempts,
      };
    },

    /**
     * 健康检查：发一个极小的 chat 请求（max_tokens=1），只判断 key 是否可用。
     * 网络/超时也视为不健康，但不抛错——返回结构化结果，方便 doctor 打印。
     * @param {{model?: string, timeoutMs?: number}} [params]
     * @returns {Promise<{ok:boolean, status:number|null, code:string|null, message:string, latencyMs:number|null, model:string, items:Array<{name:string, ok:boolean, detail:string}>}>}
     */
    async health(params = {}) {
      const model = params.model ?? modelsConfig.chat.tier.fast;
      const timeoutMs = Number.isInteger(params.timeoutMs) ? params.timeoutMs : 8000;
      const base = { model, status: null, code: null, latencyMs: null };
      const items = [];

      if (!apiKey) {
        const message = '未设置 API Key，无法进行健康检查';
        items.push({ name: 'auth', ok: false, detail: message });
        return { ok: false, ...base, message, items };
      }

      try {
        // 单独取方法，避免依赖 this 的绑定方式（解构调用同样可用）
        const result = await client.chat({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          maxTokens: 1,
          temperature: 0,
          timeoutMs,
        });
        const message = `key 可用（${redactedKey}），模型 ${model} 响应 ${result.latencyMs}ms`;
        items.push({ name: 'auth', ok: true, detail: `Bearer ${redactedKey} 鉴权通过` });
        items.push({ name: 'chat', ok: true, detail: `glm chat 可用，${result.latencyMs}ms，attempts=${result.attempts}` });
        return { ok: true, ...base, latencyMs: result.latencyMs, message, items };
      } catch (error) {
        const zhipuError = error instanceof ZhipuError ? error : new ZhipuError(redactText(error?.message ?? String(error)));
        // 401/403 明确是 key 问题；其余按原样上报（已脱敏）
        const message = zhipuError.status === 401 || zhipuError.status === 403
          ? `key 鉴权失败（HTTP ${zhipuError.status}）：${zhipuError.message}`
          : `健康检查失败：${zhipuError.message}`;
        items.push({ name: 'auth', ok: !(zhipuError.status === 401 || zhipuError.status === 403), detail: message });
        return {
          ok: false,
          model,
          status: zhipuError.status,
          code: zhipuError.code,
          latencyMs: zhipuError.latencyMs,
          message,
          items,
        };
      }
    },
  };

  return client;
}

export default createZhipuClient;
