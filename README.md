# dating-web

> **目标是网站（Web）**：每个用户一个 AI 分身，分身之间先谈，真人只在匹配结果出来后决定见不见；见面时间地点由分身协调。
>
> 对标参考：Ditto（Result as a Service，每周三位匹配，匹配→赴约约 20%，配对率 69%）。
>
> 实现方式：uni-app（Vue3 + TS + Vite），以 `npm run dev:h5` 产出标准 Web 站点。保留 uni-app 是为了未来可出小程序 / App，但**本轮交付目标是网站**。

## 项目状态

本仓库处于**准备阶段**，当前内容是前期规划文档（技术选型 + 算法设计 + 落地提示词）。代码尚未开始编写。

- Gitee 远端：<https://gitee.com/vast-engineer_0/dating-web>
- GitHub 远端：<https://github.com/meazeve/dating-web>
- 本地路径：`D:\Users\pyz86\Desktop\AI产品\dating APP\gitee`
- 当前阶段：设计定稿 → 已提交，等待首次推送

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
| 前端 | uni-app（Vue3 + TS + Vite）+ Pinia + SCSS(rpx)，`dev:h5` 出网站（本轮目标）；保留小程序 / App 能力但不交付 |
| 后端 | Supabase（Postgres 15 + pgvector + RLS + Storage + Edge Functions） |
| 算法 | Edge Functions 跑 L0/L1（TS）；Python 服务跑 L2（LLM 编排） |
| 编排 | LangGraph.js（TS 一栈到底） |

用 `pgvector` 直接淘汰 Qdrant / Weaviate / LanceDB。uni-app 的 `dev:h5` 产物就是标准 Web，不存在"先 web 再套 uni-app"的两段式。

## 文档

| 文档 | 内容 |
|---|---|
| [双向匹配打分算法设计](docs/双向匹配打分算法设计.md) | 门控 / 画像匹配 / 对话验证三层打分，`S = gate(A→B)·gate(B→A)·√(desire(A→B)·desire(B→A))` |
| [筛选清单与提示词](docs/筛选清单与提示词.md) | 44 个开源项三档审计（保留 7 / 备查 12 / 排除 25）+ 六套可直接粘贴的提示词 + 落地顺序 |
| [数据层说明](supabase/README.md) | Supabase 本地启动、RLS 验证用例、字段与打分算法对齐 |

## 数据层（已完成）

`supabase/` 下已产出 10 张表 + RLS 的初始化迁移（`migrations/0001_init.sql`）、`seed.sql`（假数据）与 [数据层说明](supabase/README.md)。状态：**已静态复核，尚未在装好 Supabase CLI 的机器上实跑验收**。

待办（来自数据层交付说明）：
- `users` 的列级遮蔽（他人只读 `name/username/avatar_url`）当前靠客户端约束，未做 view/RPC；后续可追加。
- 算法文档称 `rejection_list`，实际建表为 `rejection_log`（按提示词命名），语义对应。
- 本机缺 Supabase CLI / psql，需装好后 `supabase db reset` 验证可重复执行与两个账号的 RLS 用例。

## 落地顺序（建议）

1. 起 uni-app 项目，跑通 4 个 tabBar 页 + 登录门（`dev:h5` 网站形态）—— 1 周
2. 建 Supabase 数据层（10 张表 + RLS）—— 3 天
3. 做资料页 → 画像抽取（两段文本 → JSON）—— 3 天
4. **实现双向打分（纯函数 + 单测）—— 1 周 ← 分水岭**，做完即可演示"两份真实资料 → 一个双向分数 + 3 条理由"
5. 补 23 页剩余页面 —— 2 周
6. 接双分身对话（先单对，再批量）—— 2 周
7. 种子池分池（200+ 人后再做）—— 3 天

## 本地操作

```bash
# 状态 / 提交
git status
git add -A
git commit -m "docs: 说明同步远端"

# 推送：origin = Gitee，github = GitHub（两个远端同时存在）
git push origin master
git push github master

# 或在 GitHub Desktop 里直接打开本目录（gitee/），点 Fetch/Push 即同步 GitHub
```

未纳入仓库的本地内容：`local-p1/`（本地 Supabase 隔离栈配置与验证脚本）、`supabase/p1_standalone/`（P1 独立验证脚本），保留在本机不入库。
