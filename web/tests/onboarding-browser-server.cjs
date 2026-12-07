'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const requests = [];
const cases = new Map();
const port = Number(process.env.PORT || 4179);
const required = { display_name: '小林', gender: 'female', birth_date: '1996-05-06', city: '上海', occupation: '设计师' };
const fields = () => Object.fromEntries(Object.entries(required).map(([key, value]) => [key, { status: 'answered', value, confidence: 1 }]));
const envelope = data => JSON.stringify({ ok: true, data, error: null, requestId: 'fixture-only' });

const prelude = `
window.KB = { guestMode: false, session: null, displayName: () => '本地测试', uniqueId: () => crypto.randomUUID(), listFiles: async () => [], listQA: async () => [] };
`;
const configure = `
const fixtureCase = new URLSearchParams(location.search).get('case') || 'normal';
const fixtureTimeout = Number(new URLSearchParams(location.search).get('timeout')) || 350;
const fixtureClient = window.ApiClient.createApiClient({ base: location.origin, token: null, fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, 'x-fixture-case': fixtureCase } }) });
const fixturePost = fixtureClient.post;
fixtureClient.post = (url, body, options) => fixturePost(url, body, { ...options, timeoutMs: fixtureTimeout });
window.API = window.ApiClient.createDatingApi(fixtureClient);
`;
const boot = `
window.removeEventListener('DOMContentLoaded', window.boot);
window.state.profile = { display_name: '本地测试', gender: 'female' };
window.state.files = [];
window.state.qa = [];
const matchingCase = fixtureCase.startsWith('matching-');
window.openScreen(matchingCase ? (['matching-race', 'matching-cooldown'].includes(fixtureCase) ? 'home' : 'matching') : 'onboard-chat', false);
`;

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : envelope(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'");
  if (url.pathname === '/__fixture/stats') return send(res, 200, JSON.stringify(requests));
  if (url.pathname === '/__fixture/prelude.js') return send(res, 200, prelude, 'text/javascript; charset=utf-8');
  if (url.pathname === '/__fixture/configure.js') return send(res, 200, configure, 'text/javascript; charset=utf-8');
  if (url.pathname === '/__fixture/boot.js') return send(res, 200, boot, 'text/javascript; charset=utf-8');
  if (url.pathname.startsWith('/__fixture/baseline/')) {
    const name = path.basename(url.pathname);
    if (!['real-flow.js', 'api-client.js'].includes(name)) return send(res, 404, 'Not found');
    const text = execFileSync('git', ['show', 'HEAD:web/' + name], { cwd: root, encoding: 'utf8' });
    return send(res, 200, text, 'text/javascript; charset=utf-8');
  }
  if (url.pathname.startsWith('/api/')) {
    const scenario = req.headers['x-fixture-case'] || 'normal';
    if (!cases.has(scenario)) {
      const initial = fields();
      if (scenario === 'missing-name') initial.display_name = { status: 'unknown' };
      if (scenario === 'normal') Object.keys(initial).forEach(key => { if (key !== 'display_name') delete initial[key]; });
      cases.set(scenario, { fields: initial, version: 1, messages: [{ id: 'intro', role: 'agent', content: '你好，可以像聊天一样告诉我你的基本情况。' }], sends: 0, confirms: 0 });
    }
    const current = cases.get(scenario);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch (_) { return send(res, 400, 'Invalid JSON'); }
    requests.push({ scenario, method: req.method, path: url.pathname, idempotencyKey: req.headers['idempotency-key'] || null, body });
    const session = () => ({ id: 'session-fixture', state: scenario === 'normal' && current.sends === 0 ? 'S1_self' : 'S4_confirm', canConfirm: true, draftVersion: current.version });
    if (url.pathname === '/api/onboarding/sessions' && req.method === 'POST') return send(res, 200, { session: session(), messages: current.messages });
    if (url.pathname === '/api/onboarding/sessions/session-fixture' && req.method === 'GET') return send(res, 200, { session: session(), fields: current.fields, messages: current.messages, draftVersion: current.version, progress: { answered: Object.keys(current.fields).length, minAnswered: 9, total: 12 } });
    if (url.pathname === '/api/consents') return send(res, 200, { saved: true });
    if (url.pathname.endsWith('/messages')) {
      current.sends += 1;
      if (scenario === 'send-failure' && current.sends === 1) return send(res, 503, JSON.stringify({ ok: false, error: { code: 'UPSTREAM_LLM', message: '模型暂时不可用' } }));
      if (scenario === 'send-timeout' && current.sends === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        res.write('{"ok":true,');
        return;
      }
      current.fields = fields();
      current.version += 1;
      const reply = { id: 'agent-' + body.clientMessageId, role: 'agent', content: '记住了，你的称呼是小林。基础信息已整理好，也可以继续补充。' };
      current.messages.push({ id: 'user-' + body.clientMessageId, clientMessageId: body.clientMessageId, role: 'user', content: body.content }, reply);
      return send(res, 200, { session: session(), message: reply, extracted: current.fields, draftVersion: current.version });
    }
    if (url.pathname.endsWith('/confirm')) {
      current.confirms += 1;
      if (scenario === 'confirm-failure' && current.confirms === 1) return send(res, 503, JSON.stringify({ ok: false, error: { code: 'UPSTREAM_DB', message: '保存暂时失败' } }));
      if (scenario === 'confirm-timeout' && current.confirms === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        res.write('{"ok":true,');
        return;
      }
      if (scenario === 'blocked') return send(res, 200, { admitted: false, admissionReason: 'insufficient_fields', missingFields: ['display_name', 'expect_text'], state: 'S4_confirm', draftVersion: ++current.version });
      if (scenario === 'validation') return send(res, 422, JSON.stringify({ ok: false, error: { code: 'VALIDATION_ERROR', message: '请确认称呼 <img src=x onerror=alert(1)>' } }));
      return send(res, 200, { admitted: true, state: 'S5_pool_eligible', admissionReason: 'pass' });
    }
    if (url.pathname === '/api/matches/current') {
      current.polls = (current.polls || 0) + 1;
      if (scenario === 'matching-legacy') return send(res, 200, { match: null });
      let status = ({ 'matching-completed': 'completed_without_recommendation', 'matching-failed': 'failed', 'matching-no-candidate': 'no_candidate', 'matching-running': 'running' })[scenario] || 'completed_without_recommendation';
      let startedAt = '2026-12-07T15:00:01.000Z';
      if (scenario === 'matching-race' || scenario === 'matching-cooldown') {
        status = current.polls === 1 ? 'completed_without_recommendation' : (current.polls === 2 ? 'running' : 'no_candidate');
        if (current.polls === 1) startedAt = '2026-12-07T14:00:00.000Z';
      }
      const messages = { running: '分身正在沟通，请稍候', completed_without_recommendation: '本轮沟通已结束，暂未形成见面建议', no_candidate: '暂无合适候选，请稍后再试', failed: '本轮匹配未能完成，请稍后重试' };
      return send(res, 200, { match: null, matching: { status, message: messages[status], startedAt } });
    }
    if (url.pathname === '/api/matches/opt-in' && req.method === 'POST' && ['matching-race', 'matching-cooldown'].includes(scenario)) {
      current.polls = 0;
      const cooldown = scenario === 'matching-cooldown';
      return send(res, 200, { matchRun: { triggered: !cooldown, reason: cooldown ? 'cooldown' : null, acceptedAt: '2026-12-07T15:00:00.000Z', ...(cooldown ? { retryAfterMs: 0 } : {}) } });
    }
    if (url.pathname === '/api/home') return send(res, 200, { me: { displayName: '本地小林' }, onboarding: { completed: true, eligible: true }, eligibility: { canMatch: true }, match: null });
    if (url.pathname === '/api/matches/opt-in' && req.method === 'GET') return send(res, 200, { optedIn: false, autoWeekly: false });
    return send(res, 403, JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: '测试栈禁止报名、匹配及其他操作' } }));
  }
  let name;
  try { name = decodeURIComponent(url.pathname); } catch (_) { return send(res, 400, 'Invalid path'); }
  if (name === '/') name = '/index.html';
  const filename = path.resolve(root, '.' + name);
  if (!filename.startsWith(root + path.sep) || !/\.(?:html|css|js|svg|png|jpe?g|webp|woff2?)$/.test(filename) || /config|cloud\.js/.test(name)) return send(res, 404, 'Not found');
  try {
    let data = fs.readFileSync(filename);
    if (name === '/index.html') {
      data = data.toString('utf8')
        .replace(/<script src="config(?:\.local)?\.js"><\/script>/g, '')
        .replace(/<script src="cloud\.js[^"]*"><\/script>/, '<script src="/__fixture/prelude.js"></script>')
        .replace(/(<script src="api-client\.js[^"]*"><\/script>)/, '$1<script src="/__fixture/configure.js"></script>')
        .replace('</body>', '<script src="/__fixture/boot.js"></script></body>');
      if (url.searchParams.get('source') === 'baseline') data = data.replace(/src="(real-flow|api-client)\.js[^"]*"/g, 'src="/__fixture/baseline/$1.js"');
    }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' }[path.extname(filename)] || 'application/octet-stream';
    send(res, 200, data, type + '; charset=utf-8');
  } catch (_) { send(res, 404, 'Not found'); }
});

server.listen(port, '127.0.0.1', () => console.log('Isolated frontend fixture listening on http://127.0.0.1:' + port));
