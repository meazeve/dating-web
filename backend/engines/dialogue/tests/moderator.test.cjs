'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { detectDeadlock, guardModeratorReply, fallbackIntervention, interventionLogEntry, summarizeSignals } = require('../moderator.cjs');
const { INTERVENTION_KIND } = require('../constants.cjs');

function round(number, options = {}) {
  const { aSignal = 'new_info', bSignal = 'new_info', aWilling = 0.5, bWilling = 0.5 } = options;
  return {
    round: number,
    a: { signal: aSignal, willingness: aWilling, deflection: aSignal === 'deflect' },
    b: { signal: bSignal, willingness: bWilling, deflection: bSignal === 'deflect' }
  };
}

test('死锁①无进展：连续两轮双方都没有新信息', () => {
  const deadlock = detectDeadlock({
    rounds: [round(1, { aSignal: 'no_info', bSignal: 'no_info' }), round(2, { aSignal: 'no_info', bSignal: 'no_info' })],
    criteria: []
  });
  assert.equal(deadlock.kind, INTERVENTION_KIND.NO_PROGRESS);
  assert.deepEqual(deadlock.evidence.stalledRounds, [1, 2]);
});

test('死锁②互相回避：双方各回避 2 次', () => {
  const deadlock = detectDeadlock({
    rounds: [
      round(1, { aSignal: 'deflect', bSignal: 'deflect' }),
      round(2, { aSignal: 'deflect', bSignal: 'deflect' })
    ],
    criteria: []
  });
  // 回避同时满足「无进展」，但介入类型必须可区分：先识别 stall，再识别 mutual_avoidance
  const kinds = new Set();
  let current = deadlock;
  const interventions = [];
  while (current) {
    kinds.add(current.kind);
    interventions.push({ kind: current.kind });
    current = detectDeadlock({
      rounds: [
        round(1, { aSignal: 'deflect', bSignal: 'deflect' }),
        round(2, { aSignal: 'deflect', bSignal: 'deflect' })
      ],
      criteria: [],
      interventions
    });
  }
  assert.ok(kinds.has(INTERVENTION_KIND.MUTUAL_AVOIDANCE), [...kinds].join(','));
});

test('死锁③意愿分歧：一方明显更想见', () => {
  const deadlock = detectDeadlock({
    rounds: [round(1, { aWilling: 1, bWilling: 0 }), round(2, { aWilling: 1, bWilling: 0 })],
    criteria: []
  });
  assert.equal(deadlock.kind, INTERVENTION_KIND.WILLINGNESS_GAP);
  assert.equal(deadlock.evidence.willingnessA, 1);
});

test('死锁④信息缺口：累计多条 unknown', () => {
  const deadlock = detectDeadlock({
    rounds: [round(1), round(2)],
    criteria: [{ id: 'C02', result: 'unknown' }, { id: 'C04', result: 'unknown' }, { id: 'C09', result: 'pass' }]
  });
  assert.equal(deadlock.kind, INTERVENTION_KIND.INFO_GAP);
});

test('同类死锁不会重复介入；不足两轮不判死锁', () => {
  assert.equal(detectDeadlock({ rounds: [round(1, { aSignal: 'no_info', bSignal: 'no_info' })], criteria: [] }), null);
  assert.equal(
    detectDeadlock({
      rounds: [round(1, { aSignal: 'no_info', bSignal: 'no_info' }), round(2, { aSignal: 'no_info', bSignal: 'no_info' })],
      criteria: [],
      interventions: [{ kind: INTERVENTION_KIND.NO_PROGRESS }]
    }),
    null
  );
});

test('红娘护栏：打分 / 替用户表态 / 成功率的输出一律作废', () => {
  const scored = guardModeratorReply({ message: '你们匹配度 92%，命中注定要见面。', followUp: '赶紧约', score: 92 });
  assert.equal(scored.ok, false);
  assert.ok(scored.dropped.some(item => item.includes('banned') || item.includes('scoring')));

  const speaking = guardModeratorReply({ message: '他其实想见你，别犹豫。', followUp: '约吧' });
  assert.equal(speaking.ok, false);

  const percent = guardModeratorReply({ message: '这条成功率 80% 以上。' });
  assert.equal(percent.ok, false);

  const ok = guardModeratorReply({ message: '这一点两边都没说清楚，先放着。', followUp: '见面再确认', needsHuman: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.needsHuman, true);
  assert.equal(ok.dropped.length, 0);
});

test('兜底话术：不打分、不替用户表态、四类都有文案', () => {
  for (const kind of Object.values(INTERVENTION_KIND)) {
    const reply = fallbackIntervention(kind);
    assert.ok(reply.message.length > 0);
    assert.ok(!/\d{1,3}\s*%/.test(reply.message));
    assert.ok(!/成功率|匹配度/.test(reply.message));
  }
});

test('intervention_log 条目结构固定（scored=false / spokeForUser=false）', () => {
  const entry = interventionLogEntry({
    kind: INTERVENTION_KIND.NO_PROGRESS,
    evidence: { stalledRounds: [1, 2] },
    reply: { message: '先放着', followUp: '见面再确认', needsHuman: true },
    round: 2,
    at: new Date('2026-12-07T00:00:00Z')
  });
  assert.equal(entry.scored, false);
  assert.equal(entry.spokeForUser, false);
  assert.equal(entry.kind, 'no_progress');
  assert.equal(entry.round, 2);
  assert.equal(entry.at, '2026-12-07T00:00:00.000Z');
  assert.equal(entry.needsHuman, true);
});

test('信号统计：只数 speaker 侧，不把红娘算进对话', () => {
  const summary = summarizeSignals([round(1, { aSignal: 'deflect', bSignal: 'no_info' })]);
  assert.equal(summary.deflection.a, 1);
  assert.equal(summary.noInfo.b, 1);
  assert.equal(summary.turns.length, 2);
});
