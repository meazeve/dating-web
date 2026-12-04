/**
 * store.mjs —— 后台隐藏控制台的文件存储层
 *
 * 设计：
 *  - 只依赖 Node 内置模块（node:fs / node:path / node:crypto），零第三方依赖。
 *  - 所有数据落在 backend/.admin-data/ 下的 JSON 文件；写文件用「同目录临时文件 + rename」，
 *    rename 在同一文件系统内是原子的，读者要么看到旧版本、要么看到新版本，不会读到半截。
 *  - 读时带内存缓存：按 mtimeMs + size 判断是否需要重新解析。
 *  - 所有读取都是「尽力而为」：文件不存在、被截断、内容不是合法 JSON 时退回默认值，
 *    并记录在 store.warnings 里（ops 总览会展示），绝不因为一个坏文件把服务打挂。
 *
 * 安全红线（见 static/README.md）：
 *  - 本层只存「后台自身」的数据：账号、会话、审计、工单、资料只读缓存、限速状态。
 *  - 绝不把 service_role / SECRET / ZHIPU_API_KEY / 数据库密码 / JWT signing secret 写进这里；
 *    账号文件里只允许出现 scrypt 口令哈希（salt + hash），不存明文口令。
 *  - 日志/审计里只写摘要，不写口令、不写 cookie、不写完整隐私文本。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** backend/ 根目录（本文件位于 backend/admin/） */
export const BACKEND_DIR = path.resolve(import.meta.dirname, '..');

/**
 * 数据目录：默认 backend/.admin-data。
 * 允许用 ADMIN_DATA_DIR 覆盖，方便测试和隔离多实例；相对路径按 backend/ 解析。
 */
function resolveDataDir() {
  const raw = process.env.ADMIN_DATA_DIR;
  if (raw && raw.trim() !== '') {
    return path.resolve(BACKEND_DIR, raw.trim());
  }
  return path.join(BACKEND_DIR, '.admin-data');
}

/** 防止把日志打满：最多保留这么多条警告 */
const MAX_WARNINGS = 20;

let dataDir = null;
const cache = new Map();
const warnings = [];

/** 记录一条存储层警告（不抛错，交给 ops 总览展示） */
function warn(scope, message) {
  warnings.push({ at: new Date().toISOString(), scope, message: String(message) });
  if (warnings.length > MAX_WARNINGS) warnings.shift();
}

/**
 * 初始化数据目录。幂等。
 * @returns {string} 数据目录绝对路径
 */
export function initStore() {
  dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

/** @returns {string} 数据目录绝对路径 */
export function getDataDir() {
  if (!dataDir) initStore();
  return dataDir;
}

/** 某个数据文件的绝对路径 */
export function dataFile(name) {
  return path.join(getDataDir(), name);
}

/** 取警告列表副本 */
export function getWarnings() {
  return warnings.map((item) => ({ ...item }));
}

// ─────────────────────────────────────────────────────────────────────────────
// 低级文件操作
// ─────────────────────────────────────────────────────────────────────────────

function stamp() {
  return `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 原子写：写入同目录临时文件 → rename 覆盖目标文件。
 * 写完后让缓存失效，下一次读会重新解析。
 * @param {string} name 数据目录下的文件名
 * @param {unknown} value 将被 JSON 序列化的值
 */
export function writeJson(name, value) {
  const dir = getDataDir();
  const target = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${stamp()}.tmp`);
  const text = JSON.stringify(value, null, 2);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败不影响主流程
    }
    throw error;
  }
  cache.delete(name);
  return target;
}

/**
 * 读 JSON 文件（带 mtime+size 缓存）。
 * 文件不存在时返回 null（不是错误，第一次启动的正常状态）。
 * @param {string} name
 * @returns {unknown|null}
 */
export function readJson(name) {
  const file = path.join(getDataDir(), name);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      cache.delete(name);
      return null;
    }
    warn(name, `stat 失败：${error?.code ?? error}`);
    return null;
  }

  const cached = cache.get(name);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }

  try {
    const text = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(text);
    cache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch (error) {
    // 坏文件：返回 null 但不删除，避免把用户数据写没；由运维人工处理
    warn(name, `解析失败（保留原文件不动）：${error?.message ?? error}`);
    return null;
  }
}

/**
 * 追加一行 JSONL（审计专用）。以追加模式打开，保证只增不改。
 * @param {string} name
 * @param {Record<string, unknown>} record
 */
export function appendJsonl(name, record) {
  const file = path.join(getDataDir(), name);
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return file;
}

/**
 * 读取 JSONL 全部行；坏行跳过并记警告。
 * @param {string} name
 * @returns {Record<string, unknown>[]}
 */
export function readJsonl(name) {
  const file = path.join(getDataDir(), name);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    warn(name, `读取失败：${error?.code ?? error}`);
    return [];
  }
  const rows = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      bad += 1;
    }
  }
  if (bad > 0) warn(name, `跳过 ${bad} 行无法解析的内容`);
  return rows;
}

/**
 * 异步原子写（给快照类数据用，不阻塞事件循环）。
 */
export async function writeJsonAsync(name, value) {
  const dir = getDataDir();
  const target = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${stamp()}.tmp`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  cache.delete(name);
}

/** 数据目录下的文件清单（不含隐藏的临时文件），用于总览展示 */
export function listDataFiles() {
  try {
    return fs
      .readdirSync(getDataDir(), { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => {
        const stat = fs.statSync(path.join(getDataDir(), entry.name));
        return { name: entry.name, size: stat.size, mtime: stat.mtime.toISOString() };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** 生成随机短 id（工单号、会话 id 等） */
export function newId(prefix = '') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}
