'use strict';

/**
 * 周键时区边界（产品决策：每周一 00:00 北京时间清空匹配池）
 * 北京时间 = UTC+8；UTC 周日 16:00 = 北京周一 00:00。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { isoWeekKey, deriveAgeBand } = require('./constants.cjs');

test('isoWeekKey：北京时间周一 00:00 整点切换为新的一周', () => {
  // 2026-12-06 是周日；北京 12-07 00:00 = UTC 12-06 16:00
  assert.equal(isoWeekKey(new Date('2026-12-06T15:59:59Z')), '2026-11-30'); // 北京周日 23:59:59
  assert.equal(isoWeekKey(new Date('2026-12-06T16:00:00Z')), '2026-12-07'); // 北京周一 00:00
  assert.equal(isoWeekKey(new Date('2026-12-06T16:30:00Z')), '2026-12-07'); // 北京周一 00:30
});

test('isoWeekKey：同一周内任意时刻返回同一个周一', () => {
  assert.equal(isoWeekKey(new Date('2026-12-04T10:00:00Z')), '2026-11-30'); // 周五
  assert.equal(isoWeekKey(new Date('2026-11-30T00:00:00Z')), '2026-11-30'); // 周一凌晨（北京 08:00）
  assert.equal(isoWeekKey(new Date('2026-12-06T15:00:00Z')), '2026-11-30'); // 北京周日 23:00
});

test('isoWeekKey：可覆盖 UTC 偏移（默认 +480 分钟）', () => {
  const at = new Date('2026-12-06T16:30:00Z');
  assert.equal(isoWeekKey(at, { utcOffsetMinutes: 0 }), '2026-11-30');
  assert.equal(isoWeekKey(at, { utcOffsetMinutes: 480 }), '2026-12-07');
});

test('deriveAgeBand：未满 18 岁返回 null（回归）', () => {
  assert.equal(deriveAgeBand('2010-01-01', new Date('2026-12-04T00:00:00Z')), null);
  assert.equal(deriveAgeBand('1996-12-04', new Date('2026-12-04T00:00:00Z')), '30-34');
});
