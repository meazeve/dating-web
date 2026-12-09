/*
 * web/api-client.js —— 产品 API 的零依赖 fetch 封装（Lane E）
 *
 * 职责：
 *   1. 拼 URL / 注入 Authorization 与开发调试头；
 *   2. 统一处理 {ok,data,error,requestId} 包络（见 docs/MVP_CONTRACT.md §8.1）；
 *   3. 超时、网络错误、401 回登录、幂等键（§8.2）；
 *   4. 暴露 createApiClient({fetch,base,token,devUserId}) 供 node --test 直接单测。
 *
 * 本文件既是浏览器经典脚本（window.ApiClient / window.API），也是 CommonJS 模块。
 * 不含任何密钥；token 来自 Supabase 会话（cloud.js 的 KB.session）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) {
    root.ApiClient = api;
    if (root.window) root.window.ApiClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_API_BASE = 'http://127.0.0.1:8787';
  var DEFAULT_TIMEOUT_MS = 15000;
  var MUTATING = { POST: true, PUT: true, PATCH: true, DELETE: true };
  var SAFE_METHODS = { GET: true, HEAD: true, OPTIONS: true };
  var RETRYABLE_STATUS = { 429: true, 502: true, 503: true, 504: true };
  var MAX_RETRIES = 2;
  var MAX_RETRY_WAIT_MS = 5000;

  var CONSENT_ALIAS = { ai_agent: 'ai_dialogue' };

  function getWindow() {
    return typeof window !== 'undefined' && window ? window : null;
  }

  function trimSlash(value) {
    return String(value || '').replace(/\/+$/, '');
  }

  function uuid() {
    var c = typeof crypto !== 'undefined' ? crypto : null;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    /* 裸 HTTP 下没有 randomUUID：交给 KB 的 getRandomValues 实现，避免退化成弱随机 */
    var w = getWindow();
    if (w && w.KB && typeof w.KB.uniqueId === 'function') return w.KB.uniqueId();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (ch) {
      var r = (Math.random() * 16) | 0;
      var v = ch === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function ApiError(options) {
    var opts = options || {};
    var message = opts.message || '请求失败';
    var err = new Error(message);
    err.name = 'ApiError';
    err.code = opts.code || 'INTERNAL';
    err.status = opts.status || 0;
    err.details = opts.details || null;
    err.requestId = opts.requestId || null;
    err.network = !!opts.network;
    err.timeout = !!opts.timeout;
    if (Object.setPrototypeOf) Object.setPrototypeOf(err, ApiError.prototype);
    return err;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function statusToCode(status) {
    switch (status) {
      case 400: return 'VALIDATION_ERROR';
      case 401: return 'AUTH_REQUIRED';
      case 403: return 'FORBIDDEN';
      case 404: return 'NOT_FOUND';
      case 409: return 'CONFLICT';
      case 413: return 'PAYLOAD_TOO_LARGE';
      case 422: return 'VALIDATION_ERROR';
      case 429: return 'RATE_LIMITED';
      case 500: return 'INTERNAL';
      case 501: return 'NOT_IMPLEMENTED';
      case 502: return 'UPSTREAM_LLM';
      case 503: return 'UPSTREAM_DB';
      default: return status >= 500 ? 'INTERNAL' : 'VALIDATION_ERROR';
    }
  }

  function buildQuery(query) {
    if (!query) return '';
    var parts = [];
    Object.keys(query).forEach(function (key) {
      var value = query[key];
      if (value === undefined || value === null || value === '') return;
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  function headerReader(res) {
    var headers = res && res.headers;
    if (!headers) return function () { return null; };
    return function (name) {
      try {
        if (typeof headers.get === 'function') return headers.get(name);
        var lower = String(name).toLowerCase();
        if (headers[lower] !== undefined) return headers[lower];
        return null;
      } catch (_) { return null; }
    };
  }

  /**
   * @param {object} options
   * @param {Function} [options.fetch]      注入 fetch（单测用）
   * @param {string}   [options.base]       API_BASE；缺省读 window.API_BASE / DATING_API_BASE / 127.0.0.1:8787
   * @param {string|Function} [options.token] access token 或返回 token 的函数
   * @param {string}   [options.devUserId]  开发模式下的 x-dev-user-id（仅本地）
   * @param {string}   [options.devRole]    开发模式下的 x-dev-role
   * @param {number}   [options.timeoutMs]  默认 15000
   * @param {Function} [options.onUnauthorized] 401 回调
   * @param {Function} [options.refreshToken]   401 时尝试刷新会话
   * @param {Function} [options.uuid]       幂等键生成器（单测用）
   */
  function createApiClient(options) {
    var opts = options || {};
    var fetchImpl = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    var fixedBase = opts.base ? trimSlash(opts.base) : null;
    var timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    var makeUuid = typeof opts.uuid === 'function' ? opts.uuid : uuid;
    var unauthorizedNotified = false;
    var search = opts.locationSearch !== undefined
      ? String(opts.locationSearch || '')
      : (typeof location !== 'undefined' && location ? String(location.search || '') : '');

    /* 判定某个地址是否就是 Supabase 地址（与 SUPABASE_CONFIG.url 相同）：
       产品业务请求绝不能发往 Supabase，任何来源的候选基址都用它过滤。 */
    function isSupabaseUrl(url) {
      if (!url) return false;
      var w = getWindow();
      var supabaseUrl = w && w.SUPABASE_CONFIG && w.SUPABASE_CONFIG.url;
      return !!(supabaseUrl && trimSlash(supabaseUrl) === trimSlash(url));
    }

    /* 页面参数覆盖：?datingApi= 优先；?api= 也接受，但若它指向 Supabase（与
       SUPABASE_CONFIG.url 相同）就忽略，避免把 Supabase 地址误当产品 API。 */
    function queryOverride() {
      if (!search) return null;
      var params;
      try { params = new URLSearchParams(search); } catch (_) { return null; }
      var dating = params.get('datingApi');
      if (dating) return trimSlash(dating);
      var api = params.get('api');
      if (!api) return null;
      if (isSupabaseUrl(api)) return null;
      return trimSlash(api);
    }

    /* 基址解析顺序：opts.base（显式传入，不过滤） → ?datingApi=/?api= →
       window.API_BASE → window.DATING_API_BASE → 默认 127.0.0.1:8787。
       除 opts.base 外，等于 SUPABASE_CONFIG.url 的候选一律跳过。 */
    function currentBase() {
      if (fixedBase) return fixedBase;
      var overlay = queryOverride();
      if (overlay) return overlay;
      var w = getWindow();
      if (w) {
        var candidates = [w.API_BASE, w.DATING_API_BASE];
        for (var i = 0; i < candidates.length; i += 1) {
          if (candidates[i] && !isSupabaseUrl(candidates[i])) return trimSlash(candidates[i]);
        }
      }
      return DEFAULT_API_BASE;
    }

    function currentDevUserId() {
      if (opts.devUserId !== undefined) return opts.devUserId;
      var w = getWindow();
      return w && w.DEV_USER_ID ? String(w.DEV_USER_ID) : null;
    }

    function currentDevRole() {
      if (opts.devRole !== undefined) return opts.devRole;
      var w = getWindow();
      return w && w.DEV_ROLE ? String(w.DEV_ROLE) : null;
    }

    async function resolveToken() {
      if (typeof opts.token === 'function') return (await opts.token()) || null;
      if (typeof opts.token === 'string') return opts.token || null;
      var w = getWindow();
      return (w && w.KB && w.KB.session && w.KB.session.access_token) || null;
    }

    async function refreshToken() {
      if (typeof opts.refreshToken !== 'function') return null;
      try { return (await opts.refreshToken()) || null; } catch (_) { return null; }
    }

    function notifyUnauthorized(error) {
      if (unauthorizedNotified) return;
      unauthorizedNotified = true;
      try {
        if (typeof opts.onUnauthorized === 'function') { opts.onUnauthorized(error); return; }
        var w = getWindow();
        if (!w) return;
        if (typeof w.onApiUnauthorized === 'function') { w.onApiUnauthorized(error); return; }
        if (w.dispatchEvent && typeof Event === 'function') {
          w.dispatchEvent(new Event('api:unauthorized'));
        }
      } catch (_) { /* 回调失败不影响主流程 */ }
    }

    function networkError(cause, timedOut) {
      var message = timedOut
        ? '请求超时，请检查网络后重试'
        : '无法连接服务，请检查网络或 API 地址';
      var err = new ApiError({ code: 'NETWORK', message: message, network: true, timeout: !!timedOut });
      err.cause = cause;
      return err;
    }

    function abortError(signal) {
      if (signal.reason !== undefined && signal.reason !== null) return signal.reason;
      var error = new Error('请求已取消');
      error.name = 'AbortError';
      return error;
    }

    function throwIfAborted(signal) {
      if (signal && signal.aborted) throw abortError(signal);
    }

    function waitForRetry(delayMs, signal) {
      throwIfAborted(signal);
      return new Promise(function (resolve, reject) {
        function cleanup() {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        function onAbort() { cleanup(); reject(abortError(signal)); }
        var timer = setTimeout(function () { cleanup(); resolve(); }, delayMs);
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
      });
    }

    function retryAfterMs(value) {
      if (!value) return null;
      var text = String(value).trim();
      if (/^\d+$/.test(text)) {
        var seconds = Number(text);
        return Number.isFinite(seconds) ? seconds * 1000 : null;
      }
      var date = Date.parse(text);
      return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
    }

    async function fetchWithTimeout(url, init, requestTimeoutMs) {
      var signal = init.signal;
      throwIfAborted(signal);
      if (!fetchImpl) throw new ApiError({ code: 'NETWORK', message: '当前环境没有可用的 fetch', network: true });
      var effectiveTimeoutMs = Number(requestTimeoutMs) > 0 ? Number(requestTimeoutMs) : timeoutMs;
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) init.signal = controller.signal;
      var settled = false;
      return new Promise(function (resolve, reject) {
        function cleanup() {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        function onAbort() {
          if (settled) return;
          settled = true;
          cleanup();
          if (controller) controller.abort();
          reject(abortError(signal));
        }
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          cleanup();
          if (controller) controller.abort();
          reject(networkError(null, true));
        }, effectiveTimeoutMs);
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
        Promise.resolve()
          .then(function () {
            throwIfAborted(signal);
            return fetchImpl(url, init);
          })
          .then(async function (res) {
            if (settled) return;
            return { res: res, payload: await readBody(res) };
          })
          .then(function (response) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(response);
          }, function (cause) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(cause instanceof ApiError ? cause : networkError(cause, false));
          });
      });
    }

    async function readBody(res) {
      var text = '';
      if (res && typeof res.text === 'function') text = await res.text();
      else if (res && typeof res.json === 'function') return await res.json();
      if (!text) return null;
      try { return JSON.parse(text); } catch (_) { return null; }
    }

    var lastMeta = { status: 0, requestId: null, replayed: false };

    /**
     * 发一次 HTTP 请求，成功返回 data，失败抛 ApiError。
     * @param {string} method
     * @param {string} path
     * @param {*} [body]
     * @param {{query?:object,idempotencyKey?:string|null,retrySafe?:boolean,retries?:number,timeoutMs?:number,requestId?:string,raw?:boolean,signal?:AbortSignal}} [options]
     */
    async function request(method, path, body, options) {
      var opts2 = options || {};
      var upper = String(method || 'GET').toUpperCase();
      var isMutation = !!MUTATING[upper];
      var idempotencyKey = opts2.idempotencyKey;
      if (idempotencyKey === undefined && isMutation) idempotencyKey = makeUuid();
      var canRetry = !!SAFE_METHODS[upper] || !!(
        isMutation && opts2.retrySafe === true &&
        Object.prototype.hasOwnProperty.call(opts2, 'idempotencyKey') &&
        typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      );
      var requestedRetries = typeof opts2.retries === 'number' && Number.isFinite(opts2.retries)
        ? Math.max(0, Math.floor(opts2.retries))
        : (Object.prototype.hasOwnProperty.call(opts2, 'retries') ? 0 : 1);
      var retries = canRetry ? Math.min(requestedRetries, MAX_RETRIES) : 0;
      var retryWaitMs = 0;
      var requestTimeout = Number(opts2.timeoutMs) > 0 ? Number(opts2.timeoutMs) : timeoutMs;
      throwIfAborted(opts2.signal);
      var url = /^https?:/i.test(path) ? path : currentBase() + (String(path).charAt(0) === '/' ? path : '/' + path) + buildQuery(opts2.query);
      var token = await resolveToken();
      throwIfAborted(opts2.signal);
      var requestDeadline = Date.now() + requestTimeout + (retries ? MAX_RETRY_WAIT_MS : 0);
      var triedRefresh = false;

      var attempt = 0;
      for (;;) {
        throwIfAborted(opts2.signal);
        var headers = { Accept: 'application/json' };
        if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
        if (token) headers.Authorization = 'Bearer ' + token;
        var devUserId = currentDevUserId();
        var devRole = currentDevRole();
        if (devUserId) headers['x-dev-user-id'] = devUserId;
        if (devRole) headers['x-dev-role'] = devRole;
        if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
        if (opts2.requestId) headers['X-Request-Id'] = opts2.requestId;

        var init = { method: upper, headers: headers, cache: 'no-store' };
        if (body !== undefined && body !== null) init.body = JSON.stringify(body);
        if (opts2.signal) init.signal = opts2.signal;

        var res;
        var payload;
        try {
          var remainingTimeout = requestDeadline - Date.now();
          if (remainingTimeout <= 0) throw networkError(null, true);
          var response = await fetchWithTimeout(url, init, Math.min(requestTimeout, remainingTimeout));
          res = response.res;
          payload = response.payload;
        } catch (err) {
          if (attempt < retries && err.network && !(opts2.signal && opts2.signal.aborted)) {
            var networkBackoff = 250 * Math.pow(2, attempt);
            var networkJitter = Math.floor(networkBackoff * (Math.random() * 0.5));
            var networkDelay = Math.min(networkBackoff - Math.floor(networkBackoff * 0.25) + networkJitter, MAX_RETRY_WAIT_MS - retryWaitMs);
            if (networkDelay <= 0) throw err;
            attempt += 1;
            retryWaitMs += networkDelay;
            await waitForRetry(networkDelay, opts2.signal);
            continue;
          }
          throw err;
        }

        var readHeader = headerReader(res);
        var requestId = (payload && payload.requestId) || readHeader('x-request-id') || null;
        var apiError = payload && payload.error;
        var ok = res.status >= 200 && res.status < 300 && (!payload || payload.ok !== false);

        if (!ok) {
          var code = (apiError && apiError.code) || statusToCode(res.status);
          var message = (apiError && apiError.message) || defaultMessage(code);
          var error = new ApiError({
            code: code,
            message: message,
            status: res.status,
            details: (apiError && apiError.details) || null,
            requestId: requestId
          });

          if (res.status === 401 && !triedRefresh) {
            triedRefresh = true;
            var next = await refreshToken();
            if (next && next !== token) { token = next; attempt = 0; continue; }
          }
          if (RETRYABLE_STATUS[res.status] && attempt < retries && !(opts2.signal && opts2.signal.aborted)) {
            var serverDelay = res.status === 429 ? retryAfterMs(readHeader('retry-after')) : null;
            var remainingRetryWait = MAX_RETRY_WAIT_MS - retryWaitMs;
            var retryDelay;
            if (serverDelay !== null) {
              if (serverDelay > remainingRetryWait) throw error;
              retryDelay = serverDelay;
            } else {
              var backoff = 250 * Math.pow(2, attempt);
              var jitter = Math.floor(backoff * (Math.random() * 0.5));
              retryDelay = backoff - Math.floor(backoff * 0.25) + jitter;
              if (retryDelay > remainingRetryWait) throw error;
            }
            attempt += 1;
            retryWaitMs += retryDelay;
            await waitForRetry(retryDelay, opts2.signal);
            continue;
          }
          if (res.status === 401) notifyUnauthorized(error);
          throw error;
        }

        unauthorizedNotified = false;
        lastMeta = { status: res.status, requestId: requestId, replayed: !!(payload && payload.replayed) };
        return payload ? (payload.data === undefined ? null : payload.data) : null;
      }
    }

    function defaultMessage(code) {
      var table = {
        AUTH_REQUIRED: '需要登录',
        AUTH_INVALID: '登录已过期，请重新登录',
        FORBIDDEN: '无权访问',
        NOT_FOUND: '找不到该内容',
        CONFLICT: '数据状态冲突',
        STATE_INVALID: '当前状态不允许该操作',
        DECISION_CLOSED: '该匹配已结束或已表态',
        RATE_LIMITED: '操作太频繁，请稍后再试',
        UPSTREAM_LLM: '模型服务暂不可用，请重试',
        UPSTREAM_AUTH: '账号服务暂不可用，请重试',
        UPSTREAM_DB: '数据服务暂不可用，请重试',
        NOT_IMPLEMENTED: '该能力尚未实现',
        NETWORK: '无法连接服务',
        INTERNAL: '服务内部错误'
      };
      return table[code] || '请求失败';
    }

    return {
      base: function () { return currentBase(); },
      lastMeta: function () { return lastMeta; },
      request: request,
      get: function (path, options) {
        return request('GET', path, undefined, options);
      },
      post: function (path, body, options) {
        return request('POST', path, body === undefined ? {} : body, options);
      },
      put: function (path, body, options) {
        return request('PUT', path, body === undefined ? {} : body, options);
      },
      patch: function (path, body, options) {
        return request('PATCH', path, body === undefined ? {} : body, options);
      },
      delete: function (path, body, options) {
        return request('DELETE', path, body, options);
      }
    };
  }

  /** 把契约里的接口收敛成命名方法，避免页面里散落字符串。 */
  function createDatingApi(client) {
    function consentType(type) {
      return CONSENT_ALIAS[type] || type;
    }
    return {
      client: client,
      health: function () { return client.get('/healthz'); },

      me: function () { return client.get('/api/me'); },
      deleteMe: function (reason) { return client.delete('/api/me', { confirm: 'DELETE', reason: reason || null }); },

      consent: function (type, granted, version) {
        return client.post('/api/consents', {
          type: consentType(type),
          version: version || '2026-12-01',
          granted: granted !== false
        });
      },
      consents: function (types) {
        var self = this;
        var list = types || ['terms', 'privacy', 'ai_agent'];
        return Promise.all(list.map(function (type) { return self.consent(type, true); }));
      },

      getProfile: function () { return client.get('/api/profile'); },
      putProfile: function (expectedVersion, fields, tags) {
        return client.put('/api/profile', { expectedVersion: expectedVersion, fields: fields || {}, tags: tags });
      },

      /* 我的分身：近期记忆 / 指令 / 知识库（第一期） */
      listAgentMemories: function () { return client.get('/api/agent/memories'); },
      addAgentMemory: function (text) { return client.post('/api/agent/memories', { text: text }); },
      updateAgentMemory: function (id, text) {
        return client.put('/api/agent/memories/' + encodeURIComponent(id), { text: text });
      },
      deleteAgentMemory: function (id) {
        return client.delete('/api/agent/memories/' + encodeURIComponent(id));
      },
      getAgentInstruction: function () { return client.get('/api/agent/instruction'); },
      putAgentInstruction: function (text) { return client.put('/api/agent/instruction', { text: text }); },
      listAgentKnowledge: function () { return client.get('/api/agent/knowledge'); },
      addAgentKnowledge: function (item) { return client.post('/api/agent/knowledge', item || {}); },
      deleteAgentKnowledge: function (id) {
        return client.delete('/api/agent/knowledge/' + encodeURIComponent(id));
      },

      /* 对话记录：用户 ↔ 本人分身（资料收集 + 配对缺资料回问） */
      listAgentThreads: function () { return client.get('/api/agent/threads'); },
      getAgentThread: function (id) { return client.get('/api/agent/threads/' + encodeURIComponent(id)); },
      getOnboardingThread: function (id) { return client.get('/api/agent/onboarding/' + encodeURIComponent(id)); },
      replyAgentThread: function (id, content) {
        return client.post('/api/agent/threads/' + encodeURIComponent(id) + '/messages', { content: content });
      },
      closeAgentThread: function (id) {
        return client.post('/api/agent/threads/' + encodeURIComponent(id) + '/close', {});
      },
      deleteAgentThread: function (id) {
        return client.delete('/api/agent/threads/' + encodeURIComponent(id));
      },
      deleteAgentThreads: function (ids) {
        return client.delete('/api/agent/threads', { ids: ids || [] });
      },

      startOnboarding: function (forceNew, mode) {
        return client.post('/api/onboarding/sessions', { forceNew: !!forceNew, mode: mode || 'standard' });
      },
      getOnboarding: function (sessionId, query) {
        return client.get('/api/onboarding/sessions/' + encodeURIComponent(sessionId), { query: query });
      },
      sendMessage: function (sessionId, content, options) {
        var o = options || {};
        return client.post('/api/onboarding/sessions/' + encodeURIComponent(sessionId) + '/messages', {
          clientMessageId: o.clientMessageId || uuid(),
          content: content,
          intent: o.intent || 'self_intro'
        }, { idempotencyKey: o.idempotencyKey || o.clientMessageId, timeoutMs: 90000, retries: 0 });
      },
      confirmOnboarding: function (sessionId, payload) {
        return client.post('/api/onboarding/sessions/' + encodeURIComponent(sessionId) + '/confirm', payload, { idempotencyKey: payload && payload.confirmIdempotencyKey, timeoutMs: 90000, retries: 0 });
      },

      home: function () { return client.get('/api/home'); },
      matchingRun: function (scope, userId) {
        /* 9 轮双分身对话是长任务：默认 15s 一定会超时。 */
        return client.post('/api/matching/run', { scope: scope || 'all', userId: userId || null, limit: 50, dryRun: false }, { timeoutMs: 300000 });
      },
      currentMatch: function () { return client.get('/api/matches/current'); },
      /* 活跃匹配池：本周报名状态 + 自动每周报名偏好 */
      optInStatus: function () { return client.get('/api/matches/opt-in'); },
      optIn: function (autoWeekly) {
        var body = autoWeekly === undefined || autoWeekly === null ? {} : { autoWeekly: !!autoWeekly };
        return client.post('/api/matches/opt-in', body);
      },
      updateOptInSettings: function (autoWeekly) {
        return client.put('/api/matches/opt-in/settings', { autoWeekly: !!autoWeekly });
      },
      getMatch: function (matchId) { return client.get('/api/matches/' + encodeURIComponent(matchId)); },
      listMatches: function (query) { return client.get('/api/matches', { query: query }); },
      decide: function (matchId, decision, reason) {
        return client.post('/api/matches/' + encodeURIComponent(matchId) + '/decision', { decision: decision, reason: reason || null });
      },
      /* 任一方主动结束 mutual_yes 的匹配；未完结的约会会一并取消。 */
      closeMatch: function (matchId, reason) {
        return client.post('/api/matches/' + encodeURIComponent(matchId) + '/close', { reason: reason || 'user_left' });
      },

      proposeDate: function (matchId, proposals, note) {
        return client.post('/api/matches/' + encodeURIComponent(matchId) + '/dates/proposals', { proposals: proposals, note: note || null });
      },
      listDates: function (scope) { return client.get('/api/dates', { query: { scope: scope || 'upcoming' } }); },
      getDate: function (dateId) { return client.get('/api/dates/' + encodeURIComponent(dateId)); },
      selectProposal: function (dateId, proposalId) {
        return client.post('/api/dates/' + encodeURIComponent(dateId) + '/select', { proposalId: proposalId });
      },
      confirmDate: function (dateId, confirm) {
        return client.post('/api/dates/' + encodeURIComponent(dateId) + '/confirm', { confirm: confirm !== false });
      },
      cancelDate: function (dateId) {
        return client.post('/api/dates/' + encodeURIComponent(dateId) + '/cancel');
      },
      completeDate: function (dateId, occurred, note) {
        return client.post('/api/dates/' + encodeURIComponent(dateId) + '/complete', { occurred: occurred !== false, note: note || null });
      },

      submitFeedback: function (payload) { return client.post('/api/feedback', payload); },
      listFeedback: function () { return client.get('/api/feedback'); },

      report: function (payload) { return client.post('/api/reports', payload); },
      block: function (payload) { return client.post('/api/blocks', payload); },
      checkin: function (payload) { return client.post('/api/safety/checkins', payload); },

      notifications: function (query) { return client.get('/api/notifications', { query: query }); },
      markNotifications: function (ids, markAll) {
        return client.post('/api/notifications', { ids: ids || [], markAll: !!markAll });
      },
      config: function () { return client.get('/api/config'); },
      /* 模式 B：注册后由后端（service_role）标记邮箱已确认；开关关闭时后端返回 404。 */
      confirmSignup: function (userId) {
        return client.post('/api/auth/confirm-signup', { userId: userId });
      }
    };
  }

  var exportsObject = {
    createApiClient: createApiClient,
    createDatingApi: createDatingApi,
    ApiError: ApiError,
    DEFAULT_API_BASE: DEFAULT_API_BASE,
    CONSENT_ALIAS: CONSENT_ALIAS,
    statusToCode: statusToCode
  };

  /* 浏览器里顺带创建默认实例：token 惰性取自 cloud.js 的 KB.session。 */
  var w = getWindow();
  if (w) {
    w.apiClient = createApiClient({
      token: function () { return w.KB && w.KB.session ? w.KB.session.access_token : null; },
      refreshToken: async function () {
        if (!w.KB || typeof w.KB.restore !== 'function') return null;
        try {
          await w.KB.restore();
          return w.KB.session && w.KB.session.access_token ? w.KB.session.access_token : null;
        } catch (_) { return null; }
      }
    });
    w.API = createDatingApi(w.apiClient);
  }

  return exportsObject;
});
