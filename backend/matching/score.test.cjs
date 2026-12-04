const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreMatch } = require('./score.cjs');

test('requires both confirmed gates to pass', () => {
  for (const gates of [['fail', 'pass'], ['pass', 'fail'], ['unknown', 'pass']]) {
    assert.deepEqual(scoreMatch({ gates, desires: [0.95, 0.5] }), { eligible: false, score: null });
  }
});

test('uses the geometric mean when both gates pass', () => {
  const result = scoreMatch({ gates: ['pass', 'pass'], desires: [0.95, 0.5] });
  assert.equal(result.eligible, true);
  assert.ok(Math.abs(result.score - Math.sqrt(0.475)) < 1e-12);
  assert.equal(scoreMatch({ gates: ['pass', 'pass'], desires: [0, 1] }).score, 0);
});

test('rejects missing and invalid scores or gates', () => {
  for (const input of [
    { gates: ['pass', 'pass'], desires: [null, 0.5] },
    { gates: ['pass', 'pass'], desires: [NaN, 0.5] },
    { gates: ['pass', 'pass'], desires: [-0.1, 0.5] },
    { gates: ['pass', 'pass'], desires: [1.1, 0.5] },
    { gates: ['maybe', 'pass'], desires: [0.5, 0.5] },
  ]) assert.throws(() => scoreMatch(input));
});
