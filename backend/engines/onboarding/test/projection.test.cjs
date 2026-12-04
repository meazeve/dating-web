'use strict';

/**
 * 资料投影单测（契约 §5.1）
 * 匹配卡只给 age_band/city/tags；after_mutual 也不给 birth_date/gender/gender_preference。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const projection = require('../projection.cjs');

const NOW = new Date('2026-12-04T10:00:00.000Z');
const STATUS = constants.FIELD_STATUSES;

function field(value) {
  return { status: STATUS.ANSWERED, value, confidence: 0.9 };
}

function sampleProfile() {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    fields: {
      display_name: field('阿岚'),
      gender: field('female'),
      birth_date: field('1996-05-12'),
      city: field('上海'),
      height_cm: field(168),
      education_level: field('bachelor'),
      occupation: field('产品经理'),
      relationship_status: field(['long_term']),
      wants_kids: field('no'),
      bio_text: field('喜欢爬山和手冲咖啡'),
      expect_text: field('有耐心、喜欢小动物'),
      gender_preference: field(['male'])
    },
    tags: ['运动', '咖啡', 123],
    photos: [{ id: 'p1', url: 'https://cdn/x.jpg', isPrimary: true }]
  };
}

test('匹配卡：只暴露 displayName/ageBand/city/tags/photos，绝不出现敏感字段', () => {
  const card = projection.projectMatchCard(sampleProfile(), { now: NOW });

  assert.deepEqual(Object.keys(card).sort(), ['ageBand', 'city', 'displayName', 'photos', 'revealed', 'tags', 'userId'].sort());
  assert.equal(card.displayName, '阿岚');
  assert.equal(card.city, '上海');
  assert.equal(card.ageBand, '30-34');
  assert.equal(card.revealed, false);
  assert.deepEqual(card.tags, ['运动', '咖啡'], '非字符串标签被过滤');
  assert.deepEqual(card.photos, [{ id: 'p1', url: 'https://cdn/x.jpg', isPrimary: true }]);

  const json = JSON.stringify(card);
  assert.equal(json.includes('1996-05-12'), false);
  assert.equal(json.includes('female'), false);
  assert.equal(/birth|gender/i.test(json), false);
});

test('年龄边界：未满 18 不给 age_band，60 岁以上归入 60+', () => {
  const young = { fields: { birth_date: field('2010-01-01') } };
  assert.equal(projection.projectMatchCard(young, { now: NOW }).ageBand, null);

  const senior = { fields: { birth_date: field('1960-01-01') } };
  assert.equal(projection.projectMatchCard(senior, { now: NOW }).ageBand, '60+');

  const none = { fields: {} };
  assert.equal(projection.projectMatchCard(none, { now: NOW }).ageBand, null);
});

test('after_mutual：放行中等敏感 8 项，但仍无 birth_date/gender/gender_preference', () => {
  const out = projection.projectAfterMutual(sampleProfile(), { now: NOW });

  assert.equal(out.revealed, true);
  assert.equal(out.heightCm, 168);
  assert.equal(out.educationLevel, 'bachelor');
  assert.equal(out.occupation, '产品经理');
  assert.deepEqual(out.relationshipStatus, ['long_term']);
  assert.equal(out.wantsKids, 'no');
  assert.equal(out.bioText, '喜欢爬山和手冲咖啡');
  assert.equal(out.expectText, '有耐心、喜欢小动物');
  assert.equal('birthDate' in out, false);
  assert.equal('gender' in out, false);
  assert.equal('genderPreference' in out, false);
});

test('本人视图：12 字段原值 + 派生 age_band 是唯一原值出口', () => {
  const own = projection.projectOwnProfile(sampleProfile(), { now: NOW });

  assert.equal(own.fields.birth_date.value, '1996-05-12');
  assert.equal(own.fields.gender.value, 'female');
  assert.deepEqual(own.fields.gender_preference.value, ['male']);
  assert.equal(own.derived.ageBand, '30-34');
  assert.deepEqual(Object.keys(own.fields).sort(), constants.FIELD_KEYS.slice().sort());
});

test('自检：投影里出现禁止字段名要直接抛错', () => {
  assert.throws(() => projection.assertNoSensitive({ card: { gender: 'male' } }), /禁止字段/);
  assert.throws(() => projection.assertNoSensitive([{ birth_date: '1996-05-12' }]), /禁止字段/);
  assert.doesNotThrow(() => projection.assertNoSensitive({ card: { city: '上海', ageBand: '30-34' } }));
});

test('日志脱敏：敏感键名与已知敏感值都替换', () => {
  const out = projection.redact({
    gender: 'female',
    userId: 'u1',
    note: '用户说自己是上海女生，生日1996-05-12'
  }, ['1996-05-12']);

  assert.equal(out.gender, '[redacted]');
  assert.equal(out.userId === 'u1', true);
  assert.equal(out.note.includes('1996-05-12'), false);
});
