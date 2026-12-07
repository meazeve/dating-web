'use strict';

const { toLedgerRow, assertLedgerInvariants } = require('./usage.cjs');

function createLedgerSink(env, fetchImpl = fetch) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY;
  if (!env.SUPABASE_URL || !key) return null;
  const url = env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/p3_record_llm_usage';
  return async entry => {
    const body = toLedgerRow(entry);
    if (assertLedgerInvariants(body).length) throw new Error('LLM usage violates ledger contract');
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      });
      if (response.ok) return;
    } catch {}
    const error = new Error('LLM usage ledger write failed');
    error.code = 'LLM_LEDGER_WRITE_FAILED';
    throw error;
  };
}

module.exports = { createLedgerSink };
