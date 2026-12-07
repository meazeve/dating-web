'use strict';

/**
 * 周批次：分池 + 稳定匹配。
 *
 * 为什么不用 Gale-Shapley：本产品是「双向意愿」，没有「男方提议方」这种天然两侧，
 * 强行按 gender 分两侧会把同性别/非二元候选人排除。这里用**稳定贪心**：
 *   1. 所有边按 score 降序（同分按 pairKey 升序，保证确定性）；
 *   2. 只有当双方都还空着、且对方出现在自己的 top-K 里时，才成交；
 *   3. 一人最多一个 match。
 * 结果性质：在「双方互相在 top-K 内」的边集上按分数从高到低极大化，不追求全局最优，
 * 但保证：(a) 一人一 match；(b) 判定确定、可复现；(c) 高分配对优先成交。
 *
 * 分池（clusterPools）：城市 + 年龄段聚类，单池 30-150 人；超限按 userId 切分，
 * 不足 30 人只告警（undersized），不补假人。Gale-Shapley 需要「提议方/被提议方」
 * 两侧，本产品没有该天然划分，故用上面的确定性稳定贪心作为文档化替代。
 */

const { readConfig } = require('./constants.cjs');
const { normalizeCity } = require('./profile.cjs');
const { provinceOf } = require('../../core/constants.cjs');

/** 运营池规模（任务书：30-150 人/池）。仅做上限切分与下限告警，不补假人。 */
const POOL_MIN_SIZE = 30;
const POOL_MAX_SIZE = 150;

/**
 * 按「城市 + 年龄段」聚类分池（对应 kura 的离线分池思路，但不用 embedding）。
 * - 键 = `${city}|${ageBand}`，城市/年龄未知各自单独成池（后续 L0 会判 unknown）；
 * - 超过上限的簇按 userId 升序切成均衡的多个池（每池 ≤ maxSize），保证同输入同输出；
 * - 小于下限的池保留并标 `undersized`：宁可让小池参与匹配，也不塞假人凑数。
 *
 * @param {object[]} profiles 归一化画像
 * @param {{minSize?:number,maxSize?:number}} [options]
 * @returns {{pools:Array<{id:string,city:string|null,ageBand:string|null,members:object[],size:number,undersized:boolean}>,undersized:number,oversized:number}}
 */
function clusterPools(profiles, options = {}) {
  const minSize = Number.isFinite(options.minSize) ? Math.max(1, options.minSize) : POOL_MIN_SIZE;
  const maxSize = Number.isFinite(options.maxSize) ? Math.max(minSize, options.maxSize) : POOL_MAX_SIZE;
  const buckets = new Map();
  for (const profile of profiles) {
    const city = normalizeCity(profile.city) || '__unknown_city__';
    const ageBand = profile.ageBand || '__unknown_age__';
    const key = `${city}|${ageBand}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(profile);
  }

  const pools = [];
  let undersized = 0;
  let oversized = 0;
  for (const key of [...buckets.keys()].sort()) {
    const members = buckets.get(key).slice().sort((left, right) =>
      left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0);
    if (members.length > maxSize) oversized += 1;
    const chunkCount = Math.ceil(members.length / maxSize);
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = members.slice(index * maxSize, (index + 1) * maxSize);
      const [city, ageBand] = key.split('|');
      if (chunk.length < minSize) undersized += 1;
      pools.push({
        id: `${city}|${ageBand}|${index + 1}`,
        city: city === '__unknown_city__' ? null : city,
        ageBand: ageBand === '__unknown_age__' ? null : ageBand,
        members: chunk,
        size: chunk.length,
        undersized: chunk.length < minSize
      });
    }
  }
  return { pools, undersized, oversized };
}

/**
 * 按 `matching.pool_split` 分池（默认省份；`city`/`user` 为可选口径）。
 * 城市未知的单独一池（后续门控会判 unknown，不会成交）。
 * @param {object[]} profiles
 * @param {object} config
 * @returns {Map<string, object[]>}
 */
function splitPools(profiles, config = {}) {
  const mode = String(readConfig(config, 'matching.pool_split', 'province'));
  const pools = new Map();
  for (const profile of profiles) {
    const rawKey = mode === 'province'
      ? provinceOf(profile.city)
      : (mode === 'city' ? profile.city : profile.userId);
    const key = mode === 'city' ? (normalizeCity(rawKey) || '__unknown_city__') : String(rawKey);
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push(profile);
  }
  return pools;
}

/**
 * 稳定贪心匹配。
 * @param {object} input
 * @param {Map<string, Array<{userId:string, score:number}>>} input.byUser 每用户 top-K
 * @param {(aId:string,bId:string)=>string} [input.pairKey] 无序对键
 * @returns {{pairs:Array<{userA:string,userB:string,score:number,pairKey:string}>, unmatched:string[]}}
 */
function stableGreedy({ byUser, pairKey }) {
  const keyOf = typeof pairKey === 'function' ? pairKey : (left, right) => (left < right ? `${left}|${right}` : `${right}|${left}`);
  const rankOf = new Map();
  for (const [userId, list] of byUser.entries()) {
    const set = new Map();
    list.forEach((entry, index) => set.set(entry.userId, index));
    rankOf.set(userId, set);
  }

  const edges = [];
  const seen = new Set();
  for (const [userId, list] of byUser.entries()) {
    for (const entry of list) {
      const key = keyOf(userId, entry.userId);
      if (seen.has(key)) continue;
      // 必须双向都在对方 top-K 内，才算「互相有意」
      const reverse = rankOf.get(entry.userId);
      if (!reverse || !reverse.has(userId)) continue;
      seen.add(key);
      edges.push({
        pairKey: key,
        userA: userId < entry.userId ? userId : entry.userId,
        userB: userId < entry.userId ? entry.userId : userId,
        score: entry.score
      });
    }
  }

  edges.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.pairKey < right.pairKey ? -1 : left.pairKey > right.pairKey ? 1 : 0;
  });

  const matched = new Set();
  const pairs = [];
  for (const edge of edges) {
    if (matched.has(edge.userA) || matched.has(edge.userB)) continue;
    matched.add(edge.userA);
    matched.add(edge.userB);
    pairs.push(edge);
  }

  const unmatched = [...byUser.keys()].filter(userId => !matched.has(userId));
  return { pairs, unmatched };
}

module.exports = Object.freeze({
  splitPools,
  stableGreedy,
  clusterPools,
  POOL_MIN_SIZE,
  POOL_MAX_SIZE
});
