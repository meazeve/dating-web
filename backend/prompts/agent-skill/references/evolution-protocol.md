# 自进化协议

这个 Skill 允许从对话中学习，但"自进化"不等于 agent 想改什么就改什么。守不住边界，进化就会污染判定——最危险的失败是把软偏好自己升级成硬门槛，导致后续所有候选都被误杀。

## 三层可写范围

### 可自由写（agent 自主）
- `preset-questions.json` 的 `frequent` 类：新增高频问题。
- `profile_draft` 的新字段值：真人明确说过的偏好、事实、生活细节。
- `open_questions` 的新增澄清项。

### 需留痕写（agent 可写，但必须带依据）
- `preset-questions.json` 的 `probe` 类：场景复核题，须标注来源轮次 + 原话。
- 已抽字段的 confidence 上调：须有第二条不相关话题的交叉证据。

### 禁止写（只有人能改）
- `hard_gate` 的增删改：硬门槛只能由本人显式确认。
- `criteria.json` / `topics.json` 的判据与话题定义：这是工程资产，不是对话产物。
- 权重调整规则、confidence 标尺、禁词表：内核不参与进化。
- `verdict` / `gate_a2b` 等终止判定：判定结果不回写为规则。

## 写回四原则

1. **只写真人明确说过的**。不写推测，不写 agent 自己的判断，不写"可能是"。
2. **去重**。同一个问题/字段出现两次，合并并更新 `seen_turns`，不新增条目。
3. **留痕**。每次写入追加到 `assets/change-log.json`，含 `ts`/`target`/`action`/`evidence`/`version_note`。
4. **可回滚**。每条记录带 `prev` 快照；回滚即按 `change-log.json` 逆序应用 `prev`。

## 触发时机
- 一轮对话结束且 `extracted` 非空 → 运行 `scripts/evolve.py --mode fields`。
- 发现 `performance_risk=true` 且已有合适场景题 → 运行 `--mode probes`。
- 同一问题被问到 ≥3 次（高频信号）→ 运行 `--mode questions`。
- 不要在对话中途写回。中途写回会让本轮判定基于被自己污染的资料。

## 防污染检查（写回前必跑）
`evolve.py` 内置四道闸：
1. 待写字段 type == `hard_gate` → 拒绝，记 `blocked`。
2. 原文片段为空或 confidence < 0.6 → 拒绝。
3. 新预设问题与已有问题字面重合 > 0.8 → 合并，不新增。
4. 本次写入涉及内核文件（judge-core/express-core/collect-core）→ 直接拒绝。

## change-log 结构
```json
{
  "ts": "2026-12-05T19:50:00+08:00",
  "target": "preset-questions.json",
  "action": "add | merge | update | blocked",
  "key": "frequent.q017",
  "evidence": "第 6 轮｜真人原话片段",
  "prev": null,
  "version_note": "新增高频问题：xxx"
}
```

## 与硬门槛边界的关系
内层指令 §2.1 指出：`ask_direction` 32 条全是 both，双向 gate 目前是"同一条判两遍"。
在数据修正前，自进化**不得**新增任何 a2b/b2a 单向判据——否则 gate 方向语义会进一步混乱。这条是硬约束，不是建议。
