# dating-web

> AI 分身交友小程序 / H5 —— 每个用户一个 AI 分身，分身之间先谈，真人只在匹配结果出来后决定见不见；见面时间地点由分身协调。
>
> 对标参考：Ditto（Result as a Service，每周三位匹配，匹配→赴约约 20%，配对率 69%）。

## 项目状态

本仓库处于**准备阶段**，当前内容是前期规划文档（技术选型 + 算法设计 + 落地提示词）。代码尚未开始编写。

- 远端：<https://gitee.com/vast-engineer_0/dating-web>（空仓库）
- 本地路径：`D:\Users\pyz86\Desktop\AI产品\dating APP\gitee`
- 当前阶段：设计定稿 → 准备首次提交（本轮仅本地准备，不推送）

## 核心结论（已定）

设计稿（23 页，`qny.luckyblank.cn/match/v1.0`）交付的是"壳"，护城河在"匹配中"loading 页背后。**壳可外包，引擎自己主导。**

五层流水线：

```
L0 硬过滤(SQL) → L1 画像抽取(LLM 一次) → L2 语义粗筛(embedding, top-K)
              → L3 分身对话(3~5 轮, 最贵) → L4 结果合成
```

- **双向打分**是唯一护城河：`A→B` 与 `B→A` 各算一次，几何平均合并；一方无感就把分数拉低。
- 软条件（如"喜欢宠物"）不进 L0 硬筛，而是作为 L3 分身对话的触发点。
- 保留审核 / 举报 / 封禁三件套；付费 / 收费模式本轮不做。

## 技术栈（已定死）

| 层 | 选型 |
|---|---|
| 前端 | uni-app（Vue3 + TS + Vite）+ Pinia + SCSS(rpx)，一份代码出 H5 / 微信小程序 / App |
| 后端 | Supabase（Postgres 15 + pgvector + RLS + Storage + Edge Functions） |
| 算法 | Edge Functions 跑 L0/L1（TS）；Python 服务跑 L2（LLM 编排） |
| 编排 | LangGraph.js（TS 一栈到底） |

用 `pgvector` 直接淘汰 Qdrant / Weaviate / LanceDB。uni-app 的 `dev:h5` 产物就是标准 Web，不存在"先 web 再套 uni-app"的两段式。

## 文档

| 文档 | 内容 |
|---|---|
| [双向匹配打分算法设计](docs/双向匹配打分算法设计.md) | 门控 / 画像匹配 / 对话验证三层打分，`S = gate(A→B)·gate(B→A)·√(desire(A→B)·desire(B→A))` |
| [筛选清单与提示词](docs/筛选清单与提示词.md) | 44 个开源项三档审计（保留 7 / 备查 12 / 排除 25）+ 六套可直接粘贴的提示词 + 落地顺序 |

## 落地顺序（建议）

1. 起 uni-app 项目，跑通 4 个 tabBar 页 + 登录门 —— 1 周
2. 建 Supabase 数据层（10 张表 + RLS）—— 3 天
3. 做资料页 → 画像抽取（两段文本 → JSON）—— 3 天
4. **实现双向打分（纯函数 + 单测）—— 1 周 ← 分水岭**，做完即可演示"两份真实资料 → 一个双向分数 + 3 条理由"
5. 补 23 页剩余页面 —— 2 周
6. 接双分身对话（先单对，再批量）—— 2 周
7. 种子池分池（200+ 人后再做）—— 3 天

## 本地操作

```bash
# 状态 / 提交（本轮不推送）
git status
git add -A
git commit -m "chore: 初始化仓库，纳入前期规划文档"

# 将来推送时
git remote add origin https://gitee.com/vast-engineer_0/dating-web.git
git push -u origin master
```
