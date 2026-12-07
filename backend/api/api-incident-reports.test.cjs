'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withApi } = require('./test-support/harness.cjs');

const USER_A = '11111111-1111-4111-8111-111111111111';

function readIncidents(dir) {
  const file = path.join(dir, 'incidents.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'incidents-'));
}

test('incident-reports：匿名可提交，落盘打码 PII', async () => {
  const dir = tempDir();
  await withApi({ env: { ADMIN_DATA_DIR: dir } }, async api => {
    const res = await api.request('POST', '/api/incident-reports', {
      body: {
        screen: 'onboard-chat',
        route: '#/onboard-chat',
        errorText: 'AI 分身没回复，联系 test@example.com 或 13812345678',
        requestId: 'req-123',
        note: '一直卡住'
      }
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.id);
    const rows = readIncidents(dir);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.kind, 'incident');
    assert.equal(row.userId, null);
    assert.equal(row.screen, 'onboard-chat');
    assert.ok(row.errorText.includes('[邮箱已打码]'));
    assert.ok(row.errorText.includes('[手机号已打码]'));
    assert.ok(!row.errorText.includes('test@example.com'));
  });
});

test('incident-reports：带登录信息时附加 userId', async () => {
  const dir = tempDir();
  await withApi({ env: { ADMIN_DATA_DIR: dir } }, async api => {
    const res = await api.request('POST', '/api/incident-reports', {
      user: USER_A,
      body: { screen: 'home', errorText: '发送失败，请稍后重试' }
    });
    assert.equal(res.status, 200);
    const rows = readIncidents(dir);
    assert.equal(rows[0].userId, USER_A);
  });
});

test('incident-reports：缺错误文案返回 422', async () => {
  const dir = tempDir();
  await withApi({ env: { ADMIN_DATA_DIR: dir } }, async api => {
    const res = await api.request('POST', '/api/incident-reports', { body: { screen: 'home' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.equal(readIncidents(dir).length, 0);
  });
});

test('admin incidents store：列表按状态过滤，resolve 只追加不删历史', () => {
  const dir = tempDir();
  process.env.ADMIN_DATA_DIR = dir;
  const store = require('../admin/incidents.cjs');
  const file = path.join(dir, 'incidents.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ kind: 'incident', id: 'a', at: '2026-12-07T01:00:00Z', errorText: 'E1' }),
    JSON.stringify({ kind: 'incident', id: 'b', at: '2026-12-07T02:00:00Z', errorText: 'E2' }),
    ''
  ].join('\n'));
  assert.equal(store.listIncidents({ status: 'open' }).items.length, 2);
  const resolved = store.resolveIncident('a', 'ops@example.com');
  assert.equal(resolved.ok, true);
  const open = store.listIncidents({ status: 'open' });
  assert.deepEqual(open.items.map(item => item.id), ['b']);
  const done = store.listIncidents({ status: 'resolved' });
  assert.equal(done.items[0].id, 'a');
  assert.equal(done.items[0].resolvedBy, 'ops@example.com');
  assert.equal(readIncidents(dir).length, 3);
  delete process.env.ADMIN_DATA_DIR;
});
