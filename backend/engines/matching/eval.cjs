'use strict';

/**
 * 离线评测：precision@3 + 同一对结果 3 次一致率。
 *
 * 指标口径（报告里必须一起说，不许只说数字）：
 *   - precision@3：对每个 anchor 取引擎排序前 3，命中「该见」标签的比例，按 slot 汇总；
 *     分母 = min(3, 该 anchor 的合格候选数)，被 L0 排除的候选不进分母（它们本来就不该被推）。
 *   - 一致率：同一对重复 3 次，score 与 reasons 的 JSON 完全一致的比例。
 * 数据集：fixtures/eval_50.json 的 50 对规则合成标注（含 5 条故意噪声）。
 * 这套指标测的是实现一致性，不是产品有效性，也不能替代真实用户验证。
 *
 * 复跑：`node backend/engines/matching/eval.cjs`
 *   低于阈值（precision@3 ≥ 0.80 且一致率 ≥ 0.80）时进程退出码为 1。
 */

const { toProfile } = require('./profile.cjs');
const { rankCandidates } = require('./candidates.cjs');
const { scorePair } = require('./pair-score.cjs');

function groupByAnchor(pairs) {
  const groups = new Map();
  for (const pair of pairs) {
    if (!groups.has(pair.anchorId)) groups.set(pair.anchorId, []);
    groups.get(pair.anchorId).push(pair);
  }
  return groups;
}

/**
 * @param {{pairs:Array, k?:number, repeats?:number, now?:Date, config?:object}} input
 */
function runEvaluation({ pairs, k = 3, repeats = 3, now = new Date('2026-12-07T00:00:00Z'), config = {} }) {
  if (!Array.isArray(pairs) || pairs.length === 0) throw new TypeError('pairs required');
  const groups = groupByAnchor(pairs);

  let hits = 0;
  let slots = 0;
  const perAnchor = [];

  for (const [anchorId, group] of groups.entries()) {
    const anchor = toProfile(group[0].anchor, { now });
    const pool = group.map(item => toProfile(item.candidate, { now }));
    const labels = new Map(group.map(item => [item.candidateId, item.label]));
    const ranked = rankCandidates({ profile: anchor, pool, k: Math.max(8, pool.length), config });
    const top = ranked.slice(0, k);
    const denominator = Math.min(k, Math.max(ranked.length, 1));
    let anchorHits = 0;
    for (const item of top) {
      if (labels.get(item.userId) === 'meet') anchorHits += 1;
    }
    hits += anchorHits;
    slots += denominator;
    perAnchor.push({
      anchorId,
      ranked: ranked.map(item => item.userId),
      top: top.map(item => item.userId),
      eligible: ranked.length,
      hits: anchorHits,
      precision: Number((anchorHits / denominator).toFixed(4)),
      gatedOut: pool.length - ranked.length
    });
  }

  let consistent = 0;
  let unstablePairs = [];
  for (const pair of pairs) {
    const signatures = new Set();
    for (let index = 0; index < repeats; index += 1) {
      const a = toProfile(pair.anchor, { now });
      const b = toProfile(pair.candidate, { now });
      const result = scorePair({ a, b, config });
      signatures.add(JSON.stringify({ score: result.score, reasons: result.reasons, eligible: result.eligible }));
    }
    if (signatures.size === 1) consistent += 1;
    else unstablePairs.push({ anchorId: pair.anchorId, candidateId: pair.candidateId, variants: signatures.size });
  }

  return {
    pairCount: pairs.length,
    k,
    repeats,
    precisionAt3: Number((hits / Math.max(1, slots)).toFixed(4)),
    slots,
    hits,
    consistency: Number((consistent / pairs.length).toFixed(4)),
    unstablePairs,
    perAnchor,
    notes: {
      labelSource: 'rule-based synthetic with 5 deliberate flips',
      precisionCap: 'with 5 flipped top candidates the ceiling is 25/30 ≈ 0.833',
      notEvidenceOf: 'product validity or real-world acceptance rate'
    }
  };
}

/** 验收阈值（任务书 §4）：precision@3 与同对重复 3 次一致率都 ≥ 0.8。 */
const THRESHOLDS = Object.freeze({ precisionAt3: 0.8, consistency: 0.8 });

/** 读取 50 对标注（JSON 为真源）。 */
function loadDataset() {
  const { buildEvalPairs } = require('./fixtures/eval_50.cjs');
  return buildEvalPairs();
}

/**
 * CLI：打印指标 JSON；低于阈值时退出码 1，便于 CI/人工复跑。
 * @param {{write?:Function, dataset?:{pairs:Array}}} [options]
 */
function main(options = {}) {
  const write = typeof options.write === 'function' ? options.write : text => process.stdout.write(text + '\n');
  const dataset = options.dataset || loadDataset();
  const result = runEvaluation({ pairs: dataset.pairs });
  const pass = result.precisionAt3 >= THRESHOLDS.precisionAt3 && result.consistency >= THRESHOLDS.consistency;
  write(JSON.stringify({
    ok: pass,
    thresholds: THRESHOLDS,
    precisionAt3: result.precisionAt3,
    consistency: result.consistency,
    pairCount: result.pairCount,
    slots: result.slots,
    hits: result.hits,
    unstablePairs: result.unstablePairs,
    perAnchor: result.perAnchor,
    notes: result.notes
  }, null, 2));
  return { ok: pass, result };
}

module.exports = Object.freeze({ runEvaluation, groupByAnchor, loadDataset, main, THRESHOLDS });

if (require.main === module) {
  const { ok } = main();
  if (!ok) process.exitCode = 1;
}
