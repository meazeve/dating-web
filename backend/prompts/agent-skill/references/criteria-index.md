# 判据索引（32 条）

来源：`gitee/kb/data/criteria.json` v1.0.0。紧凑索引，仅供按 id 定位；完整 `probe`/`pass_signal`/`fail_signal`/`unknown_handling` 查原 JSON。

## 使用规则
- 一次对话最多 5 条判据，超过变审讯。
- gate 最多 2 条。gate 问多了，一票否决味太重。
- V 阶段判据全 unknown → 不许进 R（硬拦，不靠提示词）。
- unknown 一律不默认通过；累计 3 条 → `insufficient_info`。
- gate 不参与打分，只做布尔过滤，A→B 与 B→A 独立。

## 判定口径（记法）
`gate` 看一致 · `resolvable` 看方案 · `permanent` 看接受

## 按阶段 × 类型

### V 阶段（价值，13 条）
| id | 组 | type | 权重 | 判据 |
|---|---|---|---|---|
| C01 | 底线 | gate | 1.0 | 是否希望要孩子 |
| C02 | 底线 | gate | 0.9 | 对婚姻形式的态度（是否必须领证/办酒） |
| C03 | 底线 | gate | 0.9 | 对异地/异城的接受度（以每月见面次数为准） |
| C04 | 底线 | gate | 1.0 | 是否有婚史/子女 — 非对话探测，读结构化资料 |
| C05 | 底线 | gate | 1.0 | 是否有进行中的婚姻 — 非对话探测，实名+举报 |
| C09 | 生活方式 | permanent | 0.7 | 周末偏好（宅/出门/混合） |
| C10 | 生活方式 | permanent | 0.6 | 社交需求强度 |
| C13 | 生活方式 | permanent | 0.4 | 运动/健康习惯 |
| C14 | 价值观 | permanent | 0.8 | 消费观（储蓄优先/体验优先） |
| C15 | 价值观 | permanent | 0.7 | 对个人空间的需求量 |
| C16 | 价值观 | permanent | 0.6 | 职业野心与工作优先级 |
| C17 | 价值观 | permanent | 0.5 | 宗教/信仰/重要习俗 |
| C18 | 价值观 | permanent | 0.6 | 对诚实的边界（善意的谎言） |
| C19 | 关系模式 | permanent | 0.9 | 冲突处理模式（追/逃/谈） |
| C20 | 关系模式 | resolvable | 0.7 | 修复能力 — 非对话探测，靠 X 阶段观察 |
| C21 | 关系模式 | permanent | 0.7 | 对亲密行为节奏的期待 |
| C22 | 关系模式 | permanent | 0.6 | 关系中的排他性期待（异性朋友边界） |
| C24 | 家庭 | permanent | 0.8 | 原生家庭对择偶的干预程度 |
| C25 | 家庭 | permanent | 0.7 | 与原生家庭的分离程度 |
| C30 | 沟通 | permanent | 0.6 | 沟通频率期待 |
| C31 | 沟通 | permanent | 0.5 | 情绪表达方式（外放/内收） |
| C32 | 沟通 | permanent | 0.4 | 对报备行踪的看法 |

### R 阶段（角色，9 条）
| id | 组 | type | 权重 | 判据 |
|---|---|---|---|---|
| C06 | 结构 | resolvable | 0.8 | 未来 3 年是否计划离开当前城市 |
| C07 | 结构 | permanent | 0.6 | 工作作息（长期加班/倒班/出差） |
| C08 | 结构 | permanent | 0.5 | 通勤/生活圈重叠度 — 非对话探测，L0 地理计算 |
| C11 | 生活方式 | permanent | 0.5 | 作息时间（早睡早起/夜猫子） |
| C12 | 生活方式 | permanent | 0.4 | 整洁度与家务标准 |
| C23 | 家庭 | permanent | 0.9 | 婚后是否与父母同住 |
| C26 | 家庭 | resolvable | 0.6 | 过年/节假日的安排 |
| C27 | 金钱 | resolvable | 0.7 | 婚后财务安排 |
| C28 | 金钱 | permanent | 0.6 | 对彩礼/嫁妆的基本立场 |
| C29 | 金钱 | resolvable | 0.5 | 大额支出的决策方式与产权安排 |

## 四条非对话判据（硬拦 probe）
C04 / C05 / C08 / C20 — 不从对话问，只保留 signal 供判定。工程侧在 `pickCriteria()` 里过滤。

## 工程注意
`ask_direction` 当前 32 条全为 `both`，A→B 单向判据尚未录入。双向 gate 现在是"同一条判两遍"，不是真正带方向的门槛。
`criteria.json[].judge` 是答案取值域（29 种），输出契约里的 `judge` 是判定结果（pass/fail/unknown）。建议前者改名 `answer_domain`。
