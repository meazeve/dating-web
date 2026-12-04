'use strict';

/**
 * 极简 .env 加载（零依赖）
 * ------------------------------------------------------------------
 * 约定（见 backend/llm/.env.example）：仓库根 `.env` 存放本地密钥；
 * 该文件已在 .gitignore 中，禁止提交。
 *
 * 规则：
 *   - 只解析 KEY=VALUE 行；`#` 开头为注释；忽略空行与非法 key；
 *   - 支持单/双引号包裹的值；
 *   - 文件不存在返回空对象，不抛错（启动不应因缺 .env 失败）；
 *   - **不覆盖** process.env：调用方按 `{...fileEnv, ...process.env}` 合并。
 */

const fs = require('node:fs');

function parseEnvText(text) {
  const out = Object.create(null);
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    out[key] = value;
  }
  return out;
}

/**
 * @param {string} filePath
 * @param {object} [logger]
 * @returns {object} 解析出的键值（文件不存在 / 不可读时为空对象）
 */
function loadEnvFile(filePath, logger) {
  try {
    return parseEnvText(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return Object.create(null);
    if (logger && typeof logger.warn === 'function') {
      logger.warn('.env 读取失败（忽略）', { code: error && error.code });
    }
    return Object.create(null);
  }
}

module.exports = { parseEnvText, loadEnvFile };
