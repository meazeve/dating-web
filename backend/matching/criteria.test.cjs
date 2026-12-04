'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const kb = require('../engines/dialogue/kb.cjs');
const {
  pickCriteria,
  nextTopic,
  INSUFFICIENT_INFO,
  DEFAULT_K,
  MAX_GATE_CRITERIA
} = require('./criteria.cjs');

const PROFILE_A = Object.freeze({ userId: 'aaaa' });
const PROFILE_B = Object.freeze({ userId: 'bbbb' });

function weightOf(criterion) {
  const value = Number(criterion.weight_default);
  return Number.isFinite(value) ? value : 0;
}

test('pickCriteria：gate 硬门槛最多 2 条（即使 k=5）', () => {
  const chosen = pickCriteria(PROFILE_A, PROFILE_B, [], 5);
  assert.ok(Array.isArray(chosen));
  const gates = chosen.filter(item => item.type === 'gate');
  assert.ok(gates.length <= MAX_GATE_CRITERIA, `gate=${gates.length} 超过上限`);
});

test('pickCriteria：返回总数不超过 k，默认 k=4', () => {
  const byDefault = pickCriteria(PROFILE_A, PROFILE_B, []);
  assert.ok(Array.isArray(byDefault));
  assert.ok(byDefault.length <= DEFAULT_K);

  const byK = pickCriteria(PROFILE_A, PROFILE_B, [], 2);
  assert.ok(Array.isArray(byK));
  assert.ok(byK.length <= 2);
});

test('pickCriteria：judgedIds 里已判过的判据绝不重复返回', () => {
  const first = pickCriteria(PROFILE_A, PROFILE_B, [], 5);
  const judged = first.map(item => item.id);
  const second = pickCriteria(PROFILE_A, PROFILE_B, judged, 5);
  assert.ok(Array.isArray(second));
  for (const criterion of second) {
    assert.equal(judged.includes(criterion.id), false, `${criterion.id} 被重复返回`);
  }
});

test('pickCriteria：全部判据都已判过 → 返回 insufficient_info 标记，绝不返回匹配成功', () => {
  const allIds = kb.listCriteria().map(item => item.id);
  const result = pickCriteria(PROFILE_A, PROFILE_B, allIds, 5);
  assert.equal(Array.isArray(result), false);
  assert.equal(result.marker, 'insufficient_info');
  assert.equal(result.marker, INSUFFICIENT_INFO.marker);
});

test('pickCriteria：候选为空（options.candidates=[]）→ 返回 insufficient_info 标记', () => {
  const result = pickCriteria(PROFILE_A, PROFILE_B, [], 4, { candidates: [] });
  assert.equal(Array.isArray(result), false);
  assert.equal(result.marker, 'insufficient_info');
});

test('pickCriteria：剩余名额按 weight_default 降序补齐，且取的是最高权重批', () => {
  const chosen = pickCriteria(PROFILE_A, PROFILE_B, [], 4);
  assert.equal(chosen.length, 4);

  // chosen 是整体按权重降序排序结果的一个子序列 → 权重单调不增
  for (let index = 1; index < chosen.length; index += 1) {
    assert.ok(
      weightOf(chosen[index - 1]) >= weightOf(chosen[index]),
      `权重顺序错误：${chosen[index - 1].id}(${weightOf(chosen[index - 1])}) < ${chosen[index].id}(${weightOf(chosen[index])})`
    );
  }

  // 非 gate 部分必须等于「全部非 gate 判据按权重降序的前 N 条」
  const gateCount = chosen.filter(item => item.type === 'gate').length;
  const expectedNonGates = kb.listCriteria()
    .filter(item => item.type !== 'gate')
    .slice()
    .sort((left, right) => (weightOf(right) - weightOf(left)) || (left.id < right.id ? -1 : 1))
    .slice(0, chosen.length - gateCount)
    .map(item => item.id);
  const actualNonGates = chosen.filter(item => item.type !== 'gate').map(item => item.id);
  assert.deepEqual(actualNonGates, expectedNonGates);
});

test('pickCriteria：只选 judge 能表达 unknown 的判据', () => {
  const chosen = pickCriteria(PROFILE_A, PROFILE_B, [], 5);
  assert.ok(Array.isArray(chosen));
  for (const criterion of chosen) {
    assert.ok(
      String(criterion.judge || '').includes('unknown'),
      `${criterion.id} 的 judge=(${criterion.judge}) 无法表达 unknown`
    );
  }
});

test('pickCriteria：同一输入返回同一结果（确定性）', () => {
  const first = pickCriteria(PROFILE_A, PROFILE_B, ['C01'], 4);
  const second = pickCriteria(PROFILE_A, PROFILE_B, ['C01'], 4);
  assert.deepEqual(first.map(item => item.id), second.map(item => item.id));
});

test('nextTopic：V 阶段累计覆盖 < 3 个话题时，绝不返回 R 阶段话题', () => {
  const used = ['T01']; // T01 属于 S，V 覆盖数为 0
  const topic = nextTopic('R', used);
  assert.ok(topic, '应返回某个可用话题');
  assert.notEqual(topic.stage, 'R', `V 未满 3 时返回了 R 话题 ${topic.id}`);
});

test('nextTopic：V 阶段已覆盖 >= 3 个话题后，R 阶段可正常推进', () => {
  const vTopics = kb.listTopics().filter(topic => topic.stage === 'V').slice(0, 3);
  assert.equal(vTopics.length, 3);
  const topic = nextTopic('R', vTopics.map(item => item.id));
  assert.ok(topic);
  assert.equal(topic.stage, 'R');
});

test('nextTopic：usedIds 里聊过的话题不重复，且当前阶段优先', () => {
  const first = nextTopic('V', []);
  assert.ok(first);
  assert.equal(first.stage, 'V');

  const second = nextTopic('V', [first.id]);
  assert.ok(second);
  assert.notEqual(second.id, first.id);
  assert.equal(second.stage, 'V');
});

test('nextTopic：当前阶段无可用话题时向下一阶段推进（S → V）', () => {
  const allS = kb.listTopics().filter(topic => topic.stage === 'S').map(topic => topic.id);
  const topic = nextTopic('S', allS);
  assert.ok(topic);
  assert.equal(topic.stage, 'V');
});

test('nextTopic：确定性（同一输入同一输出）', () => {
  const first = nextTopic('V', ['T07']);
  const second = nextTopic('V', ['T07']);
  assert.deepEqual(first, second);
});
