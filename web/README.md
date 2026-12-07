# web/ · H5 前端（仓库内副本）

本目录是 H5 原型 `D:\WorkBuddyOutput\2026-12-03\luckyblank-match-replica\app` 的仓库内副本。保留原目录结构、样式和 36 个可点页面，用于把“登录 → 资料收集 → 匹配 → 分身对话 → 双向表态 → 约会 → 反馈”闭环接到真实产品 API。

## 当前状态（Lane E）

- 页面框架、导航、样式沿用原型，**没有构建步骤、没有 npm 依赖**（UMD / 原生 JS，直接 `<script>` 引入）。
- 业务数据全部走产品 API（默认 `http://127.0.0.1:8787`，见 `api-client.js`）；Supabase 只用于 Auth 与照片 Storage（`cloud.js`）。
- 端到端主路径由 `real-flow.js` 接管；未接通的页面继续用演示数据，并在标题栏挂「演示数据」角标。
- 已删除原型的 6 秒假跳转（`matching`）与 1.6 秒假跳转（`date-success`）；匹配页改为轮询 `/api/matches/current`（4 秒），见面进展轮询 `/api/matches/:id`（5 秒）。
- 每个真实页面都有加载态 / 空态 / 错误态 / 重试；API 未启动时显示“网络不可用，以下为演示数据”并回退到原型页面，不白屏。
- 401 统一回登录页；`Idempotency-Key` 由 `api-client.js` 自动生成，幂等写接口遇 502/503 会用同一个 key 重试一次。

## 页面 ↔ 接口

### 真实接入（产品 API）

| 页面 id | 接口 |
|---|---|
| `login` / `register`（登录页内切换） | Supabase Auth（`KB.signInWithPassword` / `KB.signUp`），成功后进入 `home`。**Confirm email 已关闭，注册即登录**（无需点确认邮件）；三种验证模式见 `docs/注册与邮箱验证.md`。登录页另有「忘记密码」入口、`me` 页有「修改密码」入口 |
| `home` | `GET /api/home`（资料、当前匹配、约会上/待反馈、未读通知） |
| `matching` / `no-candidate` / `match-error` | `GET /api/matches/current` 轮询；`POST /api/matching/run` 仅在开发模式面板可用 |
| `recommendation` / `match-detail` | `GET /api/matches/:id`（候选卡最小投影、理由、判据、对话摘要） |
| `dialogue` | `GET /api/matches/:id`（`dialogue.messages`） |
| `waiting` / `female-ready` / `male-waiting` | `GET /api/matches/:id` + 5 秒轮询；表态按钮 `POST /api/matches/:id/decision` |
| `date-edit` → `date-success` | `POST /api/matches/:id/dates/proposals`（3–5 个方案，30–240 分钟，提前 2 小时） |
| `date-pick` | `POST /api/dates/:id/select`（非提案方选择） |
| `date-confirmed` / `date-today` / `date-attending` / `date-history` / `date-sent` | `GET /api/dates/:id`；`POST /api/dates/:id/confirm`、`/complete`；`POST /api/safety/checkins` |
| `dates` / `dates-empty` / `dates-done` / `dates-cancelled` | `GET /api/dates?scope=upcoming|completed|cancelled` |
| `records` / `records-empty` / `declined-detail` | `GET /api/matches`、`GET /api/matches/:id` |
| `feedback` / `feedback-no` → `feedback-saved` | `POST /api/feedback`（dateId 来自 `GET /api/home` 的 `pendingFeedback`） |
| `feedback-list` | `GET /api/feedback` |
| `notifications`（新增） | `GET /api/notifications`、`POST /api/notifications`（标记已读） |
| `safety`（新增） | `POST /api/reports`、`POST /api/blocks`、签到入口；紧急联系人只存本机 `localStorage`，不上传 |
| `onboard-chat`（新增） | `POST /api/onboarding/sessions`、`/messages`、`/confirm`；确认前显式勾选协议并 `POST /api/consents` |
| `me` / `profile-edit` | `GET /api/profile`、`PUT /api/profile`（乐观锁 `expectedVersion`）、`DELETE /api/me` |
| `onboard` / `onboard-profile`（旧引导表单） | 性别 + 标签走 `PUT /api/profile`；其余字段仍是原型表单 |
| `policy` | 静态文案；授权在 `onboard-chat` 勾选时提交 |

### 仍是演示数据（保留「演示数据」角标）

| 页面 id | 说明 |
|---|---|
| `gender` / `profile-input` / `photos` | 旧版一次性引导表单，未接产品 API；真实引导用 `onboard-chat` |
| `demo` | AI 分身知识边界演示（写死问题） |
| `no-candidate` / `match-error` | 静态结果页（无样例人物数据），由匹配流程真实进入 |

## 本地起服务

不要用 `file://` 打开。任选一个静态服务器：

```bash
cd web
python -m http.server 8000
# 打开 http://127.0.0.1:8000/
```

或 `npx serve -l 8000 web`。浏览器实测可用 8801 端口：

```bash
cd web
python -m http.server 8801
# 打开 http://127.0.0.1:8801/
```

## 配置

1. 复制示例：

   ```bash
   cp web/config.local.example.js web/config.local.js
   ```

2. 在 `config.local.js` 填写：
   - `url`：本地栈 `http://127.0.0.1:54321` 或测试项目 URL；
   - `publishableKey`：**本地 anon / publishable key**，不是 service_role；
   - `DATING_API_BASE`：产品 API，默认 `http://127.0.0.1:8787`；**生产部署用同源 `'/'`**（`dating-web` 由 Node 服务同源反代到产品 API）。

Supabase SDK 走**本地 `vendor/supabase.js`**（`vendor/` 内的 UMD 副本），不依赖外部 CDN，离线/内网也能加载。

3. 也可用页面参数临时覆盖（不落盘）：

   ```
   http://127.0.0.1:8801/?supabase=http://127.0.0.1:54321&api=http://127.0.0.1:8787
   ```

   `?api=`（或 `?datingApi=`）覆盖产品 API 基址；`api-client.js` 也直接读这两个参数，无 `config.local.js` 时同样生效。

4. 本地 Supabase 栈：

   ```bash
   supabase start -x edge-runtime,imgproxy
   ```

   必须保留 `-x edge-runtime,imgproxy`；启动后 API 为 `127.0.0.1:54321`。

5. 产品 API：

   ```bash
   npm run api        # node backend/api/server.cjs，默认 127.0.0.1:8787
   ```

   无云端密钥时可用 memory driver 调试：`REPOSITORY_DRIVER=memory ALLOW_DEV_AUTH=1 node backend/api/server.cjs`。
   调试头 `x-dev-user-id` 只用于本地 loopback，不得用于任何非本地环境。

## 指向两套 API 的区别

| 地址 | 用途 | 认证 |
|---|---|---|
| `http://127.0.0.1:54321` | Supabase Auth / Storage /（迁移期）PostgREST | anon key + Supabase session |
| `http://127.0.0.1:8787` | 产品业务 API（资料、收集、匹配、约会、反馈、安全、通知） | `Authorization: Bearer <Supabase access token>` |

## 测试

```bash
npm run test:web                          # 根目录执行；node --test web/tests
node --test web/tests/api-client.test.cjs # 只跑 API 客户端
```

`web/tests/api-client.test.cjs` 用 fake fetch 覆盖：成功包络 + query、写接口自动幂等键、显式 `idempotencyKey:null`、422 包络错误、HTTP 200 但 `ok:false`、401（只触发一次回登录）、401 刷新 token 后重试、超时（NETWORK + timeout）、503 幂等重试复用同一 key、dev 头。

`web/tests/index.js` 是目录入口 shim：Node v24.22.1 不支持 `node --test <目录>` 的目录发现，根脚本又要求这个形状，所以 shim 用子进程运行同目录测试文件。它不含业务逻辑。

## 约束

- 不提交 `config.local.js`、任何 `.env`、任何真实密钥；`config.js` 默认空 key。
- 不把 `service_role`、JWT signing secret、数据库密码写入前端。
- 候选卡只显示 `displayName`、`ageBand`、`city`、照片与匹配理由；不展示 `birth_date`、精确 `gender`、`gender_preference`（见 `docs/MVP_CONTRACT.md` §5）。
- 对话转录按用户名署名（`GET /api/matches/:id` 的 `me.side`/`me.displayName` + `peer.displayName`），红娘发言固定署名「红娘」；不出现 `A/B` 代号。
- 不保留假成功跳转；真实接口失败时展示失败态与重试。
