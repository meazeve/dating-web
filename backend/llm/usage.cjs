'use strict';

/**
 * 用量与成本计量。
 *
 * 关键点：
 *  - 通过依赖注入的 sink 落库，llm 层不直接依赖数据库，单测不需要 DB。
 *  - 「预算不封顶」不等于「不记账」：记账无条件发生，预算只是可选的熔断开关。
 *  - 未核价的模型 cost_cny 记为 null（不是 0），避免把不可归因的调用伪装成免费。
 */

const { randomUUID } = require('node:crypto');
const {
  estimateCostCny,
  isRegistered,
  ERROR_KINDS,
  ENDPOINT_VALUES,
  USAGE_STATUSES,
} = require('./models.cjs');

/**
 * 把 entry 映射成 `p3_record_llm_usage` 的 RPC 参数（参数名与顺序见
 * supabase/p3_admin/001_admin.sql）。纯函数、无 DB 依赖 —— 目的是让 llm 层与落库层
 * 用同一份映射，不至于各写一份。
 *
 * ⚠️ 这是对 p3_admin 契约的**镜像**。那边改参数名 / check 约束时，这里必须同步改，
 *    并且 `assertLedgerInvariants()` 会把不一致挡在落库之前。
 *
 * @param {UsageEntry} entry
 * @returns {Record<string, unknown>}
 */
function toLedgerRow(entry) {
  return {
    p_request_id: entry.requestId,
    p_user_id: entry.userId,
    p_purpose: entry.purpose,
    p_provider: entry.provider,
    p_model: entry.model,
    p_endpoint: entry.endpoint,
    p_prompt_tokens: entry.promptTokens,
    p_completion_tokens: entry.completionTokens,
    p_total_tokens: entry.totalTokens,
    p_cost_cny: entry.costCny,
    p_priced: entry.priced,
    p_status: entry.status,
    p_error_kind: entry.errorKind,
    p_latency_ms: entry.latencyMs,
    p_attempts: entry.attempts,
    p_created_at: entry.at,
  };
}

/**
 * 在落库前校验 p3_admin 的全部 check 约束，避免把「DB 会拒的行」交给 sink
 * （sink 抛错会让整个 LLM 调用失败，所以提前拦更好）。
 *
 * 覆盖的约束：
 *   - status in ('ok','error')
 *   - (status = 'ok') = (error_kind is null)
 *   - error_kind in (ERROR_KINDS)
 *   - endpoint in (ENDPOINT_VALUES)
 *   - total_tokens = prompt_tokens + completion_tokens
 *   - (cost_cny is not null) = priced
 *   - cost_cny is null or cost_cny >= 0
 *   - attempts >= 1
 *   - latency_ms is null or latency_ms >= 0
 *   - prompt_tokens >= 0 且 completion_tokens >= 0 且 total_tokens >= 0
 *   - length(purpose) between 1 and 60
 *   - length(provider) between 1 and 60
 *   - length(model) between 1 and 120
 *   - cost_cny < 1e8 且小数位数 <= 10（镜像 `cost_cny numeric(18, 10)`）
 *
 * @param {Record<string, unknown>} row toLedgerRow() 的输出
 * @returns {string[]} 违反的约束描述；空数组 = 全部通过
 */
function assertLedgerInvariants(row) {
  const problems = [];
  const status = row.p_status;
  const errorKind = row.p_error_kind;
  const costCny = row.p_cost_cny;
  const priced = row.p_priced;

  if (!USAGE_STATUSES.includes(status)) {
    problems.push(`status ${JSON.stringify(status)} not in (${USAGE_STATUSES.join(', ')})`);
  }
  if ((status === 'ok') !== (errorKind === null || errorKind === undefined)) {
    problems.push(
      `(status='ok') must equal (error_kind is null); got status=${JSON.stringify(status)} error_kind=${JSON.stringify(errorKind)}`
    );
  }
  if (errorKind !== null && errorKind !== undefined && !ERROR_KINDS.includes(errorKind)) {
    problems.push(`error_kind ${JSON.stringify(errorKind)} not in (${ERROR_KINDS.join(', ')})`);
  }
  if (!ENDPOINT_VALUES.includes(row.p_endpoint)) {
    problems.push(`endpoint ${JSON.stringify(row.p_endpoint)} not in (${ENDPOINT_VALUES.join(', ')})`);
  }
  if (row.p_total_tokens !== row.p_prompt_tokens + row.p_completion_tokens) {
    problems.push(
      `total_tokens ${row.p_total_tokens} != prompt ${row.p_prompt_tokens} + completion ${row.p_completion_tokens}`
    );
  }
  // token 列各自 >= 0（db-auth 的 check 约束；上游报负数属于异常响应）
  for (const column of ['p_prompt_tokens', 'p_completion_tokens', 'p_total_tokens']) {
    if (!(row[column] >= 0)) {
      problems.push(`${column.slice(2)} ${row[column]} must be >= 0`);
    }
  }
  // 字符串长度约束（db-auth 的 varchar 长度）
  for (const [column, max] of [
    ['p_purpose', 60],
    ['p_provider', 60],
    ['p_model', 120],
  ]) {
    const value = row[column];
    if (typeof value !== 'string' || value.length < 1 || value.length > max) {
      problems.push(
        `${column.slice(2)} must be a string of length 1..${max}, got ${JSON.stringify(value)}`
      );
    }
  }
  if ((costCny !== null && costCny !== undefined) !== Boolean(priced)) {
    problems.push(
      `(cost_cny is not null) must equal priced; got cost_cny=${JSON.stringify(costCny)} priced=${JSON.stringify(priced)}`
    );
  }
  if (costCny !== null && costCny !== undefined && !(costCny >= 0)) {
    problems.push(`cost_cny ${costCny} must be >= 0 when present`);
  }
  // numeric(18,10) 容量校验。**镜像 supabase/p3_admin/001_admin.sql 的
  // `cost_cny numeric(18, 10)`** —— db-auth 若再改精度，这里必须同步改，
  // 否则镜像会漏掉真实 SQL 的约束（这轮就漏过一次）。
  //
  // 语义是「存储容量」，不是「业务合理性」：不要在这里加「成本不得超过 X 元」之类的
  // 业务阈值，那会误伤真实的大批量调用。
  //
  // 整数部分：`>= 1e8` 即整数位 > 8 → 溢出，DB 会报 numeric field overflow。
  // 为什么写 `>= 1e8` 而不是 `> 99999999.9999999999`：JS double 只有 ~15-16 位有效数字，
  // 字面量 99999999.9999999999 会**精确塌陷成 1e8**，比较就失效了（实测 === 100000000）。
  // 1e8 能精确表示，且「< 1e8」与「整数部分 ≤ 8 位」完全等价。
  if (costCny !== null && costCny !== undefined && costCny >= 1e8) {
    problems.push(
      `cost_cny ${costCny} exceeds numeric(18,10) integer capacity (must be < 100000000)`
    );
  }
  // 小数部分：> 10 位会被 DB **四舍五入**（不是报错）。
  // 这正是「记 0 冒充免费」那个 bug 的失败模式 —— 小成本被静默抹成 0，而 0 不是 NULL，
  // `(cost_cny is not null) = priced` 照过、DB 不报错、账面看起来免费。
  // 所以这里当违规拦下，宁可让调用失败也不要静默丢精度。
  //
  // 只看小数位数，不做业务阈值判断。本层 estimateCostCny 用 toFixed(8) 产出，
  // 恒 ≤ 8 位，正常路径永远不会触发；触发即说明有人绕过了估算直接塞值。
  if (costCny !== null && costCny !== undefined && Number.isFinite(costCny)) {
    const [, fraction = ''] = String(costCny).split('.');
    if (fraction.length > 10) {
      problems.push(
        `cost_cny ${costCny} has ${fraction.length} decimal places, exceeding numeric(18,10) ` +
          'scale 10 (Postgres would silently round it, losing precision)'
      );
    }
  }
  if (!(row.p_attempts >= 1)) {
    problems.push(`attempts ${row.p_attempts} must be >= 1`);
  }
  if (
    row.p_latency_ms !== null &&
    row.p_latency_ms !== undefined &&
    !(row.p_latency_ms >= 0)
  ) {
    problems.push(`latency_ms ${row.p_latency_ms} must be >= 0 when present`);
  }
  return problems;
}

/**
 * @typedef {Object} UsageEntry
 * @property {string} at              ISO 时间戳
 * @property {string} purpose         extract / dialogue / reason_card / embedding
 * @property {string} provider        zhipu / deepseek / local
 * @property {string} model           model id
 * @property {string} endpoint        chat/completions | responses | embeddings
 * @property {'ok'|'error'} status
 * @property {string|null} errorKind  失败时的错误分类
 * @property {number} promptTokens
 * @property {number} completionTokens
 * @property {number} totalTokens     恒等于 promptTokens + completionTokens（落库硬约束）
 * @property {number|null} reportedTotalTokens provider 自报的 total_tokens；不一致时供排查
 * @property {number} promptCacheHitTokens  缓存命中输入 token（**仅参考，不参与 cost**）
 * @property {number|null} promptCacheMissTokens 缓存未命中输入 token（仅参考）
 * @property {number|null} costCny    估算成本（人民币）；未核价模型与失败调用为 null
 * @property {boolean} priced         costCny 是否可用
 * @property {number} latencyMs
 * @property {number} attempts        实际发出的请求次数（含重试）
 * @property {string} requestId       幂等 id（每次逻辑调用一个，缺省自动生成 UUID）
 * @property {string|null} providerRequestId provider 响应里的 id（如 chatcmpl-xxx）
 * @property {string|null} userId     业务用户 id（可空）
 */

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * @param {Object} options
 * @param {(entry: UsageEntry) => (void|Promise<void>)} [options.sink] 落库回调；可异步
 * @param {number|null} [options.budgetCny] 成本预算上限；null = 不封顶
 * @param {number|null} [options.budgetMaxUnpricedCalls]
 *        未计价调用数上限；null = 不限制。
 *        「未计价」= cost_cny 为 null 的调用，包含两类：
 *          a) 失败调用（超时 / 429 / 5xx）—— 上游可能已计费也可能没有，无法归因；
 *          b) 未在 models.cjs 登记价格的模型（DeepSeek / 本地模型在登记前）。
 *        没有这道闸，未核价模型可以无限调用而永不触发成本熔断 —— 花的钱最多、偏偏一分没记账。
 * @param {() => Date} [options.now]
 * @param {'throw'|'ignore'} [options.sinkFailureMode]
 *        sink 抛错时如何处理。默认 'throw'：宁可让调用失败，也不静默丢账。
 */
function createUsageTracker(options = {}) {
  const {
    sink = null,
    budgetCny = null,
    budgetMaxUnpricedCalls = null,
    now = () => new Date(),
    sinkFailureMode = 'throw',
    prices = [],
    retainEntries = true,
  } = options;

  if (budgetCny !== null && (!Number.isFinite(budgetCny) || budgetCny < 0)) {
    throw new Error(`budgetCny must be null or a non-negative number, got ${budgetCny}`);
  }
  if (
    budgetMaxUnpricedCalls !== null &&
    (!Number.isInteger(budgetMaxUnpricedCalls) || budgetMaxUnpricedCalls < 0)
  ) {
    throw new Error(
      `budgetMaxUnpricedCalls must be null or a non-negative integer, got ${budgetMaxUnpricedCalls}`
    );
  }
  if (!['throw', 'ignore'].includes(sinkFailureMode)) {
    throw new Error(`sinkFailureMode must be 'throw' or 'ignore', got ${sinkFailureMode}`);
  }

  /** @type {UsageEntry[]} */
  const entries = [];
  let totalCostCny = 0;
  // cost_cny === null 的调用数。与落库侧 `cost_cny is null` 语义一致。
  let unpricedCalls = 0;
  let unpricedOkCalls = 0;
  let unpricedErrorCalls = 0;

  /**
   * 熔断原因。两个条件是**或**关系，任一成立即熔断：
   *   - 'cost'            累计估算成本 >= budgetCny
   *   - 'unpriced_calls'  未计价调用数 >= budgetMaxUnpricedCalls
   * @returns {null|'cost'|'unpriced_calls'} null = 未熔断
   */
  function overBudgetReason() {
    if (budgetCny !== null && totalCostCny >= budgetCny) return 'cost';
    if (budgetMaxUnpricedCalls !== null && unpricedCalls >= budgetMaxUnpricedCalls) {
      return 'unpriced_calls';
    }
    return null;
  }

  /** 剩余可用的未计价调用额度；未设限返回 null。 */
  function remainingUnpricedCalls() {
    if (budgetMaxUnpricedCalls === null) return null;
    return Math.max(0, budgetMaxUnpricedCalls - unpricedCalls);
  }

  function buildEntry(input) {
    const promptTokens = toInt(input.promptTokens);
    const completionTokens = toInt(input.completionTokens);
    // 落库契约（supabase/p3_admin）有硬约束 total_tokens = prompt_tokens + completion_tokens，
    // 所以这里**一律推导**，不采用调用方/provider 传来的 total_tokens。
    // 传进来的值保留在 reportedTotalTokens，不一致时供数据质量排查。
    const totalTokens = promptTokens + completionTokens;
    // 调用方可能只传 totalTokens（旧形状），也可能显式传 reportedTotalTokens（client 走这条）
    const reportedRaw =
      input.reportedTotalTokens === undefined || input.reportedTotalTokens === null
        ? input.totalTokens
        : input.reportedTotalTokens;
    const reportedTotalTokens =
      reportedRaw === undefined || reportedRaw === null ? null : toInt(reportedRaw);

    const model = String(input.model);

    // 落库契约要求 status ∈ {ok, error} 且 (status='ok') = (error_kind is null)。
    // 所以 error 行**必须**带一个合法 error_kind；ok 行**必须**不带。
    // 违反就抛错 —— 写一条 DB 会拒的行只会让 sink 抛出更难懂的错误。
    const status = input.status === 'ok' ? 'ok' : 'error';
    let errorKind =
      input.errorKind === undefined || input.errorKind === null ? null : String(input.errorKind);
    if (status === 'ok') {
      if (errorKind !== null) {
        throw new Error(
          `A successful usage entry must not carry errorKind, got ${JSON.stringify(errorKind)}`
        );
      }
    } else {
      if (errorKind === null) {
        throw new Error(
          `A failed usage entry requires errorKind. Allowed: ${ERROR_KINDS.join(', ')}`
        );
      }
      if (!ERROR_KINDS.includes(errorKind)) {
        throw new Error(
          `Invalid errorKind ${JSON.stringify(errorKind)}. Allowed: ${ERROR_KINDS.join(', ')}`
        );
      }
    }

    const endpoint = String(input.endpoint);
    if (!ENDPOINT_VALUES.includes(endpoint)) {
      throw new Error(
        `Invalid endpoint ${JSON.stringify(endpoint)}. Allowed: ${ENDPOINT_VALUES.join(', ')}`
      );
    }

    // 只有成功返回才带 usage，才能估算成本。
    // 失败调用（超时 / 429 / 5xx / 响应体不可用）拿不到 usage：上游可能已经计费，
    // 也可能没有，无法判断 —— 因此 cost_cny 记为 null，而不是 0 冒充免费。
    let costCny = null;
    const price = Object.hasOwn(input, 'price') ? input.price : (typeof prices === 'function' ? prices() : prices).find(row => row.provider === input.provider && row.id === model);
    if (status === 'ok' && input.usageKnown !== false) {
      if (price) {
        if (price.input_cny_per_million !== null && price.output_cny_per_million !== null) {
          costCny = Number(((promptTokens * price.input_cny_per_million + completionTokens * price.output_cny_per_million) / 1e6).toFixed(8));
        }
      } else if (isRegistered(model) && require('./models.cjs').MODELS[model].provider === input.provider) {
        costCny = estimateCostCny(model, promptTokens, completionTokens);
      }
    }

    const requestId =
      input.requestId === undefined ||
      input.requestId === null ||
      String(input.requestId).trim() === ''
        ? randomUUID()
        : String(input.requestId).trim();

    return {
      at: (input.at instanceof Date ? input.at : now()).toISOString(),
      purpose: String(input.purpose),
      provider: String(input.provider),
      model,
      endpoint,
      status,
      errorKind,
      promptTokens,
      completionTokens,
      totalTokens,
      reportedTotalTokens,
      promptCacheHitTokens: toInt(input.promptCacheHitTokens),
      promptCacheMissTokens:
        input.promptCacheMissTokens === undefined || input.promptCacheMissTokens === null
          ? null
          : toInt(input.promptCacheMissTokens),
      costCny,
      priced: costCny !== null,
      latencyMs: toInt(input.latencyMs),
      attempts: toInt(input.attempts) || 1,
      requestId,
      providerRequestId:
        input.providerRequestId === undefined || input.providerRequestId === null
          ? null
          : String(input.providerRequestId),
      userId: input.userId === undefined || input.userId === null ? null : String(input.userId),
    };
  }

  return {
    budgetCny,
    budgetMaxUnpricedCalls,

    /**
     * 记录一次调用（成功或失败都要记）。
     * 失败调用 tokens 记 0、costCny 记 null（上游是否已计费不可知，不冒充免费）。
     * @returns {Promise<UsageEntry>}
     */
    async record(input) {
      const entry = buildEntry(input);
      if (retainEntries) entries.push(entry);
      if (entry.costCny !== null) {
        totalCostCny += entry.costCny;
      } else {
        unpricedCalls += 1;
        if (entry.status === 'ok') unpricedOkCalls += 1;
        else unpricedErrorCalls += 1;
      }

      if (sink) {
        try {
          await sink(entry);
        } catch (error) {
          if (sinkFailureMode === 'throw') throw error;
        }
      }
      return entry;
    },

    /**
     * 熔断原因。成本超限 **或** 未计价调用超限，任一成立即熔断。
     * @returns {null|'cost'|'unpriced_calls'} null = 未熔断
     */
    overBudgetReason,

    /** 是否已熔断（成本超限 **或** 未计价调用超限）。两个上限都未设时永远 false。 */
    isOverBudget() {
      return overBudgetReason() !== null;
    },

    /** 剩余成本预算；未设限返回 null。 */
    remainingBudgetCny() {
      if (budgetCny === null) return null;
      return Math.max(0, Number((budgetCny - totalCostCny).toFixed(8)));
    },

    /** 剩余可用的未计价调用额度；未设限返回 null。 */
    remainingUnpricedCalls,

    totalCostCny() {
      return Number(totalCostCny.toFixed(8));
    },

    unpricedCalls() {
      return unpricedCalls;
    },

    /** 全部明细（只读副本）。 */
    entries() {
      return entries.map(entry => ({ ...entry }));
    },

    /** 汇总，便于打日志 / 写监控。 */
    summary() {
      const byPurpose = {};
      const byModel = {};
      let calls = 0;
      let okCalls = 0;
      let errorCalls = 0;
      let totalTokens = 0;

      for (const entry of entries) {
        calls += 1;
        if (entry.status === 'ok') okCalls += 1;
        else errorCalls += 1;
        totalTokens += entry.totalTokens;

        const purposeBucket = (byPurpose[entry.purpose] ||= {
          calls: 0,
          totalTokens: 0,
          costCny: 0,
          unpricedCalls: 0,
        });
        purposeBucket.calls += 1;
        purposeBucket.totalTokens += entry.totalTokens;
        if (entry.costCny !== null) purposeBucket.costCny += entry.costCny;
        else purposeBucket.unpricedCalls += 1;

        const modelBucket = (byModel[entry.model] ||= {
          calls: 0,
          totalTokens: 0,
          costCny: 0,
          unpricedCalls: 0,
        });
        modelBucket.calls += 1;
        modelBucket.totalTokens += entry.totalTokens;
        if (entry.costCny !== null) modelBucket.costCny += entry.costCny;
        else modelBucket.unpricedCalls += 1;
      }

      const round = bucket => ({
        calls: bucket.calls,
        totalTokens: bucket.totalTokens,
        costCny: Number(bucket.costCny.toFixed(8)),
        unpricedCalls: bucket.unpricedCalls,
      });

      const reason = overBudgetReason();

      return {
        calls,
        okCalls,
        errorCalls,
        totalTokens,
        totalCostCny: Number(totalCostCny.toFixed(8)),
        // 「有多少调用没记账」—— 运维后台直接看这个数。口径与熔断一致：
        // cost_cny 为 null 的**全部**调用（失败调用 + 未核价模型），不只是成功那部分。
        unpricedCalls,
        unpricedOkCalls,
        unpricedErrorCalls,
        budgetCny,
        budgetMaxUnpricedCalls,
        remainingUnpricedCalls: remainingUnpricedCalls(),
        overBudget: reason !== null,
        overBudgetReason: reason,
        byPurpose: Object.fromEntries(
          Object.entries(byPurpose).map(([key, bucket]) => [key, round(bucket)])
        ),
        byModel: Object.fromEntries(
          Object.entries(byModel).map(([key, bucket]) => [key, round(bucket)])
        ),
      };
    },
  };
}

module.exports = {
  createUsageTracker,
  toLedgerRow,
  assertLedgerInvariants,
};
