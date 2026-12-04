'use strict';

/**
 * KB 判据/话题读取（Lane B，只读）
 * ------------------------------------------------------------------
 * 数据源：kb/data/criteria.json、kb/data/topics.json（契约 §3 只读真源）。
 * 这里只做「按阶段挑选」并给出可直接用于追问的句子；
 * 不复制判据文案，也不自造判据 ID。
 *
 * 文件缺失时不抛错（降级为空列表），避免 onboarding 引擎被 KB 的落盘状态绑死。
 */

const fs = require('node:fs');
const path = require('node:path');

const KB_DIR = path.resolve(__dirname, '../../../kb/data');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(KB_DIR, file), 'utf8'));
  } catch (error) {
    return null;
  }
}

let cache = null;

function load() {
  if (cache) return cache;
  const criteriaDoc = readJson('criteria.json');
  const topicsDoc = readJson('topics.json');
  cache = {
    criteria: Array.isArray(criteriaDoc && criteriaDoc.criteria) ? criteriaDoc.criteria : [],
    topics: Array.isArray(topicsDoc && topicsDoc.topics) ? topicsDoc.topics : [],
    criteriaVersion: (criteriaDoc && criteriaDoc.version) || null,
    topicsVersion: (topicsDoc && topicsDoc.version) || null
  };
  return cache;
}

/** onboarding 阶段 → SVR 话题阶段：S0/S1 用 S（破冰/刺激），S2 用 V（价值），S3 用 R（角色）。 */
const STAGE_MAP = Object.freeze({
  S0_opening: 'S',
  S1_self: 'S',
  S2_expect: 'V',
  S3_gaps: 'R'
});

function topicsForState(state, limit) {
  const stage = STAGE_MAP[state];
  if (!stage) return [];
  return load().topics
    .filter(topic => topic && topic.stage === stage && topic.sensitive !== 2)
    .slice(0, limit || 3);
}

function criteriaForState(state, limit) {
  const stage = STAGE_MAP[state];
  if (!stage) return [];
  return load().criteria
    .filter(item => item && item.svr_stage === stage && item.type !== 'gate')
    .slice(0, limit || 3);
}

/**
 * 取一条可直接说出口的追问（S3 缺口追问用）。
 * 优先话题 opener；话题库缺失时返回 null，由调用方退回字段问题模板。
 */
function pickProbe(state, seed) {
  const topics = topicsForState(state, 3);
  if (topics.length === 0) return null;
  const idx = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) % topics.length : 0;
  const topic = topics[idx];
  return {
    id: topic.id,
    stage: topic.stage,
    theme: topic.theme,
    opener: topic.opener,
    followups: Array.isArray(topic.followups) ? topic.followups.slice(0, 2) : [],
    signal: topic.signal || null
  };
}

function version() {
  const loaded = load();
  return { criteriaVersion: loaded.criteriaVersion, topicsVersion: loaded.topicsVersion };
}

/**
 * 给 system prompt 的判据/话题引用：只给 ID + 主题，不给判据原文（避免被念给用户）。
 * KB 缺失时返回「无」，不阻断 onboarding。
 */
function promptRefs(state, limit) {
  const criteria = criteriaForState(state, limit || 3)
    .map(item => `${item.id}(${item.group || item.svr_stage || '-'}/${item.type || '-'})`)
    .join('、');
  const topics = topicsForState(state, limit || 3)
    .map(topic => `${topic.id}(${topic.theme || '-'})`)
    .join('、');
  return { criteria: criteria || '无', topics: topics || '无' };
}

module.exports = Object.freeze({ STAGE_MAP, topicsForState, criteriaForState, pickProbe, promptRefs, version });
