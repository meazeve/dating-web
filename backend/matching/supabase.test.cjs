const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createRepository } = require('./supabase.cjs');
const { processJob } = require('./worker.cjs');

test('worker reads and conditionally completes a job over HTTP', async t => {
  let job = { id: 'job', status: 'pending', gate_a: 'pass', gate_b: 'pass', desire_a: 0.95, desire_b: 0.5 };
  const server = http.createServer(async (request, response) => {
    assert.equal(request.headers.apikey, 'local-secret');
    const url = new URL(request.url, 'http://localhost');
    assert.equal(url.searchParams.get('status'), 'eq.pending');
    response.setHeader('content-type', 'application/json');
    if (request.method === 'PATCH') {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (job.status !== 'pending') return response.end('[]');
      job = { ...job, ...JSON.parse(body) };
    }
    response.end(JSON.stringify(job.status === 'pending' || request.method === 'PATCH' ? [job] : []));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const repository = createRepository(`http://127.0.0.1:${server.address().port}`, 'local-secret');
  assert.equal((await processJob(repository, 'job')).status, 'completed');
  assert.equal(job.status, 'completed');
  assert.ok(Math.abs(job.score - Math.sqrt(0.475)) < 1e-12);
  assert.equal((await processJob(repository, 'job')).status, 'not_pending');
});

test('rejects insecure remote connections and missing secrets', () => {
  assert.throws(() => createRepository('http://example.com', 'secret'));
  assert.throws(() => createRepository('https://example.com', ''));
});
