'use strict';

/**
 * 50 对合成标注（该见 / 不该见）。
 *
 * 口径必须说清楚（不要读成「已验证」）：
 *   - 这是**规则生成**的合成集（`eval_50.json` 为落盘真源），不是真实用户行为标注；
 *   - 标签规则 = 门控可过 + 城市一致 + 至少 1 个共同标签 + 婚育不冲突，独立于引擎代码另写一遍；
 *   - 为了让指标不是自证成立，故意注入 5 条**标签噪声**（把 5 个高分候选的标签翻成「不该见」），
 *     所以 precision@3 的理论上限是 25/30 ≈ 0.833，而不是 1.0；
 *   - 结构：10 个 anchor × 5 个候选 = 50 对。每个 anchor 有 3 个正例、2 个负例
 *     （其中 1 个负例是城市不符，会被 L0 直接排除；另 1 个是「门控能过但画像不像」）。
 *
 * 这套集子测的是「门控 + 排序 + 候选过滤是否按设计工作」，不能证明产品有效性。
 */

const fs = require('node:fs');
const path = require('node:path');

const { makeProfile } = require('../testing/fake-repositories.cjs');

const ANCHOR_COUNT = 10;
const CANDIDATES_PER_ANCHOR = 5;
const NOISE_ANCHORS = 5;
const FIXTURE_FILE = path.join(__dirname, 'eval_50.json');

const TAG_POOL = Object.freeze({
  primary: ['爬山', '咖啡', '读诗'],
  secondary: ['徒步', '烘焙', '摄影'],
  unrelated: ['剧本杀', '电竞', '夜店']
});

function anchorProfile(index) {
  const female = index % 2 === 0;
  const gender = female ? 'female' : 'male';
  return makeProfile({
    userId: `anchor-${index}`,
    reviewStatus: gender === 'male' ? 'approved' : 'not_required',
    tags: [...TAG_POOL.primary],
    answeredCount: 18,
    fields: {
      display_name: `anchor-${index}`,
      gender,
      birth_date: female ? '1996-04-12' : '1993-09-03',
      city: '上海',
      height_cm: female ? 165 : 178,
      education_level: 'master',
      occupation: '产品经理',
      relationship_status: ['long_term', 'marriage'],
      wants_kids: 'yes',
      bio_text: '',
      expect_text: '',
      gender_preference: female ? ['male'] : ['female']
    },
    prefs: {}
  });
}

function candidateProfile(index, slot) {
  const female = index % 2 === 0 ? false : true; // 与 anchor 取向互补
  const gender = female ? 'female' : 'male';
  const userId = `cand-${index}-${slot}`;
  const base = {
    display_name: userId,
    gender,
    birth_date: female ? '1995-06-20' : '1992-02-18',
    city: '上海',
    height_cm: female ? 166 : 180,
    education_level: 'master',
    occupation: '产品经理',
    relationship_status: ['long_term'],
    wants_kids: 'yes',
    bio_text: '',
    expect_text: '',
    gender_preference: female ? ['male'] : ['female']
  };

  if (slot === 0) {
    // 正例：高相似
    return makeProfile({ userId, reviewStatus: gender === 'male' ? 'approved' : 'not_required', tags: [...TAG_POOL.primary, '徒步'], answeredCount: 16, fields: base });
  }
  if (slot === 1) {
    // 正例：中等相似
    return makeProfile({ userId, reviewStatus: gender === 'male' ? 'approved' : 'not_required', tags: ['爬山', '烘焙'], answeredCount: 12, fields: base });
  }
  if (slot === 2) {
    // 正例：低相似但门控能过
    return makeProfile({
      userId,
      reviewStatus: gender === 'male' ? 'approved' : 'not_required',
      tags: ['爬山'],
      answeredCount: 12,
      fields: { ...base, education_level: 'bachelor', occupation: '销售' }
    });
  }
  if (slot === 3) {
    // 负例：城市不符（L0 直接排除）
    return makeProfile({
      userId,
      reviewStatus: gender === 'male' ? 'approved' : 'not_required',
      tags: [...TAG_POOL.primary],
      answeredCount: 16,
      fields: { ...base, city: '北京' }
    });
  }
  // 负例：门控能过但画像不像（无共同标签、关系期待偏轻、婚育开放）
  return makeProfile({
    userId,
    reviewStatus: gender === 'male' ? 'approved' : 'not_required',
    tags: [...TAG_POOL.unrelated],
    answeredCount: 10,
    fields: { ...base, relationship_status: ['casual'], wants_kids: 'maybe', education_level: 'high_school' }
  });
}

/** 独立于引擎实现的标注规则（只用来给合成集贴标签）。 */
function labelPair(anchor, candidate) {
  const a = anchor.fields;
  const b = candidate.fields;
  const gateOk =
    (a.gender_preference || []).includes(b.gender) &&
    (b.gender_preference || []).includes(a.gender) &&
    a.city === b.city &&
    !(a.wants_kids === 'yes' && b.wants_kids === 'no') &&
    (a.relationship_status || []).some(item => (b.relationship_status || []).includes(item));
  const sharedTags = (anchor.tags || []).filter(tag => (candidate.tags || []).includes(tag));
  return gateOk && sharedTags.length >= 1 ? 'meet' : 'no_meet';
}

/**
 * 读取落盘的 50 对标注（fixtures/eval_50.json）。
 * JSON 缺失时回落到同目录生成器，保证测试可独立运行；两者内容一致。
 * @returns {{pairs:Array<{anchorId:string, candidateId:string, anchor:object, candidate:object, label:string, noisy:boolean}>, meta:object}}
 */
function buildEvalPairs() {
  if (fs.existsSync(FIXTURE_FILE)) {
    const doc = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
    if (!Array.isArray(doc.pairs) || doc.pairs.length === 0) {
      throw new Error('eval_50.json malformed: pairs array missing');
    }
    return {
      pairs: doc.pairs,
      meta: { ...(doc.meta || {}), pairCount: doc.pairs.length, source: 'fixtures/eval_50.json' }
    };
  }
  return generateEvalPairs();
}

/** 原始生成器（仅用于重建 JSON；测试/评测默认读 JSON）。 */
function generateEvalPairs() {
  const pairs = [];
  for (let index = 0; index < ANCHOR_COUNT; index += 1) {
    const anchor = anchorProfile(index);
    for (let slot = 0; slot < CANDIDATES_PER_ANCHOR; slot += 1) {
      const candidate = candidateProfile(index, slot);
      let label = labelPair(anchor, candidate);
      let noisy = false;
      // 标签噪声：前 5 个 anchor 的最高分候选被翻成「不该见」
      if (slot === 0 && index < NOISE_ANCHORS) {
        label = 'no_meet';
        noisy = true;
      }
      pairs.push({ anchorId: anchor.userId, candidateId: candidate.userId, anchor, candidate, label, noisy });
    }
  }
  return {
    pairs,
    meta: {
      pairCount: pairs.length,
      anchorCount: ANCHOR_COUNT,
      candidatesPerAnchor: CANDIDATES_PER_ANCHOR,
      noisyLabels: NOISE_ANCHORS,
      positives: pairs.filter(item => item.label === 'meet').length,
      labelSource: 'rule-based synthetic (gate + shared tag), with 5 deliberate flips'
    }
  };
}

module.exports = Object.freeze({
  buildEvalPairs,
  generateEvalPairs,
  labelPair,
  FIXTURE_FILE,
  ANCHOR_COUNT,
  CANDIDATES_PER_ANCHOR,
  NOISE_ANCHORS
});
