const test = require('node:test');
const assert = require('node:assert/strict');
const { processJob } = require('./worker.cjs');

test('scores a pending database snapshot and saves its result', async () => {
  let saved;
  const repository = {
    getPending: async () => ({ id: 'job', gate_a: 'pass', gate_b: 'pass', desire_a: 0.95, desire_b: 0.5 }),
    saveResult: async (id, result) => { saved = { id, ...result }; return true; },
  };
  assert.equal((await processJob(repository, 'job')).status, 'completed');
  assert.equal(saved.id, 'job');
  assert.ok(Math.abs(saved.score - Math.sqrt(0.475)) < 1e-12);
});

test('does not create a score for unknown gates', async () => {
  let saved;
  const repository = {
    getPending: async () => ({ id: 'job', gate_a: 'unknown', gate_b: 'pass', desire_a: null, desire_b: null }),
    saveResult: async (id, result) => { saved = result; return true; },
  };
  await processJob(repository, 'job');
  assert.deepEqual(saved, { eligible: false, score: null });
});

test('reports an absent job or a concurrent claim without fabricating a result', async () => {
  assert.equal((await processJob({ getPending: async () => null }, 'missing')).status, 'not_pending');
  const repository = {
    getPending: async () => ({ id: 'job', gate_a: 'pass', gate_b: 'pass', desire_a: 1, desire_b: 1 }),
    saveResult: async () => false,
  };
  assert.equal((await processJob(repository, 'job')).status, 'not_pending');
});
