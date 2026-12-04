'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listMatches } = require('./routes/matches.cjs');
const { createRepositories } = require('../repositories/index.cjs');

test('match list accepts API status filters with the production memory repository', async () => {
  const repos = createRepositories({ driver: 'memory', env: {} });
  const userId = '11111111-1111-4111-8111-111111111111';
  for (const status of ['all', 'active', 'closed']) {
    const result = await listMatches({ repos, userId, role: 'user', query: { status, limit: '20' } });
    assert.deepEqual(result.items, []);
  }
});
