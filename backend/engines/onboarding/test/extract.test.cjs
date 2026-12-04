'use strict';

/**
 * 12 字段中文规则抽取单测（契约 §5；kb/README「宁可少 100 条，不要多 1 条编的」）
 * 覆盖：称呼/性别/期望性别/生日/城市/身高/学历/职业/孩子/关系期待/简介/期待对象。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../../../core/constants.cjs');
const extract = require('../extract.cjs');

const FIXED_NOW = new Date('2026-12-04T10:00:00.000Z');
const S0 = constants.ONBOARDING_STATES.S0_OPENING;
const S1 = constants.ONBOARDING_STATES.S1_SELF;
const S2 = constants.ONBOARDING_STATES.S2_EXPECT;

function run(content, state = S1) {
  return extract.extractRules(content, { state, now: FIXED_NOW });
}

function value(content, key, state) {
  const fields = run(content, state).fields;
  return fields[key] ? fields[key].value : undefined;
}

test('称呼：我叫 X / 叫我 X 都能抽到，且不把「我是女生」当名字', () => {
  assert.equal(value('我叫阿岚', 'display_name', S0), '阿岚');
  assert.equal(value('嗨，叫我小林就行', 'display_name', S0), '小林');

  const wrong = run('我是女生', S0).fields;
  assert.equal(wrong.display_name, undefined, '「我是女生」不能当名字');
  assert.equal(wrong.gender.value, 'female');
});

test('本人性别：男/女/非二元/不愿透露', () => {
  assert.equal(value('我是女生', 'gender'), 'female');
  assert.equal(value('我是男生', 'gender'), 'male');
  assert.equal(value('我是非二元', 'gender'), 'nonbinary');
  assert.equal(value('性别不想说', 'gender'), 'undisclosed');
  assert.equal(value('我不是女生', 'gender'), undefined, '否定句不算');
});

test('期望性别：想找男生/希望对方是女性，不能写成本人性别', () => {
  const findMale = run('想找男生', S2).fields;
  assert.deepEqual(findMale.gender_preference.value, ['male']);
  assert.equal(findMale.gender, undefined, '「想找男生」不是本人性别');

  const findFemale = run('希望对方是女生', S2).fields;
  assert.deepEqual(findFemale.gender_preference.value, ['female']);
  assert.equal(findFemale.gender, undefined);

  assert.deepEqual(value('想认识男朋友', 'gender_preference', S2), ['male']);
});

test('出生日期：只有完整年月日才算 answered，年/月/年龄只记 pending', () => {
  const full = run('我1995年3月12日出生').fields.birth_date;
  assert.equal(full.status, 'answered');
  assert.equal(full.value, '1995-03-12');

  const dash = run('生日 1990-08-01').fields.birth_date;
  assert.equal(dash.value, '1990-08-01');

  const monthOnly = run('我是1995年3月出生的', S1);
  assert.equal(monthOnly.fields.birth_date.status, 'pending');
  assert.equal(monthOnly.fields.birth_date.value, undefined, '不猜日');
  assert.equal(monthOnly.notes.some(n => n.code === 'need_birth_day'), true);

  const ageOnly = run('我28岁', S1);
  assert.equal(ageOnly.fields.birth_date.status, 'pending');
  assert.equal(ageOnly.notes.some(n => n.code === 'age_only'), true);
});

test('城市：只在有上下文时落库（在/住/坐标/来自），避免把「上海人」以外的词误判', () => {
  const a = run('我在上海，做产品经理').fields;
  assert.equal(a.city.value, '上海');
  assert.equal(a.occupation.value, '产品经理');

  assert.equal(value('坐标杭州', 'city'), '杭州');
  assert.equal(value('我来自成都', 'city'), '成都');
  assert.equal(value('北京人', 'city'), '北京');

  const none = run('今天天气不错，出去走走').fields;
  assert.equal(none.city, undefined);
});

test('身高：cm / 1米68 / 1.68米 / 一米七八 都归一成厘米', () => {
  assert.equal(value('身高168', 'height_cm'), 168);
  assert.equal(value('我1米68', 'height_cm'), 168);
  assert.equal(value('身高1.75米', 'height_cm'), 175);
  assert.equal(value('我一米七八', 'height_cm'), 178);
  assert.equal(value('身高300', 'height_cm'), undefined, '超范围不落库');
});

test('学历：按学位高低匹配', () => {
  assert.equal(value('本科毕业', 'education_level'), 'bachelor');
  assert.equal(value('我是硕士', 'education_level'), 'master');
  assert.equal(value('博士在读', 'education_level'), 'doctorate');
  assert.equal(value('大专', 'education_level'), 'associate');
  assert.equal(value('学历不想说', 'education_level'), 'prefer_not_to_say');
});

test('职业：带上下文或已知后缀才抽，不硬猜', () => {
  assert.equal(value('我在做设计师', 'occupation'), '设计师');
  assert.equal(value('我是程序员', 'occupation'), '程序员');
  assert.equal(run('今天好累').fields.occupation, undefined);
});

test('孩子：不想要/丁克/暂时不要 都要能识别成 no', () => {
  assert.equal(value('孩子的话，我暂时不想要', 'wants_kids'), 'no');
  assert.equal(value('我是丁克', 'wants_kids'), 'no');
  assert.equal(value('想生两个孩子', 'wants_kids'), 'yes');
  assert.equal(value('看缘分吧', 'wants_kids'), 'maybe');
  assert.equal(value('还没想好', 'wants_kids'), 'undecided');
});

test('关系期待：长期/结婚/短期/随便聊聊', () => {
  assert.deepEqual(value('希望长期稳定的关系，奔着结婚', 'relationship_status', S2), ['long_term']);
  assert.deepEqual(value('我想结婚，领证那种', 'relationship_status', S2), ['marriage']);
  assert.deepEqual(value('想先处着试试', 'relationship_status', S2), ['short_term']);
  assert.deepEqual(value('随便聊聊就行', 'relationship_status', S2), ['casual']);
});

test('自我介绍 / 期待对象：按句子挑，不拿整段对话当简介', () => {
  const bio = run('我平时喜欢爬山和做手冲咖啡，周末基本都在户外。').fields.bio_text;
  assert.match(bio.value, /爬山/);

  const expect = run('我希望对方是一个有耐心、喜欢小动物的人。', S2).fields.expect_text;
  assert.match(expect.value, /有耐心/);

  const none = run('嗯嗯', S1).fields;
  assert.equal(none.bio_text, undefined);
  assert.equal(none.expect_text, undefined);
});

test('一句话里多字段同时命中（真实对话常见形态）', () => {
  const fields = run('我在深圳，做产品经理，身高165，本科，养了只猫，周末喜欢露营。', S1).fields;
  assert.equal(fields.city.value, '深圳');
  assert.equal(fields.occupation.value, '产品经理');
  assert.equal(fields.height_cm.value, 165);
  assert.equal(fields.education_level.value, 'bachelor');
  assert.match(fields.bio_text.value, /露营/);
});

test('没提到的字段就是 unknown（不编造），拒答/越界单独识别', () => {
  const fields = run('你好呀').fields;
  assert.equal(Object.keys(fields).length, 0);

  assert.equal(extract.detectSkip('这个不想说'), true);
  assert.equal(extract.detectSkip('我在上海'), false);

  assert.equal(extract.detectBoundary('我最近确诊了抑郁症，该吃什么药').topic, '医疗诊断');
  assert.equal(extract.detectBoundary('帮我查一下这个人的身份证').topic, '他人隐私');
  assert.equal(extract.detectBoundary('我在上海'), null);
});

test('LLM 结果只接受「有原话引用」的字段，幻觉与非法枚举一律丢弃', () => {
  const content = '我最近搬到深圳啦，做后端';
  const { fields, dropped } = extract.sanitizeLlmFields({
    city: { status: 'answered', value: '深圳', confidence: 0.99, type: 'fact', source: 'llm', quote: '深圳' },
    height_cm: { status: 'answered', value: 180, confidence: 0.9, type: 'fact', source: 'llm', quote: '我身高180' },
    gender: { status: 'answered', value: 'robot', confidence: 0.9, type: 'hard_gate', source: 'llm', quote: '深圳' },
    nonsense: { status: 'answered', value: 'x', confidence: 0.9, type: 'fact', source: 'llm', quote: 'x' }
  }, content, { now: FIXED_NOW });

  assert.equal(fields.city.value, '深圳');
  assert.equal(fields.city.confidence <= 0.85, true, 'LLM 置信度要被压到 0.85 以下');
  assert.equal(fields.height_cm, undefined, '引用不在原话里 → 丢弃');
  assert.equal(fields.gender, undefined, '非法枚举 → 丢弃');
  assert.equal(fields.nonsense, undefined, '未登记字段 → 丢弃');
  assert.deepEqual(dropped.map(d => d.key).sort(), ['gender', 'height_cm', 'nonsense']);
});

test('合并：规则优先于 LLM，pending 不被 LLM 的 pending 覆盖', () => {
  const ruleFields = {
    city: { status: 'answered', value: '上海', confidence: 0.9, type: 'fact', source: 'rule', quote: '我在上海' }
  };
  const merged = extract.mergeExtractions(ruleFields, {
    city: { status: 'answered', value: '北京', confidence: 0.85, type: 'fact', source: 'llm', quote: '北京' },
    height_cm: { status: 'answered', value: 168, confidence: 0.85, type: 'fact', source: 'llm', quote: '168' }
  });
  assert.equal(merged.city.value, '上海');
  assert.equal(merged.height_cm.value, 168);
});
