/**
 * =============================================================================
 *  lib/env.mjs —— 环境变量读取 / 校验 / 脱敏
 * =============================================================================
 *
 *  只用 Node 24 内置能力：
 *   · process.loadEnvFile(path)  加载 .env（不依赖 dotenv 包）
 *   · process.env                读取环境变量
 *
 *  三条硬规则：
 *   1. 本模块【从不打印】密钥；readEnv 返回的 apiKey 只给客户端构造用，调用方不得写入日志。
 *   2. 任何需要展示的字符串先过 redact()。
 *   3. 占位值（sk-xxxx / your- / <...> / CHANGE_ME）必须被 isPlaceholder() 识别为无效。
 *
 * =============================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** backend 目录绝对路径（本文件位于 backend/lib/ 下） */
export const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 默认 .env 路径：backend/.env */
export const DEFAULT_ENV_PATH = path.join(BACKEND_DIR, '.env');

/** 已加载记录：同一进程重复调用 loadDotEnv 不会重复加载 */
let loadedEnvPath = null;
let loadedEnvStatus = { path: null, loaded: false, exhausted: false, reason: 'not-attempted' };

/**
 * 加载 backend/.env（存在才加载，不存在不报错）。
 * 不覆盖已存在的系统环境变量——loadEnvFile 的语义即「已存在则不覆盖」。
 *
 * @param {{envPath?: string}} [options]
 * @returns {{path: string, loaded: boolean, exhausted: boolean, reason: string}}
 */
export function loadDotEnv(options = {}) {
  const envPath = options.envPath ?? DEFAULT_ENV_PATH;
  if (loadedEnvPath === envPath) return loadedEnvStatus;

  const status = { path: envPath, loaded: false, exhausted: false, hasBom: false, reason: '' };
  if (!fs.existsSync(envPath)) {
    status.reason = '.env 不存在（跳过加载）';
    loadedEnvPath = envPath;
    loadedEnvStatus = status;
    return status;
  }

  try {
    // ⚠️ Windows 实测坑：PowerShell 的 `Set-Content -Encoding utf8`、记事本「另存为 UTF-8」
    //    会写入 UTF-8 BOM（EF BB BF）。process.loadEnvFile 不剥 BOM，
    //    导致第一行变成 "\uFEFFZHIPU_API_KEY"，变量名对不上 → key 静默变成 undefined。
    //    这里先探测 BOM，必要时去掉后重新加载。
    const raw = fs.readFileSync(envPath, 'utf8');
    const hasBom = raw.charCodeAt(0) === 0xfeff;
    if (hasBom) {
      // 只剥掉开头的 BOM（等价于 UTF-8 解码时 BOM 不可见），不改动其他任何内容
      const cleaned = raw.slice(1);
      const tempPath = `${envPath}.nobom-${process.pid}.tmp`;
      fs.writeFileSync(tempPath, cleaned, 'utf8');
      try {
        process.loadEnvFile(tempPath);
      } finally {
        fs.rmSync(tempPath, { force: true });
      }
    } else {
      process.loadEnvFile(envPath);
    }
    status.loaded = true;
    status.hasBom = hasBom;
    status.reason = hasBom ? '.env 已加载（检测到 UTF-8 BOM，已自动剥离）' : '.env 已加载';
  } catch (error) {
    // .env 格式错误与「找不到文件」是两回事：前者要让用户知道，但同样不抛给上层崩掉
    status.reason = `加载 .env 失败：${error?.code ?? 'ERROR'}（${redactText(error?.message ?? String(error))}）`;
    // 已经无系统级变量可用时，多半是 .env 书写错误，标记待 doctor 报 FAIL
    status.exhausted = true;
  }

  loadedEnvPath = envPath;
  loadedEnvStatus = status;
  return status;
}

/** 取最近一次 loadDotEnv 的结果（模块导入后自动加载过一次） */
export function getEnvLoadStatus() {
  return { ...loadedEnvStatus };
}

// ── 占位值识别 ───────────────────────────────────────────────────────────────

/**
 * 占位符特征（不区分大小写）：
 *  - sk-xxxx / sk-*** / sk-1234 这类明显填充
 *  - your- / your_ / YOUR_API_KEY 这类模板
 *  - <your-key> 这类尖括号包裹
 *  - CHANGE_ME / PLACEHOLDER / REPLACE_ME / TODO / FIXME / EXAMPLE / TEST / DUMMY
 *  - 全 x / 全 * / 连续重复同一字符
 *  - 过短（< 16 字符，智谱真实 key 远长于此）
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlaceholder(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  const lower = trimmed.toLowerCase();

  // 尖括号模板 <your-key>
  if (/^<.*>$/.test(trimmed)) return true;
  // 常见占位词
  if (/(your[-_]?|replace[-_]?me|change[-_]?me|placeholder|example|dummy|todo|fixme|test[-_]?key|sk-xxx|sk-xxx)/i.test(lower)) {
    return true;
  }
  // sk- 后面全是 x/*/0/1/占位符
  if (/^sk-[\sx*_.-]+$/i.test(trimmed)) return true;
  // sk- + 明显递增/重复的填充数字（sk-1234567890…），允许尾部夹杂零星字母
  if (/^sk-\d{8,}[a-z0-9]*$/.test(lower) && /\d{8,}/.test(lower)) return true;
  // 全 x / 全 0
  if (/^[x0]+$/i.test(trimmed)) return true;
  // 同一字符连续重复 ≥ 6 次（xxxxxx / ****** / 000000）
  if (/(.)\1{5,}/.test(trimmed)) return true;
  // key 中含 xxxx 或 **** 的连续填充段（sk-abcdxxxx...）
  if (/(x{4,}|\*{4,})/.test(lower)) return true;
  // 过短：仅供肉眼识别的模板残片，真实 key 不会短到 8 位以下
  if (trimmed.length < 8) return true;
  return false;
}

// ── 脱敏 ─────────────────────────────────────────────────────────────────────

/**
 * 对单个密钥做脱敏：只保留前 4 后 4 字符，中间用 *** 替换。
 *  · 长度 ≤ 8 → 一律返回 ***（前后 4 位会拼出完整密钥）
 *  · 非字符串 / 空 → '(unset)'
 * @param {unknown} secret
 * @returns {string}
 */
export function redact(secret) {
  if (typeof secret !== 'string' || secret === '') return '(unset)';
  // 控制字符（换行/制表）会破坏日志单行结构，先剔除
  const clean = secret.replace(/[\r\n\t]/g, '').trim();
  if (clean.length === 0) return '(unset)';
  if (clean.length <= 8) return '***';
  return `${clean.slice(0, 4)}***${clean.slice(-4)}`;
}

/**
 * 文本级脱敏：把任意字符串中出现的 `Bearer xxx`、`sk-...` 形态的密钥替换掉，
 * 用于对第三方返回体和异常堆栈兜底。
 * @param {unknown} text
 * @returns {string}
 */
export function redactText(text) {
  if (text === undefined || text === null) return '';
  let output = String(text);
  // Authorization: Bearer <token>
  output = output.replace(/(Bearer\s+)([A-Za-z0-9._\-]{8,})/gi, (_match, prefix, token) => `${prefix}${redact(token)}`);
  // 裸的智谱风格 key（形如 32 位十六进制.16 位十六进制 或 sk-xxx）
  output = output.replace(/(sk-[A-Za-z0-9._\-]{8,})/g, (token) => redact(token));
  output = output.replace(/(\b[0-9a-fA-F]{32}\.[A-Za-z0-9_\-]{8,}\b)/g, (token) => redact(token));
  return output;
}

/**
 * 把对象里像密钥的字段脱敏（日志用）。
 * @template {Record<string, any>} T
 * @param {T} record
 * @returns {Record<string, any>}
 */
export function redactRecord(record) {
  if (!record || typeof record !== 'object') return {};
  const output = {};
  for (const [key, value] of Object.entries(record)) {
    if (/key|token|secret|passw|authorization/i.test(key) && typeof value === 'string') {
      output[key] = redact(value);
    } else if (typeof value === 'string') {
      output[key] = redactText(value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

// ── 结构化读取 ───────────────────────────────────────────────────────────────

/** 必需的环境变量清单 */
export const REQUIRED_ENV = Object.freeze(['ZHIPU_API_KEY']);

/** 可选但与密钥同级的变量（用于 doctor 展示，均会脱敏） */
export const SENSITIVE_ENV = Object.freeze(['ZHIPU_API_KEY', 'SUPABASE_SECRET_KEY', 'DATABASE_URL', 'LOCAL_MODEL_API_KEY']);

/**
 * 从 DATABASE_URL 中剥离密码（数据库连接串例外：URL 本身含密码）。
 * @param {string} url
 * @returns {string}
 */
export function redactDatabaseUrl(url) {
  if (typeof url !== 'string' || url === '') return '(unset)';
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = '***';
    // 部分连接串把密码放在查询串里
    for (const queryKey of ['password', 'pwd']) {
      if (parsed.searchParams.has(queryKey)) parsed.searchParams.set(queryKey, '***');
    }
    return parsed.toString();
  } catch {
    return redactText(url);
  }
}

/**
 * 读取并校验环境变量，返回结构化结果。
 *
 * @param {{envPath?: string}} [options]
 * @returns {{
 *   ok: boolean,
 *   missing: string[],
 *   apiKey: string | null,
 *   apiKeyRedacted: string,
 *   apiKeyPlaceholder: boolean,
 *   envFile: ReturnType<typeof loadDotEnv>,
 *   nodeVersion: string,
 *   nodeMajor: number,
 *   databaseUrl: string | null,
 *   supabaseUrl: string | null,
 *   supabaseKeyConfigured: boolean,
 *   raw: { provider: string | undefined, localModelName: string | undefined }
 * }}
 */
export function readEnv(options = {}) {
  const envFile = loadDotEnv(options);

  const rawApiKey = process.env.ZHIPU_API_KEY;
  const apiKey = typeof rawApiKey === 'string' && rawApiKey.trim() !== '' ? rawApiKey.trim() : null;

  const missing = apiKey === null ? [...REQUIRED_ENV] : [];
  const apiKeyPlaceholder = apiKey !== null && isPlaceholder(apiKey);

  const databaseUrlRaw = process.env.DATABASE_URL?.trim() || null;

  return {
    // 只有 key 既存在又不是占位值才算 ok
    ok: missing.length === 0 && !apiKeyPlaceholder,
    missing,
    apiKey,
    apiKeyRedacted: redact(apiKey ?? ''),
    apiKeyPlaceholder,
    envFile,
    nodeVersion: process.versions.node,
    nodeMajor: Number.parseInt(process.versions.node.split('.')[0], 10),
    databaseUrl: databaseUrlRaw ? redactDatabaseUrl(databaseUrlRaw) : null,
    supabaseUrl: process.env.SUPABASE_URL?.trim() || null,
    supabaseKeyConfigured: Boolean(process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()),
    raw: {
      provider: process.env.MODEL_PROVIDER?.trim() || undefined,
      localModelName: process.env.LOCAL_MODEL_NAME?.trim() || undefined,
    },
  };
}

/**
 * 给人读的「配置指引」多行文本（不含任何密钥值）。
 * @returns {string}
 */
export function setupGuide() {
  return [
    '如何配置 ZHIPU_API_KEY：',
    `  1) 复制模板：${path.join(BACKEND_DIR, '.env.example')} → ${path.join(BACKEND_DIR, '.env')}`,
    '  2) 到智谱开放平台「API Keys」页新建密钥，填入 .env：ZHIPU_API_KEY=<你的密钥>',
    '  3) .env 已在 .gitignore 中，切勿提交；上线时改放 Supabase Edge Function secrets 或服务器环境变量',
    '  4) 配好后运行：node scripts/doctor.mjs',
    '  注意：密钥只存在于服务端，绝不进前端代码 / 仓库 / 日志。',
  ].join('\n');
}

// 模块被 import 时自动加载一次 .env（幂等，不覆盖已有系统变量）
loadDotEnv();
