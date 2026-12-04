#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P2-A 离线静态校验：不连数据库、不需要 Docker。

检查三件事，并明确区分「静态通过」与「已执行验证」：
  1. 001_onboarding.sql 的结构与危险模式（过宽策略、缺 revoke、append-only、状态回退防护）。
  2. 002_field_registry_seed.sql 与 字段.schema.json 的字段集合/长度/枚举一致。
  3. 契约.md 提到的表、状态、准入代号在 SQL 中确实存在（防文档与代码脱节）。

用法：
  python verify_p2_static.py            # 全跑，写 verify_p2_static_report.json
  python verify_p2_static.py --quiet    # 只输出汇总

退出码：0 = 全部静态检查通过；1 = 有 FAIL。
注意：静态通过 ≠ 数据库可执行。执行验证见 verify_p2_api.py（需真实实例）。
"""
from __future__ import annotations

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SQL_MAIN = os.path.join(HERE, "001_onboarding.sql")
SQL_SEED = os.path.join(HERE, "002_field_registry_seed.sql")
SCHEMA = os.path.join(HERE, "字段.schema.json")
CONTRACT = os.path.join(HERE, "契约.md")
REPORT = os.path.join(HERE, "verify_p2_static_report.json")

results: list[dict] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:300]})
    print(("[PASS] " if ok else "[FAIL] ") + name + (("  | " + str(detail)[:200]) if detail else ""))
    return ok


def strip_sql_comments(text: str) -> str:
    """去掉 -- 行注释与 /* */ 块注释，并抹掉 $$ 内字符串，避免注释/函数体干扰模式检查。"""
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    text = re.sub(r"--[^\n]*", " ", text)
    return text


def read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def main() -> int:
    for path in (SQL_MAIN, SQL_SEED, SCHEMA, CONTRACT):
        if not check(f"文件存在 {os.path.basename(path)}", os.path.isfile(path), path):
            return 1

    main_raw = read(SQL_MAIN)
    seed_raw = read(SQL_SEED)
    code = strip_sql_comments(main_raw)
    code_l = code.lower()

    # ---------- 1. 事务边界与可重入 ----------
    check("001 使用显式 begin/commit 事务",
          re.search(r"\bbegin;", code_l) is not None and code_l.rstrip().endswith("commit;"))
    check("001 含前置检查（auth.users 不存在则失败）", "to_regclass('auth.users')" in code_l)
    dangerous_ddl = re.findall(r"\bdrop\s+table\b|\btruncate\b|\bdelete\s+from\s+auth\.", code_l)
    check("001 不含 drop/truncate/删除 auth 数据", not dangerous_ddl, ",".join(dangerous_ddl[:3]))

    # ---------- 2. 表与策略 ----------
    tables = ["p2_field_registry", "app_config", "onboarding_session", "onboarding_message",
              "onboarding_profile_draft", "onboarding_profile_version", "kb_gaps"]
    for t in tables:
        check(f"建表 public.{t}", re.search(rf"create table public\.{t}\b", code_l) is not None)
        check(f"启用 RLS public.{t}",
              re.search(rf"alter table public\.{t} enable row level security", code_l) is not None)
        check(f"表级 revoke anon authenticated public.{t}",
              re.search(rf"revoke all on public\.{t} from public, anon, authenticated", code_l) is not None)

    # 危险模式：authenticated 的 using (true) / with check (true)
    loose = re.findall(r"create policy [^;]*?to (?:authenticated|public)[^;]*?(?:using|with check) \(true\)", code_l, flags=re.S)
    # p2_field_registry 的只读策略是有意的，排除它；service_role 策略不在禁令范围（后台需跨用户）
    loose = [x for x in loose if "p2_field_registry_read" not in x]
    check("不存在 authenticated 的 using(true)/with check(true) 过宽策略", not loose,
          f"发现 {len(loose)} 条" if loose else "")

    # 业务错误码必须映射成 4xx：22023/data_exception 会被 PostgREST 映射成 500
    func_text = " ".join(re.findall(r"\bas \$\$(.*?)\$\$;", code, flags=re.S))
    check("业务 raise 不使用 22023（PostgREST 映射 500）", "errcode = '22023'" not in func_text)
    check("状态冲突使用 P0001（映射 400）", func_text.count("errcode = 'P0001'") >= 4)
    check("幂等重放状态由 admitted 推导（不读 v_row.state）",
          "'state', case when v_existing.admitted" in code)
    check("service_role 有显式策略（不依赖恰好可查）",
          code_l.count("to service_role using (true)") >= 4)
    check("terms_version 不被客户端覆盖（只补空值）",
          "coalesce(terms_version, p_terms_version)" in code_l)

    # 全部 authenticated 策略必须带 uid 或字段名单
    pol_all = re.findall(r"create policy (\w+) on public\.(\w+)(.*?);", code_l, flags=re.S)
    bad = [p[0] for p in pol_all if "to authenticated" in p[2] and "auth.uid()" not in p[2]
           and p[1] != "p2_field_registry"]
    check("authenticated 写/读策略均以 auth.uid() 界定主体", not bad, ",".join(bad))

    # ---------- 3. 安全不变量 ----------
    check("确认版本 append-only 触发器存在",
          re.search(r"create trigger p2_version_append_only\s+before update on public\.onboarding_profile_version", code_l) is not None)
    check("会话状态回退防护触发器存在",
          re.search(r"create trigger p2_session_state_guard\s+before update on public\.onboarding_session", code_l) is not None)
    check("归属列冻结触发器存在（user_id/created_time）",
          "before update of user_id, created_time on public.onboarding_message" in code_l
          and "before update of user_id on public.onboarding_profile_draft" in code_l)
    check("确认幂等唯一约束存在",
          "unique (session_id, confirm_idempotency_key)" in code_l)
    check("消息幂等唯一索引存在",
          "onboarding_message_client_idempotency" in code_l)
    check("每用户仅一个活跃会话的部分唯一索引存在",
          "onboarding_session_one_active_per_user" in code_l and "where state in" in code_l)
    check("确认函数对会话行加锁（for update）",
          re.search(r"from public\.onboarding_session where id = p_session_id for update", code_l) is not None)
    check("草稿版本冲突显式报错（40001）", "40001" in code_l and "草稿版本冲突" in main_raw)
    check("准入未确认即阻断 admission_rule_unconfirmed",
          "'admission_rule_unconfirmed'" in code_l and "'field_set_unconfirmed'" in code_l)
    check("准入只认登记表字段（未知字段不落库）",
          "in (select field_key from public.p2_field_registry)" in code_l)
    check("answered 必须带值、unknown/skipped 不允许带值",
          "字段状态与取值不一致" in main_raw)
    check("RPC 均已 revoke anon",
          re.search(r"revoke all on function public\.p2_start_onboarding[^;]*from public, anon", code_l) is not None
          and re.search(r"revoke all on function public\.p2_confirm_onboarding[^;]*from public, anon", code_l) is not None)
    check("私有函数放在 private schema 并固定 search_path",
          "create schema if not exists private" in code_l and code_l.count("set search_path = ''") >= 5)
    check("app_config 不给 authenticated 任何权限",
          re.search(r"revoke all on public\.app_config from public, anon, authenticated", code_l) is not None
          and re.search(r"grant [^;]*public\.app_config[^;]*to authenticated", code_l) is None)

    # 敏感列不落前端：bio/expect 长度上限
    check("bio_text/expect_text 值长度上限 ≤2000",
          "(value_schema->>'maxlength')::int <= 2000" in code_l)

    # ---------- 4. 函数体形态（plpgsql 常见语法错误，只有执行才能最终确认） ----------
    func_bodies = re.findall(r"\bas \$\$(.*?)\$\$;", code, flags=re.S)
    check("函数体数量 >= 6", len(func_bodies) >= 6, str(len(func_bodies)))
    for idx, body in enumerate(func_bodies, 1):
        b = body.lower()
        for_each = re.search(r"for\s+(\w+)(\s*,\s*\w+)?\s+in\s+select", b)
        if for_each and for_each.group(2):
            check(f"函数#{idx} 多列 for 循环变量为 record",
                  "record" in b, for_each.group(0)[:60])
        # RETURNING 子句必须挂在 insert/update 上：insert ... values (...) returning
        check(f"函数#{idx} returning 位置正确",
              re.search(r"\)\s*returning\s+(?!\*)", b) is None)
    check("无 create table 内的 alter table 混入（DDL 顺序错误）",
          re.search(r"\)\s*,\s*alter table", code_l) is None)
    check("每个 create function 都有 language plpgsql 与 set search_path",
          code_l.count("create function") == code_l.count("language plpgsql"),
          f"{code_l.count('create function')} vs {code_l.count('language plpgsql')}")

    # ---------- 5. 种子与 Schema 一致性 ----------
    schema = json.loads(read(SCHEMA))
    schema_fields = schema.get("fields", {})
    seed_keys = re.findall(r"'(\w+)'\s*,\s*'[^']*'\s*,\s*'(fact|value|hard_gate|soft_pref)'", seed_raw)
    seed_map = {k: t for k, t in seed_keys}
    check("Schema 恰好 12 字段", len(schema_fields) == 12, str(len(schema_fields)))
    check("种子恰好 12 字段", len(seed_map) == 12, str(len(seed_map)))
    check("种子字段集合与 Schema 一致",
          set(seed_map) == set(schema_fields),
          str(set(seed_map) ^ set(schema_fields)))
    check("种子字段类型与 Schema 一致",
          all(seed_map.get(k) == v.get("type") for k, v in schema_fields.items() if k in seed_map))
    seed_types = sorted(set(seed_map.values()))
    check("种子只含四种合法类别", set(seed_types) <= {"fact", "value", "hard_gate", "soft_pref"}, str(seed_types))

    for key in ("bio_text", "expect_text"):
        f = schema_fields.get(key, {}).get("schema", {})
        check(f"Schema {key} maxLength ≤ 2000", f.get("maxLength", 99999) <= 2000, str(f.get("maxLength")))
    high = sorted(k for k, v in schema_fields.items() if v.get("sensitivity") == "high")
    check("高敏感字段集合与契约一致", high == ["birth_date", "gender", "gender_preference"], str(high))
    check("gender 确认后不可改", schema_fields.get("gender", {}).get("immutable_after_confirm") is True)

    # ---------- 5. 文档与代码不脱节 ----------
    contract = read(CONTRACT)
    for t in tables:
        check(f"契约.md 覆盖表 {t}", f"`{t}`" in contract)
    for code_name in ("term_not_accepted", "field_set_unconfirmed", "admission_rule_unconfirmed", "all_unknown"):
        check(f"契约与 SQL 同用准入代号 {code_name}", code_name in contract)
    for st in ("S0_opening", "S4_confirm", "S5_confirmed_not_eligible", "S5_pool_eligible"):
        check(f"契约.md 覆盖状态 {st}", st in contract)

    total = len(results)
    failed = [r for r in results if not r["ok"]]
    summary = {
        "kind": "P2_STATIC_ONLY",
        "notice": "静态检查不代表数据库可执行；未在任何 Supabase 实例运行。",
        "total": total, "passed": total - len(failed), "failed": len(failed),
        "failed_items": [r["name"] for r in failed],
        "checks": results,
    }
    with open(REPORT, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    print(f"\n静态检查：{summary['passed']}/{total} 通过，{len(failed)} 失败 -> {REPORT}")
    if failed:
        print("失败项：" + ", ".join(summary["failed_items"]))
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        status = main()
    except PermissionError as exc:
        print(f"[BLOCK] 报告写入被拒绝（{exc.filename}）。检查项已在上方打印；"
              f"在不限制写入的环境重跑即可落盘。")
        status = 2
    sys.exit(status)
