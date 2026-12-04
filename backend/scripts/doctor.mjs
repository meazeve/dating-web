#!/usr/bin/env node
/**
 * =============================================================================
 *  scripts/doctor.mjs —— 模型服务配置层健康检查 CLI
 * =============================================================================
 *
 *  用法：
 *    node scripts/doctor.mjs            离线检查（不发任何网络请求）
 *    node scripts/doctor.mjs --live     额外真实调用一次 health() 与 embed()（会消耗 token）
 *    node scripts/doctor.mjs --json     以 JSON 输出（密钥仍全程脱敏）
 *
 *  逐项输出 PASS / FAIL / SKIP / WARN：
 *    1. Node 版本 ≥ 20
 *    2. .env 是否加载、ZHIPU_API_KEY 是否已设置（未设置 → FAIL，但退出码不因此变非零之外的失败）
 *    3. key 是否占位值（→ FAIL）
 *    4. key 脱敏显示（只有前 4 后 4）
 *    5. 模型配置解析结果（每个 purpose → 实际模型 / 温度 / 超时），不打印 key
 *    6. embedding 维度声明 vs 已有向量表（DATABASE_URL 未设 → SKIP）
 *    7. 是否启用预算（false → WARN「预算不封顶，仅计量」）
 *    8. （--live）真实 health() + embed()，验证 key 与维度
 *
 *  退出码：0 = 全部 PASS 或 SKIP；1 = 存在 FAIL。
 *  WARN 不影响退出码（例：预算不封顶是当前既定策略，不是故障）。
 *
 *  安全：本脚本任何输出都不含完整 key；数据库连接串先剥密码。
 *
 * =============================================================================
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { modelsConfig, resolveModel, resolveEmbedding, REQUIRED_PURPOSES, isEmbeddingPurpose } from '../config/models.config.mjs';
import { readEnv, redact, setupGuide, BACKEND_DIR, DEFAULT_ENV_PATH } from '../lib/env.mjs';
import { createZhipuClient, ZhipuError } from '../lib/zhipu.mjs';
import { getPrice, PRICE_TABLE } from '../lib/cost.mjs';

const STATUS_PASS = 'PASS';
const STATUS_FAIL = 'FAIL';
const STATUS_SKIP = 'SKIP';
const STATUS_WARN = 'WARN';

/** 结果收集器 */
function createReporter() {
  const results = [];
  return {
    results,
    add(id, title, status, detail = '') {
      results.push({ id, title, status, detail });
    },
    counts() {
      const counts = { PASS: 0, FAIL: 0, SKIP: 0, WARN: 0 };
      for (const item of results) counts[item.status] += 1;
      return counts;
    },
  };
}

function printHeader(text) {
  console.log(`\n=== ${text} ===`);
}

function printResult(item) {
  const label = item.status.padEnd(4, ' ');
  console.log(`[${label}] ${item.title}`);
  if (item.detail) {
    for (const line of String(item.detail).split('\n')) {
      console.log(`        ${line}`);
    }
  }
}

/**
 * 第 6 项：embedding 维度声明 vs 已有向量表。
 * 零依赖前提下不连库查询，改为「静态比对」：
 *   · 设了 EMBEDDING_TABLE_DIMENSIONS（人工回填的库内实际维度）→ 与配置声明比对；
 *   · 否则 SKIP，并给出核对用的 SQL。
 * 不引入 pg / postgres 包，保持零依赖。
 */
async function checkEmbeddingDimension(env) {
  const declared = modelsConfig.embedding.dimensions;
  if (!env.databaseUrl) {
    return {
      status: STATUS_SKIP,
      detail: [
        'DATABASE_URL 未设置 → 跳过「维度 vs 已有向量表」比对',
        `当前声明维度：embedding.${modelsConfig.embedding.model} = ${declared}`,
        '要启用此检查：设置 DATABASE_URL；如无法连库，可人工核对后设置 EMBEDDING_TABLE_DIMENSIONS=<库内实际维度>',
        '注意：一旦已有存量向量，改维度必须重建全部向量（见 README-model.md）',
      ].join('\n'),
    };
  }

  const knownFromEnv = process.env.EMBEDDING_TABLE_DIMENSIONS;
  if (knownFromEnv === undefined || knownFromEnv.trim() === '') {
    return {
      status: STATUS_SKIP,
      detail: [
        `DATABASE_URL 已设置（${env.databaseUrl}），但未提供库内实际维度`,
        '本脚本零依赖、不连库查询；请执行以下 SQL 后把结果写入 EMBEDDING_TABLE_DIMENSIONS：',
        "  SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = '<向量表>'::regclass AND attname = '<向量列>';",
        '  -- 或：SELECT vector_dims(embedding) FROM <向量表> LIMIT 1;',
        `当前声明维度：${declared}`,
      ].join('\n'),
    };
  }

  const actual = Number.parseInt(knownFromEnv, 10);
  if (!Number.isInteger(actual)) {
    return { status: STATUS_FAIL, detail: `EMBEDDING_TABLE_DIMENSIONS=${knownFromEnv} 不是整数` };
  }
  if (actual !== declared) {
    return {
      status: STATUS_FAIL,
      detail: [
        `库内向量维度 ${actual} ≠ 配置声明 ${declared}`,
        '直接上线会导致 pgvector 维度不匹配报错或相似度错配；必须先重建全部向量再切配置',
      ].join('\n'),
    };
  }
  return { status: STATUS_PASS, detail: `库内向量维度与配置一致（${declared}）` };
}

/**
 * 执行全部检查
 * @param {{live?: boolean, argv?: string[]}} options
 */
export async function runDoctor(options = {}) {
  const reporter = createReporter();
  const env = readEnv();

  printHeader('模型服务配置自检 (doctor)');
  console.log(`工作目录：${BACKEND_DIR}`);

  // ── 1. Node 版本 ────────────────────────────────────────────────────────────
  const nodeMajor = env.nodeMajor;
  if (Number.isInteger(nodeMajor) && nodeMajor >= 20) {
    reporter.add('node', 'Node 版本 ≥ 20', STATUS_PASS, `v${env.nodeVersion}`);
  } else {
    reporter.add('node', 'Node 版本 ≥ 20', STATUS_FAIL, `当前 v${env.nodeVersion}；本项目依赖 process.loadEnvFile / AbortSignal.timeout，需要 Node 20+`);
  }

  // ── 2. .env 与 key 是否存在 ────────────────────────────────────────────────
  const envFileLine = env.envFile.loaded
    ? `已加载：${path.relative(BACKEND_DIR, env.envFile.path)}`
    : `未加载：${env.envFile.reason}`;
  if (env.missing.length === 0) {
    reporter.add('env-file', '.env 加载与 ZHIPU_API_KEY 是否存在', STATUS_PASS, `${envFileLine}\nZHIPU_API_KEY 已设置（${redact(env.apiKey ?? '')}）`);
  } else {
    reporter.add(
      'env-file',
      '.env 加载与 ZHIPU_API_KEY 是否存在',
      STATUS_FAIL,
      [`${envFileLine}`, `缺少环境变量：${env.missing.join(', ')}`, '', setupGuide()].join('\n'),
    );
  }
  // .env 存在却解析失败，单独提一句（避免用户以为问题在 key）
  if (env.envFile.exhausted && !env.envFile.loaded) {
    console.log('        ⚠️ .env 存在但加载失败，请检查文件格式（每行 KEY=VALUE，勿加引号以外的字符）');
  }

  // ── 3. 占位值 ──────────────────────────────────────────────────────────────
  if (!env.apiKey) {
    reporter.add('placeholder', 'key 是否为占位值', STATUS_SKIP, 'key 未设置，跳过占位判定');
  } else if (env.apiKeyPlaceholder) {
    reporter.add(
      'placeholder',
      'key 是否为占位值',
      STATUS_FAIL,
      `检测到占位值（${redact(env.apiKey)}），请换成智谱开放平台生成的真实 API Key`,
    );
  } else {
    reporter.add('placeholder', 'key 是否为占位值', STATUS_PASS, '未检测到 sk-xxxx / your- / <...> / CHANGE_ME 等占位特征');
  }

  // ── 4. 脱敏显示 ────────────────────────────────────────────────────────────
  const redacted = redact(env.apiKey ?? '');
  reporter.add(
    'redact',
    'key 脱敏显示',
    env.apiKey ? STATUS_PASS : STATUS_SKIP,
    env.apiKey ? `显示为：${redacted}（仅保留前 4 后 4；任何日志/JSON 均用此形式）` : 'key 未设置，无脱敏内容',
  );

  // ── 5. 模型配置解析 ────────────────────────────────────────────────────────
  printHeader('模型配置解析');
  console.log(`provider=${modelsConfig.provider}  baseUrl=${modelsConfig.baseUrl}`);
  const purposeHeader = ['purpose', 'tier', 'model', 'temp', 'maxTokens', 'timeoutMs'];
  console.log(purposeHeader.map((h) => h.padEnd(22)).join(''));
  for (const purpose of Object.keys(modelsConfig.purposes)) {
    const resolved = resolveModel(purpose);
    console.log(
      [
        purpose,
        String(resolved.tier ?? '-'),
        resolved.model,
        String(resolved.temperature),
        String(resolved.maxTokens),
        String(resolved.timeoutMs),
      ]
        .map((cell) => cell.padEnd(22))
        .join(''),
    );
  }
  const missingPurposes = REQUIRED_PURPOSES.filter((purpose) => !modelsConfig.purposes[purpose]);
  const timeoutProblems = Object.entries(modelsConfig.purposes)
    .filter(([, cfg]) => !(Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0))
    .map(([name]) => name);
  const modelProblems = Object.keys(modelsConfig.purposes).filter((purpose) => {
    try {
      return resolveModel(purpose).model.trim() === '';
    } catch {
      return true;
    }
  });

  if (missingPurposes.length > 0 || timeoutProblems.length > 0 || modelProblems.length > 0) {
    reporter.add(
      'purposes',
      '用途 → 模型 / 温度 / 超时 全部可解析',
      STATUS_FAIL,
      [
        missingPurposes.length ? `缺少必需用途：${missingPurposes.join(', ')}` : '',
        modelProblems.length ? `无法解析模型：${modelProblems.join(', ')}` : '',
        timeoutProblems.length ? `超时非法：${timeoutProblems.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  } else {
    reporter.add(
      'purposes',
      '用途 → 模型 / 温度 / 超时 全部可解析',
      STATUS_PASS,
      `${Object.keys(modelsConfig.purposes).length} 个用途（含 ${REQUIRED_PURPOSES.length} 个必需用途）；dialogue_agent 单轮超时 ${modelsConfig.purposes.dialogue_agent.timeoutMs}ms`,
    );
  }

  // embedding 声明
  const embedding = resolveEmbedding();
  const embeddingPrice = getPrice(embedding.model);
  reporter.add(
    'embedding-config',
    'embedding 配置声明',
    STATUS_PASS,
    [
      `model=${embedding.model}  dimensions=${embedding.dimensions}  normalize=${embedding.normalize}`,
      `价格表：${embeddingPrice.note}`,
      '⚠️ 已有存量向量后改维度，必须重建全部向量',
    ].join('\n'),
  );

  // ── 6. 维度 vs 已有向量表 ─────────────────────────────────────────────────
  const dimensionCheck = await checkEmbeddingDimension(env);
  reporter.add('dimension-vs-db', 'embedding 维度声明 vs 已有向量表', dimensionCheck.status, dimensionCheck.detail);

  // ── 7. 预算 ────────────────────────────────────────────────────────────────
  const guardrails = modelsConfig.guardrails;
  if (guardrails.budget_enforced) {
    reporter.add(
      'budget',
      '预算是否启用',
      STATUS_PASS,
      `budget_enforced=true；per_pair=${guardrails.budget_per_pair_tokens ?? 'null'} tokens，per_user_daily=${guardrails.budget_per_user_daily_cny ?? 'null'} 元`,
    );
  } else {
    reporter.add(
      'budget',
      '预算是否启用',
      STATUS_WARN,
      [
        'WARN 预算不封顶，仅计量（budget_enforced=false）',
        `usage 计量：record_usage=${guardrails.logging.record_usage}，pii_mode=${guardrails.logging.pii_mode}，目录 backend/.usage/`,
        '上线前若需要封顶，请设置 MODEL_BUDGET_ENFORCED=true 并在编排层接入拦截',
      ].join('\n'),
    );
  }

  // 价格表提示：对话模型单价未知
  const unpricedModels = Object.entries(PRICE_TABLE)
    .filter(([, price]) => price.input === null || price.output === null)
    .map(([model]) => model);
  if (unpricedModels.length > 0) {
    reporter.add(
      'price-table',
      '价格表完整性',
      STATUS_WARN,
      `以下模型单价未确证，金额记 null（需在智谱定价页核对后填入）：${unpricedModels.join(', ')}`,
    );
  }

  // ── 8. --live ─────────────────────────────────────────────────────────────
  if (options.live) {
    printHeader('--live 真实调用');
    if (!env.apiKey || env.apiKeyPlaceholder) {
      reporter.add('live', '真实 health() / embed()', STATUS_SKIP, 'key 未设置或为占位值，跳过真实调用');
    } else {
      const client = createZhipuClient({ apiKey: env.apiKey, baseUrl: modelsConfig.baseUrl });
      try {
        const health = await client.health({ model: modelsConfig.chat.tier.fast });
        reporter.add('live', '真实 health()（max_tokens=1）', health.ok ? STATUS_PASS : STATUS_FAIL, health.message);

        const smallTimeout = Number.isInteger(Number(process.env.ZHIPU_EMBEDDING_TIMEOUT_MS))
          ? Number(process.env.ZHIPU_EMBEDDING_TIMEOUT_MS)
          : modelsConfig.embedding.timeoutMs;
        const embedResult = await client.embed({ input: '维度自检：一只爱徒步的猫', timeoutMs: smallTimeout });
        const actualDimensions = embedResult.data.vectors[0]?.length ?? 0;
        const dimensionOk = actualDimensions === embedding.dimensions;
        reporter.add(
          'live-embed',
          '真实 embed() 与维度校验',
          dimensionOk ? STATUS_PASS : STATUS_FAIL,
          [
            `model=${embedding.model} 请求维度=${embedding.dimensions} 返回维度=${actualDimensions}`,
            `耗时 ${embedResult.latencyMs}ms，usage=${JSON.stringify(embedResult.usage)}`,
            dimensionOk ? '' : '⚠️ 返回维度与声明不一致，先不要入库',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (error) {
        const zhipuError = error instanceof ZhipuError ? error : new ZhipuError(String(error?.message ?? error));
        // 错误对象已脱敏；这里再补一层，防止第三方信息夹带
        reporter.add(
          'live',
          '真实 health() / embed()',
          STATUS_FAIL,
          [`status=${zhipuError.status ?? 'null'} code=${zhipuError.code ?? 'null'}`, `message=${zhipuError.message}`].join('\n'),
        );
      }
    }
  } else {
    reporter.add('live', '真实 health() / embed()', STATUS_SKIP, '未传 --live，跳过真实网络调用（离线自检）');
  }

  // ── 汇总 ──────────────────────────────────────────────────────────────────
  printHeader('检查结果');
  for (const item of reporter.results) printResult(item);

  const counts = reporter.counts();
  const exitCode = counts.FAIL > 0 ? 1 : 0;
  console.log(
    `\n汇总：PASS ${counts.PASS} · WARN ${counts.WARN} · SKIP ${counts.SKIP} · FAIL ${counts.FAIL}`,
  );
  console.log(exitCode === 0 ? '结论：通过（0 = 全过或有 SKIP）' : '结论：存在 FAIL（退出码 1）');
  if (counts.FAIL > 0) console.log(`\n${setupGuide()}`);

  return { check: 'doctor', ok: exitCode === 0, exitCode, counts, results: reporter.results, env: { path: DEFAULT_ENV_PATH, loaded: env.envFile.loaded } };
}

/** CLI 入口 */
async function main() {
  const argv = process.argv.slice(2);
  const live = argv.includes('--live');
  const asJson = argv.includes('--json');

  const report = await runDoctor({ live, argv });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  }
  process.exitCode = report.exitCode;
}

// 仅在直接运行时执行；被 import 时只导出 runDoctor
const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`doctor 异常退出：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
