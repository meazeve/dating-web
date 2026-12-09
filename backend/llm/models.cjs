'use strict';

/**
 * 模型注册表。
 *
 * ⚠️ 价格随官方调整，需定期核对 —— 这里的单价只是「估算用的快照」，
 *    不是账单依据。每次核对后请更新 `priceVerifiedAt`。
 *    核对来源：
 *      - 智谱：bigmodel.cn 定价页
 *      - DeepSeek：https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *      - 千问（百炼）：help.aliyun.com/zh/model-studio/model-pricing（取北京地域）
 *
 * ── 两种计价口径 ──────────────────────────────────────────────────────────
 * 1. `flat`（智谱）：每百万 token 单一价，不区分输入/输出。
 *    cost = (prompt_tokens + completion_tokens) / 1e6 × cnyPerMillionTokens
 *
 * 2. `split`（DeepSeek）：输入 / 输出分别定价，且输入分「缓存命中 / 未命中」。
 *    cost = prompt_tokens / 1e6 × inputCnyPerMillionTokens
 *         + completion_tokens / 1e6 × outputCnyPerMillionTokens
 *
 * ── split 口径的两条保守约定（team-lead 2026-12-04 拍板）──────────────────
 * a) **一律按高峰价计价，不做时段判断。**
 *    DeepSeek 高峰时段 = 北京时间周一至周五（不含中国法定节假日）9:00–12:00、14:00–18:00，
 *    其余为空闲，空闲价是高峰的一半。按高峰价算只会高估、不会低估，是保守方向；
 *    做时段判断要维护中国法定节假日日历，收益极小、错一个就低估成本。
 *    → 实际空闲时段的真实成本约为本层估算值的一半。
 * b) **输入一律按「缓存未命中」计价，不区分缓存命中。**
 *    同样因为保守方向。若响应里带了缓存命中 token 数，usage.cjs 会额外记
 *    `promptCacheHitTokens` 供人工参考，但**不参与 cost 计算**。
 *
 * 未在本表登记的 model id 一律视为「未知模型」：
 *   - 默认直接报错（防止把没核过价的模型悄悄用上，导致账单不可归因）
 *   - 显式设置 LLM_ALLOW_UNREGISTERED_MODELS=true 才放行，此时 cost_cny 记为 null
 */

const PRICE_NOTE = '价格随官方调整，需定期核对';

/**
 * @typedef {Object} FlatPricing
 * @property {'flat'} type
 * @property {number} cnyPerMillionTokens  每百万 token 单一价（不分输入/输出）
 *
 * @typedef {Object} SplitPricing
 * @property {'split'} type
 * @property {number} inputCnyPerMillionTokens         输入（缓存未命中）价 —— 计价用这个
 * @property {number} outputCnyPerMillionTokens        输出价
 * @property {number} cachedInputCnyPerMillionTokens   输入（缓存命中）价 —— 仅记录，计价不用
 * @property {'peak'} basis                            固定按高峰价（或恒定单价）
 * @property {{cachedInput:number,input:number,output:number}|null} offPeakReference
 *           空闲时段参考价（高峰的一半）。**仅供人工对比，禁止用于 cost 计算。**
 *           无时段价的 provider（千问）为 null。
 *
 * @typedef {Object} ModelSpec
 * @property {string} id                调用时 `model` 字段的取值
 * @property {string} provider          归属 provider（zhipu / deepseek / local）
 * @property {'chat'|'embedding'} kind  端点类型
 * @property {FlatPricing|SplitPricing} pricing
 * @property {number|null} priceCnyPerMillionTokens
 *           向后兼容字段：flat 模型 = 单一价；split 模型 = null（没有单一价）
 * @property {number} contextTokens     上下文窗口
 * @property {number|null} maxOutputTokens 最大输出
 * @property {number|null} dimensions   向量维度（仅 embedding）
 * @property {number|null} concurrencyLimit 官方并发上限（仅记录，本层不做限流）
 * @property {string} tier              档位说明
 * @property {string} note              备注
 * @property {string|null} priceVerifiedAt 单价核对日期
 */

/** @type {Record<string, ModelSpec>} */
const MODELS = Object.freeze({
  // ── 智谱：flat 单一价 ────────────────────────────────────────────────────
  'glm-4-flash-250414': Object.freeze({
    id: 'glm-4-flash-250414',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0 }),
    priceCnyPerMillionTokens: 0,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'free',
    note: '免费档；并发按用户等级 V0~V3 限制（如 200/1000/2000/3000），不要假设无限并发',
    priceVerifiedAt: '2026-12-04',
  }),
  'glm-4-flashx-250414': Object.freeze({
    id: 'glm-4-flashx-250414',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.1 }),
    priceCnyPerMillionTokens: 0.1,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'cheap',
    note: '¥0.1 / 百万 token',
    priceVerifiedAt: '2026-12-04',
  }),
  'glm-4-air-250414': Object.freeze({
    id: 'glm-4-air-250414',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'balanced',
    note: '¥0.5 / 百万 token',
    priceVerifiedAt: '2026-12-04',
  }),
  'glm-4-airx': Object.freeze({
    id: 'glm-4-airx',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 10 }),
    priceCnyPerMillionTokens: 10,
    contextTokens: 8 * 1024,
    maxOutputTokens: 4 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'fast',
    note: '¥10 / 百万 token；高速版，上下文仅 8K、输出 4K',
    priceVerifiedAt: '2026-12-04',
  }),
  'glm-4-plus': Object.freeze({
    id: 'glm-4-plus',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 5 }),
    priceCnyPerMillionTokens: 5,
    contextTokens: 128 * 1024,
    maxOutputTokens: 4 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flagship',
    note: '¥5 / 百万 token；旗舰',
    priceVerifiedAt: '2026-12-04',
  }),
  'embedding-3': Object.freeze({
    id: 'embedding-3',
    provider: 'zhipu',
    kind: 'embedding',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 8192,
    maxOutputTokens: null,
    dimensions: 2048,
    concurrencyLimit: null,
    tier: 'embedding',
    note: '¥0.5 / 百万 token；2048 维，可通过 dimensions 指定输出维度',
    priceVerifiedAt: '2026-12-04',
  }),

  // ── 千问（阿里云百炼 DashScope，OpenAI 兼容模式）：split 输入/输出分档 ─────
  // 价格取**华北2（北京）**地域的按量原价，未含限时折扣与 Batch 价。
  // 新加坡 / 美东 / 法兰克福有独立域名与更贵的价格，跨地域 API Key 不能混用。
  // qwen3.7-plus 按「输入 ≤256K → 输入 ≤1M」分两档，本层按**保守方向取 ≤256K 档**：
  // 只要单次 prompt 不超过 256K（本项目的调用远低于此），估算值就是准的；超过时只会低估。
  'qwen3.8-flash': Object.freeze({
    id: 'qwen3.8-flash',
    provider: 'qwen',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'split',
      inputCnyPerMillionTokens: 0.8,
      outputCnyPerMillionTokens: 2.7,
      cachedInputCnyPerMillionTokens: 0.1, // 仅记录，不参与计价
      basis: 'peak', // 无时段价，与 DeepSeek 同口径（恒定单价）
      offPeakReference: null,
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 128 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flash',
    note: 'Qwen3.8-Flash。北京：输入 ¥0.8 / 输出 ¥2.7 / 输入(命中) ¥0.1（每百万 token）',
    priceVerifiedAt: '2026-12-04',
  }),
  'qwen3.7-plus': Object.freeze({
    id: 'qwen3.7-plus',
    provider: 'qwen',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'split',
      inputCnyPerMillionTokens: 2, // 输入 ≤256K 档（保守）
      outputCnyPerMillionTokens: 8,
      cachedInputCnyPerMillionTokens: 0.4, // 仅记录，不参与计价
      basis: 'peak',
      offPeakReference: null,
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 128 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'balanced',
    note:
      'Qwen3.7-Plus。北京：输入 ¥2 / 输出 ¥8 / 输入(命中) ¥0.4（≤256K 输入档）；' +
      '256K–1M 档为 ¥6 / ¥24，超过 256K 时本层估算会偏低',
    priceVerifiedAt: '2026-12-04',
  }),
  'qwen4-max': Object.freeze({
    id: 'qwen4-max',
    provider: 'qwen',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'split',
      inputCnyPerMillionTokens: 10,
      outputCnyPerMillionTokens: 30,
      cachedInputCnyPerMillionTokens: null, // 缓存价另页说明，不在此估算
      basis: 'peak',
      offPeakReference: null,
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 128 * 1024, // 思考模式下可达 262,144
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flagship',
    note: 'Qwen4-Max。北京：输入 ¥10 / 输出 ¥30（每百万 token，输出含思维链）',
    priceVerifiedAt: '2026-12-04',
  }),
  'text-embedding-v4': Object.freeze({
    id: 'text-embedding-v4',
    provider: 'qwen',
    kind: 'embedding',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 8192,
    maxOutputTokens: null,
    dimensions: 2048,
    concurrencyLimit: null,
    tier: 'embedding',
    note: '北京 ¥0.5 / 百万 token；默认 1024 维，可选 2048/1536/1024/768/512/256/128/64',
    priceVerifiedAt: '2026-12-04',
  }),
  'qwen3.7-text-embedding': Object.freeze({
    id: 'qwen3.7-text-embedding',
    provider: 'qwen',
    kind: 'embedding',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 128 * 1024,
    maxOutputTokens: null,
    dimensions: 2560,
    concurrencyLimit: null,
    tier: 'embedding',
    note: '北京 ¥0.5 / 百万 token；默认 1024 维，可选 2560/2048/1536/768/512/256',
    priceVerifiedAt: '2026-12-04',
  }),

  // ── AMD Radeon 开发者平台（聚合端点）────────────────────────────────────
  // 实测 Qwen3.8-Flash-Next 单轮 ~1s，明显快于智谱 glm-4-air；价格按平台未核价处理（cost_cny=null）。
  'Qwen3.8-Flash-Next': Object.freeze({
    id: 'Qwen3.8-Flash-Next',
    provider: 'amd',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'flat',
      cnyPerMillionTokens: null,
      basis: 'unknown',
      offPeakReference: null,
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 262_144,
    maxOutputTokens: 32_768,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flash',
    note: 'AMD Radeon 平台 Qwen3.8-Flash-Next，支持 JSON/结构化输出；价格未核价（cost_cny=null）',
    priceVerifiedAt: null,
  }),

  // ── 腾讯 TokenHub（OpenAI 兼容；两个 key 各自额度，故配两个 provider）────
  // 未核价：价格按平台未公布处理（cost_cny=null）。
  'minimax-m2.7': Object.freeze({
    id: 'minimax-m2.7',
    provider: 'tokenhub',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: null, basis: 'unknown', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 128 * 1024,
    maxOutputTokens: null,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'chat',
    note: '腾讯 TokenHub MiniMax-M2.7；价格未核价（cost_cny=null）',
    priceVerifiedAt: null,
  }),
  'hy-role': Object.freeze({
    id: 'hy-role',
    provider: 'tokenhub',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: null, basis: 'unknown', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 128 * 1024,
    maxOutputTokens: null,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'chat',
    note: '腾讯 TokenHub Hy-Role；价格未核价（cost_cny=null）',
    priceVerifiedAt: null,
  }),
  'hunyuan-role-latest': Object.freeze({
    id: 'hunyuan-role-latest',
    provider: 'tokenhub',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: null, basis: 'unknown', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 128 * 1024,
    maxOutputTokens: null,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'chat',
    note: '腾讯 TokenHub Hy-Role-Latest；价格未核价（cost_cny=null）',
    priceVerifiedAt: null,
  }),
  'hy3': Object.freeze({
    id: 'hy3',
    provider: 'tokenhub',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: null, basis: 'unknown', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 128 * 1024,
    maxOutputTokens: null,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'chat',
    note: '腾讯 TokenHub Hy3；价格未核价（cost_cny=null）',
    priceVerifiedAt: null,
  }),

  // ── DeepSeek：split 输入/输出分档 ────────────────────────────────────────
  // 计价一律按高峰价 + 缓存未命中（保守方向，见文件头说明）。
  'deepseek-flash': Object.freeze({
    id: 'deepseek-flash',
    provider: 'deepseek',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'split',
      inputCnyPerMillionTokens: 2, // 高峰 · 缓存未命中
      outputCnyPerMillionTokens: 8, // 高峰
      cachedInputCnyPerMillionTokens: 0.04, // 高峰 · 缓存命中（仅记录，不参与计价）
      basis: 'peak',
      offPeakReference: Object.freeze({ cachedInput: 0.02, input: 1, output: 4 }),
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    dimensions: null,
    concurrencyLimit: 2500,
    tier: 'flash',
    note:
      'DeepSeek-V4.1-Flash-1017。高峰价：输入(未命中) ¥2 / 输出 ¥8 / 输入(命中) ¥0.04；' +
      '空闲价为一半。按高峰价保守估算，实际空闲时段约为一半。',
    priceVerifiedAt: '2026-12-04',
  }),
  'deepseek-v4-pro': Object.freeze({
    id: 'deepseek-v4-pro',
    provider: 'deepseek',
    kind: 'chat',
    pricing: Object.freeze({
      type: 'split',
      inputCnyPerMillionTokens: 9, // 高峰 · 缓存未命中
      outputCnyPerMillionTokens: 27, // 高峰
      cachedInputCnyPerMillionTokens: 0.3, // 高峰 · 缓存命中（仅记录，不参与计价）
      basis: 'peak',
      offPeakReference: Object.freeze({ cachedInput: 0.15, input: 4.5, output: 13.5 }),
    }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    dimensions: null,
    concurrencyLimit: 500,
    tier: 'pro',
    note:
      'DeepSeek-V4-Pro-0813。高峰价：输入(未命中) ¥9 / 输出 ¥27 / 输入(命中) ¥0.30；' +
      '空闲价为一半。按高峰价保守估算，实际空闲时段约为一半。',
    priceVerifiedAt: '2026-12-04',
  }),

  // ── openai-next 中转（deepseek + glm 最便宜档；动态 provider，key 走 LLM_API_KEY_OPENAI_NEXT） ──
  'deepseek-v3.2': Object.freeze({
    id: 'deepseek-v3.2',
    provider: 'openai-next',
    kind: 'chat',
    pricing: Object.freeze({ type: 'split', inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8, cachedInputCnyPerMillionTokens: 0.04, basis: 'peak', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flash',
    note: 'openai-next 中转 · DeepSeek V3.2。价格未核价（中转价与官方不同，按官方 flash 档估算，cost_cny 仅供参考）。',
    priceVerifiedAt: null,
  }),
  'deepseek-v4-flash': Object.freeze({
    id: 'deepseek-v4-flash',
    provider: 'openai-next',
    kind: 'chat',
    pricing: Object.freeze({ type: 'split', inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8, cachedInputCnyPerMillionTokens: 0.04, basis: 'peak', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flash',
    note: 'openai-next 中转 · DeepSeek V4 Flash。价格未核价，按官方 flash 档估算。',
    priceVerifiedAt: null,
  }),
  'deepseek-v4.1-flash': Object.freeze({
    id: 'deepseek-v4.1-flash',
    provider: 'openai-next',
    kind: 'chat',
    pricing: Object.freeze({ type: 'split', inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8, cachedInputCnyPerMillionTokens: 0.04, basis: 'peak', offPeakReference: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: 1_000_000,
    maxOutputTokens: 384_000,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'flash',
    note: 'openai-next 中转 · DeepSeek V4.1 Flash。价格未核价，按官方 flash 档估算。',
    priceVerifiedAt: null,
  }),
  'glm-5': Object.freeze({
    id: 'glm-5',
    provider: 'openai-next',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'balanced',
    note: 'openai-next 中转 · GLM-5。价格未核价，按 glm-4-air 档估算。',
    priceVerifiedAt: null,
  }),
  'glm-5.2': Object.freeze({
    id: 'glm-5.2',
    provider: 'openai-next',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.5 }),
    priceCnyPerMillionTokens: 0.5,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'balanced',
    note: 'openai-next 中转 · GLM-5.2。价格未核价，按 glm-4-air 档估算。',
    priceVerifiedAt: null,
  }),
  'glm-5.3-flash': Object.freeze({
    id: 'glm-5.3-flash',
    provider: 'zhipu',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: 0.1 }),
    priceCnyPerMillionTokens: 0.1,
    contextTokens: 128 * 1024,
    maxOutputTokens: 16 * 1024,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'cheap',
    note: '智谱官方 · GLM-5.3-Flash（2026-12 实测可用，推理型，content 在 reasoning 之后返回）。价格未核价，按 glm-4-flashx 档估算。',
    priceVerifiedAt: null,
  }),
  'gpt-6.1-sol': Object.freeze({
    id: 'gpt-6.1-sol',
    provider: 'openminds',
    kind: 'chat',
    pricing: Object.freeze({ type: 'flat', cnyPerMillionTokens: null }),
    priceCnyPerMillionTokens: null,
    contextTokens: null,
    maxOutputTokens: null,
    dimensions: null,
    concurrencyLimit: null,
    tier: 'unpriced',
    note: 'OpenMinds Responses API。价格和上下文上限尚未核实，cost_cny 保持 null。',
    priceVerifiedAt: null,
  }),
});

/**
 * 已弃用 / 已下线的 model id → 替代品。
 * 不登记进 MODELS（避免有人以为还能用），只在报错时给出可操作提示。
 * 来源：DeepSeek 官方文档，deepseek-chat / deepseek-reasoner 于 2026-07-24 弃用。
 */
const DEPRECATED_MODEL_IDS = Object.freeze({
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
});

/** 已知 provider 名单（与 config.cjs 的 PROVIDERS 保持一致）。 */
const KNOWN_PROVIDERS = Object.freeze(['zhipu', 'deepseek', 'local', 'qwen', 'amd', 'tokenhub', 'tokenhub2', 'tokenhub3', 'openminds']);

/**
 * 错误分类的权威取值表。
 * 落库契约（supabase/p3_admin 的 llm_usage.error_kind）用 text + check 约束，
 * 取值必须与本表**完全一致** —— 增删值要同时改这里和那边的 check 约束。
 */
const ERROR_KINDS = Object.freeze([
  'config',
  'unknown_model',
  'budget_exceeded',
  'timeout',
  'rate_limited',
  'client_error',
  'server_error',
  'network',
  'invalid_response',
]);

/**
 * 端点路径的权威取值表（落库契约 llm_usage.endpoint 的 check 约束）。
 */
const ENDPOINT_VALUES = Object.freeze(['chat/completions', 'responses', 'embeddings']);

/** 本层 entry.status 的取值（落库契约 llm_usage.status 的 check 约束）。 */
const USAGE_STATUSES = Object.freeze(['ok', 'error']);

/**
 * 调用用途（业务侧的调用档位）。
 *
 * dialogue_judge / dialogue_express 是「双分身对话」拆成两次调用后的两个档位：
 *   - dialogue_judge   内层判断（低温度、结构化 JSON）
 *   - dialogue_express 外层表达（中高温度、纯文本）
 * 两者的默认路由与 dialogue 同档（见 config.cjs 的 defaultRoutes），
 * 但作为独立档位登记，后台可以按用途单独覆盖模型。
 */
const PURPOSES = Object.freeze([
  'extract',
  'dialogue',
  'dialogue_judge',
  'dialogue_express',
  'reason_card',
  'embedding'
]);

/** 每个用途需要的端点类型。 */
const PURPOSE_KIND = Object.freeze({
  extract: 'chat',
  dialogue: 'chat',
  dialogue_judge: 'chat',
  dialogue_express: 'chat',
  reason_card: 'chat',
  embedding: 'embedding',
});

/**
 * 用途 → 环境变量名。覆盖时用 `LLM_MODEL_<PURPOSE 大写>`。
 * @param {string} purpose
 */
function routeEnvName(purpose) {
  return `LLM_MODEL_${purpose.toUpperCase()}`;
}

function isRegistered(modelId) {
  return typeof modelId === 'string' && Object.prototype.hasOwnProperty.call(MODELS, modelId);
}

function isDeprecated(modelId) {
  return (
    typeof modelId === 'string' &&
    Object.prototype.hasOwnProperty.call(DEPRECATED_MODEL_IDS, modelId)
  );
}

/**
 * 未知 / 已弃用 model id 的可操作提示。已登记的 id 返回空串。
 * @param {string} modelId
 * @returns {string}
 */
function unknownModelHint(modelId) {
  if (isRegistered(modelId)) return '';
  if (isDeprecated(modelId)) {
    return (
      `Model id ${JSON.stringify(modelId)} is deprecated or offline. ` +
      `Use ${JSON.stringify(DEPRECATED_MODEL_IDS[modelId])} instead.`
    );
  }
  return (
    `Unknown model id: ${JSON.stringify(modelId)}. ` +
    `Registered: ${Object.keys(MODELS).join(', ')}. ${PRICE_NOTE}.`
  );
}

/**
 * 查注册表；未知 id 抛错。
 * @param {string} modelId
 * @returns {ModelSpec}
 */
function getModel(modelId) {
  if (!isRegistered(modelId)) {
    throw new Error(unknownModelHint(modelId));
  }
  return MODELS[modelId];
}

function assertTokenCounts(promptTokens, completionTokens) {
  const prompt = Number(promptTokens);
  const completion = Number(completionTokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) {
    throw new Error(`Invalid token counts: prompt=${promptTokens} completion=${completionTokens}`);
  }
  return { prompt, completion };
}

/**
 * 成本拆解，便于对账与单测断言。
 * flat：inputCny / outputCny 按 token 占比拆分同一价（仅供参考），totalCny 才是口径。
 * split：inputCny / outputCny 分别是真实分档价算出来的。
 *
 * @param {string} modelId
 * @param {number} promptTokens
 * @param {number} completionTokens
 * @returns {{type:'flat'|'split', inputCny:number, outputCny:number, totalCny:number, basis:string}}
 */
function estimateCostBreakdown(modelId, promptTokens, completionTokens) {
  const spec = getModel(modelId);
  const { prompt, completion } = assertTokenCounts(promptTokens, completionTokens);
  const pricing = spec.pricing;

  if (pricing.type === 'flat') {
    if (pricing.cnyPerMillionTokens === null || pricing.cnyPerMillionTokens === undefined) {
      return { type: 'flat', inputCny: null, outputCny: null, totalCny: null, basis: 'unpriced' };
    }
    const inputCny = (prompt / 1_000_000) * pricing.cnyPerMillionTokens;
    const outputCny = (completion / 1_000_000) * pricing.cnyPerMillionTokens;
    return {
      type: 'flat',
      inputCny: Number(inputCny.toFixed(8)),
      outputCny: Number(outputCny.toFixed(8)),
      totalCny: Number((inputCny + outputCny).toFixed(8)),
      basis: 'flat-single-price',
    };
  }

  // split：一律高峰价 + 输入按缓存未命中（保守方向）
  const inputCny = (prompt / 1_000_000) * pricing.inputCnyPerMillionTokens;
  const outputCny = (completion / 1_000_000) * pricing.outputCnyPerMillionTokens;
  return {
    type: 'split',
    inputCny: Number(inputCny.toFixed(8)),
    outputCny: Number(outputCny.toFixed(8)),
    totalCny: Number((inputCny + outputCny).toFixed(8)),
    basis: 'peak-price-cache-miss',
  };
}

/**
 * 估算一次调用的成本（人民币）。
 * 单价未核（null）时返回 null —— 调用方必须如实记录 null，不许填 0 冒充免费。
 *
 * @param {string} modelId
 * @param {number} promptTokens
 * @param {number} completionTokens
 * @returns {number|null}
 */
function estimateCostCny(modelId, promptTokens, completionTokens) {
  const spec = getModel(modelId);
  if (!spec.pricing) return null;
  // 保留 8 位小数，避免浮点尾数污染账单聚合
  return estimateCostBreakdown(modelId, promptTokens, completionTokens).totalCny;
}

module.exports = {
  MODELS,
  DEPRECATED_MODEL_IDS,
  KNOWN_PROVIDERS,
  ERROR_KINDS,
  ENDPOINT_VALUES,
  USAGE_STATUSES,
  PURPOSES,
  PURPOSE_KIND,
  PRICE_NOTE,
  routeEnvName,
  isRegistered,
  isDeprecated,
  unknownModelHint,
  getModel,
  estimateCostCny,
  estimateCostBreakdown,
};
