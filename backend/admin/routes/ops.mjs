/**
 * routes/ops.mjs —— 运维后台（role = ops）
 *
 * 能力（最小可用）：
 *  - GET  /api/ops/overview          总览：服务健康、后台登录次数、模型用量汇总、预算护栏状态
 *  - GET  /api/ops/model-settings    模型配置（**只读白名单字段**：模型名/温度/超时/是否启用预算）
 *  - GET  /api/ops/accounts          后台账号列表（用户名 / 角色 / 状态）
 *  - POST /api/ops/accounts/:name/status   启用 / 禁用（禁止删除，禁止改自己）
 *  - GET  /api/ops/audit             审计（时间倒序，可按动作筛选）
 *  - GET  /api/ops/audit/export      审计导出（JSON 下载，同时落一条导出审计）
 *  - GET  /api/ops/redlines          红线清单（静态）
 *
 * 红线（代码即约束）：
 *  - 绝不返回 service_role / SECRET / ZHIPU_API_KEY / 数据库密码 / JWT signing secret。
 *    model-settings 只做白名单字段提取；overview 只报「配置存在与否」的布尔。
 *  - 后台不提供「登录为某个真实用户」，也不提供删除用户数据 / 删除账号的接口。
 *  - 不在后台改预算：guardrails 只读展示。
 */

import path from 'node:path';
import fs from 'node:fs';
import {
  BACKEND_DIR,
  listDataFiles,
  dataFile,
  getWarnings,
} from '../store.mjs';
import { loadAccounts, publicAccount, findAccount, saveAccounts } from '../auth.mjs';
import { readAudit, AUDIT_ACTIONS } from '../audit.mjs';
import {
  requireRole,
  requireWrite,
  auditWrite,
  sendJson,
  sendError,
  readJsonBody,
  sessionRemainingSec,
  loadModelsConfig,
} from './shared.mjs';

/** 后台进程启动时间（模块加载即视为启动） */
const STARTED_AT = Date.now();
/** 用量日志目录：backend/.usage/*.jsonl（由 LLM 层写入，本后台只读） */
const USAGE_DIR = path.join(BACKEND_DIR, '.usage');

// ─────────────────────────────────────────────────────────────────────────────
// 总览用：后台登录统计（从审计里统计，不额外建表）
// ─────────────────────────────────────────────────────────────────────────────
function loginStats() {
  const { rows } = readAudit({ limit: 1000 });
  const since = Date.now() - 24 * 60 * 60 * 1000;
  let ok = 0;
  let fail = 0;
  let locked = 0;
  let ok24h = 0;
  let fail24h = 0;
  let denied = 0;
  for (const row of rows) {
    const at = Date.parse(row.ts);
    if (row.action === 'login.success') {
      ok += 1;
      if (at >= since) ok24h += 1;
    } else if (row.action === 'login.failure') {
      fail += 1;
      if (at >= since) fail24h += 1;
    } else if (row.action === 'login.locked') {
      locked += 1;
    } else if (row.result === 'denied') {
      denied += 1;
    }
  }
  return {
    window: '最近 1000 条审计',
    success: ok,
    failure: fail,
    locked,
    denied,
    last24h: { success: ok24h, failure: fail24h },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 总览用：模型用量（读 backend/.usage/*.jsonl）
// ─────────────────────────────────────────────────────────────────────────────
/**
 * 只认这些字段的数值，其余字段一律不读（避免将来日志里混入 prompt 原文等敏感内容）。
 */
function summarizeUsageFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const byModel = new Map();
  const byPurpose = new Map();
  let rows = 0;
  let badRows = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let unpriced = 0;
  let errors = 0;
  let minAt = null;
  let maxAt = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      badRows += 1;
      continue;
    }
    rows += 1;
    const tokens = Number(row.total_tokens ?? row.totalTokens ?? 0);
    const prompt = Number(row.prompt_tokens ?? row.promptTokens ?? 0);
    const completion = Number(row.completion_tokens ?? row.completionTokens ?? 0);
    const usedTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0);
    totalTokens += usedTokens;

    const cost = Number(row.cost_cny ?? row.costCny);
    if (Number.isFinite(cost)) totalCost += cost;
    else unpriced += 1;

    if (row.status === 'error') errors += 1;

    const at = typeof row.at === 'string' ? row.at : typeof row.ts === 'string' ? row.ts : null;
    if (at) {
      if (!minAt || at < minAt) minAt = at;
      if (!maxAt || at > maxAt) maxAt = at;
    }

    const model = typeof row.model === 'string' ? row.model : 'unknown';
    const purpose = typeof row.purpose === 'string' ? row.purpose : 'unknown';
    const m = byModel.get(model) ?? { calls: 0, tokens: 0, costCny: 0 };
    m.calls += 1;
    m.tokens += usedTokens;
    if (Number.isFinite(cost)) m.costCny += cost;
    byModel.set(model, m);

    const p = byPurpose.get(purpose) ?? { calls: 0, tokens: 0, costCny: 0 };
    p.calls += 1;
    p.tokens += usedTokens;
    if (Number.isFinite(cost)) p.costCny += cost;
    byPurpose.set(purpose, p);
  }

  return {
    file: path.basename(file),
    rows,
    badRows,
    totalTokens,
    totalCostCny: Number(totalCost.toFixed(6)),
    unpricedCalls: unpriced,
    errorCalls: errors,
    window: { from: minAt, to: maxAt },
    byModel: Object.fromEntries(
      [...byModel.entries()].map(([k, v]) => [k, { calls: v.calls, tokens: v.tokens, costCny: Number(v.costCny.toFixed(6)) }]),
    ),
    byPurpose: Object.fromEntries(
      [...byPurpose.entries()].map(([k, v]) => [k, { calls: v.calls, tokens: v.tokens, costCny: Number(v.costCny.toFixed(6)) }]),
    ),
  };
}

function usageSummary() {
  let entries = [];
  try {
    entries = fs
      .readdirSync(USAGE_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(USAGE_DIR, entry.name));
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { available: false, message: '无数据（backend/.usage 目录不存在）', files: [], aggregate: null };
    }
    return { available: false, message: '无数据（目录不可读）', files: [], aggregate: null };
  }
  if (entries.length === 0) {
    return { available: false, message: '无数据（backend/.usage 下没有 *.jsonl）', files: [], aggregate: null };
  }

  const files = [];
  const agg = { calls: 0, tokens: 0, costCny: 0 };
  for (const file of entries) {
    try {
      const summary = summarizeUsageFile(file);
      files.push(summary);
      agg.calls += summary.rows;
      agg.tokens += summary.totalTokens;
      agg.costCny += summary.totalCostCny;
    } catch (error) {
      files.push({ file: path.basename(file), error: 'read_failed', rows: 0 });
    }
  }
  return {
    available: true,
    message: null,
    files: files.map((f) => ({ ...f, file: path.basename(String(f.file)) })),
    aggregate: { calls: agg.calls, tokens: agg.tokens, costCny: Number(agg.costCny.toFixed(6)) },
    window: { from: files.map((f) => f.window?.from).filter(Boolean).sort()[0] ?? null },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 总览用：预算护栏（读 models.config.mjs，只读）
// ─────────────────────────────────────────────────────────────────────────────
/** 白名单：只取这几个护栏字段，其余（含 baseUrl、任何 API key）一律不取 */
function guardrailsView(config) {
  const g = config?.guardrails ?? null;
  if (!g) return null;
  return {
    budget_enforced: Boolean(g.budget_enforced),
    budget_per_pair_tokens: g.budget_per_pair_tokens ?? null,
    budget_per_user_daily_cny: g.budget_per_user_daily_cny ?? null,
    log_record_usage: Boolean(g.logging?.record_usage),
    log_pii_mode: typeof g.logging?.pii_mode === 'string' ? g.logging.pii_mode : null,
    note: '只读展示，后台不提供修改入口',
  };
}

/** 配置健康：只报布尔，不报值 */
function configHealth(config) {
  if (!config || config.__error) {
    return { loaded: false, reason: config?.__error === 'module_missing' ? 'models.config.mjs 不存在' : 'models.config.mjs 加载失败' };
  }
  const apiKeyEnv = 'ZHIPU_API_KEY';
  const keyPresent = typeof process.env[apiKeyEnv] === 'string' && process.env[apiKeyEnv].trim() !== '';
  return {
    loaded: true,
    provider: typeof config.provider === 'string' ? config.provider : null,
    // 只报「有没有」，绝不报值、不报前后缀
    apiKeyConfigured: keyPresent,
    purposes: config.purposes ? Object.keys(config.purposes).length : 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 路由处理
// ─────────────────────────────────────────────────────────────────────────────

/** GET /api/ops/overview */
export async function handleOverview(req, res, cfg) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.overview.forbidden' });
  if (!ctx) return;

  const modelsConfig = await loadModelsConfig();
  const config = modelsConfig && !modelsConfig.__error ? modelsConfig.modelsConfig ?? modelsConfig.default : null;
  const accounts = loadAccounts();
  const usage = usageSummary();
  const warnings = getWarnings();
  const auditFile = dataFile('audit.jsonl');
  let auditExists = false;
  let auditSize = 0;
  try {
    const stat = fs.statSync(auditFile);
    auditExists = true;
    auditSize = stat.size;
  } catch {
    auditExists = false;
  }

  sendJson(res, 200, {
    ok: true,
    generatedAt: new Date().toISOString(),
    service: {
      health: 'ok',
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      node: process.version,
      port: cfg.port,
      startedAt: new Date(STARTED_AT).toISOString(),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
    access: {
      accessTokenSource: cfg.accessTokenSource ?? 'none',
      sessionRemainingSec: sessionRemainingSec(ctx.session),
      account: publicAccount(ctx.account),
    },
    adminLogin: loginStats(),
    accountsSummary: {
      total: accounts.accounts.length,
      active: accounts.accounts.filter((a) => a.status === 'active').length,
      disabled: accounts.accounts.filter((a) => a.status === 'disabled').length,
      byRole: {
        ops: accounts.accounts.filter((a) => a.role === 'ops').length,
        support: accounts.accounts.filter((a) => a.role === 'support').length,
      },
    },
    usage,
    guardrails: {
      config: guardrailsView(config),
      // 配置里没有 guardrails 时明确说明「无数据」，不编造
      message: guardrailsView(config) ? null : '无数据（models.config.mjs 缺少 guardrails 或未加载）',
    },
    storage: {
      dataFiles: listDataFiles(),
      audit: { exists: auditExists, sizeBytes: auditSize },
      warnings,
    },
  });
}

/** GET /api/ops/model-settings —— 只返回白名单字段 */
export async function handleModelSettings(req, res, cfg) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.model.forbidden' });
  if (!ctx) return;

  const modelsModule = await loadModelsConfig();
  if (!modelsModule || modelsModule.__error) {
    return sendJson(res, 200, {
      ok: true,
      available: false,
      message: '无数据（backend/config/models.config.mjs 未加载）',
      rows: [],
    });
  }
  const config = modelsModule.modelsConfig ?? modelsModule.default ?? {};
  const rows = [];
  for (const [purpose, item] of Object.entries(config.purposes ?? {})) {
    const tier = typeof item?.tier === 'string' ? item.tier : null;
    // model 优先用显式钉死的，否则用档位映射后的模型名（只是模型 ID，不是密钥）
    const model =
      typeof item?.model === 'string' && item.model ? item.model : tier && config.chat?.tier ? config.chat.tier[tier] ?? null : null;
    rows.push({
      purpose,
      model,
      tier,
      temperature: typeof item?.temperature === 'number' ? item.temperature : null,
      maxTokens: typeof item?.maxTokens === 'number' ? item.maxTokens : null,
      timeoutMs: typeof item?.timeoutMs === 'number' ? item.timeoutMs : null,
      responseFormat: typeof item?.responseFormat === 'string' ? item.responseFormat : null,
    });
  }
  const g = config.guardrails ?? {};
  sendJson(res, 200, {
    ok: true,
    available: true,
    provider: typeof config.provider === 'string' ? config.provider : null,
    embedding: {
      model: typeof config.embedding?.model === 'string' ? config.embedding.model : null,
      dimensions: typeof config.embedding?.dimensions === 'number' ? config.embedding.dimensions : null,
    },
    budgetEnforced: Boolean(g.budget_enforced),
    // 明确告诉前端：这里为什么没有 key、也没有 baseUrl
    redactionNote: '仅展示白名单字段：模型名 / 温度 / 超时 / 是否启用预算；接口地址与任何密钥一律不返回',
    rows,
  });
}

/** GET /api/ops/accounts */
export async function handleAccounts(req, res, cfg) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.accounts.forbidden' });
  if (!ctx) return;
  const data = loadAccounts();
  sendJson(res, 200, {
    ok: true,
    rows: data.accounts.map((account) => ({ ...publicAccount(account), isSelf: account.username === ctx.account.username })),
    // 后台永远不提供删除；这里说明一次，避免前端误加按钮
    capabilities: { canDelete: false, canChangeOwnRole: false, canImpersonate: false, canEditBudget: false },
  });
}

/**
 * POST /api/ops/accounts/:name/status
 * body: { status: 'active' | 'disabled', reason?: string }
 */
export async function handleAccountStatus(req, res, cfg, name) {
  const ctx = requireWrite(req, res, {
    secret: cfg.secret,
    role: 'ops',
    action: 'admin.account.forbidden',
    target: `admin:${name}`,
  });
  if (!ctx) return;

  const body = await readJsonBody(req).catch(() => null);
  if (!body) return sendError(res, 400, 'bad_request', '请求体必须是 JSON 对象');
  const next = body.status;
  if (next !== 'active' && next !== 'disabled') {
    return sendError(res, 400, 'bad_status', 'status 只能是 active 或 disabled');
  }
  if (name === ctx.account.username) {
    // 禁止改自己：防止把自己锁在外面
    auditWrite(req, ctx, {
      action: next === 'active' ? 'admin.account.enable' : 'admin.account.disable',
      target: `admin:${name}`,
      result: 'denied',
      before: null,
      after: null,
    });
    return sendError(res, 400, 'cannot_modify_self', '不能对自己执行该操作');
  }

  const data = loadAccounts();
  const target = data.accounts.find((a) => a.username === name);
  if (!target) {
    auditWrite(req, ctx, { action: 'admin.account.role_change', target: `admin:${name}`, result: 'failure' });
    return sendError(res, 404, 'not_found', '账号不存在');
  }
  if (target.status === next) {
    return sendJson(res, 200, { ok: true, unchanged: true, account: publicAccount(target) });
  }

  const before = { username: target.username, status: target.status };
  target.status = next;
  target.updatedAt = new Date().toISOString();
  target.disabledReason = next === 'disabled' && typeof body.reason === 'string' ? body.reason.slice(0, 120) : null;

  const action = next === 'active' ? 'admin.account.enable' : 'admin.account.disable';
  // 先审计再落盘：审计写不进去就不改数据
  if (!auditWrite(req, ctx, { action, target: `admin:${name}`, before, after: { username: target.username, status: next } })) {
    return sendError(res, 503, 'audit_unavailable', '审计写入失败，操作已中止');
  }
  saveAccounts(data);
  sendJson(res, 200, { ok: true, account: publicAccount(target) });
}

/** GET /api/ops/audit?action=&limit=&offset= */
export async function handleAudit(req, res, cfg, query) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.audit.forbidden' });
  if (!ctx) return;
  const action = String(query.get('action') ?? '');
  if (action && !AUDIT_ACTIONS.includes(action)) {
    return sendError(res, 400, 'unknown_action', '未知的筛选动作');
  }
  const result = readAudit({
    action,
    limit: Number(query.get('limit') ?? 200),
    offset: Number(query.get('offset') ?? 0),
  });
  sendJson(res, 200, { ok: true, actions: AUDIT_ACTIONS, action, ...result });
}

/** GET /api/ops/audit/export?action= —— 下发的 JSON 会额外落一条导出审计 */
export async function handleAuditExport(req, res, cfg, query) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.audit.forbidden' });
  if (!ctx) return;
  const action = String(query.get('action') ?? '');
  const { total, rows } = readAudit({ action, limit: 1000, offset: 0 });
  const ok = auditWrite(req, ctx, {
    action: 'audit.export',
    target: action ? `audit:${action}` : 'audit:all',
    after: { rows: rows.length, total },
  });
  if (!ok) return sendError(res, 503, 'audit_unavailable', '审计写入失败，导出已中止');
  const payload = {
    exportedAt: new Date().toISOString(),
    exportedBy: ctx.account.username,
    action: action || 'all',
    count: rows.length,
    rows,
  };
  const filename = `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  sendJson(res, 200, payload, { 'Content-Disposition': `attachment; filename="${filename}"` });
}

/** GET /api/ops/redlines —— 静态红线清单（文案与 README 保持一致） */
export async function handleRedlines(req, res, cfg) {
  const ctx = requireRole(req, res, { secret: cfg.secret, role: 'ops', action: 'ops.redlines.forbidden' });
  if (!ctx) return;
  sendJson(res, 200, {
    ok: true,
    items: [
      {
        title: '不展示任何密钥',
        detail: '后台绝不展示、绝不返回 service_role / SECRET / ZHIPU_API_KEY / 数据库密码 / JWT signing secret；出站前有一道关键字兜底检查。',
      },
      {
        title: '不允许「登录为某个真实用户」',
        detail: '禁止 impersonation。若将来必须做，需要单独工单审批 + 用户授权留痕，并记录在审计里。',
      },
      {
        title: '不提供删除用户数据',
        detail: '后台没有删除用户、删除工单、删除审计的按钮或接口；删除只能走服务端受信流程并留审计。',
      },
      {
        title: '不改预算',
        detail: '模型预算护栏只读展示；修改预算必须改配置并走代码评审，不在后台点两下就改。',
      },
      {
        title: '不看隐私全文',
        detail: '用户资料只展示 user_id 截断、是否为空、更新时间；intro / expect 全文、聊天与对话内容一律不返回。',
      },
      {
        title: '不绕过角色',
        detail: 'support 不能读审计、不能读账号列表、不能读模型配置；跨角色请求一律 403 并留审计。',
      },
      {
        title: '不见外网资源',
        detail: '页面不引 CDN、不引第三方字体与脚本，CSP 禁止任何外域；内网 / 离线可用。',
      },
      {
        title: '不信任「隐藏」',
        detail: '隐藏 URL 只降低被发现概率，不是安全边界；真正的边界是服务端鉴权 + 最小权限 + 审计。',
      },
    ],
  });
}

/** 提供给 server 的健康检查（不带鉴权，但也不返回任何敏感信息） */
export function healthPayload() {
  return {
    ok: true,
    service: 'dating-admin',
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  };
}
