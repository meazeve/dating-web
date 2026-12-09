'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createProviderSettings(env = process.env) {
  const file = env.LLM_PROVIDER_SETTINGS_FILE || path.resolve(__dirname, '../../.runtime/llm-providers.json');
  const keyFile = file + '.key';
  const validName = name => /^[a-z][a-z0-9_]{0,59}$/.test(name);
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw new Error('provider settings unavailable'); }
  }
  function key() {
    try { return fs.readFileSync(keyFile); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error('provider credential key unavailable');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const bytes = crypto.randomBytes(32);
      try { fs.writeFileSync(keyFile, bytes, { flag: 'wx', mode: 0o600 }); }
      catch (writeError) { if (writeError.code === 'EEXIST') return fs.readFileSync(keyFile); throw writeError; }
      return bytes;
    }
  }
  function decrypt(value) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', fs.readFileSync(keyFile), Buffer.from(value.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8');
    } catch { throw new Error('provider credential unavailable'); }
  }
  function save(name, input) {
    if (!validName(name)) throw new Error('invalid provider name');
    const provider = require('./config.cjs').PROVIDERS[name];
    if (provider && provider.settingsManaged !== true) throw new Error('existing provider is protected');
    const all = read();
    const next = { ...(all[name] || {}) };
    if (input.managed) next.managed = true;
    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== 'string' || input.apiKey.length > 8192 || /[\r\n]/.test(input.apiKey)) throw new Error('invalid provider credential');
      if (input.apiKey) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
        const data = Buffer.concat([cipher.update(input.apiKey, 'utf8'), cipher.final()]);
        next.secret = { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
      }
    }
    if (input.models !== undefined) {
      if (!Array.isArray(input.models) || input.models.length > 300) throw new Error('invalid model list');
      const ids = new Set();
      next.models = input.models.map(model => {
        if (!model || typeof model.id !== 'string' || !model.id.trim() || model.id.length > 120 || /[\x00-\x1f]/.test(model.id) || ids.has(model.id.trim())) throw new Error('invalid model id');
        ids.add(model.id.trim());
        const result = { id: model.id.trim(), kind: model.kind || 'chat' };
        if (!['chat', 'embedding', 'unknown'].includes(result.kind)) throw new Error('invalid model kind');
        for (const name of ['input_cny_per_million', 'output_cny_per_million']) {
          const v = model[name];
          result[name] = v === undefined || v === null || v === '' ? null : Number(v);
          if (result[name] !== null && (!Number.isFinite(result[name]) || result[name] < 0 || result[name] > 1000000)) throw new Error('invalid model price');
        }
        return result;
      });
    }
    all[name] = next;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(all), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  function publicView(name) {
    const row = read()[name] || {};
    return { credential_configured: Boolean(row.secret), managed: Boolean(row.managed), models: row.models || [] };
  }
  function mergeEnv(source) {
    const result = { ...source };
    const { PROVIDERS } = require('./config.cjs');
    for (const [name, row] of Object.entries(read())) {
      const key = 'LLM_API_KEY_' + name.toUpperCase();
      // 环境变量里已有的密钥优先：本地文件永远不能替换原有供应商的凭据。
      if (validName(name) && (!PROVIDERS[name] || PROVIDERS[name].settingsManaged === true) && row.secret && result[key] === undefined) result[key] = decrypt(row.secret);
    }
    return result;
  }
  function enrich(rows) {
    const settings = read();
    return (rows || []).map(row => ({ ...row, models: (settings[row.name] || {}).models || row.models || [] }));
  }
  return { save, publicView, mergeEnv, enrich };
}

module.exports = { createProviderSettings };
