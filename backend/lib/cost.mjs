/**
 * =============================================================================
 *  lib/cost.mjs —— 用量与成本计量（只计量，不拦截）
 * =============================================================================
 *
 *  ⚠️ 预算策略（用户明确要求）：本阶段「预算暂时不封顶」。
 *     因此本模块【只记录用量、只算账】，对任何调用都【不会拒绝、不会降级】。
 *     modelsConfig.guardrails.budget_enforced 默认 false 对应这一点。
 *     将来要封顶，请在 hugging 层读取 guardrails 后自行拦截，别改这里的计量逻辑。
 *
 *  1. 价格表：只填能确证的单价。
 *     · embedding-3：0.5 元 / 百万 tokens（已核实）
 *     · glm-5.4 / glm-5.3-flash：对话模型单价【无法确证】，填 null，
 *       计算时返回 cny: null + note，提示「需在智谱定价页核对后填入」。
 *       不要为了让表格好看而编造数字——错价会导致预算判断失真。
 *  2. 计量文件：backend/.usage/usage-YYYY-MM-DD.jsonl（一天一个文件，追加写）。
 *     .usage/ 已在 .gitignore 中；文件内容不含 PII 原文，只含用途/模型/token 数与耗时。
 *  3. 写盘失败（只读盘、权限不足）绝不拖垮业务调用：吞掉异常并在返回值里标记 persisted:false。
 *
 * =============================================================================
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash as sha256Create } from 'node:crypto';
import { modelsConfig } from '../config/models.config.mjs';
import { redactText } from './env.mjs';

/** backend 目录 */
const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 计量目录：backend/.usage/ */
export const USAGE_DIR = path.join(BACKEND_DIR, '.usage');

/**
 * 价格表。单位：元 / 百万 tokens（人民币）。
 * input / output 分开是因为对话模型通常输入输出不同价；
 * 两项都为 null 时整条价格标记为「未知」。
 */
export const PRICE_TABLE = Object.freeze({
  'glm-5.4': {
    input: null,
    output: null,
    currency: 'CNY',
    unit: 'per_1M_tokens',
    // 需在智谱定价页核对后填入
    note: '对话旗舰模型单价未确证，需在智谱定价页核对后填入',
  },
  'glm-5.3-flash': {
    input: null,
    output: null,
    currency: 'CNY',
    unit: 'per_1M_tokens',
    // 需在智谱定价页核对后填入
    note: '普惠快模型单价未确证，需在智谱定价页核对后填入',
  },
  'embedding-3': {
    input: 0.5,
    output: 0.5,
    currency: 'CNY',
    unit: 'per_1M_tokens',
    note: 'embedding-3 价格 0.5 元/百万 tokens（已核实，输入输出同价）',
  },
});

/** 价格表里没有的模型统一按未知处理 */
export const UNKNOWN_PRICE = Object.freeze({
  input: null,
  output: null,
  currency: 'CNY',
  unit: 'per_1M_tokens',
  note: '价格表未收录该模型，需在智谱定价页核对后填入',
});

/**
 * 查价格
 * @param {string} model
 * @returns {{input: number|null, output: number|null, currency: string, unit: string, note: string, known: boolean}}
 */
export function getPrice(model) {
  const entry = PRICE_TABLE[model];
  if (!entry) return { ...UNKNOWN_PRICE, known: false };
  return { ...entry, known: entry.input !== null || entry.output !== null };
}

/**
 * 计算金额（元）。任一未知则返回 null。
 * @param {{model: string, promptTokens?: number, completionTokens?: number}} params
 * @returns {{cny: number|null, note: string, price: ReturnType<typeof getPrice>}}
 */
export function calcCost({ model, promptTokens = 0, completionTokens = 0 }) {
  const price = getPrice(model);
  if (!price.known || price.input === null || price.output === null) {
    return { cny: null, note: price.note ?? UNKNOWN_PRICE.note, price };
  }
  const cny = (promptTokens / 1_000_000) * price.input + (completionTokens / 1_000_000) * price.output;
  // 保留 6 位小数，单次调用动辄 1e-6 元级别
  return { cny: Number(cny.toFixed(6)), note: price.note, price };
}

/** 本地日期 YYYY-MM-DD（按服务器时区；计量文件按自然日切分） */
export function todayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 某天的计量文件路径 */
export function usageFilePath(dateKey = todayKey()) {
  return path.join(USAGE_DIR, `usage-${dateKey}.jsonl`);
}

/**
 * PII 哈希：doctor / 日志里万一要关联到具体用户，也只用哈希，不落原文。
 * pii_mode=off 时返回 null。
 * @param {string} value
 * @returns {string|null}
 */
export function hashPii(value) {
  if (modelsConfig.guardrails.logging.pii_mode === 'off') return null;
  if (modelsConfig.guardrails.logging.pii_mode === 'raw') return value;
  if (typeof value !== 'string' || value === '') return null;
  return sha256Create('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * 记录一次调用的用量。
 *
 * @param {{purpose: string, model: string, usage?: {prompt_tokens?:number, completion_tokens?:number, total_tokens?:number, promptTokens?:number, completionTokens?:number, totalTokens?:number}, latencyMs?: number, attempts?: number, pairId?: string, userId?: string, ok?: boolean}} params
 * @returns {Promise<{promptTokens:number, completionTokens:number, totalTokens:number, cny:number|null, model:string, purpose:string, note:string, persisted:boolean, file:string|null}>}
 */
export async function recordUsage({ purpose, model, usage, latencyMs = null, attempts = null, pairId = null, userId = null, ok = true }) {
  const safePurpose = typeof purpose === 'string' && purpose !== '' ? purpose : 'unknown';
  const safeModel = typeof model === 'string' && model !== '' ? model : 'unknown';

  const promptTokens = Number(usage?.prompt_tokens ?? usage?.promptTokens ?? 0) || 0;
  const completionTokens = Number(usage?.completion_tokens ?? usage?.completionTokens ?? 0) || 0;
  const totalTokens = Number(usage?.total_tokens ?? usage?.totalTokens ?? promptTokens + completionTokens) || 0;

  const { cny, note } = calcCost({ model: safeModel, promptTokens, completionTokens });

  const result = {
    promptTokens,
    completionTokens,
    totalTokens,
    cny,
    model: safeModel,
    purpose: safePurpose,
    note,
    persisted: false,
    file: null,
  };

  // 关闭计量：直接返回计算结果，不落盘
  if (!modelsConfig.guardrails.logging.record_usage) {
    result.note = `${note}（record_usage=false，未落盘）`;
    return result;
  }

  const dateKey = todayKey();
  const file = usageFilePath(dateKey);
  const record = {
    ts: new Date().toISOString(),
    purpose: safePurpose,
    model: safeModel,
    promptTokens,
    completionTokens,
    totalTokens,
    cny,
    latencyMs,
    attempts,
    ok: Boolean(ok),
    // PII 只落哈希，不落原文；pii_mode=off 时为 null
    pairIdHash: hashPii(pairId),
    userIdHash: hashPii(userId),
  };

  try {
    await fs.mkdir(USAGE_DIR, { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
    result.persisted = true;
    result.file = file;
  } catch (error) {
    // 计量失败不影响业务：只标记，不抛错（避免因为磁盘问题把对话打挂）
    result.note = `${note}；计量写入失败：${redactText(error?.code ?? error?.message ?? 'ERROR')}`;
  }

  return result;
}

/** 读取单个 JSONL 文件（坏行跳过，不让一条脏数据毁掉汇总） */
function readJsonlSync(file) {
  const records = [];
  let text;
  try {
    text = fsSync.readFileSync(file, 'utf8');
  } catch {
    return records;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // 忽略坏行
    }
  }
  return records;
}

/**
 * 聚合用量。只统计 [from, to] 闭区间内的自然日文件（YYYY-MM-DD，均可省略）。
 * 金额未知的模型只统计 token，并在 unpriced 列表里标出，防止把 null 当成 0。
 *
 * @param {{from?: string, to?: string, dir?: string}} [params]
 * @returns {{
 *   range: {from: string|null, to: string|null},
 *   files: string[],
 *   calls: number,
 *   failures: number,
 *   totals: {promptTokens:number, completionTokens:number, totalTokens:number, cny:number, cnyUnknownCalls:number},
 *   byModel: Record<string, {calls:number, promptTokens:number, completionTokens:number, totalTokens:number, cny:number, priceKnown:boolean}>,
 *   byPurpose: Record<string, {calls:number, promptTokens:number, completionTokens:number, totalTokens:number, cny:number, cnyUnknownCalls:number}>,
 *   unpriced: string[]
 * }}
 */
export function summarizeUsage({ from = null, to = null, dir = USAGE_DIR } = {}) {
  let files = [];
  try {
    files = fsSync
      .readdirSync(dir)
      .filter((name) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .filter((name) => {
        const dateKey = name.slice('usage-'.length, -'.jsonl'.length);
        if (from && dateKey < from) return false;
        if (to && dateKey > to) return false;
        return true;
      })
      .sort();
  } catch {
    files = [];
  }

  const summary = {
    range: { from, to },
    files: files.map((name) => path.join(dir, name)),
    calls: 0,
    failures: 0,
    totals: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cny: 0, cnyUnknownCalls: 0 },
    byModel: {},
    byPurpose: {},
    unpriced: [],
  };

  const unpricedSet = new Set();

  for (const name of files) {
    for (const record of readJsonlSync(path.join(dir, name))) {
      const model = typeof record.model === 'string' ? record.model : 'unknown';
      const purpose = typeof record.purpose === 'string' ? record.purpose : 'unknown';
      const promptTokens = Number(record.promptTokens) || 0;
      const completionTokens = Number(record.completionTokens) || 0;
      const totalTokens = Number(record.totalTokens) || promptTokens + completionTokens;
      const cny = typeof record.cny === 'number' && Number.isFinite(record.cny) ? record.cny : null;

      summary.calls += 1;
      if (record.ok === false) summary.failures += 1;
      summary.totals.promptTokens += promptTokens;
      summary.totals.completionTokens += completionTokens;
      summary.totals.totalTokens += totalTokens;
      if (cny === null) {
        summary.totals.cnyUnknownCalls += 1;
        unpricedSet.add(model);
      } else {
        summary.totals.cny += cny;
      }

      if (!summary.byModel[model]) {
        summary.byModel[model] = {
          calls: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cny: 0,
          cnyUnknownCalls: 0,
          priceKnown: getPrice(model).known,
        };
      }
      const modelEntry = summary.byModel[model];
      modelEntry.calls += 1;
      modelEntry.promptTokens += promptTokens;
      modelEntry.completionTokens += completionTokens;
      modelEntry.totalTokens += totalTokens;
      if (cny === null) modelEntry.cnyUnknownCalls += 1;
      else modelEntry.cny += cny;

      if (!summary.byPurpose[purpose]) {
        summary.byPurpose[purpose] = {
          calls: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cny: 0,
          cnyUnknownCalls: 0,
        };
      }
      const purposeEntry = summary.byPurpose[purpose];
      purposeEntry.calls += 1;
      purposeEntry.promptTokens += promptTokens;
      purposeEntry.completionTokens += completionTokens;
      purposeEntry.totalTokens += totalTokens;
      if (cny === null) purposeEntry.cnyUnknownCalls += 1;
      else purposeEntry.cny += cny;
    }
  }

  summary.unpriced = [...unpricedSet];
  summary.totals.cny = Number(summary.totals.cny.toFixed(6));
  return summary;
}

/**
 * 一步到位：调用客户端 → 记录用量。预算不封顶，无拦截。
 * @param {object} client createZhipuClient 的返回值
 * @param {{purpose: string, messages: Array<{role:string, content:string}>, model: string, temperature?: number, maxTokens?: number, timeoutMs?: number, responseFormat?: string, pairId?: string, userId?: string}} params
 */
export async function chatWithMetering(client, params) {
  const startedAt = Date.now();
  try {
    const result = await client.chat(params);
    await recordUsage({
      purpose: params.purpose,
      model: params.model,
      usage: result.usage,
      latencyMs: result.latencyMs ?? Date.now() - startedAt,
      attempts: result.attempts,
      pairId: params.pairId,
      userId: params.userId,
      ok: true,
    });
    return result;
  } catch (error) {
    await recordUsage({
      purpose: params.purpose,
      model: params.model,
      usage: null,
      latencyMs: Date.now() - startedAt,
      pairId: params.pairId,
      userId: params.userId,
      ok: false,
    });
    throw error;
  }
}

/**
 * 一步到位：向量 + 计量（embedding-3 单价已知，cny 能算出来）。
 * @param {object} client
 * @param {{purpose?: string, input: string|string[], model?: string, dimensions?: number, timeoutMs?: number, userId?: string}} params
 */
export async function embedWithMetering(client, params) {
  const result = await client.embed(params);
  await recordUsage({
    purpose: params.purpose ?? 'profile_embedding',
    model: params.model ?? modelsConfig.embedding.model,
    usage: result.usage,
    latencyMs: result.latencyMs,
    attempts: result.attempts,
    userId: params.userId,
    ok: true,
  });
  return result;
}
