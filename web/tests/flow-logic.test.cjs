const test = require('node:test');
const assert = require('node:assert/strict');
const FL = require('../flow-logic.js');

/* ---------- 错误文案 ---------- */

test('errText：网络 / 超时 / 契约错误码 / 兜底', () => {
  assert.equal(FL.errText({ code: 'NETWORK', network: true }), '网络不可用，无法连接服务');
  assert.equal(FL.errText({ code: 'NETWORK', network: true, timeout: true }), '请求超时，请检查网络后重试');
  assert.equal(FL.errText({ code: 'DECISION_CLOSED' }), '该匹配已结束或你已经表过态');
  assert.equal(FL.errText({ code: 'CONSENT_REQUIRED' }), '请先同意用户协议与隐私政策');
  assert.equal(FL.errText({ code: 'DATE_INVALID' }), '约会方案不合法：需 3–5 个方案，每个 30–240 分钟，且至少提前 2 小时');
  assert.equal(FL.errText({ code: 'VALIDATION_ERROR', message: 'city 太长' }), 'city 太长');
  assert.equal(FL.errText({ code: 'INTERNAL' }), '请求失败');
  assert.equal(FL.errText({ message: '裸错误' }), '裸错误');
  assert.equal(FL.errText(null), '未知错误');
});

/* ---------- 时间展示（固定上海时区） ---------- */

test('fmtClock/fmtDate 固定 Asia/Shanghai，非法时间返回空串', () => {
  assert.equal(FL.fmtClock('2026-12-05T06:00:00.000Z'), '14:00');
  assert.equal(FL.fmtClock('2026-12-05T16:30:00.000Z'), '00:30');
  assert.match(FL.fmtDate('2026-12-05T06:00:00.000Z'), /12月5日/);
  assert.equal(FL.fmtClock('not-a-date'), '');
  assert.equal(FL.fmtDate(null), '');
  assert.equal(FL.fmtWhen('2026-12-05T06:00:00.000Z'), FL.fmtDate('2026-12-05T06:00:00.000Z') + ' 14:00');
});

/* ---------- 匹配页阶段（替代 6 秒假跳转） ---------- */

test('matchPhase：加载中 / 无匹配 / 有匹配 / 离线 / 错误', () => {
  assert.equal(FL.matchPhase({ status: 'loading' }), 'scanning');
  assert.equal(FL.matchPhase({ status: undefined }), 'scanning');
  assert.equal(FL.matchPhase({ status: 'ready', hasMatch: false }), 'waiting');
  assert.equal(FL.matchPhase({ status: 'ready', hasMatch: true }), 'found');
  assert.equal(FL.matchPhase({ status: 'offline' }), 'offline');
  assert.equal(FL.matchPhase({ status: 'error' }), 'error');
});

/* ---------- 双向意愿展示口径 ---------- */

test('decisionSummary：本人未表态前不暴露对方选择', () => {
  const pending = FL.decisionSummary({ matchStatus: 'awaiting_decision', myDecision: 'pending', peerDecision: 'accept' });
  assert.equal(pending.mine, '你：还没表态');
  assert.equal(pending.peer, '对方：未表态');
  assert.equal(pending.peerVisible, false, '对方表态在本人表态前不得展示');
  assert.equal(pending.canDecide, true);
});

test('decisionSummary：我已愿意见面 → 等待对方回应', () => {
  const waiting = FL.decisionSummary({ matchStatus: 'awaiting_decision', myDecision: 'accept' });
  assert.equal(waiting.peer, '对方：等待回应');
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.canDecide, false);
});

test('decisionSummary：双方都愿意见面（mutual_yes）', () => {
  const mutual = FL.decisionSummary({ matchStatus: 'mutual_yes', myDecision: 'accept' });
  assert.equal(mutual.mine, '你：愿意见面');
  assert.equal(mutual.peer, '对方：愿意见面');
  assert.equal(mutual.peerVisible, true);
  assert.equal(mutual.mutual, true);
});

test('decisionSummary：我拒绝 vs 我被拒绝，终态可区分', () => {
  const iDeclined = FL.decisionSummary({ matchStatus: 'declined', myDecision: 'decline' });
  assert.equal(iDeclined.mine, '你：暂时不见');
  assert.equal(iDeclined.peer, '对方：未表态');
  assert.equal(iDeclined.peerVisible, false);

  const rejected = FL.decisionSummary({ matchStatus: 'declined', myDecision: 'accept', peerDecision: 'decline' });
  assert.equal(rejected.peer, '对方：暂时不见');
  assert.equal(rejected.peerVisible, true);
});

test('decisionSummary：状态文案兜底', () => {
  assert.equal(FL.matchLabel('awaiting_decision'), '等待你的选择');
  assert.equal(FL.matchLabel('weird'), 'weird');
  assert.equal(FL.dateLabel('confirmed'), '已确认');
  assert.equal(FL.dateLabel(null), '');
  assert.equal(FL.ADMISSION_TEXT.insufficient_fields, '资料还差几项关键信息，补齐后才能入池');
  assert.equal(FL.REPORT_TEXT.harassment, '骚扰或施压');
});

/* ---------- 约会方案校验（与服务端同规则） ---------- */

function proposal(offsetHours, minutes, extra) {
  const start = Date.now() + offsetHours * 3600 * 1000;
  return Object.assign({
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + minutes * 60000).toISOString(),
    placeName: '静安嘉里中心 1F',
    placeArea: '静安区南京西路'
  }, extra || {});
}

test('proposalIssue：3–5 个方案', () => {
  const now = Date.now();
  assert.equal(FL.proposalIssue([proposal(5, 60), proposal(6, 60)], now).code, 'COUNT');
  assert.equal(FL.proposalIssue([proposal(5, 60), proposal(6, 60), proposal(7, 60), proposal(8, 60), proposal(9, 60), proposal(10, 60)], now).code, 'COUNT');
});

test('proposalIssue：缺地点字段', () => {
  const now = Date.now();
  const bad = [proposal(5, 60), proposal(6, 60), proposal(7, 60, { placeName: '' })];
  assert.equal(FL.proposalIssue(bad, now).code, 'FIELDS');
});

test('proposalIssue：时长与时间范围', () => {
  const now = Date.now();
  assert.equal(FL.proposalIssue([proposal(5, 20), proposal(6, 60), proposal(7, 60)], now).code, 'DURATION');
  assert.equal(FL.proposalIssue([proposal(5, 300), proposal(6, 60), proposal(7, 60)], now).code, 'DURATION');
  const reversed = [proposal(5, 60), proposal(6, 60), proposal(7, 60, { endAt: new Date(Date.now() + 3600 * 1000).toISOString() })];
  assert.equal(FL.proposalIssue(reversed, now).code, 'RANGE');
});

test('proposalIssue：至少提前 2 小时', () => {
  const now = Date.now();
  assert.equal(FL.proposalIssue([proposal(1, 60), proposal(6, 60), proposal(7, 60)], now).code, 'LEAD_TIME');
  assert.equal(FL.proposalIssue([proposal(3, 60), proposal(6, 60), proposal(7, 60)], now).ok, true);
});

/* ---------- 决策辅助（dialogue.decisionSupport，追加信息） ---------- */

const DS_DISCLAIMER = '以下是 AI 依据分身对话的推测，不是事实，仅供你本人判断，不影响是否见面。';

function dsInference(extra) {
  return Object.assign({
    id: 'inf_1',
    subject: 'b',
    label: '职业投入度',
    hypothesis: '可能把工作放在较高优先级（推测）',
    evidence: [{ round: 2, speaker: 'b_agent', quote: '最近项目在赶，周末基本都在加班' }],
    confidence: 'medium',
    sensitivity: 'normal',
    decisionUse: 'informational',
    notFact: true
  }, extra || {});
}

function dsPayload(extra) {
  return Object.assign({
    version: 1,
    disclaimer: DS_DISCLAIMER,
    source: 'heuristic',
    generatedAt: '2026-12-06T00:00:00.000Z',
    viewerSide: 'a',
    inferences: [dsInference()],
    tradeoffs: [{
      id: 'td_1', type: 'information_gap', severity: 'medium',
      summary: '还有一条关键信息没聊清楚，可以先问清楚再定。',
      criteriaIds: ['c1'], evidence: [], notFact: true
    }]
  }, extra || {});
}

test('decisionSupportView：null / 非对象 / 空对象', () => {
  assert.equal(FL.decisionSupportView(null), null);
  assert.equal(FL.decisionSupportView(undefined), null);
  assert.equal(FL.decisionSupportView('not-an-object'), null);
  assert.equal(FL.decisionSupportView(42), null);
  assert.equal(FL.decisionSupportView([{ label: 'x' }]), null, '数组不是契约形状');

  const empty = FL.decisionSupportView({});
  assert.ok(empty, '{} 仍是对象，返回空面板数据而不是抛错');
  assert.deepEqual(empty.inferences, []);
  assert.deepEqual(empty.tradeoffs, []);
  assert.equal(empty.disclaimer, DS_DISCLAIMER, '缺 disclaimer 时用固定文案兜底');
});

test('decisionSupportView：正常数据字段映射与中文档位', () => {
  const view = FL.decisionSupportView(dsPayload({
    inferences: [
      dsInference(),
      dsInference({ label: '家庭观念', confidence: 'high', sensitivity: 'high', decisionUse: 'human_review_only' })
    ]
  }));
  assert.equal(view.disclaimer, DS_DISCLAIMER);
  assert.equal(view.inferences.length, 2);

  const first = view.inferences[0];
  assert.equal(first.label, '职业投入度');
  assert.equal(first.confidenceLabel, '中', 'medium → 中');
  assert.equal(first.sensitive, false);
  assert.equal(first.decisionUseLabel, '只作参考信息');
  assert.deepEqual(first.evidence, [{ quote: '最近项目在赶，周末基本都在加班', round: '2' }]);
  assert.ok(!('criteriaIds' in first), 'criteriaIds 不进入展示数据');

  const sensitive = view.inferences[1];
  assert.equal(sensitive.confidenceLabel, '高');
  assert.equal(sensitive.sensitive, true, 'sensitivity=high 视为敏感判断');
  assert.equal(sensitive.decisionUseLabel, '需你本人确认，不作为决策依据');

  assert.deepEqual(view.tradeoffs, [{
    typeLabel: '还没聊清楚',
    severityLabel: '中',
    summary: '还有一条关键信息没聊清楚，可以先问清楚再定。'
  }]);
});

test('decisionSupportView：human_review_only 单独出现也算敏感', () => {
  const view = FL.decisionSupportView(dsPayload({
    inferences: [dsInference({ sensitivity: 'normal', decisionUse: 'human_review_only' })],
    tradeoffs: []
  }));
  assert.equal(view.inferences[0].sensitive, true);
  assert.equal(view.inferences[0].decisionUseLabel, '需你本人确认，不作为决策依据');
});

test('decisionSupportView：缺字段的条目整条丢弃', () => {
  const view = FL.decisionSupportView(dsPayload({
    inferences: [
      { label: '只有标签' },
      { hypothesis: '只有推测' },
      dsInference({ label: '' }),
      dsInference({ hypothesis: '   ' }),
      dsInference({ evidence: [] }),
      dsInference({ evidence: [{ round: 1, speaker: 'b_agent', quote: '' }] })
    ],
    tradeoffs: [
      { type: 'conflict', severity: 'high' },
      { type: 'unknown_type', severity: 'high', summary: '不认识的类型' },
      { type: 'conflict', severity: 'high', summary: '   ' }
    ]
  }));
  assert.deepEqual(view.inferences, []);
  assert.deepEqual(view.tradeoffs, []);
});

test('decisionSupportView：evidence 是对象 / inferences 是对象而非数组', () => {
  const single = FL.decisionSupportView(dsPayload({
    inferences: dsInference({ evidence: { round: 3, speaker: 'b_agent', quote: '我自己做饭比较多' } }),
    tradeoffs: { type: 'compensating_strength', severity: 'low', summary: '至少有一处双方说法一致。' }
  }));
  assert.equal(single.inferences.length, 1, '单个对象按一条处理');
  assert.deepEqual(single.inferences[0].evidence, [{ quote: '我自己做饭比较多', round: '3' }]);
  assert.equal(single.tradeoffs.length, 1);
  assert.equal(single.tradeoffs[0].typeLabel, '可以加分的契合点');
  assert.equal(single.tradeoffs[0].severityLabel, '低');

  const bad = FL.decisionSupportView(dsPayload({
    inferences: dsInference({ evidence: '第 2 轮我说过要加班' }),
    tradeoffs: '随便一段字符串'
  }));
  assert.deepEqual(bad.inferences, [], '证据不是对象/数组时丢弃，不把字符串当证据');
  assert.deepEqual(bad.tradeoffs, []);
});

test('decisionSupportView：evidence 超过上限只取前 3 条，round 非法则留空', () => {
  const view = FL.decisionSupportView(dsPayload({
    inferences: [dsInference({
      evidence: [
        { round: 1, quote: 'a' }, { round: 2, quote: 'b' },
        { round: 3, quote: 'c' }, { round: 4, quote: 'd' },
        { round: 'x', quote: 'e' }
      ]
    })]
  }));
  assert.equal(view.inferences[0].evidence.length, 3);
  assert.equal(view.inferences[0].evidence[0].round, '1');
});

test('decisionSupportView：对象值不会拼成 [object Object]', () => {
  const nested = { deep: true };
  const view = FL.decisionSupportView({
    disclaimer: nested,
    inferences: [dsInference({ label: nested, hypothesis: nested, evidence: [{ round: nested, quote: nested }] })],
    tradeoffs: [{ type: nested, severity: nested, summary: nested }]
  });
  assert.ok(view);
  assert.equal(view.disclaimer, DS_DISCLAIMER, '对象 disclaimer 回落到固定文案');
  assert.deepEqual(view.inferences, [], '对象字段缺可展示文案 → 丢弃');
  assert.deepEqual(view.tradeoffs, []);
  assert.doesNotMatch(JSON.stringify(view), /\[object Object\]/);
});

test('decisionSupportView：全量输出永不含 [object Object]', () => {
  const inputs = [
    null, undefined, 0, '', 'x', [], {}, { inferences: [{}] },
    dsPayload(),
    dsPayload({ inferences: [dsInference({ label: { a: 1 }, evidence: [{ quote: { b: 2 } }] })] }),
    dsPayload({ tradeoffs: [{ type: 'conflict', severity: 'weird', summary: { a: 1 } }] })
  ];
  for (const input of inputs) {
    const view = FL.decisionSupportView(input);
    assert.doesNotMatch(JSON.stringify(view === undefined ? null : view), /\[object Object\]/);
  }
});

test('decisionSupportView：不返回任何分数或百分比字段', () => {
  const view = FL.decisionSupportView(dsPayload({
    score: 0.82,
    inferences: [dsInference({ score: 0.9 })]
  }));
  const text = JSON.stringify(view);
  assert.doesNotMatch(text, /score/i);
  assert.doesNotMatch(text, /%/);
});

