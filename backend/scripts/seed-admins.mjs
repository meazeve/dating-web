/**
 * seed-admins.mjs —— 生成后台账号与入口链接（首次部署用）
 *
 * 用法（在仓库根目录或 backend/ 下执行均可）：
 *   node backend/scripts/seed-admins.mjs --role ops --name alice
 *   node backend/scripts/seed-admins.mjs --role support --name bob --demo
 *   node backend/scripts/seed-admins.mjs --role ops --name alice --rotate
 *   node backend/scripts/seed-admins.mjs --new-access-token
 *
 * 行为：
 *  1. 生成 24 位强随机口令，**只在终端打印一次**，绝不写入任何日志、审计或仓库文件；
 *  2. 把 scrypt(salt+hash) 写进 backend/.admin-data/accounts.json（不存明文）；
 *  3. 生成随机 access link token，写进 backend/.admin-data/access.json，并打印完整入口 URL。
 *
 * 约束：
 *  - 账号已存在则拒绝覆盖（退出码 2），除非显式加 --rotate。
 *  - --demo 只影响提示文案（说明这是演示账号，上线前请删除数据目录），不改变任何行为。
 *  - 零第三方依赖，只用 node: 内置模块。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BACKEND_DIR = path.resolve(import.meta.dirname, '..');
const DATA_DIR = path.resolve(BACKEND_DIR, process.env.ADMIN_DATA_DIR?.trim() || '.admin-data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const ACCESS_FILE = path.join(DATA_DIR, 'access.json');

// ── 参数解析 ─────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { role: null, name: null, rotate: false, demo: false, newAccessToken: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [key, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s) : [arg, undefined];
    const nextValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return undefined;
      i += 1;
      return value;
    };
    switch (key) {
      case '--role': opts.role = nextValue(); break;
      case '--name': opts.name = nextValue(); break;
      case '--rotate': opts.rotate = true; break;
      case '--demo': opts.demo = true; break;
      case '--new-access-token': opts.newAccessToken = true; break;
      case '-h':
      case '--help': opts.help = true; break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

const HELP = `
用法：
  node backend/scripts/seed-admins.mjs --role <ops|support> --name <用户名> [--rotate] [--demo]
  node backend/scripts/seed-admins.mjs --new-access-token

参数：
  --role     必填，ops 或 support
  --name     必填，后台用户名（3-32 位，字母数字 _ -）
  --rotate   账号已存在时重置口令（会生成新口令并打印）
  --demo     标记为演示账号（只影响提示文案）
  --new-access-token  只重新生成入口链接 token，不动账号
`;

// ── 随机口令 ────────────────────────────────────────────────────────────────

function generateStrongPassword(length = 24) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  while (out.length < length) {
    for (const byte of crypto.randomBytes(64)) {
      // 拒绝采样，避免取模偏差
      if (byte < 256 - (256 % alphabet.length)) {
        out += alphabet[byte % alphabet.length];
        if (out.length === length) break;
      }
    }
  }
  return out;
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, hash) => {
      if (error) return reject(error);
      resolve({
        alg: 'scrypt', N: 16384, r: 8, p: 1, keylen: 64,
        salt: salt.toString('hex'),
        hash: hash.toString('hex'),
      });
    });
  });
}
