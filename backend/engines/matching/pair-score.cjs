'use strict';

/**
 * 双向分数：L0 门控 + L2 相似度 + 几何平均。
 *
 * 打分本身**不再实现一遍**：最终分数由 backend/matching/score.cjs 的
 * `scoreMatch({gates, desires})` 计算（只复用、不修改），本模块只负责把
 * 「双向门控状态」和「双向意愿分」喂进去，并产出可审计的逐项理由。
 *
 * 纯函数：不读时间、不读 DB、不调模型、不用随机数。同一输入必得同一输出。
 */

const { scoreMatch } = require('../../matching/score.cjs');
const { evaluateDirection } = require('./gate.cjs');
const { similarity, desireFromSimilarity } = require('./similarity.cjs');
const { GATE_RESULT } = require('./constants.cjs');

const RELATIONSHIP_LABELS = Object.freeze({
  casual: '轻松相处',
  short_term: '短期关系',
  long_term: '长期关系',
  marriage: '以结婚为前提',
  open: '开放式关系'
});

const KIDS_LABELS = Object.freeze({
  yes: '想要孩子',
  no: '不要孩子',
  maybe: '孩子的事还可以谈',
  undecided: '还没想好孩子的事'
});

function pairKey(userIdA, userIdB) {
  return userIdA < userIdB ? `${userIdA}|${userIdB}` : `${userIdB}|${userIdA}`;
}

function reason(kind, text, evidence) {
  return Object.freeze({ kind, text, evidence: Object.freeze(evidence || {}) });
}

function gateFailureSummary(gate, directionLabel) {
  const failed = gate.checks.filter(item => item.status !== GATE_RESULT.PASS);
  return failed.map(item => `${directionLabel}:${item.check}:${item.code}`);
}

/**
 * @param {{a:object, b:object, config?:object, options?:{strictGender?:boolean, minConfidence?:number}}} input
 * @returns {object} 双向打分结果（含审计）
 */
function scorePair({ a, b, config = {}, options = {} }) {
  if (!a || !b || !a.userId || !b.userId) throw new TypeError('scorePair requires two normalized profiles');
  if (a.userId === b.userId) throw new TypeError('cannot score a pair with itself');

  const gateA2B = evaluateDirection(a, b, {
    direction: 'a2b',
    strictGender: options.strictGender,
    minConfidence: options.minConfidence
  });
  const gateB2A = evaluateDirection(b, a, {
    direction: 'b2a',
    strictGender: options.strictGender,
    minConfidence: options.minConfidence
  });

  const sim = similarity(a, b, config);
  // 方向性意愿：A 想见 B 的分数取决于「B 的资料完整度」（我还不够了解你，不该给高分）。
  const desireA2B = desireFromSimilarity(sim.score, b, config);
  const desireB2A = desireFromSimilarity(sim.score, a, config);

  const result = scoreMatch({
    gates: [gateA2B.status, gateB2A.status],
    desires: [desireA2B.desire, desireB2A.desire]
  });

  const reasons = buildReasons({ a, b, sim, gates: [gateA2B, gateB2A], desires: [desireA2B, desireB2A] });

  return Object.freeze({
    pairKey: pairKey(a.userId, b.userId),
    userA: a.userId < b.userId ? a.userId : b.userId,
    userB: a.userId < b.userId ? b.userId : a.userId,
    eligible: result.eligible,
    score: result.score,
    gates: Object.freeze({
      a2b: Object.freeze({ status: gateA2B.status, checks: gateA2B.checks }),
      b2a: Object.freeze({ status: gateB2A.status, checks: gateB2A.checks })
    }),
    desires: Object.freeze({
      a2b: desireA2B.desire,
      b2a: desireB2A.desire,
      confidence: Object.freeze({ a2b: desireA2B.confidence, b2a: desireB2A.confidence }),
      signalCount: Object.freeze({ a2b: desireA2B.signalCount, b2a: desireB2A.signalCount })
    }),
    similarity: Object.freeze({ score: sim.score, contributions: sim.contributions, coverage: sim.coverage }),
    audit: Object.freeze({
      formula: 'sqrt(desire_a2b * desire_b2a), gates must both be pass',
      scoreModule: 'backend/matching/score.cjs',
      gateFailures: [
        ...gateFailureSummary(gateA2B, 'a2b'),
        ...gateFailureSummary(gateB2A, 'b2a')
      ]
    }),
    reasons
  });
}

/**
 * 3-5 条可追溯理由。禁止「很优秀 / 感觉挺合适」这类不可追溯形容，
 * 也禁止出现 gender / birth_date / gender_preference 的取值。
 */
function buildReasons({ a, b, sim, gates, desires }) {
  const out = [];

  if (a.city && a.city === b.city) {
    out.push(reason('hard', `你们都在${a.city}`, { field: 'city' }));
  }

  const sharedRelationship = a.relationshipStatus.filter(item => b.relationshipStatus.includes(item));
  if (sharedRelationship.length) {
    const label = RELATIONSHIP_LABELS[sharedRelationship[0]] || sharedRelationship[0];
    out.push(reason('common', `你俩都写了「${label}」`, { field: 'relationship_status' }));
  }

  const sharedTags = a.tags.filter(tag => b.tags.includes(tag));
  if (sharedTags.length) {
    out.push(reason('common', `共同标签：${sharedTags.slice(0, 3).join('、')}`, { field: 'tags', values: sharedTags.slice(0, 3) }));
  }

  if (a.wantsKids && a.wantsKids === b.wantsKids) {
    out.push(reason('common', `在「${KIDS_LABELS[a.wantsKids] || '孩子的事'}」上说法一致`, { field: 'wants_kids' }));
  }

  const topContribution = sim.contributions
    .filter(item => item.value !== null && item.weighted > 0)
    .sort((x, y) => y.weighted - x.weighted)[0];
  if (topContribution) {
    out.push(reason('similarity', `画像相似度 ${sim.score.toFixed(2)}，主要来自「${topContribution.key}」`, {
      field: topContribution.key,
      similarity: Number(sim.score.toFixed(4))
    }));
  }

  const gateLabels = {
    gender: '性别取向',
    age_preference: '年龄范围',
    city: '城市',
    relationship: '关系期待',
    kids: '婚育',
    age_minor: '成年'
  };
  const failedChecks = gates.flatMap(gate => gate.checks.filter(item => item.status !== GATE_RESULT.PASS));
  for (const item of failedChecks.slice(0, 2)) {
    const label = gateLabels[item.check] || item.check;
    out.push(reason('hard', `${label}这一项对不上（${item.code}）`, { check: item.check, code: item.code }));
  }

  // 一个不确定性：资料覆盖不全或某方向置信度低时明确说「还看不准」，不硬凑理由。
  const missing = sim.contributions.filter(item => item.value === null).map(item => item.key);
  if (missing.length) {
    out.push(reason('uncertainty', `还有 ${missing.length} 项资料缺失（${missing.join('、')}），这部分还看不准`, {
      fields: missing
    }));
  } else if (Math.min(...desires.map(item => item.confidence)) < 0.6) {
    out.push(reason('uncertainty', '其中一方资料还比较少，画像分偏保守', { field: 'answered_count' }));
  }

  if (out.length === 0) {
    out.push(reason('similarity', `画像相似度 ${sim.score.toFixed(2)}`, { field: 'similarity' }));
  }

  return Object.freeze(out.slice(0, 5));
}

module.exports = Object.freeze({ scorePair, buildReasons, pairKey, RELATIONSHIP_LABELS, KIDS_LABELS });
