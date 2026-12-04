'use strict';

/**
 * 判据/话题库读取（只读）。
 *
 * 真源：kb/data/criteria.json（32 条判据）、kb/data/topics.json（26 话题）。
 * 规则（kb/data/criteria.json 的 rules）：
 *   - 一次对话最多 5 条判据；
 *   - V 阶段全 unknown 不推进到 R；
 *   - unknown 一律不默认通过；累计 3 条 unknown → insufficient_info；
 *   - gate 类判据只做布尔过滤，A→B / B→A 独立计算。
 *
 * 本模块不做网络/DB 访问，进程内只解析一次。
 */

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', '..', '..', 'kb', 'data');
const CRITERIA_FILE = path.join(DATA_DIR, 'criteria.json');
const TOPICS_FILE = path.join(DATA_DIR, 'topics.json');

const CRITERION_ID = /^C\d{2}$/;
const TOPIC_ID = /^T\d{2}$/;

function loadJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

let cache = null;

function load() {
  if (cache) return cache;
  const criteriaDoc = loadJson(CRITERIA_FILE);
  const topicsDoc = loadJson(TOPICS_FILE);

  if (!Array.isArray(criteriaDoc.criteria) || !Array.isArray(topicsDoc.topics)) {
    throw new Error('kb data malformed: criteria/topics arrays missing');
  }
  for (const item of criteriaDoc.criteria) {
    if (!CRITERION_ID.test(String(item.id))) throw new Error(`invalid criterion id: ${item.id}`);
  }
  for (const item of topicsDoc.topics) {
    if (!TOPIC_ID.test(String(item.id))) throw new Error(`invalid topic id: ${item.id}`);
  }

  const criteriaById = new Map(criteriaDoc.criteria.map(item => [item.id, Object.freeze({ ...item })]));
  const topicsById = new Map(topicsDoc.topics.map(item => [item.id, Object.freeze({ ...item })]));

  cache = {
    criteriaVersion: criteriaDoc.version,
    topicsVersion: topicsDoc.version,
    criteriaRules: Object.freeze([...(criteriaDoc.rules || [])]),
    topicRules: Object.freeze([...(topicsDoc.rules || [])]),
    criteria: Object.freeze(criteriaDoc.criteria.map(item => Object.freeze({ ...item }))),
    topics: Object.freeze(topicsDoc.topics.map(item => Object.freeze({ ...item }))),
    criteriaById,
    topicsById
  };
  return cache;
}

function listCriteria() {
  return load().criteria;
}

function getCriterion(id) {
  return load().criteriaById.get(id) || null;
}

function hasCriterion(id) {
  return load().criteriaById.has(id);
}

function listTopics() {
  return load().topics;
}

function getTopic(id) {
  return load().topicsById.get(id) || null;
}

/** 按 SVR 阶段取话题；sensitive 上限用于「关系还没到就别说太重的话题」。 */
function topicsForStage(stage, { maxSensitive = 1 } = {}) {
  return listTopics().filter(topic => topic.stage === stage && Number(topic.sensitive) <= maxSensitive);
}

/** 判据按 V→R（S 阶段没有判据）优先、gate 优先、权重降序、id 升序排序。 */
function orderedCriteria() {
  const stageRank = { S: 0, V: 1, R: 2 };
  const typeRank = { gate: 0, resolvable: 1, permanent: 2 };
  return listCriteria().slice().sort((left, right) => {
    const stage = (stageRank[left.svr_stage] ?? 9) - (stageRank[right.svr_stage] ?? 9);
    if (stage !== 0) return stage;
    const type = (typeRank[left.type] ?? 9) - (typeRank[right.type] ?? 9);
    if (type !== 0) return type;
    const weight = Number(right.weight_default) - Number(left.weight_default);
    if (weight !== 0) return weight;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

function meta() {
  const data = load();
  return {
    criteriaVersion: data.criteriaVersion,
    topicsVersion: data.topicsVersion,
    criteriaCount: data.criteria.length,
    topicCount: data.topics.length,
    criteriaRules: data.criteriaRules,
    topicRules: data.topicRules
  };
}

module.exports = Object.freeze({
  listCriteria,
  getCriterion,
  hasCriterion,
  listTopics,
  getTopic,
  topicsForStage,
  orderedCriteria,
  meta,
  CRITERION_ID,
  TOPIC_ID
});
