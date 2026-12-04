'use strict';

/**
 * 判据 / 话题选择（L3 分身对话编排器入口，纯函数）
 * ------------------------------------------------------------------
 * 真源：kb/data/criteria.json（32 条判据）/ kb/data/topics.json（26 话题），
 * 经 engines/dialogue/kb.cjs 读取；本模块不复制任何 kb 数据。
 *
 * pickCriteria(profileA, profileB, judgedIds, k)：
 *   - judgedIds 里已判过的判据绝不重复返回；
 *   - 只选 judge 枚举里能表达 unknown 的判据（unknown 不能默认通过）；
 *   - gate（硬门槛）最多 2 条，防止对话开场变成审讯；
 *   - 剩余名额按 weight_default 降序补齐，总数不会超过 k；
 *   - 没有任何可判判据时返回 { marker: 'insufficient_info' }，绝不返回"匹配成功"。
 *
 * nextTopic(stage, usedIds)：
 *   - 只返回未聊过的话题；
 *   - 当前阶段没有可用话题时按 S → V → R → X 推进；
 *   - V 阶段累计已覆盖 < 3 个话题时，绝不返回 R 阶段话题。
 *
 * 不调模型、不读时钟、不写库：同输入同输出。
 * 命名说明：本仓库 backend/ 为 ESM（backend/package.json type=module），
 * 业务模块统一用 .cjs 后缀；本文件即评审中约定的 criteria 模块。
 */

const kb = require('../engines/dialogue/kb.cjs');

const DEFAULT_K = 4;
const MAX_GATE_CRITERIA = 2;
const V_TOPICS_BEFORE_R = 3;
const STAGE_ORDER = Object.freeze(['S', 'V', 'R', 'X']);

const INSUFFICIENT_INFO = Object.freeze({
  marker: 'insufficient_info',
  reason: 'no_judgeable_criteria'
});

function toIdSet(ids) {
  const set = new Set();
  if (!Array.isArray(ids)) return set;
  for (const id of ids) {
    if (id === undefined || id === null) continue;
    set.add(String(id));
  }
  return set;
}

function byWeightDesc(left, right) {
  const lw = Number(left.weight_default);
  const rw = Number(right.weight_default);
  const l = Number.isFinite(lw) ? lw : 0;
  const r = Number.isFinite(rw) ? rw : 0;
  if (r !== l) return r - l;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function isGate(criterion) {
  return criterion && criterion.type === 'gate';
}

/** judge 枚举必须能表达 unknown：否则该判据无法遵守「unknown 不默认通过」。 */
function canExpressUnknown(criterion) {
  return String((criterion && criterion.judge) || '').includes('unknown');
}

/**
 * 选本次对话要判的判据。
 * @param {object} profileA 一方画像投影（当前不参与筛选，保留签名供后续按已回答字段跳过）
 * @param {object} profileB 另一方画像投影
 * @param {string[]} judgedIds 已经判过 / 已经问过的判据 id
 * @param {number} k 本次最多选几条（默认 4，上限 5）
 * @param {{candidates?: object[]}} options 内部选项：预过滤后的候选（供 plan.cjs 复用），不传则用全部 kb 判据
 * @returns {object[]|{marker:string,reason:string}}
 */
function pickCriteria(profileA, profileB, judgedIds, k = DEFAULT_K, options = {}) {
  void profileA;
  void profileB;
  const rawLimit = Number.isInteger(k) && k > 0 ? k : DEFAULT_K;
  const limit = Math.min(rawLimit, 5);
  const judged = toIdSet(judgedIds);
  const source = Array.isArray(options.candidates) ? options.candidates : kb.listCriteria();

  const candidates = source
    .filter((criterion) => criterion && criterion.id && !judged.has(String(criterion.id)))
    .filter(canExpressUnknown)
    .slice()
    .sort(byWeightDesc);

  const chosen = [];
  let gateCount = 0;
  for (const criterion of candidates) {
    if (chosen.length >= limit) break;
    if (isGate(criterion)) {
      if (gateCount >= MAX_GATE_CRITERIA) continue;
      gateCount += 1;
    }
    chosen.push(criterion);
  }

  if (chosen.length === 0) return Object.freeze({ ...INSUFFICIENT_INFO });
  return Object.freeze(chosen);
}

/** 统计 usedIds 里属于 V 阶段的话题数。 */
function countCoveredVTopics(usedIds) {
  let count = 0;
  for (const id of usedIds) {
    const topic = kb.getTopic(id);
    if (topic && topic.stage === 'V') count += 1;
  }
  return count;
}

/**
 * 下一轮该聊的话题。
 * @param {string} stage 当前阶段（S/V/R/X）
 * @param {string[]} usedIds 本场对话已经聊过的话题 id
 * @returns {object|null} 话题对象；没有可用话题时返回 null
 */
function nextTopic(stage, usedIds) {
  const used = toIdSet(usedIds);
  const startIndex = STAGE_ORDER.indexOf(String(stage));
  const from = startIndex >= 0 ? startIndex : 0;
  const vCovered = countCoveredVTopics(used);

  for (let index = from; index < STAGE_ORDER.length; index += 1) {
    const current = STAGE_ORDER[index];
    // V 还没聊够 3 个话题时，绝不进入 R（关系阶段不能提前）
    if (current === 'R' && vCovered < V_TOPICS_BEFORE_R) continue;
    const pool = kb.listTopics()
      .filter((topic) => topic.stage === current && !used.has(String(topic.id)))
      .slice()
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    if (pool.length > 0) return pool[0];
  }
  return null;
}

module.exports = Object.freeze({
  pickCriteria,
  nextTopic,
  INSUFFICIENT_INFO,
  DEFAULT_K,
  MAX_GATE_CRITERIA,
  V_TOPICS_BEFORE_R,
  STAGE_ORDER
});
