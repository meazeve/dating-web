# P2 对话式资料收集（onboarding）— 使用说明

状态：**契约草案 + 迁移草案，尚未在任何 Supabase 实例执行**。字段名单、敏感字段可见方式、准入阈值均为待产品确认项。

## 文件

| 文件 | 作用 | 已执行？ |
|---|---|---|
| `契约.md` | 字段字典草案、准入规则、授权矩阵、S0–S5 状态迁移表、幂等/并发、拟议 API、证据等级 | — |
| `字段.schema.json` | 12 字段的机器可读 schema（前后端共用、供测试校验） | 静态检查通过 |
| `001_onboarding.sql` | 建表 + trigger + RPC + 权限 + RLS | **否**，仅静态检查 |
| `002_field_registry_seed.sql` | 12 字段登记种子（`confirmed_at` 全空 = 一律不入池） | **否**，仅静态检查 |
| `verify_p2_static.py` | 离线静态校验（不连库） | **是（80/80）** |
| `verify_p2_api.py` | 真实实例越权/幂等/准入验证（需双账号 + 匿名） | **否**，仅 `--dry-run` 自检 |
| `onboarding-api.js` | 前端契约适配骨架（5 个接口、状态枚举、字段校验、幂等键复用），无网络 | 测试通过，未部署 |
| `onboarding.test.cjs` | 上述骨架的契约测试，`node onboarding.test.cjs` 直接跑 | **是（10/10）** |

## 执行顺序（需要 Docker 或经授权测试项目）

```powershell
# 1. 静态先过
$env:PYTHONDONTWRITEBYTECODE='1'
python verify_p2_static.py

# 2. 前置：P1 表（若还没建）
#    p1_standalone/001_profiles.sql 已在云端项目执行过，新库需重跑

# 3. 在目标库执行（本地示例）
#    不要用 supabase db query（多命令 + prepared statement 不支持）
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 001_onboarding.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 < 002_field_registry_seed.sql
docker exec -i supabase_db_local-p1 psql -U postgres -d postgres -c "notify pgrst, 'reload schema';"

# 4. 真实验证
$env:P1_API_URL='http://127.0.0.1:54321'
$env:P1_ANON_KEY='<anon>'
$env:P1_SERVICE_ROLE_KEY='<service_role>'
$env:P1_EXPECT_PROJECT_REF='local-p1'
python verify_p2_api.py
```

## 必须知道的边界

- 密钥只从环境变量读，不写进仓库、文档、报告（报告会 `scrub` JWT / key）。
- `P1_EXPECT_PROJECT_REF` 是唯一能自动拦住"把生产当测试"的机制，不填就直接 BLOCK。
- 脚本默认 `executed=false` 表述；**没有跑就不许在交接文档里写"已验证"**。
- 本轮 `verify_p2_static.py` 的报告 JSON 因沙箱写盘受限未能落盘，结果只在终端。
- 清理由脚本自行完成（删数据 + 删 auth 用户），失败会显式记为 FAIL，不静默。

## 与现有文档的关系

- 取代 `10_H5前后端分阶段执行提示词.md` P2-A 中"产出物路径待定"的部分；其验收清单仍然有效。
- 不改动 `p1_profiles`：P2 落库后是否同步回 `p1_profiles.intro/expect` 待定（见契约 §2.5）。
- 旧 `gitee/supabase/migrations/0001_init.sql` 仍然不可部署，本目录与其无自动迁移链关系。
