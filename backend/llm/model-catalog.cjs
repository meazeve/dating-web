'use strict';

const { MODELS } = require('./models.cjs');

function normalizeModels(rows, provider, secret) {
  const result = new Map();
  for (const row of rows) {
    const id = row && typeof row.id === 'string' ? row.id.trim() : '';
    if (!id || id.length > 120 || Array.from(id).some(c => c.charCodeAt(0) < 32) || (secret && id.includes(secret))) continue;
    if (row.active === false || row.status === 'offline' || row.status === 'disabled' || row.status === 'retired') continue;
    const identity = [id, row.owned_by, row.provider].filter(v => typeof v === 'string').join(' ').toLowerCase();
    if (identity.includes('claude') || identity.includes('anthropic')) continue;
    const known = MODELS[id];
    const advertised = row.type || row.kind || row.model_type;
    const kind = ['chat', 'embedding'].includes(advertised) ? advertised
      : known && known.provider === provider ? known.kind : 'unknown';
    result.set(id, { id, kind });
  }
  return Array.from(result.values());
}

async function discoverModels({ baseUrl, apiKey, provider, headers: providerHeaders = {}, fetchImpl = fetch, maxModels = 1000 }) {
  const start = new URL(baseUrl.replace(/\/+$/, '') + '/models');
  const headers = { ...providerHeaders, Accept: 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  let next = start;
  const seen = new Set();
  let catalog = [];
  for (let page = 0; page < 20; page += 1) {
    if (seen.has(next.href)) return { ok: false, kind: 'invalid_response', message: '上游模型列表分页重复，未保存不完整结果' };
    seen.add(next.href);
    let response;
    try { response = await fetchImpl(next.href, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) }); }
    catch { return { ok: false, kind: 'network', message: '模型列表请求失败或超时，原列表保留' }; }
    if (!response.ok) return { ok: false, kind: response.status === 429 ? 'rate_limited' : response.status >= 500 ? 'server_error' : 'client_error', status: response.status, message: '上游模型列表返回 HTTP ' + response.status + '，请检查密钥、地域和兼容接口支持情况' };
    const json = await response.json().catch(() => null);
    const rows = Array.isArray(json && json.data) ? json.data : Array.isArray(json && json.models) ? json.models : null;
    if (!rows) return { ok: false, kind: 'invalid_response', message: '上游未返回可识别的模型列表，原列表保留' };
    const normalized = normalizeModels(rows, provider, apiKey);
    catalog = Array.from(new Map([...catalog, ...normalized].map(m => [m.id, m])).values());
    if (catalog.length > maxModels) return { ok: false, kind: 'catalog_limit', message: '模型数量超过安全上限，未保存不完整列表' };
    if (!json.has_more) return { ok: true, catalog, models: catalog.map(m => m.id), count: catalog.length, blacklist: ['claude', 'anthropic'], candidates_only: true, note: '仅返回候选列表，未修改已有模型、用途路由、故障转移或单价；模型可调用性以上游实际权限为准' };
    const cursor = json.last_id || (rows[rows.length - 1] && rows[rows.length - 1].id);
    if (!cursor || !rows.length) return { ok: false, kind: 'invalid_response', message: '上游分页缺少游标，原列表保留' };
    next = new URL(start);
    next.searchParams.set('after', cursor);
  }
  return { ok: false, kind: 'catalog_limit', message: '上游分页超过安全上限，原列表保留' };
}

module.exports = { normalizeModels, discoverModels };
