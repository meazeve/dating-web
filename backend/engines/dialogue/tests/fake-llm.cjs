'use strict';

/**
 * 测试用假 LLM（确定性、无网络）。
 *
 * 只实现契约 §11.1 的 `complete(req)`；按 purpose 返回固定 JSON。
 * mode 决定「对话是否卡住 / 是否超时 / 是否烧预算」，用于覆盖死锁与失败路径。
 */

function pickCriterionId(content, marker) {
  const matcher = new RegExp(`${marker}：?(C\\d{2})`);
  const match = matcher.exec(content);
  return match ? match[1] : null;
}

function parsePending(content) {
  const match = /上一轮对方对判据 (C\d{2}) 的回答/.exec(content);
  return match ? match[1] : null;
}

function parseCriteriaIds(content) {
  const ids = new Set();
  const regex = /(C\d{2})/g;
  let match = regex.exec(content);
  while (match) {
    ids.add(match[1]);
    match = regex.exec(content);
  }
  return [...ids];
}

function json(payload, usage = { totalTokens: 120 }) {
  return {
    text: JSON.stringify(payload),
    json: payload,
    usage,
    model: 'fake-llm'
  };
}

function text(value, usage = { totalTokens: 60 }) {
  return { text: value, json: null, usage, model: 'fake-llm' };
}

/**
 * @param {{mode?:'normal'|'stall'|'avoid'|'willingness_gap'|'info_gap'|'repeat'|'low_density'|'bad_moderator'|'missing_info'|'hang'|'throw'|'budget'|'error_once'|'express_fail'|'express_empty'}} [options]
 */
function createFakeLlm(options = {}) {
  const mode = options.mode || 'normal';
  const calls = [];

  async function complete(request) {
    calls.push({ purpose: request.purpose, round: calls.filter(item => item.purpose === request.purpose).length + 1 });
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'throw') {
      const error = new Error('fake llm down');
      error.code = 'UPSTREAM_LLM';
      throw error;
    }
    if (mode === 'budget') {
      // 判据规划一枪打爆预算：只给 criteria_plan 超大 usage，其余照常。
      if (request.purpose === 'dialogue.criteria_plan') {
        return json({ criteria: [{ id: 'C02' }, { id: 'C04' }, { id: 'C09' }] }, { totalTokens: 12000 });
      }
      return json({}, { totalTokens: 12000 });
    }

    const content = (request.messages && request.messages[0] && request.messages[0].content) || '';

    if (request.purpose === 'dialogue.criteria_plan') {
      return json({ criteria: [{ id: 'C02', why: '婚姻形式是硬门' }, { id: 'C04' }, { id: 'C09' }] });
    }

    if (request.purpose === 'dialogue.inner_judge') {
      const isA = content.includes('你是 A 的分身');
      const pendingId = parsePending(content);
      const judgement = pendingId
        ? { id: pendingId, judge: mode === 'info_gap' ? 'unknown' : 'pass', weight: 0.9, evidence: `第 1 轮｜对方说清了自己的做法`, confidence: 'mid', performance_risk: false }
        : null;
      let nextAction = 'followup';
      if (mode === 'info_gap') nextAction = 'need_human';
      if (mode === 'avoid') nextAction = 'next_topic';
      // 内层判定也要带 signal / willingness：引擎的收敛与死锁判定读这两个字段。
      const signal = mode === 'stall' ? 'no_info'
        : mode === 'avoid' ? 'deflect'
        : mode === 'low_density' ? (isA ? 'no_info' : 'new_info')
        : mode === 'willingness_gap' ? (isA ? 'new_info' : 'no_info')
        : 'new_info';
      const willingness = mode === 'willingness_gap' ? (isA ? 1 : 0)
        : mode === 'stall' || mode === 'avoid' ? 0.5
        : 1;
      const consent = mode === 'willingness_gap' ? isA
        : mode === 'info_gap' || mode === 'stall' || mode === 'avoid' ? false
        : true;
      return json({
        extracted: [],
        judged: mode === 'repeat' ? [] : (judgement ? [judgement] : []),
        thinking: mode === 'info_gap' ? '关键信息还没问到，先不表态。' : '已确认对方的生活习惯，还想再核一个点。',
        consent,
        next_action: nextAction,
        open_questions: ['平时遇到临时变动怎么处理'],
        missing_self: mode === 'missing_info' ? (isA ? ['老家', '过去的感情经历'] : ['老家']) : [],
        intervention: null,
        signal,
        willingness
      });
    }

    if (request.purpose === 'dialogue.outer_express') {
      if (mode === 'express_fail') {
        const error = new Error('express down');
        error.code = 'UPSTREAM_LLM';
        throw error;
      }
      if (mode === 'express_empty') return text('');
      // 外层只取 text：这里故意返回纯文本（不是 JSON），验证引擎不解析外层输出。
      // speaker 由引擎放进内层 JSON（只用于区分 A/B 分身，不是判定信息）。
      const isA = !content.includes('"speaker":"b_agent"');
      if (mode === 'stall') return text(isA ? '好像也说不太清楚。' : '嗯，差不多吧。');
      if (mode === 'avoid') return text(isA ? '这个先跳过吧。' : '换个话题可以不。');
      if (mode === 'willingness_gap') return text(isA ? '我还挺想见面聊聊的。' : '先线上聊着吧。');
      if (mode === 'repeat') return text('我平时喜欢爬山。');
      if (mode === 'low_density') return text(isA ? '嗯。' : '好。');
      if (mode === 'missing_info') return text(isA ? '老家的细节我还没跟你提过，先不瞎说。你周末一般怎么过？' : '这个我还没提过，先聊别的吧。你平时看展吗？');
      return text(isA ? '我周末一般去爬山，你呢？' : '我也喜欢，最近在练抱石。');
    }

    if (request.purpose === 'dialogue.agent_turn') {
      const isA = content.includes('你是 A 的分身');
      const pendingId = parsePending(content);
      const asksId = pickCriterionId(content, '本轮要问的判据');
      const judgement = pendingId
        ? { criterionId: pendingId, result: mode === 'info_gap' ? 'unknown' : 'pass', note: '对方说清了自己的做法' }
        : null;
      if (mode === 'stall') {
        return json({ utterance: isA ? '好像也说不太清楚。' : '嗯，差不多吧。', asksCriterion: asksId, judgementOfPrevious: pendingId ? { criterionId: pendingId, result: 'unknown', note: '没答到点上' } : null, willingness: 0.5, signal: 'no_info', unresolved: pendingId });
      }
      if (mode === 'avoid') {
        return json({ utterance: isA ? '这个先跳过吧。' : '换个话题可以不。', asksCriterion: asksId, judgementOfPrevious: null, willingness: 0.5, signal: 'deflect', unresolved: pendingId });
      }
      if (mode === 'willingness_gap') {
        return json({ utterance: isA ? '我还挺想见面聊聊的。' : '先线上聊着吧。', asksCriterion: asksId, judgementOfPrevious: judgement, willingness: isA ? 1 : 0, signal: isA ? 'new_info' : 'no_info', unresolved: null });
      }
      if (mode === 'bad_moderator') {
        return json({ utterance: isA ? '你们城市一样。' : '我也这么觉得。', asksCriterion: asksId, judgementOfPrevious: judgement, willingness: 1, signal: 'new_info', unresolved: null });
      }
      return json({
        utterance: isA ? '我周末一般去爬山，你呢？' : '我也喜欢，最近在练抱石。',
        asksCriterion: asksId,
        judgementOfPrevious: judgement,
        willingness: 1,
        signal: 'new_info',
        unresolved: null
      });
    }

    if (request.purpose === 'dialogue.coach') {
      if (mode === 'bad_moderator') {
        return json({ guidance: '你们匹配度 92%，命中注定要见面。', needsHuman: false, score: 92 });
      }
      return json({ guidance: '下一轮换一个具体问题，不要重复上一句；追问三次就换话题。', needsHuman: true });
    }

    if (request.purpose === 'dialogue.moderator') {
      if (mode === 'bad_moderator') {
        return json({ message: '你们匹配度 92%，命中注定要见面。', followUp: '赶紧约', needsHuman: false, score: 92 });
      }
      return json({ message: '这一点两边都没说清楚，先记为待补充，别急着下结论。', followUp: '见面时再确认一次', needsHuman: true });
    }

    if (request.purpose === 'dialogue.reason_card') {
      const ids = parseCriteriaIds(content);
      const judgements = mode === 'info_gap' ? [] : ids.map(id => ({ criterionId: id, result: 'pass', note: '双方说法一致' }));
      return json({
        judgements,
        commonGrounds: ['都喜欢爬山'],
        uncertainty: '还没聊到双方父母的期待，建议见面时确认',
        risks: ['异地风险未确认'],
        summary: '聊得具体，几个底线问题说法一致'
      });
    }

    if (request.purpose === 'dialogue.decision_support') {
      const context = request.context || {};
      const transcript = Array.isArray(context.messages) ? context.messages : [];
      const first = transcript.find(item => item.speaker === 'a_agent' && item.content);
      const inferences = first ? [{
        id: 'inf_1',
        subject: 'a',
        label: '表达方式',
        hypothesis: '可能习惯把安排提前说清楚（推测）',
        evidence: [{ round: first.round, speaker: 'a_agent', quote: String(first.content).slice(0, 40) }],
        confidence: 'medium',
        sensitivity: 'normal',
        decisionUse: 'informational',
        notFact: true
      }] : [];
      const ids = parseCriteriaIds(content);
      const tradeoffs = ids.length ? [{
        id: 'td_1',
        type: 'information_gap',
        severity: 'low',
        summary: '还有关键信息没聊清楚。',
        criteriaIds: ids.slice(0, 1),
        evidence: [],
        notFact: true
      }] : [];
      return json({ inferences, tradeoffs });
    }

    return json({});
  }

  return { calls, complete, mode };
}

module.exports = Object.freeze({ createFakeLlm, parseCriteriaIds });
