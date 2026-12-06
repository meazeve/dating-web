'use strict';

/**
 * L2 画像相似度（无 embedding、无 47 维向量、无训练）。
 *
 * 依据 docs/双向匹配打分算法设计.md §3「冷启动退化版」：
 *   look_A · who_B  →  A 的理想型字段 × B 的画像字段 的加权匹配度
 * 这里实现为：标签 Jaccard + 分档字段相似度 的加权和，权重可配（LOCAL_CONFIG_DEFAULTS）。
 *
 * 置信权重（duolicious）：
 *   w(n) = ln(ln(n+1)+1) / ln(ln(251)+1)，clip 到 [0,1]
 *   n = 已回答信号数（12 字段 + 2×标签，见 PENDING_CONTRACT 说明）。
 *
 * 与文档公式的**故意差异**：文档写 desire = sigmoid(w·sim·2)。由于 sim∈[0,1] 且 w≤1，
 * sigmoid 会把低置信用户压回 0.5（中性），反而**抬高**冷启动用户的分数。这里改为乘性收缩
 *   desire = sim × (0.5 + 0.5·w)
 * 单调、值域仍是 [0,1]，且「同等相似度下答得少的人分数一定更低」，符合文档的验收意图。
 */

const { EDUCATION_LEVELS, DERIVED_FIELDS, provinceOf } = require('../../core/constants.cjs');
const { readConfig } = require('./constants.cjs');

const AGE_BANDS = DERIVED_FIELDS[0].examples;
const SATURATION = 251;
const WEIGHT_DENOMINATOR = Math.log(Math.log(SATURATION) + 1);

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * 置信权重 w(n)。
 * @param {number} n 已回答信号数
 * @param {{saturation?:number}} [opts]
 */
function confidenceWeight(n, opts = {}) {
  const saturation = Number.isFinite(opts.saturation) ? Math.max(2, opts.saturation) : SATURATION;
  const count = Number.isFinite(n) ? Math.max(0, n) : 0;
  const denominator = Math.log(Math.log(saturation) + 1);
  if (!(denominator > 0)) return 0;
  return clamp01(Math.log(Math.log(count + 1) + 1) / denominator);
}

/** 标签 Jaccard；空集合返回 null（不参与加权，避免重复惩罚）。 */
function tagSimilarity(tagsA, tagsB) {
  if (!tagsA.length || !tagsB.length) return null;
  const setA = new Set(tagsA);
  const setB = new Set(tagsB);
  let intersection = 0;
  for (const tag of setA) if (setB.has(tag)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? null : intersection / union;
}

function relationshipSimilarity(a, b) {
  if (!a.length || !b.length) return null;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) if (setB.has(item)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? null : intersection / union;
}

function kidsSimilarity(a, b) {
  if (!a || !b) return null;
  const open = value => value === 'maybe' || value === 'undecided';
  if (a === b) return 1;
  if (open(a) || open(b)) return 0.6;
  return 0;
}

function educationSimilarity(a, b) {
  if (!a || !b) return null;
  const ia = EDUCATION_LEVELS.indexOf(a);
  const ib = EDUCATION_LEVELS.indexOf(b);
  if (ia < 0 || ib < 0) return null; // prefer_not_to_say / 未知不参与
  const span = EDUCATION_LEVELS.length - 2; // 排除 prefer_not_to_say
  return clamp01(1 - Math.abs(ia - ib) / Math.max(1, span));
}

function occupationSimilarity(a, b) {
  if (!a || !b) return null;
  if (a === b) return 1;
  const tokens = value => value.toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean);
  const setA = new Set(tokens(a));
  const setB = new Set(tokens(b));
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  if (intersection === 0) return 0;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function heightSimilarity(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return clamp01(1 - Math.abs(a - b) / 30);
}

function ageBandSimilarity(a, b) {
  if (!a || !b) return null;
  const ia = AGE_BANDS.indexOf(a);
  const ib = AGE_BANDS.indexOf(b);
  if (ia < 0 || ib < 0) return null;
  return clamp01(1 - Math.abs(ia - ib) / (AGE_BANDS.length - 1));
}

function citySimilarity(a, b) {
  if (!a || !b) return null;
  if (a === b) return 1;
  /* 产品确认 2026-12-06：城市只是软打分；同省给中间值，跨省 0。 */
  return provinceOf(a) === provinceOf(b) ? 0.6 : 0;
}

/**
 * @param {object} a 归一化画像
 * @param {object} b 归一化画像
 * @param {object} [config]
 * @returns {{score:number, contributions:Array<{key:string,weight:number,value:number|null,weighted:number}>, coverage:number}}
 */
function similarity(a, b, config = {}) {
  const configured = readConfig(config, 'matching.similarity_weights', null) || {};
  const weights = {
    tags: Number(configured.tags ?? 0.3),
    city: Number(configured.city ?? 0.12),
    relationship: Number(configured.relationship ?? 0.15),
    kids: Number(configured.kids ?? 0.13),
    education: Number(configured.education ?? 0.08),
    occupation: Number(configured.occupation ?? 0.07),
    height: Number(configured.height ?? 0.05),
    age_band: Number(configured.age_band ?? 0.1)
  };

  const parts = [
    { key: 'tags', weight: weights.tags, value: tagSimilarity(a.tags, b.tags) },
    { key: 'city', weight: weights.city, value: citySimilarity(a.city, b.city) },
    { key: 'relationship', weight: weights.relationship, value: relationshipSimilarity(a.relationshipStatus, b.relationshipStatus) },
    { key: 'kids', weight: weights.kids, value: kidsSimilarity(a.wantsKids, b.wantsKids) },
    { key: 'education', weight: weights.education, value: educationSimilarity(a.education, b.education) },
    { key: 'occupation', weight: weights.occupation, value: occupationSimilarity(a.occupation, b.occupation) },
    { key: 'height', weight: weights.height, value: heightSimilarity(a.heightCm, b.heightCm) },
    { key: 'age_band', weight: weights.age_band, value: ageBandSimilarity(a.ageBand, b.ageBand) }
  ];

  // 缺数据的分项不按 0 计（那会二次惩罚资料不全），而是从分母里剔除。
  let weightSum = 0;
  let total = 0;
  const contributions = parts.map(part => {
    const value = part.value;
    const usable = Number.isFinite(value) && part.weight > 0;
    if (usable) {
      weightSum += part.weight;
      total += part.weight * value;
    }
    return {
      key: part.key,
      weight: part.weight,
      value: Number.isFinite(value) ? value : null,
      weighted: usable ? part.weight * value : 0
    };
  });

  const score = weightSum === 0 ? 0 : clamp01(total / weightSum);
  return { score, contributions, coverage: weightSum };
}

/** 已回答信号数：字段数 + tagSignalWeight × 标签数。 */
function signalCount(profile, config = {}) {
  const tagWeight = Number(readConfig(config, 'matching.tag_signal_weight', 2));
  return profile.answeredCount + (Number.isFinite(tagWeight) ? tagWeight : 2) * profile.tags.length;
}

/**
 * 方向性意愿分（A 多想见 B）：sim 来自双向相似度，再按 **B 的资料置信度** 收缩。
 * @returns {{desire:number, similarity:number, confidence:number, signalCount:number}}
 */
function desireFromSimilarity(sim, targetProfile, config = {}) {
  const saturation = Number(readConfig(config, 'matching.confidence_saturation', SATURATION));
  const n = signalCount(targetProfile, config);
  const w = confidenceWeight(n, { saturation });
  return {
    desire: clamp01(sim * (0.5 + 0.5 * w)),
    similarity: sim,
    confidence: w,
    signalCount: n
  };
}

module.exports = Object.freeze({
  confidenceWeight,
  similarity,
  desireFromSimilarity,
  signalCount,
  tagSimilarity,
  kidsSimilarity,
  clamp01,
  AGE_BANDS
});
