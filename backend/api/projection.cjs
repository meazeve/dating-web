'use strict';

/**
 * 隐私投影（Lane D 的服务端兜底）
 * 契约：MVP_CONTRACT.md §5.1
 * 即使仓储/引擎返回了多余字段，投影也只放行白名单键；
 * gender / birth_date / gender_preference 永不出现在对方投影中。
 */

const PEER_CARD_KEYS = Object.freeze(['userId', 'displayName', 'ageBand', 'city', 'photos', 'revealed']);
const PEER_AFTER_MUTUAL_KEYS = Object.freeze([
  'userId',
  'displayName',
  'ageBand',
  'city',
  'photos',
  'revealed',
  'heightCm',
  'educationLevel',
  'occupation',
  'relationshipStatus',
  'wantsKids',
  'bioText',
  'expectText',
  'tags',
  'lastActiveAt'
]);

const SENSITIVE_KEYS = Object.freeze([
  'gender',
  'birthDate',
  'birth_date',
  'genderPreference',
  'gender_preference'
]);

function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      out[key] = obj[key];
    }
  }
  return out;
}

/** 去掉任何高敏字段（大小写与蛇形都覆盖）。 */
function stripSensitive(projection) {
  if (!projection || typeof projection !== 'object') return {};
  const out = Object.assign({}, projection);
  for (const key of Object.keys(out)) {
    if (SENSITIVE_KEYS.includes(key) || SENSITIVE_KEYS.includes(key.toLowerCase())) {
      delete out[key];
    }
  }
  delete out.email;
  return out;
}

/**
 * @param {object|null} projection 仓储返回的 PeerProjection
 * @param {{revealed?:boolean}} [opts]
 */
function sanitizePeerProjection(projection, opts) {
  const options = opts || {};
  const safe = stripSensitive(projection);
  const revealed = Boolean(options.revealed !== undefined ? options.revealed : safe.revealed);
  const keys = revealed ? PEER_AFTER_MUTUAL_KEYS : PEER_CARD_KEYS;
  const out = pick(safe, keys);
  out.revealed = revealed;
  if (!Array.isArray(out.photos)) out.photos = [];
  return out;
}

module.exports = {
  PEER_CARD_KEYS,
  PEER_AFTER_MUTUAL_KEYS,
  SENSITIVE_KEYS,
  stripSensitive,
  sanitizePeerProjection
};
