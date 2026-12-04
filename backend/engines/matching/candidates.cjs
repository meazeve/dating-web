'use strict';

/**
 * 候选生成：给每个用户产出 top-K（3~8）候选，排除已有 match、拉黑、封禁、不可入池者、
 * 以及本 run 已配对的人。
 *
 * 排序规则固定（同输入同输出）：
 *   score 降序 → userId 升序（字典序）
 * 不做随机打散、不做「热度扰动」——没有真实行为数据时不引入不可解释项。
 */

const { scorePair } = require('./pair-score.cjs');
const { CANDIDATE_BOUNDS, SKIP_REASON, readConfig } = require('./constants.cjs');

function candidateK(config) {
  const raw = Number(readConfig(config, 'matching.candidate_k', CANDIDATE_BOUNDS.MIN_K));
  const k = Number.isFinite(raw) ? Math.floor(raw) : CANDIDATE_BOUNDS.MIN_K;
  return Math.min(CANDIDATE_BOUNDS.MAX_K, Math.max(CANDIDATE_BOUNDS.MIN_K, k));
}

/**
 * @param {object} input
 * @param {object} input.profile 目标用户（归一化）
 * @param {object[]} input.pool 已通过账号级入池检查的候选（归一化）
 * @param {(aId:string,bId:string)=>boolean} [input.isBlocked] 拉黑判定（双向）
 * @param {(aId:string,bId:string)=>boolean} [input.hasExistingMatch] 已有 match 判定
 * @param {number} [input.k]
 * @param {object} [input.config]
 * @returns {{userId:string, profile:object, score:number, result:object}[]}
 */
function rankCandidates(input) {
  const { profile, pool } = input;
  if (!profile || !Array.isArray(pool)) throw new TypeError('rankCandidates requires profile and pool');
  const k = Number.isFinite(input.k) ? input.k : candidateK(input.config);
  const isBlocked = typeof input.isBlocked === 'function' ? input.isBlocked : () => false;
  const hasExistingMatch = typeof input.hasExistingMatch === 'function' ? input.hasExistingMatch : () => false;

  const scored = [];
  for (const candidate of pool) {
    if (!candidate || !candidate.userId || candidate.userId === profile.userId) continue;
    if (isBlocked(profile.userId, candidate.userId)) continue;
    if (hasExistingMatch(profile.userId, candidate.userId)) continue;
    const result = scorePair({
      a: profile,
      b: candidate,
      config: input.config,
      options: input.options
    });
    if (!result.eligible || !(result.score > 0)) continue;
    scored.push({ userId: candidate.userId, profile: candidate, score: result.score, result });
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
  });

  return scored.slice(0, k);
}

/**
 * 每个用户的候选结果整理成 map；被排除的用户保持空数组而不是报错。
 * @returns {{byUser:Map<string, Array>, skipped:Array<{userId:string,reason:string}>, evaluated:number, gatedOut:number}}
 */
function buildCandidateLists({ profiles, pool, config, options, isBlocked, hasExistingMatch, quotaExcluded }) {
  const byUser = new Map();
  const skipped = [];
  let evaluated = 0;
  let gatedOut = 0;
  const excluded = quotaExcluded instanceof Set ? quotaExcluded : new Set();

  for (const profile of profiles) {
    if (excluded.has(profile.userId)) {
      skipped.push({ userId: profile.userId, reason: SKIP_REASON.WEEKLY_QUOTA_REACHED });
      byUser.set(profile.userId, []);
      continue;
    }
    const list = rankCandidates({ profile, pool, k: candidateK(config), config, options, isBlocked, hasExistingMatch });
    byUser.set(profile.userId, list);
    evaluated += pool.length > 0 ? pool.length - 1 : 0;
    gatedOut += Math.max(0, (pool.length - 1) - list.length);
    if (list.length === 0) skipped.push({ userId: profile.userId, reason: SKIP_REASON.NO_CANDIDATE });
  }

  return { byUser, skipped, evaluated, gatedOut };
}

module.exports = Object.freeze({ rankCandidates, buildCandidateLists, candidateK });
