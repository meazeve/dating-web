function createRepository(baseUrl, secret, fetchImpl = fetch) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) {
    throw new Error('Supabase must use HTTPS outside localhost');
  }
  if (!secret) throw new Error('A server-side Supabase secret is required');
  const endpoint = new URL('/rest/v1/matching_jobs', base);
  const headers = { apikey: secret, Authorization: `Bearer ${secret}` };
  async function request(url, options = {}) {
    const response = await fetchImpl(url, { ...options, headers: { ...headers, ...options.headers } });
    if (!response.ok) throw new Error(`Supabase request failed (${response.status})`);
    return response.json();
  }
  return {
    async getPending(id) {
      const url = new URL(endpoint);
      url.searchParams.set('id', `eq.${id}`);
      url.searchParams.set('status', 'eq.pending');
      url.searchParams.set('select', 'id,gate_a,gate_b,desire_a,desire_b');
      const rows = await request(url);
      return rows[0] || null;
    },
    async saveResult(id, result) {
      const url = new URL(endpoint);
      url.searchParams.set('id', `eq.${id}`);
      url.searchParams.set('status', 'eq.pending');
      const rows = await request(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ ...result, status: 'completed', completed_at: new Date().toISOString() }),
      });
      return rows.length === 1;
    },
  };
}
module.exports = { createRepository };
