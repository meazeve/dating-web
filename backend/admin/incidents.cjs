'use strict';

/**
 * incidents.cjs —— 用户「反馈给运维」队列（后台只读 + 标记处理）
 *
 * 数据：backend/.admin-data/incidents.jsonl，由产品 API 的 POST /api/incident-reports 追加。
 *  - 报错一行：{ kind:'incident', id, at, userId, screen, route, errorText, requestId, note, ua }
 *  - 处理一行：{ kind:'resolve', id, at, operator }；只追加，不改历史。
 *  - 报错文案在写入端已做 PII 打码，这里只做展示与截断。
 */

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'incidents.jsonl';
const BACKEND_DIR = path.resolve(__dirname, '..');
const MAX_LIST = 200;

function dataDir() {
  const raw = process.env.ADMIN_DATA_DIR;
  if (raw && String(raw).trim() !== '') return path.resolve(BACKEND_DIR, String(raw).trim());
  return path.join(BACKEND_DIR, '.admin-data');
}

function filePath() {
  return path.join(dataDir(), FILE);
}

function readRows() {
  let text;
  try {
    text = fs.readFileSync(filePath(), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (_) {
      /* 坏行跳过，不影响整队 */
    }
  }
  return rows;
}

function text(value, maxLen) {
  const s = String(value ?? '');
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function listIncidents({ status = 'open', limit = 50 } = {}) {
  const rows = readRows();
  const byId = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.kind === 'incident' && typeof row.id === 'string') {
      byId.set(row.id, {
        id: row.id,
        at: row.at || null,
        userId: typeof row.userId === 'string' ? row.userId : null,
        screen: text(row.screen, 60) || null,
        route: text(row.route, 200) || null,
        errorText: text(row.errorText, 2000),
        requestId: text(row.requestId, 80) || null,
        note: text(row.note, 1000) || null,
        ua: text(row.ua, 300) || null,
        status: 'open',
        resolvedAt: null,
        resolvedBy: null
      });
    } else if (row.kind === 'resolve' && typeof row.id === 'string' && byId.has(row.id)) {
      const item = byId.get(row.id);
      item.status = 'resolved';
      item.resolvedAt = row.at || null;
      item.resolvedBy = typeof row.operator === 'string' ? row.operator : null;
    }
  }
  const all = Array.from(byId.values()).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const filtered = status === 'open' || status === 'resolved'
    ? all.filter(item => item.status === status)
    : all;
  const cap = Math.min(Math.max(Number(limit) || 50, 1), MAX_LIST);
  return {
    total: filtered.length,
    openCount: all.filter(item => item.status === 'open').length,
    items: filtered.slice(0, cap)
  };
}

function resolveIncident(id, operator) {
  if (typeof id !== 'string' || id === '') return { ok: false, error: 'not_found' };
  const current = listIncidents({ status: 'all', limit: MAX_LIST });
  const hit = current.items.find(item => item.id === id);
  if (!hit) return { ok: false, error: 'not_found' };
  if (hit.status === 'resolved') return { ok: true, incident: hit };
  const at = new Date().toISOString();
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(filePath(), JSON.stringify({
    kind: 'resolve',
    id,
    at,
    operator: typeof operator === 'string' ? operator : null
  }) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { ok: true, incident: { ...hit, status: 'resolved', resolvedAt: at, resolvedBy: operator || null } };
}

module.exports = { INCIDENTS_FILE: FILE, listIncidents, resolveIncident };
