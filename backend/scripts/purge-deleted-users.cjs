#!/usr/bin/env node
'use strict';

const HELP = `Usage: node backend/scripts/purge-deleted-users.cjs [--apply] [--page-size=100]

Default: dry-run; only list expired deletion_pending account IDs and timestamps.
--apply performs hard deletion through Supabase Auth Admin; there is no DELETE retry.
Environment only: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. No .env files are loaded.
--page-size accepts integers 1..1000; pagination continues until an empty page.
Exit code: 0 = completed without errors; 1 = configuration, scan or account failure.
Output: JSON Lines on stdout; retain these logs securely for operational auditing.

Deletion uses the deployed database's current foreign keys (CASCADE / SET NULL).
Shared matches, dates, dialogues and reports may also be removed by those cascades.
mvp_audit_log retains actor UUIDs because its actor foreign key was removed.
Legacy matching_jobs NO ACTION references can block deletion; they are not bypassed.
Backups and retention policies have not been approved. This script does not purge
backups, object storage, external records or records without cascading foreign keys.
Eligibility is rechecked before each deletion, but the REST calls are not atomic:
serialize purge runs and avoid concurrent deletion cancellation or rescheduling.
`;

class PurgeError extends Error {
  constructor(code, httpStatus) {
    super(code);
    this.code = code;
    if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
      this.httpStatus = httpStatus;
    }
  }
}

function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new PurgeError('INVALID_ARGUMENTS');
  const options = { apply: false, help: false, pageSize: 100 };
  const seen = new Set();
  for (const arg of argv) {
    let name;
    if (arg === '--apply') {
      name = 'apply';
      options.apply = true;
    } else if (arg === '--help') {
      name = 'help';
      options.help = true;
    } else if (typeof arg === 'string' && /^--page-size=[1-9]\d{0,3}$/.test(arg)) {
      name = 'pageSize';
      options.pageSize = Number(arg.slice('--page-size='.length));
      if (options.pageSize > 1000) throw new PurgeError('INVALID_ARGUMENTS');
    } else {
      throw new PurgeError('INVALID_ARGUMENTS');
    }
    if (seen.has(name)) throw new PurgeError('INVALID_ARGUMENTS');
    seen.add(name);
  }
  return options;
}

function validateConfig(env) {
  const rawUrl = env && env.SUPABASE_URL;
  let url;
  try {
    if (typeof rawUrl !== 'string' || /\s/.test(rawUrl)) throw new Error();
    url = new URL(rawUrl);
    const localHttpHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password
      || (url.protocol === 'http:' && !localHttpHosts.has(url.hostname.toLowerCase()))
      || rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('\\')
      || !['/', '/sb', '/sb/'].includes(url.pathname)) throw new Error();
  } catch {
    throw new PurgeError('INVALID_SUPABASE_URL');
  }

  const key = env && env.SUPABASE_SERVICE_ROLE_KEY;
  if (typeof key !== 'string' || !key || /\s/.test(key)) {
    throw new PurgeError('INVALID_SERVICE_ROLE_KEY');
  }
  if (!/^sb_secret_[A-Za-z0-9_-]+$/.test(key)) {
    try {
      const parts = key.split('.');
      if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (!payload || payload.role !== 'service_role') throw new Error();
    } catch {
      throw new PurgeError('INVALID_SERVICE_ROLE_KEY');
    }
  }
  return { baseUrl: url.href.replace(/\/+$/, ''), key };
}

function timestamp(value) {
  if (typeof value !== 'string') throw new PurgeError('INVALID_PAGE');
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const millis = Date.parse(value);
  if (!match || !Number.isFinite(millis) || Number(match[2]) > 23 || Number(match[3]) > 59
    || Number(match[4]) > 59 || new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) !== match[1]) {
    throw new PurgeError('INVALID_PAGE');
  }
  return { value, millis, submillisecond: /[1-9]/.test((match[5] || '').slice(3)) };
}

function validatePage(rows, { cutoff, cursor = '', expectedId, limit }) {
  if (!Array.isArray(rows) || rows.length > limit) throw new PurgeError('INVALID_PAGE');
  let previous = cursor;
  return rows.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || typeof row.user_id !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.user_id)) {
      throw new PurgeError('INVALID_PAGE');
    }
    const userId = row.user_id.toLowerCase();
    const purge = timestamp(row.purge_after);
    const requestedAt = row.deletion_requested_at === null ? null : timestamp(row.deletion_requested_at).value;
    if (userId <= previous || (expectedId && userId !== expectedId) || row.status !== 'deletion_pending'
      || purge.millis > cutoff || (purge.millis === cutoff && purge.submillisecond)) {
      throw new PurgeError('INVALID_PAGE');
    }
    previous = userId;
    return { userId, deletion_requested_at: requestedAt, purge_after: purge.value };
  });
}

function safeError(error) {
  if (!(error instanceof PurgeError)) return { errorCode: 'INTERNAL_ERROR' };
  return { errorCode: error.code, ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) };
}

async function main({ argv = [], env = process.env, fetchImpl = globalThis.fetch,
  now = () => new Date(), writeLine = line => console.log(line) } = {}) {
  const summary = {
    mode: 'dry-run', cutoffAt: null, pages: 0, candidates: 0,
    deleted: 0, alreadyAbsent: 0, skipped: 0, failed: 0, errors: 0, complete: false
  };
  const emit = event => writeLine(JSON.stringify({ mode: summary.mode, cutoffAt: summary.cutoffAt, ...event }));
  const finish = () => {
    const exitCode = summary.errors ? 1 : 0;
    emit({ event: 'summary', ...summary, exitCode });
    return { exitCode, summary: { ...summary } };
  };

  try {
    const options = parseArgs(argv);
    summary.mode = options.apply ? 'apply' : 'dry-run';
    if (options.help) {
      writeLine(HELP);
      return { exitCode: 0, summary: null };
    }
    const { baseUrl, key } = validateConfig(env);
    const startedAt = new Date(now());
    if (!Number.isFinite(startedAt.getTime())) throw new PurgeError('INVALID_CLOCK');
    summary.cutoffAt = startedAt.toISOString();
    const cutoff = startedAt.getTime();
    if (typeof fetchImpl !== 'function') throw new PurgeError('FETCH_UNAVAILABLE');
    const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    emit({ event: 'start', pageSize: options.pageSize });

    async function request(url, method) {
      let response;
      try {
        response = await fetchImpl(url, {
          method, headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
          ...(method === 'DELETE' ? { body: JSON.stringify({ should_soft_delete: false }) } : {})
        });
      } catch {
        throw new PurgeError('REQUEST_FAILED');
      }
      if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599
        || response.redirected) throw new PurgeError('INVALID_RESPONSE');
      return response;
    }

    async function selectUsers({ cursor, userId } = {}) {
      const url = new URL(`${baseUrl}/rest/v1/mvp_app_user`);
      url.searchParams.set('select', 'user_id,status,deletion_requested_at,purge_after');
      url.searchParams.set('status', 'eq.deletion_pending');
      url.searchParams.set('purge_after', `lte.${summary.cutoffAt}`);
      url.searchParams.set('order', 'user_id.asc');
      url.searchParams.set('limit', String(userId ? 2 : options.pageSize));
      if (userId) url.searchParams.set('user_id', `eq.${userId}`);
      else if (cursor) url.searchParams.set('user_id', `gt.${cursor}`);
      const response = await request(url, 'GET');
      if (response.status < 200 || response.status >= 300) throw new PurgeError('HTTP_ERROR', response.status);
      let rows;
      try {
        rows = await response.json();
      } catch {
        throw new PurgeError('INVALID_RESPONSE');
      }
      return validatePage(rows, { cutoff, cursor, expectedId: userId, limit: userId ? 1 : options.pageSize });
    }

    async function deleteUser(userId) {
      const response = await request(new URL(`${baseUrl}/auth/v1/admin/users/${userId}`), 'DELETE');
      if (response.status >= 200 && response.status < 300) return 'deleted';
      if (response.status === 404) {
        let payload;
        try { payload = await response.json(); } catch { /* A generic 404 is not proof of absence. */ }
        if (payload && payload.code === 'user_not_found') return 'already_absent';
      }
      throw new PurgeError('HTTP_ERROR', response.status);
    }

    let cursor = '';
    while (true) {
      const rows = await selectUsers({ cursor });
      summary.pages += 1;
      if (rows.length === 0) {
        summary.complete = true;
        break;
      }
      for (const row of rows) {
        summary.candidates += 1;
        emit({ event: 'candidate', ...row, outcome: options.apply ? 'selected' : 'would_delete' });
        if (!options.apply) continue;
        let operation = 'recheck';
        try {
          const eligible = await selectUsers({ userId: row.userId });
          if (!eligible.length) {
            summary.skipped += 1;
            emit({ event: 'result', userId: row.userId, outcome: 'skipped' });
            continue;
          }
          operation = 'delete';
          const outcome = await deleteUser(row.userId);
          if (outcome === 'deleted') summary.deleted += 1;
          else summary.alreadyAbsent += 1;
          emit({ event: 'result', ...eligible[0], outcome });
        } catch (error) {
          summary.failed += 1;
          summary.errors += 1;
          emit({ event: 'error', operation, userId: row.userId, ...safeError(error) });
          if (error instanceof PurgeError && [401, 403].includes(error.httpStatus)) return finish();
        }
      }
      cursor = rows[rows.length - 1].userId;
    }
  } catch (error) {
    summary.errors += 1;
    emit({ event: 'error', operation: 'scan', ...safeError(error) });
  }
  return finish();
}

module.exports = { main, parseArgs, validateConfig };

if (require.main === module) {
  main({ argv: process.argv.slice(2) }).then(result => {
    process.exitCode = result.exitCode;
  }).catch(() => {
    console.error('purge-deleted-users: INTERNAL_ERROR');
    process.exitCode = 1;
  });
}
