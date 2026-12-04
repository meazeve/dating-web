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
| [MVP 契约](docs/MVP_CONTRACT.md) | **本轮施工唯一依据**：范围、目录归属、枚举、12 字段与隐私投影、默认配置、HTTP API、仓储/引擎接口、测试与证据等级 |
| [决策记录](docs/DECISIONS.md) | 4 项地基默认决策与理由（12 字段、敏感投影、准入阈值、表命名） |
| [状态基线](docs/STATUS.md) | 当前证据表：已执行验证 / 静态通过 / 未验证 / 云端阻塞，供后续 agent 更新 |
| [双向匹配打分算法设计](docs/双向匹配打分算法设计.md) | 门控 / 画像匹配 / 对话验证三层打分，`S = gate(A→B)·gate(B→A)·√(desire(A→B)·desire(B→A))` |
| [筛选清单与提示词](docs/筛选清单与提示词.md) | 44 个开源项三档审计（保留 7 / 备查 12 / 排除 25）+ 六套可直接粘贴的提示词 + 落地顺序 |
| [数据层说明](supabase/README.md) | Supabase 本地启动、RLS 验证用例、字段与打分算法对齐 |

## 数据层（历史草稿，不可直接部署）

> 本节描述旧 `migrations/0001_init.sql` 的十表草稿。该文件**禁止修改/部署**；真实数据层是 `p1_standalone` + `p2_onboarding` + `p3_profile` + `p4_mvp`（见 [MVP 契约](docs/MVP_CONTRACT.md) §3）。以下保留为历史记录。

`supabase/` 下已产出 10 张表 + RLS 的初始化迁移（`migrations/0001_init.sql`）、`seed.sql`（假数据）与 [数据层说明](supabase/README.md)。状态：**已静态复核，尚未在装好 Supabase CLI 的机器上实跑验收**。

待办（来自数据层交付说明）：
- `users` 的列级遮蔽（他人只读 `name/username/avatar_url`）当前靠客户端约束，未做 view/RPC；后续可追加。
- 算法文档称 `rejection_list`，实际建表为 `rejection_log`（按提示词命名），语义对应。
- 本机缺 Supabase CLI / psql，需装好后 `supabase db reset` 验证可重复执行与两个账号的 RLS 用例。

## 落地顺序（历史规划，本轮以 MVP 契约 §2/§15 为准）

1. 起 uni-app 项目，跑通 4 个 tabBar 页 + 登录门（`dev:h5` 网站形态）—— 1 周
2. 建 Supabase 数据层（10 张表 + RLS）—— 3 天
3. 做资料页 → 画像抽取（两段文本 → JSON）—— 3 天
4. **实现双向打分（纯函数 + 单测）—— 1 周 ← 分水岭**，做完即可演示"两份真实资料 → 一个双向分数 + 3 条理由"
5. 补 23 页剩余页面 —— 2 周
6. 接双分身对话（先单对，再批量）—— 2 周
7. 种子池分池（200+ 人后再做）—— 3 天

## 本轮 MVP 地基（2026-12-04）

本轮只做端到端 MVP 的地基，不实现业务功能。施工依据见 [docs/MVP_CONTRACT.md](docs/MVP_CONTRACT.md)。

```
gitee/
├── docs/MVP_CONTRACT.md        契约（唯一施工依据）
├── docs/DECISIONS.md           4 项默认决策
├── docs/STATUS.md              证据基线
├── backend/
│   ├── core/constants.cjs      枚举/12 字段/限制/错误码（零依赖）
│   ├── repositories/           数据层（后续 agent 创建）
│   ├── engines/                资料收集 / 匹配 / 对话 / 安全（后续）
│   ├── api/                    产品 HTTP API（后续）
│   ├── scripts/                e2e（后续）
│   └── index.js                测试目录入口 shim（非业务）
├── supabase/p4_mvp/            MVP 新表与 demo bootstrap（后续）
├── web/                        H5 原型副本（39 屏，7 屏已接后端）
└── package.json                根脚本（private, commonjs）
```

根命令：

```bash
npm test          # node --test backend；经 backend/index.js 目录 shim
npm run test:web  # node --test web/tests；经 web/tests/index.js 目录 shim
npm run api       # node backend/api/server.cjs（文件由 API lane 创建，当前可能不存在）
npm run e2e       # node backend/scripts/e2e.cjs（文件由 API lane 创建，当前可能不存在）
```

当前 Node v24.22.1 不把 `node --test <目录>` 当目录递归发现，因此仓库放了两个**测试入口 shim**：它们只负责用子进程运行测试文件，不含业务逻辑。备用命令：

```bash
node --test "backend/**/*.test.cjs"
node --test "web/tests/**/*.test.cjs"
```

`backend/package.json` 保持原样（`type: module`）；根 `package.json` 是 `type: commonjs`，契约/共享文件用 `.cjs`。

前端本地起服务、Supabase 栈与产品 API 的指向见 [web/README.md](web/README.md)。云端 Supabase 当前**阻塞**：本机没有密钥环境变量，禁止猜密钥或连接云端。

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
