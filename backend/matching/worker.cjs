const { scoreMatch } = require('./score.cjs');

async function processJob(repository, jobId) {
  const job = await repository.getPending(jobId);
  if (!job) return { status: 'not_pending' };
  const result = scoreMatch({
    gates: [job.gate_a, job.gate_b],
    desires: [job.desire_a, job.desire_b],
  });
  const saved = await repository.saveResult(jobId, result);
  return saved ? { status: 'completed', ...result } : { status: 'not_pending' };
}

module.exports = { processJob };
