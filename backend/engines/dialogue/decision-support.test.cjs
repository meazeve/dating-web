'use strict';

/**
 * 决策辅助（decisionSupport）单测。
 * 纯函数：无网络、无时钟、无随机数；所有证据必须是 transcript 子串。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { DISCLAIMER, buildHeuristicDecisionSupport, validateDecisionSupport } = require('./decision-support.cjs');

const AT = new Date('2026-12-07T10:00:00Z');

function msg(round, speaker, content) {
  return { round, speaker, content };
}

function criteriaOf(entries) {
  return entries.map(item => ({
    id: item.id,
    group: item.group || '底线',
    type: item.type || 'resolvable',
    weight: item.weight === undefined ? 0.5 : item.weight,
    result: item.result,
    note: item.note || null,
    question: item.question || `问题${item.id}`
  }));
}

function baseCriteria() {
  return criteriaOf([
    { id: 'C01', type: 'gate', result: 'pass' },
    { id: 'C02', result: 'unknown' },
    { id: 'C03', result: 'pass', weight: 0.8 }
  ]);
}

test('形状与证据：只认 a_agent/b_agent，quote 是原话子串，moderator 跳过', () => {
  const messages = [
    msg(1, 'moderator', '我最近在创业，加班很多。'),
    msg(1, 'a_agent', '我最近在创业，加班很多，周末也常出差。'),
    msg(2, 'b_agent', '我比较看重孩子和家庭分工，父母也会帮忙。')
  ];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });

  assert.equal(result.version, 1);
  assert.equal(result.source, 'heuristic');
  assert.equal(result.disclaimer, DISCLAIMER);
  assert.equal(result.generatedAt, AT.toISOString());
  assert.ok(result.inferences.length >= 2);

  const career = result.inferences.find(item => item.label === '职业投入度');
  assert.equal(career.subject, 'a');
  assert.equal(career.notFact, true);
  assert.equal(career.evidence[0].speaker, 'a_agent');
  assert.ok(messages[1].content.includes(career.evidence[0].quote));
  assert.equal(career.evidence[0].round, 1);

  const family = result.inferences.find(item => item.label === '家庭观念');
  assert.equal(family.subject, 'b');
  assert.ok(messages[2].content.includes(family.evidence[0].quote));

  for (const item of result.inferences) {
    assert.equal(item.notFact, true);
    assert.ok(['low', 'medium', 'high'].includes(item.confidence));
    assert.ok(['normal', 'high'].includes(item.sensitivity));
    assert.ok(['informational', 'human_review_only'].includes(item.decisionUse));
  }
});

test('敏感推断：家庭观念强制 high + human_review_only（只提示，不作为决策依据）', () => {
  const messages = [msg(1, 'b_agent', '结婚以后我想尽快要孩子，家庭分工也想先说清楚。')];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });
  const family = result.inferences.find(item => item.label === '家庭观念');

  assert.ok(family);
  assert.equal(family.sensitivity, 'high');
  assert.equal(family.decisionUse, 'human_review_only');
  assert.ok(family.hypothesis.includes('推测'));
});

test('金额打码：消费话题含数字时 hypothesis 不出现原始数字', () => {
  const messages = [msg(1, 'a_agent', '我打算买房，预算 300 万，每个月存 5000 块。')];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });
  const finance = result.inferences.find(item => item.label === '消费与财务优先级');

  assert.ok(finance);
  assert.equal(finance.sensitivity, 'high');
  assert.equal(finance.decisionUse, 'human_review_only');
  assert.ok(finance.hypothesis.includes('**'));
  assert.ok(!/\d/.test(finance.hypothesis), finance.hypothesis);
});

test('敏感主题：收入数字不落到 hypothesis，且强制人工判断', () => {
  const messages = [msg(1, 'a_agent', '我最近加班多，工资 20000，收入还算稳定。')];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });
  const career = result.inferences.find(item => item.label === '职业投入度');

  assert.ok(career);
  assert.equal(career.sensitivity, 'high');
  assert.equal(career.decisionUse, 'human_review_only');
  assert.ok(!/\d/.test(career.hypothesis), career.hypothesis);
});

test('confidence：第一人称 + 绝对/计划词为 high，否则 medium', () => {
  const messages = [
    msg(1, 'a_agent', '我必须加班，计划先把事业做起来。'),
    msg(1, 'b_agent', '加班还好吧。')
  ];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });
  const high = result.inferences.find(item => item.subject === 'a' && item.label === '职业投入度');
  const medium = result.inferences.find(item => item.subject === 'b' && item.label === '职业投入度');

  assert.equal(high.confidence, 'high');
  assert.equal(medium.confidence, 'medium');
});

test('无证据不推断：没有关键词就没有推断；空对话返回 null', () => {
  const quiet = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '今天天气不错，出去走了走。')],
    criteria: baseCriteria(),
    at: AT
  });
  assert.equal(quiet.inferences.length, 0);

  assert.equal(buildHeuristicDecisionSupport({ messages: [], criteria: baseCriteria(), at: AT }), null);
  assert.equal(buildHeuristicDecisionSupport({
    messages: [msg(1, 'moderator', '先记一条待确认。')],
    criteria: baseCriteria(),
    at: AT
  }), null);
});

test('联系方式：含电话/微信/邮箱/身份证的引文直接丢弃，不产出推断', () => {
  const messages = [
    msg(1, 'a_agent', '我最近在创业，加我微信 abc_123 聊。'),
    msg(2, 'a_agent', '我经常出差，电话 13800138000。'),
    msg(3, 'b_agent', '我父母住在老家，邮箱 me@example.com。')
  ];
  const result = buildHeuristicDecisionSupport({ messages, criteria: baseCriteria(), at: AT });

  assert.equal(result.inferences.length, 0);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('abc_123'));
  assert.ok(!serialized.includes('13800138000'));
  assert.ok(!serialized.includes('me@example.com'));
});

test('条数上限：最多 3 条推断、2 条权衡', () => {
  const messages = [
    msg(1, 'a_agent', '我在创业。'),
    msg(1, 'b_agent', '我希望结婚后要孩子。'),
    msg(2, 'a_agent', '明年可能搬家换城市。'),
    msg(2, 'b_agent', '我吵架后喜欢冷战。'),
    msg(3, 'a_agent', '我比较在意隐私。')
  ];
  const criteria = criteriaOf([
    { id: 'C01', type: 'gate', result: 'fail' },
    { id: 'C02', result: 'fail' },
    { id: 'C03', result: 'unknown' },
    { id: 'C04', result: 'unknown' },
    { id: 'C05', result: 'pass', weight: 0.8 }
  ]);
  const result = buildHeuristicDecisionSupport({ messages, criteria, at: AT });

  assert.equal(result.inferences.length, 3);
  assert.equal(result.tradeoffs.length, 2);
});

test('权衡：gate fail → conflict high；非 gate fail → conflict medium', () => {
  const gate = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([{ id: 'C01', type: 'gate', result: 'fail' }, { id: 'C02', result: 'pass' }]),
    at: AT
  });
  assert.equal(gate.tradeoffs[0].type, 'conflict');
  assert.equal(gate.tradeoffs[0].severity, 'high');
  assert.equal(gate.tradeoffs[0].notFact, true);
  assert.deepEqual(gate.tradeoffs[0].criteriaIds, ['C01']);

  const soft = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([{ id: 'C01', type: 'resolvable', result: 'fail' }, { id: 'C02', result: 'pass' }]),
    at: AT
  });
  assert.equal(soft.tradeoffs[0].type, 'conflict');
  assert.equal(soft.tradeoffs[0].severity, 'medium');
  assert.equal(soft.tradeoffs[0].criteriaIds[0], 'C01');
});

test('权衡：unknown ≥2 → information_gap medium；1 条 → low', () => {
  const two = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([{ id: 'C01', result: 'unknown' }, { id: 'C02', result: 'unknown' }]),
    at: AT
  });
  assert.equal(two.tradeoffs[0].type, 'information_gap');
  assert.equal(two.tradeoffs[0].severity, 'medium');

  const one = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([{ id: 'C01', result: 'unknown' }, { id: 'C02', result: 'pass' }]),
    at: AT
  });
  assert.equal(one.tradeoffs[0].type, 'information_gap');
  assert.equal(one.tradeoffs[0].severity, 'low');
});

test('权衡：两条高权重 pass → compensating_strength medium；否则 low', () => {
  const strong = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([
      { id: 'C01', result: 'pass', weight: 0.9 },
      { id: 'C02', result: 'pass', weight: 0.7 }
    ]),
    at: AT
  });
  assert.equal(strong.tradeoffs[0].type, 'compensating_strength');
  assert.equal(strong.tradeoffs[0].severity, 'medium');

  const weak = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([{ id: 'C01', result: 'pass', weight: 0.4 }]),
    at: AT
  });
  assert.equal(weak.tradeoffs[0].type, 'compensating_strength');
  assert.equal(weak.tradeoffs[0].severity, 'low');
});

test('权衡 summary 不含分数/百分比/成功率/match 建议', () => {
  const result = buildHeuristicDecisionSupport({
    messages: [msg(1, 'a_agent', '我周末一般去爬山。')],
    criteria: criteriaOf([
      { id: 'C01', type: 'gate', result: 'fail' },
      { id: 'C02', result: 'unknown' },
      { id: 'C03', result: 'unknown' },
      { id: 'C04', result: 'pass', weight: 0.9 },
      { id: 'C05', result: 'pass', weight: 0.8 }
    ]),
    at: AT
  });
  for (const item of result.tradeoffs) {
    assert.ok(!/\d|%|％/.test(item.summary), item.summary);
    assert.ok(!/匹配度|成功率|分值|分数|建议你|accept|decline/i.test(item.summary), item.summary);
  }
});

test('权衡证据：只能引用 note 在原文出现过的消息，找不到留空数组', () => {
  const messages = [msg(2, 'a_agent', '我周末也常出差，所以见面时间要提前约。')];
  const withNote = buildHeuristicDecisionSupport({
    messages,
    criteria: criteriaOf([{ id: 'C02', result: 'fail', note: '周末也常出差' }]),
    at: AT
  });
  assert.deepEqual(withNote.tradeoffs[0].evidence, [{
    round: 2,
    speaker: 'a_agent',
    quote: '我周末也常出差，所以见面时间要提前约。'
  }]);

  const withoutNote = buildHeuristicDecisionSupport({
    messages,
    criteria: criteriaOf([{ id: 'C02', result: 'fail', note: '对方没正面回答' }]),
    at: AT
  });
  assert.deepEqual(withoutNote.tradeoffs[0].evidence, []);
});

test('validate：证据必须是 transcript 子串，否则整条丢弃；notFact 强制 true', () => {
  const messages = [msg(1, 'a_agent', '我最近在创业，加班挺多。')];
  const criteria = baseCriteria();
  const raw = {
    version: 99,
    source: 'llm',
    inferences: [
      {
        id: 'x1',
        subject: 'a',
        label: '职业投入度',
        hypothesis: '可能把工作放在较高优先级（推测）',
        evidence: [{ round: 1, speaker: 'a_agent', quote: '我最近在创业' }],
        confidence: 'high',
        sensitivity: 'normal',
        decisionUse: 'informational',
        notFact: false
      },
      {
        id: 'x2',
        subject: 'a',
        label: '编造项',
        hypothesis: '可能很有钱（推测）',
        evidence: [{ round: 1, speaker: 'a_agent', quote: '这句话原文里没有' }],
        confidence: 'high',
        sensitivity: 'normal',
        decisionUse: 'informational',
        notFact: true
      }
    ],
    tradeoffs: [
      { id: 't1', type: 'conflict', severity: 'high', summary: '匹配度 92%，建议你 accept', criteriaIds: ['C01'], evidence: [], notFact: true }
    ]
  };
  const result = validateDecisionSupport(raw, { messages, criteria, at: AT });

  assert.equal(result.version, 1);
  assert.equal(result.source, 'llm');
  assert.equal(result.inferences.length, 1);
  assert.equal(result.inferences[0].id, 'inf_1');
  assert.equal(result.inferences[0].notFact, true);
  assert.equal(result.tradeoffs.length, 0);
});

test('validate：subject 与证据说话人不一致、枚举非法、无证据都归一或丢弃', () => {
  const messages = [
    msg(1, 'a_agent', '我周末会去爬山。'),
    msg(2, 'b_agent', '我也想一起爬山。')
  ];
  const criteria = baseCriteria();
  const raw = {
    source: 'llm',
    inferences: [
      {
        subject: 'b',
        label: '兴趣',
        hypothesis: '喜欢户外', // 缺「推测」，应被补上
        evidence: [{ round: 2, speaker: 'b_agent', quote: '我也想一起爬山' }],
        confidence: 'certain',
        sensitivity: 'weird',
        decisionUse: 'decide',
        notFact: false
      },
      {
        subject: 'a',
        label: '说话人错位',
        hypothesis: '可能很外向（推测）',
        evidence: [{ round: 2, speaker: 'b_agent', quote: '我也想一起爬山' }]
      },
      {
        subject: 'a',
        label: '无证据',
        hypothesis: '可能很内敛（推测）',
        evidence: []
      }
    ],
    tradeoffs: [
      { type: 'nonsense', severity: 'high', summary: '有空缺', criteriaIds: [], evidence: [] }
    ]
  };
  const result = validateDecisionSupport(raw, { messages, criteria, at: AT });

  assert.equal(result.inferences.length, 1);
  const only = result.inferences[0];
  assert.equal(only.subject, 'b');
  assert.equal(only.confidence, 'low');
  assert.equal(only.sensitivity, 'normal');
  assert.equal(only.decisionUse, 'informational');
  assert.equal(only.notFact, true);
  assert.ok(only.hypothesis.endsWith('（推测）'));
  assert.equal(result.tradeoffs.length, 0);
});

test('validate：敏感项的 hypothesis 数字打码，空对话返回 null', () => {
  const messages = [msg(1, 'b_agent', '我怀孕了，家里人也知道。')];
  const raw = {
    source: 'llm',
    inferences: [{
      subject: 'b',
      label: '家庭观念',
      hypothesis: '可能已有 2 个孩子（推测）',
      evidence: [{ round: 1, speaker: 'b_agent', quote: '我怀孕了' }],
      confidence: 'high',
      sensitivity: 'normal',
      decisionUse: 'informational',
      notFact: true
    }],
    tradeoffs: []
  };
  const result = validateDecisionSupport(raw, { messages, criteria: baseCriteria(), at: AT });

  assert.equal(result.inferences[0].sensitivity, 'high');
  assert.equal(result.inferences[0].decisionUse, 'human_review_only');
  assert.ok(!/\d/.test(result.inferences[0].hypothesis));

  assert.equal(validateDecisionSupport(raw, { messages: [], criteria: baseCriteria(), at: AT }), null);
  assert.equal(validateDecisionSupport(raw, {
    messages: [msg(1, 'moderator', '先记一条待确认。')],
    criteria: baseCriteria(),
    at: AT
  }), null);
});

test('确定性：同一输入重复构建完全一致', () => {
  const messages = [
    msg(1, 'a_agent', '我在创业，加班很多。'),
    msg(2, 'b_agent', '我希望结婚后要孩子。')
  ];
  const criteria = criteriaOf([
    { id: 'C01', type: 'gate', result: 'fail' },
    { id: 'C02', result: 'unknown' },
    { id: 'C03', result: 'unknown' }
  ]);
  const first = buildHeuristicDecisionSupport({ messages, criteria, at: AT });
  const second = buildHeuristicDecisionSupport({ messages, criteria, at: AT });

  assert.deepEqual(first, second);
  assert.deepEqual(first.generatedAt, second.generatedAt);
});

test('不修改输入：messages / criteria 原样保留（只读）', () => {
  const messages = [msg(1, 'a_agent', '我在创业，加班很多。')];
  const criteria = baseCriteria();
  const messagesBefore = JSON.parse(JSON.stringify(messages));
  const criteriaBefore = JSON.parse(JSON.stringify(criteria));

  buildHeuristicDecisionSupport({ messages, criteria, at: AT });

  assert.deepEqual(messages, messagesBefore);
  assert.deepEqual(criteria, criteriaBefore);
});
