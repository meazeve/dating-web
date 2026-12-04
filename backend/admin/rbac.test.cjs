'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ROLES, PERMISSIONS, normalizeRoles, highestRole, canAccessApp, hasPermission } = require('./rbac.cjs');
const { checkTransition, allowedNext, STATES, PRIORITIES } = require('./tickets.cjs');
const { maskEmail, maskPhone, truncate, maskAuthUser, maskProfile } = require('./masking.cjs');

test('角色值与数据库 check 约束一致：ops / support / super_admin', () => {
  assert.deepEqual(ROLES, ['support', 'ops', 'super_admin']);
  assert.deepEqual(normalizeRoles(['OPS', 'root', null, 'support']), ['ops', 'support']);
  assert.deepEqual(normalizeRoles('super_admin'), ['super_admin']);
  // superadmin 是最初契约里的写法，不是数据库里的值，必须被丢弃。
  assert.deepEqual(normalizeRoles(['superadmin']), []);
  assert.equal(highestRole(['support', 'ops']), 'ops');
  assert.equal(highestRole(['support', 'super_admin']), 'super_admin');
  assert.equal(highestRole(['nope']), null);
});

test('权限矩阵与数据库 RPC 的角色数组一致（不伪造 ops 的工单/审计权限）', () => {
  // 工单：support + super_admin，ops 无权。
  assert.equal(hasPermission('ticket.read', ['support']), true);
  assert.equal(hasPermission('ticket.write', ['support']), true);
  assert.equal(hasPermission('ticket.read', ['ops']), false);
  assert.equal(hasPermission('ticket.write', ['ops']), false);
  assert.equal(hasPermission('ticket.read', ['super_admin']), true);

  // 运维侧：ops + super_admin，support 无权。
  for (const permission of ['model.read', 'model.write', 'usage.read', 'usage.export', 'role.read', 'ban.read', 'ban.write', 'user.read']) {
    assert.equal(hasPermission(permission, ['support']), false, `support 不应拥有 ${permission}`);
    assert.equal(hasPermission(permission, ['ops']), true, `ops 应拥有 ${permission}`);
    assert.equal(hasPermission(permission, ['super_admin']), true);
  }

  // 仅超管。
  assert.equal(hasPermission('role.write', ['ops']), false);
  assert.equal(hasPermission('role.write', ['super_admin']), true);
  // 全量审计仅超管；"只看自己"给 ops + 超管。
  assert.equal(hasPermission('audit.read_all', ['ops']), false);
  assert.equal(hasPermission('audit.read_all', ['support']), false);
  assert.equal(hasPermission('audit.read_all', ['super_admin']), true);
  assert.equal(hasPermission('audit.read_self', ['support']), false);
  assert.equal(hasPermission('audit.read_self', ['ops']), true);
  assert.equal(hasPermission('audit.read_self', ['super_admin']), true);

  assert.equal(hasPermission('nonexistent', ['super_admin']), false);
  for (const [permission, roles] of Object.entries(PERMISSIONS)) {
    assert.ok(roles.length > 0, permission);
  }
});

test('后台准入：客服进不了运维后台，运维进不了客服后台', () => {
  assert.equal(canAccessApp('ops', ['support']), false);
  assert.equal(canAccessApp('ops', ['ops']), true);
  assert.equal(canAccessApp('ops', ['super_admin']), true);
  assert.equal(canAccessApp('support', ['support']), true);
  assert.equal(canAccessApp('support', ['super_admin']), true);
  assert.equal(canAccessApp('support', ['ops']), false);
  assert.equal(canAccessApp('unknown', ['super_admin']), false);
});

test('工单状态机：合法转换放行（与 p3_ticket_guard 一致）', () => {
  assert.equal(checkTransition('open', 'in_progress').ok, true);
  assert.equal(checkTransition('open', 'resolved').ok, true);
  assert.equal(checkTransition('open', 'closed').ok, true);
  assert.equal(checkTransition('in_progress', 'waiting_user').ok, true);
  assert.equal(checkTransition('in_progress', 'resolved').ok, true);
  assert.equal(checkTransition('waiting_user', 'in_progress').ok, true);
  assert.equal(checkTransition('resolved', 'in_progress').ok, true);
  assert.equal(checkTransition('resolved', 'closed').ok, true);
});

test('工单状态机：非法转换一律拒绝', () => {
  for (const [from, to] of [
    ['open', 'waiting_user'],
    ['open', 'open'],
    ['in_progress', 'open'],
    ['in_progress', 'in_progress'],
    ['waiting_user', 'open'],
    ['waiting_user', 'waiting_user'],
    ['resolved', 'open'],
    ['resolved', 'waiting_user'],
    ['resolved', 'resolved'],
    ['closed', 'open'],
    ['closed', 'in_progress'],
    ['closed', 'resolved'],
    ['closed', 'closed'],
  ]) {
    const result = checkTransition(from, to);
    assert.equal(result.ok, false, `${from} -> ${to} 应被拒绝`);
    assert.equal(result.code, 'illegal_transition');
  }
  assert.equal(checkTransition('open', 'archived').code, 'unknown_state');
  assert.equal(checkTransition('bogus', 'closed').code, 'unknown_state');
  assert.deepEqual(allowedNext('closed'), []);
  assert.deepEqual(STATES, ['open', 'in_progress', 'waiting_user', 'resolved', 'closed']);
  assert.deepEqual(PRIORITIES, ['low', 'normal', 'high', 'urgent']);
});

test('脱敏：邮箱与手机号被掩码，metadata 不外泄', () => {
  assert.equal(maskEmail('real.user@example.com'), 'r***@e***.com');
  assert.equal(maskEmail('a@b.cn'), 'a***@b***.cn');
  assert.equal(maskEmail('not-an-email'), '***');
  assert.equal(maskEmail(null), null);
  assert.equal(maskPhone('+8613800138000'), '861****8000');
  assert.equal(maskPhone('123'), '***');

  const masked = maskAuthUser({
    id: 'u1',
    email: 'real.user@example.com',
    phone: '+8613800138000',
    user_metadata: { secret_note: 'must-not-leak' },
    app_metadata: { provider: 'email' },
  });
  assert.equal(masked.email, 'r***@e***.com');
  assert.equal('user_metadata' in masked, false);
  assert.equal('app_metadata' in masked, false);
  assert.equal(JSON.stringify(masked).includes('must-not-leak'), false);

  const profile = maskProfile({ intro: 'x'.repeat(500), expect: 'y', updated_at: 'now' });
  assert.equal(profile.intro.length, 201);
  assert.ok(profile.intro.endsWith('…'));
  assert.equal(truncate('  hi  ', 10), 'hi');
});
