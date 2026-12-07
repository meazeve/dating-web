'use strict';

/**
 * 中文规则抽取 + LLM 注入合并（Lane B）
 * ------------------------------------------------------------------
 * 原则（契约 §5/§11.2 + kb/README 的「宁可少 100 条，不要多 1 条编的」）：
 *   1. 规则抽取优先；LLM 只做补充，且必须「有原话引用」才被接受。
 *   2. 没提到 → unknown；unknown 不算通过。
 *   3. 不编造：只给年龄/年份时 birth_date 记 pending，不猜月日。
 *   4. LLM 非法枚举/幻觉引用 → 丢弃，不写草稿。
 */

const constants = require('../../core/constants.cjs');
const { POLICY } = require('./policy.cjs');
const fieldsUtil = require('./fields.cjs');

const { FIELD_STATUSES, FIELD_TYPES, FIELD_SOURCES } = constants;

const CITY_LEXICON = Object.freeze([
  '北京', '上海', '广州', '深圳', '杭州', '成都', '重庆', '武汉', '西安', '南京',
  '天津', '苏州', '长沙', '郑州', '青岛', '宁波', '东莞', '无锡', '厦门', '福州',
  '合肥', '昆明', '济南', '大连', '沈阳', '哈尔滨', '长春', '石家庄', '太原', '南昌',
  '贵阳', '南宁', '兰州', '海口', '乌鲁木齐', '呼和浩特', '银川', '西宁', '拉萨', '珠海',
  '佛山', '中山', '惠州', '温州', '嘉兴', '绍兴', '常州', '南通', '扬州', '徐州',
  '烟台', '潍坊', '洛阳', '香港', '澳门', '台北', '昆山', '义乌'
]);

const OCCUPATION_SUFFIXES = Object.freeze([
  '产品经理', '项目经理', '程序员', '工程师', '设计师', '分析师', '研究员',
  '老师', '医生', '护士', '律师', '会计', '运营', '销售', '公务员', '编辑',
  '记者', '厨师', '建筑师', '顾问', '学生', '创业者', '自由职业者', '投资人',
  '翻译', '摄影师', '策划', 'HR', '码农', '主播', '自媒体', '个体户', '店主',
  '警察', '演员', '歌手', '作家', '画家', '插画师', '心理咨询师', '健身教练',
  '空乘', '导游', '司机', '美妆师', '理发师', '兽医', '药剂师', '审计'
]);

const NAME_STOPWORDS = new Set([
  '你好', '您好', '在', '嗯', '哦', '好的', '可以', '没有', '不知道',
  '女生', '男生', '女的', '男的', '女性', '男性', '是的', '对', '哈哈',
  '嗨', 'hi', 'hello', '不知道说什么', '随便'
]);

const GENDER_FEMALE = /(女生|女孩子|女孩|女的|女性|妹纸|妹子)/;
const GENDER_MALE = /(男生|男孩子|男孩|男的|男性|汉子|爷们)/;
const GENDER_NONBINARY = /(非二元|性别流动|non-?binary)/i;
const GENDER_UNDISCLOSED = /(性别(?:不想说|保密|不透露)|不透露性别|不想说性别)/;

function entry(key, value, confidence, quote, extra) {
  const d = fieldsUtil.emptyState(key);
  const state = {
    status: FIELD_STATUSES.ANSWERED,
    value,
    confidence,
    type: d.type,
    source: FIELD_SOURCES.AGENT_EXTRACT,
    quote: String(quote || '').slice(0, 2000)
  };
  return extra ? Object.assign(state, extra) : state;
}

function pendingEntry(key, quote, confidence) {
  const d = fieldsUtil.emptyState(key);
  return {
    status: FIELD_STATUSES.PENDING,
    confidence: confidence || POLICY.CONFIDENCE_GUESS,
    type: d.type,
    source: FIELD_SOURCES.AGENT_EXTRACT,
    quote: String(quote || '').slice(0, 2000)
  };
}

function isNegated(text, index) {
  const before = text.slice(Math.max(0, index - 4), index);
  return /(不是|非|并不|没有|别|不想)/.test(before);
}

function mask(text, matched) {
  if (!matched) return text;
  return text.replace(matched, '，');
}

function detectBoundary(content) {
  const text = String(content || '');
  for (const rule of POLICY.BOUNDARY_PATTERNS) {
    const m = rule.re.exec(text);
    if (m) return { topic: rule.topic, quote: m[0] };
  }
  return null;
}

function detectSkip(content) {
  return POLICY.SKIP_PATTERN.test(String(content || ''));
}

function userFactText(content) {
  return String(content || '').split(/([。！？!?；;\n])/).map(sentence => {
    let foreign = false;
    return sentence.split(/([，,])/).map(clause => {
      if (/^\s*(?:而?我(?:叫|是|在|住|的|本人|自己|平时|喜欢|身高|出生|做)|本人|其实我)/.test(clause)) foreign = false;
      if (/^\s*(?:你|您|他|她|对方|另一半|伴侣|对象|AI|助手|分身|刚才你|刚刚你|我(?:想找|想认识|希望|期待)|想找|想认识|希望对方|期待对方|理想(?:的)?对象)/i.test(clause)
        || /(?:喜欢|偏好|倾向|想找|想认识)[^。！？]{0,30}(?:男生|女生|男性|女性|男孩|女孩|男朋友|女朋友)/.test(clause)) foreign = true;
      if (/^\s*你可以叫我/.test(clause)) foreign = false;
      return foreign ? ' '.repeat(clause.length) : clause;
    }).join('');
  }).join('');
}

function explicitName(text) {
  const match = /(?:^|[，,。！？!?；;\n])\s*(?:就写)?(?:(?:我的)?(?:昵称|称呼|名字)(?:请用|请叫|就写|改为|改成|更正为|用|是|叫)?\s*[：:]?\s*([^，,。！？!?；;\n]+)|(?:你可以叫我|我叫|就叫我|叫我)\s*([^，,。！？!?；;\n]+))/.exec(text);
  if (!match) return null;
  const value = (match[1] || match[2]).trim().replace(/^(?:我叫|叫我)\s*/, '').replace(/^[「“"]|[」”"]$/g, '').replace(/(?:就行|就好|吧|呀|啦|哈|哦|呢)+$/, '').trim();
  if (!/^[\u4e00-\u9fa5A-Za-z0-9· _-]+(?:（[^（）\r\n]{1,20}）|\([^()\r\n]{1,20}\))?$/.test(value)) return null;
  if (detectSkip(value) || NAME_STOPWORDS.has(value.toLowerCase()) || !fieldsUtil.validateValue('display_name', value).ok) return null;
  return { value, quote: match[0] };
}

/**
 * 规则抽取。返回 {fields, notes}；fields 里只有用户明确说到的字段。
 * @param {string} content
 * @param {{state?:string, now?:Date}} [options]
 */
function extractRules(content, options = {}) {
  const source = String(content || '');
  const original = userFactText(source);
  const now = options.now instanceof Date ? options.now : new Date();
  const state = options.state;
  const out = Object.create(null);
  const notes = [];
  let work = original;

  const put = (key, stateValue, matched) => {
    if (out[key]) return;
    out[key] = stateValue;
    if (matched) work = mask(work, matched);
  };

  // 1. 称呼
  const named = explicitName(work);
  if (named) {
    put('display_name', entry('display_name', named.value, POLICY.CONFIDENCE_EXPLICIT, named.quote), named.quote);
  }
  if (!out.display_name && state === constants.ONBOARDING_STATES.S0_OPENING) {
    const bare = original.trim().replace(/[。！!？?~～]+$/, '').trim();
    const base = bare.replace(/(?:（[^（）\r\n]{1,20}）|\([^()\r\n]{1,20}\))$/, '');
    const looksLikeName = /^[\u4e00-\u9fa5A-Za-z·]{1,4}$/.test(base)
      && fieldsUtil.validateValue('display_name', bare).ok
      && !/[我是的在做有想要不说吗呢吧啊么，,]/.test(bare)
      && !/(嗯|哦|啊|哈|呵|嘿|唉|随便|看看|想想|不知道|没有|还行|可以|好的|是的)/.test(bare)
      && !NAME_STOPWORDS.has(bare.toLowerCase());
    if (looksLikeName) {
      put('display_name', entry('display_name', bare, 0.7, original.trim()), null);
    }
  }

  // 偏好来自用户自己的期待表述，不从对方或 AI 的自述采集。
  const preferenceText = source.split(/[。！？!?；;\n]/).filter(s => !/^\s*(?:你|您|他|她|AI|助手|分身)/i.test(s)).join('。');
  const pref = /(?:想找|想认识|希望对方是|希望对方|希望他|希望她|偏好|倾向|喜欢)\s*[^。！？!?；;]{0,30}?(男朋友|女朋友|男生|女生|男性|女性|男孩|女孩)/.exec(preferenceText);
  if (pref) {
    const map = {
      男朋友: 'male', 男生: 'male', 男性: 'male', 男孩: 'male',
      女朋友: 'female', 女生: 'female', 女性: 'female', 女孩: 'female'
    };
    const value = map[pref[1]];
    if (value) put('gender_preference', entry('gender_preference', [value], POLICY.CONFIDENCE_STRONG, pref[0]), pref[0]);
  }

  // 3. 本人性别
  if (!out.gender) {
    const nb = GENDER_NONBINARY.exec(work);
    if (nb) put('gender', entry('gender', 'nonbinary', POLICY.CONFIDENCE_STRONG, nb[0]), nb[0]);
  }
  if (!out.gender) {
    const ud = GENDER_UNDISCLOSED.exec(work);
    if (ud) put('gender', entry('gender', 'undisclosed', POLICY.CONFIDENCE_STRONG, ud[0]), ud[0]);
  }
  if (!out.gender) {
    const f = GENDER_FEMALE.exec(work);
    if (f && !isNegated(work, f.index)) {
      put('gender', entry('gender', 'female', POLICY.CONFIDENCE_STRONG, f[0]), f[0]);
    }
  }
  if (!out.gender) {
    const m = GENDER_MALE.exec(work);
    if (m && !isNegated(work, m.index)) {
      put('gender', entry('gender', 'male', POLICY.CONFIDENCE_STRONG, m[0]), m[0]);
    }
  }

  // 4. 出生日期：只有完整年月日才写 answered；只有年/月/年龄 → pending，不猜
  const fullDate = /((?:19|20)\d{2})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/.exec(original);
  if (fullDate) {
    const y = Number(fullDate[1]);
    const mo = String(Number(fullDate[2])).padStart(2, '0');
    const d = String(Number(fullDate[3])).padStart(2, '0');
    const value = `${y}-${mo}-${d}`;
    const checked = fieldsUtil.validateValue('birth_date', value, { now });
    if (checked.ok) {
      put('birth_date', entry('birth_date', checked.value, POLICY.CONFIDENCE_EXPLICIT, fullDate[0]), fullDate[0]);
    } else {
      notes.push({ key: 'birth_date', code: 'invalid_birth_date', reason: checked.reason });
    }
  }
  if (!out.birth_date) {
    /* 年+月（两位或四位年份都认：「1993年11月」「93年11月」「1993.11」「93.11」）→ 只缺日 */
    const ymRaw = /((?:19|20)?\d{2})\s*[年.\-/]\s*(\d{1,2})\s*月?(?![\s]*\d)/.exec(original);
    const ymOk = ymRaw && (() => {
      const rawY = ymRaw[1];
      const y = rawY.length === 2
        ? (Number(rawY) >= 50 ? 1900 + Number(rawY) : 2000 + Number(rawY))
        : Number(rawY);
      const mo = Number(ymRaw[2]);
      return y >= 1950 && y <= now.getUTCFullYear() - 18 && mo >= 1 && mo <= 12;
    })();
    if (ymRaw && ymOk) {
      out.birth_date = pendingEntry('birth_date', ymRaw[0], POLICY.CONFIDENCE_GUESS);
      notes.push({ key: 'birth_date', code: 'need_birth_day', quote: ymRaw[0] });
    } else {
      const yearOnly = /((?:19|20)\d{2})\s*年(?:出生|生|的)/.exec(original);
      if (yearOnly) {
        out.birth_date = pendingEntry('birth_date', yearOnly[0], POLICY.CONFIDENCE_GUESS);
        notes.push({ key: 'birth_date', code: 'need_birth_month_day', quote: yearOnly[0] });
      } else {
        // 口语「95 年」「95 年的」：只记 pending，不猜月份/日期，也不把两位年份当完整生日
        const shortYear = /(?:^|[^\d])(\d{2})\s*年(?:出生|生的?|的)?/.exec(original);
        const yearOf = shortYear ? (Number(shortYear[1]) >= 50 ? 1900 + Number(shortYear[1]) : 2000 + Number(shortYear[1])) : null;
        const plausibleYear = yearOf !== null && yearOf >= 1950 && yearOf <= now.getUTCFullYear() - 18;
        if (shortYear && plausibleYear) {
          out.birth_date = pendingEntry('birth_date', shortYear[0], POLICY.CONFIDENCE_GUESS);
          notes.push({ key: 'birth_date', code: 'need_birth_month_day', quote: shortYear[0] });
        } else {
          // 裸四位年份（「1993 年」）：同样只记 pending
          const bareYear = /((?:19|20)\d{2})\s*年/.exec(original);
          const bareOk = bareYear && Number(bareYear[1]) >= 1950 && Number(bareYear[1]) <= now.getUTCFullYear() - 18;
          if (bareOk) {
            out.birth_date = pendingEntry('birth_date', bareYear[0], POLICY.CONFIDENCE_GUESS);
            notes.push({ key: 'birth_date', code: 'need_birth_month_day', quote: bareYear[0] });
          } else {
            const age = /(\d{2})\s*岁/.exec(original);
            if (age && !isNegated(original, age.index)) {
              out.birth_date = pendingEntry('birth_date', age[0], 0.45);
              notes.push({ key: 'birth_date', code: 'age_only', quote: age[0] });
            }
          }
        }
      }
    }
  }

  // 5. 城市
  const cityAlt = CITY_LEXICON.join('|');
  const cityPreferenceBefore = index => /(想找|想认识|希望|喜欢|找|偏爱)/.test(work.slice(Math.max(0, index - 4), index));
  const cityCtx = new RegExp(`(?:在|住|坐标|来自|常驻|定居|生活在|人在|搬来)(${cityAlt})`).exec(work);
  if (cityCtx) {
    put('city', entry('city', cityCtx[1], 0.9, cityCtx[0]), cityCtx[0]);
  } else {
    const cityLocal = new RegExp(`(${cityAlt})(?:人|本地|这边|工作)`).exec(work);
    if (cityLocal && !cityPreferenceBefore(cityLocal.index)) {
      put('city', entry('city', cityLocal[1], POLICY.CONFIDENCE_STRONG, cityLocal[0]), cityLocal[0]);
    } else {
      // 裸城市名（「95 年、杭州、做产品」这种口语列举）：排除「想找上海人」这类偏好表达
      const bareCity = new RegExp(`(${cityAlt})`).exec(work);
      if (bareCity && !cityPreferenceBefore(bareCity.index)) {
        put('city', entry('city', bareCity[1], 0.75, bareCity[0]), bareCity[0]);
      }
    }
  }

  // 6. 身高
  if (!out.height_cm) {
    let height = null;
    let quote = '';
    const cm = /(?:身高|高)\s*(1\d{2})\s*(?:cm|厘米|公分|CM)?/.exec(original);
    const meter = /(?:身高)?\s*1\s*[米m]\s*(\d{1,2})/.exec(original);
    const dot = /1\.(\d{2})\s*米/.exec(original);
    const cn = /一米([一二三四五六七八九])([一二三四五六七八九])?/.exec(original);
    if (cm) {
      height = Number(cm[1]);
      quote = cm[0];
    } else if (meter) {
      const tail = Number(meter[1]);
      height = tail < 10 ? 100 + tail * 10 : 100 + tail;
      quote = meter[0];
    } else if (dot) {
      height = 100 + Number(dot[1]);
      quote = dot[0];
    } else if (cn) {
      const digits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
      const d1 = digits[cn[1]];
      const d2 = cn[2] ? digits[cn[2]] : 0;
      height = 100 + d1 * 10 + d2;
      quote = cn[0];
    }
    if (height !== null) {
      const checked = fieldsUtil.validateValue('height_cm', height);
      if (checked.ok) put('height_cm', entry('height_cm', height, POLICY.CONFIDENCE_STRONG, quote), quote);
      else notes.push({ key: 'height_cm', code: 'out_of_range' });
    }
  }

  // 7. 学历（按学位高低匹配；不把「在大学工作」当本科学历）
  if (!out.education_level) {
    const ladder = [
      [/博士/, 'doctorate'],
      [/(硕士|研究生|MBA|读研|考研上岸)/i, 'master'],
      [/(本科|学士|大学本科|大学毕业|普通本科)/, 'bachelor'],
      [/(大专|专科|高职)/, 'associate'],
      [/(高中|中专|职高|技校)/, 'high_school'],
      [/学历(?:不想说|保密)/, 'prefer_not_to_say']
    ];
    for (const [re, value] of ladder) {
      const m = re.exec(work);
      if (m && !isNegated(work, m.index)) {
        put('education_level', entry('education_level', value, POLICY.CONFIDENCE_STRONG, m[0]), m[0]);
        break;
      }
    }
  }

  // 8. 职业
  if (!out.occupation) {
    const suffixAlt = OCCUPATION_SUFFIXES.join('|');
    const withCtx = new RegExp(`(?:我是|做|从事|职业是|工作是|干的|在做)\\s*(?:一名|一个|个)?\\s*([\\u4e00-\\u9fa5A-Za-z]{1,10}(?:${suffixAlt}))`).exec(work);
    if (withCtx) {
      put('occupation', entry('occupation', withCtx[1].slice(0, 60), POLICY.CONFIDENCE_STRONG, withCtx[0]), withCtx[0]);
    } else {
      const bare = new RegExp(`(${suffixAlt})`).exec(work);
      if (bare) {
        put('occupation', entry('occupation', bare[1], 0.7, bare[0]), bare[0]);
      } else {
        // 口语简称（「做产品」「做运营」）：只接受常见职能词，保留用户原词，不扩写成职位头衔
        const shorthand = /(?:做|从事|干)\s*(产品|技术|研发|设计|运营|市场|销售|财务|法务|人事|行政|数据分析)(?![\u4e00-\u9fa5])/.exec(work);
        if (shorthand) {
          put('occupation', entry('occupation', shorthand[1], 0.65, shorthand[0]), shorthand[0]);
        }
      }
    }
  }

  // 9. 孩子
  if (!out.wants_kids) {
    const no = /(丁克|不要孩子|不想要孩子|不生孩子|不想生|不打算要孩子|(?:孩子|小孩|宝宝)[^。！？]{0,6}(?:不想要|不想生|先不生|暂时不要|不考虑))/.exec(work);
    const yes = /((?:想生|想要|打算要|计划要)[^。！？]{0,4}(?:孩子|小孩|宝宝)|要孩子|希望(?:有|要)孩子|喜欢小孩)/.exec(work);
    const maybe = /(看缘分|看情况|随缘|到时候再说|再说吧|顺其自然)/.exec(work);
    const undecided = /(没想好|还没想清楚|不确定(?:要不要)?孩子)/.exec(work);
    if (no) put('wants_kids', entry('wants_kids', 'no', POLICY.CONFIDENCE_EXPLICIT, no[0]), no[0]);
    else if (yes) put('wants_kids', entry('wants_kids', 'yes', POLICY.CONFIDENCE_STRONG, yes[0]), yes[0]);
    else if (undecided) put('wants_kids', entry('wants_kids', 'undecided', POLICY.CONFIDENCE_WEAK, undecided[0]), undecided[0]);
    else if (maybe) put('wants_kids', entry('wants_kids', 'maybe', POLICY.CONFIDENCE_WEAK, maybe[0]), maybe[0]);
  }

  // 10. 关系期待
  work = preferenceText;
  if (!out.relationship_status) {
    const open = /(开放关系|开放式关系)/.exec(work);
    const long = /(长期(?:关系|稳定)?|稳定的?关系|认真(?:谈|处|交往|的关系|的)?|奔着结婚|找(?:个)?对象|奔着长期)/.exec(work);
    const marriage = /(想结婚|结婚|领证|婚姻)/.exec(work);
    const short = /(短期|先处着|慢慢来|不着急(?:定|结婚)?)/.exec(work);
    const casual = /(随便聊聊|轻松一点|先认识|casual)/i.exec(work);
    if (open) put('relationship_status', entry('relationship_status', ['open'], POLICY.CONFIDENCE_EXPLICIT, open[0]), open[0]);
    else if (long && !isNegated(work, long.index)) {
      put('relationship_status', entry('relationship_status', ['long_term'], POLICY.CONFIDENCE_STRONG, long[0]), long[0]);
    } else if (marriage && !isNegated(work, marriage.index)) {
      put('relationship_status', entry('relationship_status', ['marriage'], POLICY.CONFIDENCE_STRONG, marriage[0]), marriage[0]);
    } else if (short) put('relationship_status', entry('relationship_status', ['short_term'], POLICY.CONFIDENCE_WEAK, short[0]), short[0]);
    else if (casual) put('relationship_status', entry('relationship_status', ['casual'], POLICY.CONFIDENCE_WEAK, casual[0]), casual[0]);
  }

  // 11/12. 自我介绍 / 期待对象：按句子取，取不到就不写（不拿整段话当简介）
  const sentences = original.split(/[。！？!?\n；;]/).map(s => s.trim()).filter(Boolean);
  const preferenceSentences = preferenceText.split(/[。！？!?\n；;]/).map(s => s.trim()).filter(Boolean);
  if (!out.bio_text) {
    const bio = sentences.find(s => s.length >= 8
      && s.length <= 2000
      && /(我(?:平时|一般|喜欢|爱好|性格|周末|习惯|从事)|喜欢|爱好|平时|周末)/.test(s)
      && !/(希望|想找|期待对方|理想中)/.test(s));
    if (bio) put('bio_text', entry('bio_text', bio, 0.55, bio), null);
  }
  if (!out.expect_text) {
    const explicitExpectation = /^\s*我(?:想认识|想找|期待)的人(?:可以)?(?:概括为|是|：|:)/.test(source)
      && source.trim().length <= 2000 ? source.trim() : null;
    const expect = explicitExpectation || preferenceSentences.find(s => s.length >= 10
      && s.length <= 2000
      && /(?:(?:希望|期待|理想).*(?:对方|另一半|伴侣|对象|搭档|他|她)|想找|想认识)/.test(s));
    if (expect) put('expect_text', entry('expect_text', expect, POLICY.CONFIDENCE_WEAK, expect), null);
  }

  return { fields: out, notes, text: original, work };
}

/**
 * 校验并接受 LLM 抽取结果：未知字段丢弃；answered 必须有「原话子串」引用（否则视为幻觉）。
 * @param {object} rawFields
 * @param {string} content 用户原话
 * @param {{now?:Date}} [options]
 */
/** 模型有时把 extractedFields 输出成 [{field, ...}] 数组；按对象契约归一化，其余原样返回。 */
function normalizeRawFields(rawFields) {
  if (!Array.isArray(rawFields)) return rawFields;
  const map = Object.create(null);
  for (const item of rawFields) {
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.field === 'string' ? item.field : item.key;
    if (typeof key !== 'string' || !key) continue;
    map[key] = item;
  }
  return map;
}

const FIELD_ALIASES = Object.freeze({
  name: 'display_name', nickname: 'display_name',
  hobbies: 'bio_text', partner_expectations: 'expect_text'
});

function sanitizeLlmFields(rawFields, content, options = {}) {
  const text = String(content || '');
  const ownText = userFactText(text);
  const rules = extractRules(text, options).fields;
  const accepted = Object.create(null);
  const dropped = [];

  rawFields = normalizeRawFields(rawFields);
  if (!rawFields || typeof rawFields !== 'object') return { fields: accepted, dropped };

  const entries = Object.entries(rawFields).sort(([a], [b]) => Number(!fieldsUtil.isFieldKey(a)) - Number(!fieldsUtil.isFieldKey(b)));
  for (const [rawKey, raw] of entries) {
    const key = fieldsUtil.isFieldKey(rawKey) ? rawKey : (Object.hasOwn(FIELD_ALIASES, rawKey) ? FIELD_ALIASES[rawKey] : null);
    if (!key) {
      dropped.push({ key: rawKey, reason: 'unknown_field' });
      continue;
    }
    const clean = fieldsUtil.sanitizeState(key, raw, options);
    if (!clean) {
      dropped.push({ key: rawKey, reason: 'invalid_value' });
      continue;
    }
    const quote = clean.quote || '';
    const evidence = ['expect_text', 'gender_preference', 'relationship_status', 'wants_kids'].includes(key)
      ? text.split(/[。！？!?；;\n]/).filter(s => !/^\s*(?:你|您|他|她|AI|助手|分身)/i.test(s)).join('。')
      : ownText;
    if (!quote || !text.includes(quote) || !evidence.includes(quote)) {
      dropped.push({ key: rawKey, reason: 'ungrounded_quote' });
      continue;
    }
    if (clean.status === FIELD_STATUSES.ANSWERED) {
      const rule = rules[key];
      const unsupportedIdentity = ['display_name', 'gender', 'birth_date', 'gender_preference'].includes(key)
        && (!rule || rule.status !== FIELD_STATUSES.ANSWERED || JSON.stringify(rule.value) !== JSON.stringify(clean.value));
      const unsupportedText = typeof clean.value === 'string'
        && ['display_name', 'city', 'occupation', 'bio_text', 'expect_text'].includes(key)
        && !quote.includes(clean.value);
      if (unsupportedIdentity || unsupportedText) {
        dropped.push({ key: rawKey, reason: 'unsupported_value' });
        continue;
      }
      clean.confidence = Math.min(clean.confidence, POLICY.LLM_CONFIDENCE_CAP);
    } else if (clean.status === FIELD_STATUSES.SKIPPED
      && (!detectSkip(quote) || (options.focusField !== key && !quote.includes((fieldsUtil.def(key) || {}).label)))) {
      dropped.push({ key: rawKey, reason: 'unsupported_skip' });
      continue;
    }
    if (!accepted[key]) accepted[key] = clean;
  }

  return { fields: accepted, dropped };
}

/** 只把规则没覆盖到的字段用 LLM 结果补上（规则优先）。 */
function mergeExtractions(ruleFields, llmFields) {
  const out = { ...(ruleFields || {}) };
  for (const [key, value] of Object.entries(llmFields || {})) {
    if (out[key] && [FIELD_STATUSES.ANSWERED, FIELD_STATUSES.SKIPPED].includes(out[key].status)) continue;
    if (out[key] && out[key].status === FIELD_STATUSES.PENDING && value.status !== FIELD_STATUSES.ANSWERED) continue;
    out[key] = value;
  }
  return out;
}

module.exports = Object.freeze({
  CITY_LEXICON,
  OCCUPATION_SUFFIXES,
  detectBoundary,
  detectSkip,
  extractRules,
  sanitizeLlmFields,
  mergeExtractions,
  entry,
  pendingEntry,
  FIELD_TYPES
});
