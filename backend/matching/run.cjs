const { createRepository } = require('./supabase.cjs');
const { processJob } = require('./worker.cjs');

async function main() {
  const jobId = process.argv[2];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId || '')) {
    throw new Error('Provide a matching job UUID');
  }
  const repository = createRepository(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
  const result = await processJob(repository, jobId);
  console.log(JSON.stringify(result));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
