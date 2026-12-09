#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P3 运维/客服后台 离线静态校验：不连数据库、不需要 Docker、不发任何网络请求。

检查内容（并明确区分「静态通过」与「已执行验证」）：
  1. 001_admin.sql 的事务边界、幂等性（if not exists / create or replace / drop ... if exists）。
  2. 8 张后台表：建表、RLS 开启、表级对 anon+authenticated 零授权、无 grant all、无 using(true)。
  3. append-only 表（admin_audit_log / llm_usage）：无 UPDATE/DELETE 授权、无 UPDATE/DELETE 策略、
     且有连 owner 都拦的触发器。
  4. 角色表：软撤销列存在、无物理删除路径、部分唯一索引、自我提权防护。
  5. RPC：每个 public 函数都有 revoke public+anon；特权 RPC 必须调用 private.p3_require_role；
     签名在 create / revoke / grant 三处一致；service_role 专用函数不得授予 authenticated。
  6. 工单状态机：check 约束里的状态与触发器里的合法迁移一一对应，closed 为终态。
  7. 文档不脱节：契约.md 覆盖全部表与角色；README 用 docker exec + psql 而非 supabase db query。

用法：
  python verify_p3_static.py            # 全跑，写 verify_p3_static_report.json
  python verify_p3_static.py --quiet    # 只输出汇总

退出码：0 = 全部静态检查通过；1 = 有 FAIL；2 = BLOCK（文件缺失/不可读）。
注意：静态通过 ≠ 数据库可执行。执行验证见 verify_p3_api.py（需真实实例）。
"""
from __future__ import annotations

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SQL_MAIN = os.path.join(HERE, "001_admin.sql")
SQL_PATCH = os.path.join(HERE, "002_admin_audit_enum_fix.sql")
SQL_REPORT = os.path.join(HERE, "003_admin_report_queue.sql")
SQL_REVIEW = os.path.join(HERE, "004_admin_report_review.sql")
CONTRACT = os.path.join(HERE, "契约.md")
README = os.path.join(HERE, "README.md")
REPORT = os.path.join(HERE, "verify_p3_static_report.json")

TABLES = [
    "admin_roles",
    "admin_audit_log",
    "admin_user_bans",
    "support_tickets",
    "support_ticket_messages",
    "llm_model_config",
    "llm_usage",
    "llm_provider_registry",
]
APPEND_ONLY = ["admin_audit_log", "llm_usage"]
USER_SCOPE_RPCS = {"p3_create_ticket", "p3_my_tickets", "p3_reply_ticket", "p3_close_ticket"}
SERVICE_ONLY_RPCS = {"p3_record_llm_usage", "p3_audit_event"}
SUPER_ADMIN_ONLY_RPCS = {"p3_grant_role", "p3_revoke_role", "p3_audit_query"}
SUPPORT_RPCS = {"p3_support_list_tickets", "p3_support_ticket_detail", "p3_support_reply"}
OPS_RPCS = {
    "p3_list_roles", "p3_ban_user", "p3_unban_user", "p3_list_bans",
    "p3_ops_user_snapshot", "p3_get_model_config", "p3_set_model_config",
    "p3_llm_usage_summary", "p3_export_llm_usage", "p3_audit_query_self",
}
REQUIRED_LLM_USAGE_COLUMNS = [
    "purpose", "provider", "model", "prompt_tokens", "completion_tokens",
    "total_tokens", "cost_cny", "status", "error_kind", "created_at",
]
LLM_ERROR_KINDS = [
    "config", "unknown_model", "budget_exceeded", "timeout", "rate_limited",
    "client_error", "server_error", "network", "invalid_response",
]
SERVER_EVENT_ACTIONS = [
    "login_success", "login_failed", "login_denied", "logout", "authz_denied",
    "ops_user_list", "ops_user_detail", "ticket_transition_rejected",
]
REQUIRED_AUDIT_ACTIONS = [
    "role_grant", "role_revoke", "user_ban", "user_unban",
    "profile_view", "data_export", "model_config_change",
]
TICKET_STATUSES = ["open", "in_progress", "waiting_user", "resolved", "closed"]

results: list[dict] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:300]})
    if not QUIET:
        print(("[PASS] " if ok else "[FAIL] ") + name + (("  | " + str(detail)[:200]) if detail else ""))
    return ok


def strip_sql_comments(text: str) -> str:
    """去掉 -- 行注释与 /* */ 块注释，避免注释里的字样干扰模式检查。"""
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    text = re.sub(r"--[^\n]*", " ", text)
    return text


def read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def split_args(sig: str) -> list[str]:
    sig = sig.strip()
    if not sig:
        return []
    return [p.strip() for p in sig.split(",")]


def main() -> int:
    for path in (SQL_MAIN, CONTRACT, README):
        if not check(f"文件存在 {os.path.basename(path)}", os.path.isfile(path), path):
            print("[BLOCK] 缺少必需文件，终止。")
            return 2

    raw = read(SQL_MAIN)
    code = strip_sql_comments(raw)
    code_l = code.lower()

    # ---------- 1. 事务边界与可重入 ----------
    check("001 使用显式 begin/commit 事务",
          re.search(r"\bbegin;", code_l) is not None and code_l.rstrip().endswith("commit;"))
    check("001 含前置检查（auth.users 不存在则失败）", "to_regclass('auth.users')" in code_l)
    dangerous_ddl = re.findall(r"\bdrop\s+table\b|\btruncate\b|\bdelete\s+from\s+auth\.", code_l)
    check("001 不含 drop table / truncate / 删除 auth 数据", not dangerous_ddl, ",".join(dangerous_ddl[:3]))
    check("001 不使用 force row level security（会拦死 owner 的 RPC）",
          "force row level security" not in code_l)

    # 002 枚举补丁：必须幂等（drop constraint if exists）、必须覆盖 001 里
    # p3_audit 实际写入而 001 枚举又确实缺的值，否则旧库修不好、新库重复跑会报错。
    patch_raw = read(SQL_PATCH) if os.path.isfile(SQL_PATCH) else ""
    patch_l = strip_sql_comments(patch_raw).lower()
    check("002 补丁存在且使用显式 begin/commit",
          bool(patch_l) and "begin;" in patch_l and "commit;" in patch_l)
    check("002 补丁对两条约束都用 drop constraint if exists（幂等可重跑）",
          patch_l.count("drop constraint if exists admin_audit_log_action_check") >= 1
          and patch_l.count("drop constraint if exists admin_audit_log_target_type_check") >= 1)
    check("002 补丁补的 action 与 001 里 p3_audit 写入的一致",
          "provider_registry_change" in patch_l and "'provider_registry_change'" in code_l)
    check("002 补丁补的 target_type 与 001 里 p3_audit 写入的一致",
          "'provider_registry'" in patch_l and "'provider_registry'" in code_l)
    check("002 补丁不碰数据、授权与函数（只改 check 约束）",
          not re.search(r"\binsert\s+into\b|\bdelete\s+from\b|\bupdate\b|\bgrant\b|\brevoke\b|create or replace function",
                        patch_l))

    # 003 举报队列：只读、有审计、无 email / detail 原文、无处置权。
    report_raw = read(SQL_REPORT) if os.path.isfile(SQL_REPORT) else ""
    report_l = strip_sql_comments(report_raw).lower()
    report_body = ""
    if report_l:
        m = re.search(r"create or replace function public\.p3_support_report_queue\(.*?\)\s+returns jsonb(.*?)\$\$;",
                      report_l, re.S)
        report_body = m.group(1) if m else ""
    check("003 举报队列 RPC 存在且 security definer",
          bool(report_body) and "security definer" in report_body)
    check("003 举报队列只给 support / super_admin",
          "private.p3_require_role(array['support', 'super_admin'])" in report_body)
    check("003 举报队列不返回 email / detail 原文 / evidence 内容",
          "email" not in report_body
          and "'detail', r.detail" not in report_body
          and "'evidence', r.evidence" not in report_body)
    check("003 举报队列每次调用写审计",
          "private.p3_audit(" in report_body and "report_queue_view" in report_body)
    check("003 用 volatile（默认）而非 stable（因为要写审计）",
          "stable" not in report_body)
    check("003 枚举重建覆盖 action 与 target_type 两条",
          report_l.count("drop constraint if exists admin_audit_log_action_check") >= 1
          and report_l.count("drop constraint if exists admin_audit_log_target_type_check") >= 1)
    check("003 不含处置动作（warn/suspend/ban/dismiss 由产品 API 超管执行）",
          not re.search(r"\bupdate\s+public\.mvp_report\b|\bdelete\s+from\s+public\.mvp_report\b", report_body))
    check("003 队列回读自己的建议状态（双端同步），且不读别人的建议",
          "'suggestion_status', s.status" in report_body
          and "dedupe_key = 'report:' || r.id::text || ':' || v_uid::text" in report_body)
    check("003 队列仍不返回建议原文以外的敏感字段（detail/email/evidence）",
          "'detail', r.detail" not in report_body and "email" not in report_body)

    # 004 复核闭环：客服建议 + ops 队列 + 双端同步；仍无处置权。
    review_raw = read(SQL_REVIEW) if os.path.isfile(SQL_REVIEW) else ""
    review_l = strip_sql_comments(review_raw).lower()
    suggest_body = ""
    queue_body = ""
    if review_l:
        m = re.search(r"create or replace function public\.p3_support_report_suggest\(.*?\)\s+returns jsonb(.*?)\$\$;",
                      review_l, re.S)
        suggest_body = m.group(1) if m else ""
        m = re.search(r"create or replace function public\.p3_ops_review_queue\(.*?\)\s+returns jsonb(.*?)\$\$;",
                      review_l, re.S)
        queue_body = m.group(1) if m else ""
    check("004 迁移存在且用显式 begin/commit",
          bool(review_l) and "begin;" in review_l and "commit;" in review_l)
    check("004 有 p4_mvp 前置依赖守卫（缺 mvp_review_item 直接失败，不静默降级）",
          "to_regclass('public.mvp_review_item')" in review_l
          and "to_regclass('public.mvp_report')" in review_l)
    check("004 建议 RPC 存在且 security definer",
          bool(suggest_body) and "security definer" in suggest_body)
    check("004 建议 RPC 只给 support / super_admin",
          "private.p3_require_role(array['support', 'super_admin'])" in suggest_body)
    check("004 建议写进已有的 mvp_review_item（不新建第二份事实表）",
          "insert into public.mvp_review_item" in suggest_body
          and "create table" not in review_l)
    check("004 建议幂等：dedupe_key 含 report_id 与建议人 uid",
          "'report:' || p_report_id::text || ':' || v_uid::text" in suggest_body)
    check("004 建议 RPC 仍无处置权（不写 mvp_report）",
          not re.search(r"\bupdate\s+public\.mvp_report\b|\bdelete\s+from\s+public\.mvp_report\b|\binsert\s+into\s+public\.mvp_report\b", suggest_body))
    check("004 建议 RPC 拒绝已处置举报（防秋后改建议）",
          "report already resolved" in suggest_body)
    check("004 建议 RPC 每次写审计（create / update 两分支）",
          "report_suggest_create" in suggest_body and "report_suggest_update" in suggest_body)
    check("004 建议 RPC 不返回 email / detail / evidence",
          "email" not in suggest_body and "'detail'" not in suggest_body and "evidence" not in suggest_body)
    check("004 ops 队列 RPC 存在且只给 ops / super_admin",
          bool(queue_body) and "security definer" in queue_body
          and "private.p3_require_role(array['ops', 'super_admin'])" in queue_body)
    check("004 ops 队列不返回 detail / email / evidence",
          "email" not in queue_body and "'detail'" not in queue_body and "evidence" not in queue_body)
    check("004 ops 队列 join 举报处置状态（双端一致）",
          "left join public.mvp_report r on r.id::text = i.source_id" in queue_body
          and "'report_status', r.status" in queue_body)
    check("004 ops 队列仍无处置权",
          not re.search(r"\bupdate\s+public\.mvp_report\b|\bdelete\s+from\s+public\.mvp_report\b", queue_body))
    check("004 枚举重建覆盖 action（含两个建议动作）",
          review_l.count("drop constraint if exists admin_audit_log_action_check") >= 1
          and "report_suggest_create" in review_l and "report_suggest_update" in review_l)
    check("004 不碰 target_type 枚举（复用 report）",
          "drop constraint if exists admin_audit_log_target_type_check" not in review_l)

    created_tables = re.findall(r"create table if not exists public\.(\w+)", code_l)
    bare_tables = re.findall(r"create table (?!if not exists)public\.(\w+)", code_l)
    check("全部建表都带 if not exists（幂等）", not bare_tables, ",".join(bare_tables))
    check(f"建表集合与预期 {len(TABLES)} 张一致", sorted(created_tables) == sorted(TABLES),
          f"实际={sorted(created_tables)}")
    check("全部 create table 都在 public schema",
          len(re.findall(r"create table if not exists", code_l)) == len(created_tables))

    bare_index = re.findall(r"create (?:unique )?index (?!if not exists)", code_l)
    check("全部索引都带 if not exists（幂等）", not bare_index, str(len(bare_index)))

    fn_all = re.findall(r"create or replace function (\w+)\.(\w+)\(", code_l)
    fn_bare = re.findall(r"create function (?!or replace)", code_l)
    check("全部函数都是 create or replace（幂等）", not fn_bare, str(len(fn_bare)))

    trg_create = re.findall(r"create trigger (\w+) on public\.(\w+)", code_l)
    trg_drop = set(re.findall(r"drop trigger if exists (\w+) on public\.(\w+)", code_l))
    missing_drop = [t for t in trg_create if t not in trg_drop]
    check("每个 create trigger 都有对应的 drop trigger if exists（幂等）",
          not missing_drop, ",".join(f"{a}@{b}" for a, b in missing_drop))

    policies = re.findall(r"create policy (\w+)", code_l)
    check("不建任何 permissive 策略（默认全拒，读写只走 RPC）", not policies, ",".join(policies))

    # ---------- 2. 表级权限与 RLS ----------
    for t in TABLES:
        check(f"启用 RLS public.{t}",
              re.search(rf"alter table public\.{t} enable row level security", code_l) is not None)
        check(f"表级 revoke anon+authenticated public.{t}",
              re.search(rf"revoke all on public\.{t} from public, anon, authenticated", code_l) is not None)

    grants = re.findall(r"grant\s+([^;]*?)\s+on\s+(?:table\s+)?(public\.\w+|function\s+\S+?)\s+to\s+([^;]*?);", code_l)
    anon_grants = [g for g in grants if re.search(r"\banon\b", g[2])]
    check("不存在任何 grant ... to anon", not anon_grants, str(anon_grants[:2]))
    grant_all = [g for g in grants if re.search(r"\bgrant\s+all\b", g[0])]
    check("不存在 grant all", not grant_all, str(grant_all[:2]))

    table_grants_auth = [g for g in grants if g[1].startswith("public.") and re.search(r"\bauthenticated\b", g[2])]
    check("后台表对 authenticated 零表级授权（唯一入口是 RPC）",
          not table_grants_auth, str(table_grants_auth[:2]))

    table_grants_service = {g[1].split(".")[1]: g[0] for g in grants
                            if g[1].startswith("public.") and re.search(r"\bservice_role\b", g[2])}
    check("service_role 对后台表只有 select",
          all(v.strip() == "select" for v in table_grants_service.values()),
          str({k: v for k, v in table_grants_service.items() if v.strip() != "select"}))
    check(f"{len(TABLES)} 张表都显式授权了 service_role 只读",
          sorted(table_grants_service) == sorted(TABLES), str(sorted(table_grants_service)))

    check("不存在 using (true) / with check (true) 过宽策略",
          not re.search(r"(using|with check)\s*\(\s*true\s*\)", code_l))

    # ---------- 3. append-only ----------
    for t in APPEND_ONLY:
        check(f"{t} 有 append-only 触发器",
              re.search(rf"create trigger \w+\s+before update or delete on public\.{t}\b", code_l) is not None)
        check(f"{t} 触发器函数会 raise（不是静默 return）",
              re.search(rf"create trigger \w+\s+before update or delete on public\.{t}", code_l) is not None
              and "raise exception" in code_l)
        bad = [g for g in grants if g[1] == f"public.{t}"
               and re.search(r"\b(update|delete|truncate|all)\b", g[0])]
        check(f"{t} 没有任何 UPDATE/DELETE 授权（含 service_role）", not bad, str(bad[:2]))
        check(f"{t} 没有 UPDATE/DELETE 策略",
              not re.search(rf"create policy \w+ on public\.{t}\s+for (update|delete)", code_l))

    check("append-only 触发器函数对 DELETE 也生效（before update or delete）",
          code_l.count("before update or delete on public.") >= 2)

    # ---------- 4. 角色表 ----------
    roles_body = re.search(r"create table if not exists public\.admin_roles \((.*?)\n\);", code, flags=re.S)
    roles_body = roles_body.group(1).lower() if roles_body else ""
    check("admin_roles 含 revoked_at（软撤销）", "revoked_at timestamptz" in roles_body)
    check("admin_roles 含 revoked_by 与 revoke_reason", "revoked_by" in roles_body and "revoke_reason" in roles_body)
    check("admin_roles 含自我授予约束（granted_by <> user_id）", "granted_by <> user_id" in roles_body)
    check("admin_roles 角色枚举为 ops/support/super_admin",
          re.search(r"role text not null check \(role in \('ops', 'support', 'super_admin'\)\)", roles_body) is not None)
    check("admin_roles 有「每用户每角色仅一条有效授予」部分唯一索引",
          "admin_roles_one_active_per_user_role" in code_l and "where revoked_at is null" in code_l)
    check("admin_roles 守卫触发器拦截 DELETE",
          re.search(r"create trigger p3_admin_roles_guard\s+before update or delete on public\.admin_roles", code_l) is not None
          and "角色授予记录不可物理删除" in raw)
    check("admin_roles 守卫触发器禁止改 user_id / role / granted_by",
          "new.role is distinct from old.role" in code_l and "new.user_id is distinct from old.user_id" in code_l)
    check("admin_roles 守卫触发器禁止撤销后再变更",
          "已撤销的角色记录不可再变更" in raw)
    check("admin_roles 没有任何 DELETE 授权",
          not [g for g in grants if g[1] == "public.admin_roles" and re.search(r"\bdelete\b", g[0])])

    # ---------- 5. RPC 权限与签名一致性 ----------
    creates = {}
    for schema, name in fn_all:
        m = re.search(rf"create or replace function {schema}\.{name}\(([^)]*)\)", code, flags=re.S)
        creates[(schema, name)] = m.group(1) if m else ""

    revokes = re.findall(r"revoke all on function (\w+)\.(\w+)\(([^)]*)\) from ([^;]*);", code_l)
    grants_fn = re.findall(r"grant execute on function (\w+)\.(\w+)\(([^)]*)\) to ([^;]*);", code_l)
    revoke_map = {(s, n): (t, who) for s, n, t, who in revokes}
    grant_map = {(s, n): (t, who) for s, n, t, who in grants_fn}

    def body_of(name: str) -> str:
        m = re.search(rf"create or replace function public\.{name}\(.*?\)\s*returns.*?as \$\$(.*?)\$\$;", code, flags=re.S)
        return m.group(1).lower() if m else ""

    missing_revoke = [f"{s}.{n}" for (s, n) in creates if (s, n) not in revoke_map]
    check("每个函数都有 revoke all on function（防止默认 PUBLIC EXECUTE）",
          not missing_revoke, ",".join(missing_revoke))

    public_fns = [n for (s, n) in creates if s == "public"]
    missing_grant = [n for n in public_fns if ("public", n) not in grant_map]
    check("每个 public RPC 都有显式 grant execute", not missing_grant, ",".join(missing_grant))

    sig_mismatch = []
    for (s, n), sig in creates.items():
        want = len(split_args(sig))
        if (s, n) in revoke_map and len(split_args(revoke_map[(s, n)][0])) != want:
            sig_mismatch.append(f"{n}: create={want} revoke={len(split_args(revoke_map[(s, n)][0]))}")
        if (s, n) in grant_map and len(split_args(grant_map[(s, n)][0])) != want:
            sig_mismatch.append(f"{n}: create={want} grant={len(split_args(grant_map[(s, n)][0]))}")
        if (s, n) in revoke_map and (s, n) in grant_map \
                and revoke_map[(s, n)][0].strip() != grant_map[(s, n)][0].strip():
            sig_mismatch.append(f"{n}: revoke/grant 参数类型不一致")
    check("函数签名在 create / revoke / grant 三处一致", not sig_mismatch, "; ".join(sig_mismatch[:4]))

    anon_fn_grants = [n for (s, n), (_, who) in grant_map.items() if re.search(r"\banon\b", who)]
    check("没有任何函数授予 anon 执行", not anon_fn_grants, ",".join(anon_fn_grants))

    no_anon_revoke = [f"{s}.{n}" for (s, n), (_, who) in revoke_map.items() if not re.search(r"\banon\b", who)]
    check("所有函数都从 anon 收回执行权", not no_anon_revoke, ",".join(no_anon_revoke))

    check("p3_record_llm_usage 只授予 service_role",
          grant_map.get(("public", "p3_record_llm_usage"), ("", ""))[1].strip() == "service_role",
          str(grant_map.get(("public", "p3_record_llm_usage"))))
    check("p3_record_llm_usage 从 authenticated 收回执行权",
          re.search(r"revoke all on function public\.p3_record_llm_usage\([^)]*\) from public, anon, authenticated", code_l) is not None)
    check("p3_record_llm_usage 函数体内再校验一次 service_role（纵深防御）",
          "仅 service_role 可写入 LLM 用量" in raw and "auth.role()" in code_l)
    check("p3_audit_event 只授予 service_role",
          grant_map.get(("public", "p3_audit_event"), ("", ""))[1].strip() == "service_role",
          str(grant_map.get(("public", "p3_audit_event"))))
    check("p3_audit_event 从 authenticated 收回执行权",
          re.search(r"revoke all on function public\.p3_audit_event\([^)]*\) from public, anon, authenticated", code_l) is not None)
    check("p3_audit_event 函数体内再校验一次 service_role",
          "仅 service_role 可写服务端事件审计" in raw)
    check("p3_audit_event 只能追加（不提供改删审计的入口）",
          "update" not in body_of("p3_audit_event") and "delete" not in body_of("p3_audit_event"))
    # 决策 7：p3_audit_event 的动作白名单里不得出现任何业务变更动作
    ev = body_of("p3_audit_event")
    check("p3_audit_event 有显式的服务端事件动作白名单",
          re.search(r"p_action\s+is\s+null\s+or\s+p_action\s+not\s+in\s*\(", ev) is not None
          and "p3_audit_event 只能写服务端事件动作" in raw)
    for act in SERVER_EVENT_ACTIONS:
        check(f"p3_audit_event 白名单含服务端事件 {act}", f"'{act}'" in ev)
    business_actions = [
        "role_grant", "role_revoke", "user_ban", "user_unban", "profile_view",
        "data_export", "model_config_change", "ticket_create", "ticket_reply",
        "ticket_status_change",
    ]
    leaked = [a for a in business_actions if f"'{a}'" in ev]
    check("p3_audit_event 白名单不含任何业务变更动作", not leaked, ",".join(leaked))

    check("private.p3_bootstrap_super_admin 不授予任何人（含 service_role）",
          ("private", "p3_bootstrap_super_admin") not in grant_map
          and re.search(r"revoke all on function private\.p3_bootstrap_super_admin\([^)]*\) from public, anon, authenticated, service_role", code_l) is not None)

    # 特权 RPC 必须做角色校验
    unchecked = []
    for n in public_fns:
        if n in USER_SCOPE_RPCS or n in SERVICE_ONLY_RPCS:
            continue
        if "private.p3_require_role" not in body_of(n):
            unchecked.append(n)
    check("所有特权 RPC 都调用 private.p3_require_role", not unchecked, ",".join(unchecked))

    for n in USER_SCOPE_RPCS:
        b = body_of(n)
        check(f"用户侧 RPC {n} 以 auth.uid() 限定范围且未登录报 42501",
              "auth.uid()" in b and "42501" in b)

    for n in SUPER_ADMIN_ONLY_RPCS:
        check(f"{n} 只允许 super_admin", "p3_require_role(array['super_admin'])" in body_of(n))
    for n in SUPPORT_RPCS:
        check(f"{n} 允许 support/super_admin（客服可用）",
              "p3_require_role(array['support', 'super_admin'])" in body_of(n))
    for n in OPS_RPCS:
        check(f"{n} 允许 ops/super_admin（客服不可用）",
              "p3_require_role(array['ops', 'super_admin'])" in body_of(n))

    # 自我提权
    for n in ("p3_grant_role", "p3_revoke_role"):
        b = body_of(n)
        check(f"{n} 禁止操作自己的角色（防自我提权）",
              "p_user_id = v_uid" in b and "42501" in b and "不可修改自己的角色" in raw)
    check("p3_revoke_role 禁止撤销最后一个超级管理员",
          "不能撤销最后一个超级管理员" in raw and "count(*)" in body_of("p3_revoke_role"))
    check("p3_ban_user 禁止封禁自己", "不可封禁自己" in raw and "p_user_id = v_uid" in body_of("p3_ban_user"))
    check("角色校验实时查表（撤销后立即失效）",
          "r.revoked_at is null" in body_of("p3_actor_role") or "revoked_at is null" in code_l)

    # ---------- 5b. 决策 1：客服/运维看到的 email 必须脱敏 ----------
    check("脱敏函数放在 private schema（不是对外契约）",
          re.search(r"create or replace function private\.p3_mask_email\(p_email text\)", code_l) is not None)
    mask_body = re.search(r"create or replace function private\.p3_mask_email\(.*?as \$\$(.*?)\$\$;",
                          code, flags=re.S)
    mask_body = mask_body.group(1).lower() if mask_body else ""
    check("脱敏函数只保留 local part 前 2 字符（@ 前字符数上限）",
          "least(2," in mask_body and "left(p_email" in mask_body)
    check("脱敏函数输出形如 ab***@域名（完整域名保留）", "'***@'" in mask_body)
    check("脱敏函数为 immutable",
          re.search(r"private\.p3_mask_email\(p_email text\)\s*returns text\s*language plpgsql\s*immutable",
                    code_l) is not None)
    check("脱敏函数不授予任何角色 EXECUTE",
          ("private", "p3_mask_email") not in grant_map)
    check("p3_support_ticket_detail 用脱敏函数取 email",
          "private.p3_mask_email(" in body_of("p3_support_ticket_detail"))
    check("p3_ops_user_snapshot 用脱敏函数取 email",
          "private.p3_mask_email(" in body_of("p3_ops_user_snapshot"))
    check("全 SQL 不存在把原始 email 直接取进返回变量（select u.email into）",
          re.search(r"select\s+u\.email\s+into", code_l) is None)
    # 决策 1 终裁：明文 email 只对 super_admin 可见，support / ops 一律脱敏
    for fn in ("p3_support_ticket_detail", "p3_ops_user_snapshot"):
        b = body_of(fn)
        check(f"{fn} 明文 email 只在 super_admin 分支出现",
              re.search(r"case\s+when\s+v_role\s*=\s*'super_admin'\s+then\s+u\.email\s+else\s+private\.p3_mask_email\(u\.email\)\s+end",
                        b) is not None,
              "未找到 super_admin 门控的脱敏分支")
    check("intro / expect 不脱敏（用户自己写给平台看，客服判断工单需要）",
          "''intro'', p.intro, ''expect'', p.expect" in code_l)

    # ---------- 5c. 决策 2：审计自查必须硬约束 actor_id = 自己 ----------
    check("p3_audit_query_self 允许 ops/super_admin",
          "p3_require_role(array['ops', 'super_admin'])" in body_of("p3_audit_query_self"))
    check("p3_audit_query_self 硬约束只看自己（传 v_uid，不接受 actor 参数）",
          "private.p3_audit_rows(v_uid" in body_of("p3_audit_query_self"))
    self_sig = creates.get(("public", "p3_audit_query_self"), "")
    check("p3_audit_query_self 签名里没有 actor 参数（无法被调用方绕过）",
          "actor" not in self_sig.lower() and len(split_args(self_sig)) == 2, self_sig)
    check("p3_audit_query 仍是 super_admin only（全量）",
          "p3_require_role(array['super_admin'])" in body_of("p3_audit_query"))
    check("p3_audit_query 全量口径传 null（不限 actor）",
          "private.p3_audit_rows(null" in body_of("p3_audit_query"))
    check("两个审计入口共用 private.p3_audit_rows（避免口径漂移）",
          "private.p3_audit_rows" in body_of("p3_audit_query")
          and "private.p3_audit_rows" in body_of("p3_audit_query_self"))
    rows_body = re.search(r"create or replace function private\.p3_audit_rows\(.*?as \$\$(.*?)\$\$;",
                          code, flags=re.S)
    rows_body = rows_body.group(1).lower() if rows_body else ""
    check("共用逻辑按 actor_id 过滤，且 null 表示不限",
          "p_actor_id is null or actor_id = p_actor_id" in rows_body)
    check("共用逻辑不授予任何角色 EXECUTE", ("private", "p3_audit_rows") not in grant_map)

    # ---------- 5d. 决策 5：用户只能关闭已被客服标记 resolved 的自己的工单 ----------
    close_b = body_of("p3_close_ticket")
    check("p3_close_ticket 以 auth.uid() 限定为自己的工单",
          "auth.uid()" in close_b and "user_id = v_uid" in close_b and "42501" in close_b)
    check("p3_close_ticket 要求当前状态必须是 resolved",
          "v_old_status <> 'resolved'" in close_b and "只有客服已标记解决的工单才能由用户关闭" in raw)
    check("p3_close_ticket 写 ticket_status_change 审计",
          "'ticket_status_change'" in close_b)
    check("用户不能从 open 直接关闭（状态机不含 open -> closed 的用户入口）",
          "p3_close_ticket" not in body_of("p3_support_reply"))
    # 指定工单的用户侧 RPC 都必须校验归属，否则任何登录用户都能操作他人工单
    for fn in ("p3_reply_ticket", "p3_close_ticket"):
        b = body_of(fn)
        check(f"{fn} 校验工单归属（user_id = v_uid）",
              "user_id = v_uid" in b and "for update" in b,
              "缺少归属校验或行锁")

    # 审计覆盖
    for act in REQUIRED_AUDIT_ACTIONS:
        check(f"审计动作枚举含 {act}", f"'{act}'" in code_l)
    for act in SERVER_EVENT_ACTIONS:
        check(f"审计动作枚举含服务端事件 {act}", f"'{act}'" in code_l)
    check("审计表有 detail jsonb（服务端事件载荷）",
          re.search(r"detail jsonb check \(detail is null or jsonb_typeof\(detail\) = 'object'\)", code_l) is not None)
    check("审计表有 phase（intent / result 两段式留痕）",
          "phase text not null default 'result' check (phase in ('intent', 'result'))" in code_l)
    check("审计 target_type 含 app / endpoint（服务端事件用）",
          "'app', 'endpoint'" in code_l)
    check("审计 actor_role / actor_type 含 anonymous（登录失败等无会话事件）",
          "'service_role', 'anonymous'" in code_l and "'system', 'anonymous'" in code_l)

    # 双向一致性：RPC 里实际写进审计的字面量，必须都在表 check 枚举内。
    # 单向检查（只问"已知动作在不在枚举里"）抓不到"后加的 RPC 用了新动作但忘了扩枚举"——
    # 那种错误静态全绿、运行时才 23514 炸（曾发生在 p3_set_provider_registry 的
    # provider_registry_change / provider_registry 上）。
    action_enum = set(re.findall(r"'([a-z_]+)'", re.search(
        r"action text not null check \(action in \((.*?)\)\)", code_l, re.S).group(1)))
    target_enum = set(re.findall(r"'([a-z_]+)'", re.search(
        r"target_type text not null check \(target_type in \((.*?)\)\)", code_l, re.S).group(1)))
    # 枚举取 004 的最终值（它是最后一个重建 action 约束的迁移），
    # target_type 最终值仍来自 003（004 明确不碰它）。审计调用扫 001 + 003 + 004。
    final_action_enum = action_enum
    final_target_enum = target_enum
    for sql_text in (report_l, review_l):
        if not sql_text:
            continue
        m = re.search(r"add constraint admin_audit_log_action_check check \(action in \((.*?)\)\)",
                      sql_text, re.S)
        if m:
            final_action_enum = set(re.findall(r"'([a-z_]+)'", m.group(1)))
        m = re.search(r"add constraint admin_audit_log_target_type_check check \(target_type in \((.*?)\)\)",
                      sql_text, re.S)
        if m:
            final_target_enum = set(re.findall(r"'([a-z_]+)'", m.group(1)))
    audit_calls = []
    for sql_text in (code_l, report_l, review_l):
        audit_calls += re.findall(
            r"private\.p3_audit\(\s*[^,]+,\s*[^,]+,\s*'([a-z_]+)'\s*,\s*'([a-z_]+)'", sql_text)
    check("所有 RPC 写入的审计 action 都在表枚举内（双向漂移防护）",
          all(a in final_action_enum for a, _ in audit_calls),
          "未列入枚举=" + str(sorted({a for a, _ in audit_calls} - final_action_enum)))
    check("所有 RPC 写入的审计 target_type 都在表枚举内（双向漂移防护）",
          all(t in final_target_enum for _, t in audit_calls),
          "未列入枚举=" + str(sorted({t for _, t in audit_calls} - final_target_enum)))
    check("profile_view 由客服读用户信息的唯一入口写入",
          "private.p3_audit(v_uid, v_role, 'profile_view'" in code_l)
    check("profile_view 也由运维快照入口写入（ops 查看用户资料必须留痕）",
          "'p3_ops_user_snapshot'" in body_of("p3_ops_user_snapshot")
          and "private.p3_require_role(array['ops', 'super_admin'])" in body_of("p3_ops_user_snapshot"))
    check("data_export 由导出函数写入",
          "'data_export'" in body_of("p3_export_llm_usage"))
    check("model_config_change 由配置变更函数写入",
          "'model_config_change'" in body_of("p3_set_model_config"))
    check("角色变更与封禁/解封都写审计",
          all(a in body_of(f) for f, a in (
              ("p3_grant_role", "'role_grant'"), ("p3_revoke_role", "'role_revoke'"),
              ("p3_ban_user", "'user_ban'"), ("p3_unban_user", "'user_unban'"))))
    check("审计表 actor_id 不建外键（账号删除后审计仍完整）",
          re.search(r"create table if not exists public\.admin_audit_log \((.*?)\n\);", code, flags=re.S)
          .group(1).lower().count("references auth.users") == 0)
    check("admin_roles.user_id 不建外键（授权事实不随账号删除消失）",
          "references auth.users" not in roles_body)

    # ---------- 6. LLM 用量表 ----------
    usage_body = re.search(r"create table if not exists public\.llm_usage \((.*?)\n\);", code, flags=re.S)
    usage_body = usage_body.group(1).lower() if usage_body else ""
    for col in REQUIRED_LLM_USAGE_COLUMNS:
        check(f"llm_usage 含必需字段 {col}", re.search(rf"\b{col}\b", usage_body) is not None)
    check("llm_usage 有 request_id 幂等唯一约束", "llm_usage_request_unique unique (request_id)" in usage_body)
    check("llm_usage 的 request_id 可空（llm 层 entry.requestId 允许 null）",
          re.search(r"request_id uuid\s*,", usage_body) is not None)
    check("llm_usage 校验 total_tokens = prompt + completion",
          "total_tokens = prompt_tokens + completion_tokens" in usage_body)
    check("llm_usage 的 cost_cny 可空（未计价/失败调用不得记 0）",
          re.search(r"cost_cny numeric\(\d+,\s*\d+\) check \(cost_cny is null or cost_cny >= 0\)", usage_body) is not None)
    # 精度回归防线：llm 层 estimateCostCny 用 toFixed(8)，列精度不足会把小 token 成本
    # 四舍五入成 0.000000，而它仍非 null → (cost_cny is not null) = priced 照样通过、不报错，
    # 账面却变成"免费"（用存储精度偷偷违反"不许记 0 冒充免费"）。
    m_cost = re.search(r"cost_cny numeric\((\d+),\s*(\d+)\)", usage_body)
    cost_prec = int(m_cost.group(2)) if m_cost else -1
    cost_len = int(m_cost.group(1)) if m_cost else -1
    check("llm_usage.cost_cny 小数位 >= 8（llm 层 toFixed(8)，精度不足会静默把成本抹成 0）",
          cost_prec >= 8, f"实际 numeric({cost_len},{cost_prec})")
    check("llm_usage.cost_cny 总长度足够（整数部分 >= 6 位，百万 token 级调用不会溢出）",
          cost_len - cost_prec >= 6, f"整数部分 {cost_len - cost_prec} 位")
    check("llm_usage.cost_cny 必须写明精度（不用无精度 numeric，存储上限可控）",
          m_cost is not None, "未找到 numeric(p,s)")
    check("llm_usage.cost_cny 故意不加 cost_cny > 0（登记价格为 0 的真免费模型会合法写 0）",
          not re.search(r"cost_cny\s*>\s*0", usage_body))
    check("llm_usage 有 priced 列且与 cost_cny 一致性约束",
          "priced boolean not null default false" in usage_body
          and "(cost_cny is not null) = priced" in usage_body)
    check("llm_usage 的 status 只有 ok / error",
          re.search(r"status text not null check \(status in \('ok', 'error'\)\)", usage_body) is not None)
    check("llm_usage 校验 status 与 error_kind 一致",
          "(status = 'ok') = (error_kind is null)" in usage_body)
    for kind in LLM_ERROR_KINDS:
        check(f"llm_usage error_kind 枚举含 {kind}", f"'{kind}'" in usage_body)
    check("llm_usage 的 error_kind 用 text + check（不用 enum 类型，便于加值）",
          "error_kind text check" in usage_body and "create type" not in code_l)
    check("llm_usage 有 endpoint 约束（chat/completions | responses | embeddings）",
          "endpoint text not null check (endpoint in ('chat/completions', 'responses', 'embeddings'))" in usage_body)
    check("llm_usage 有 attempts（>=1，含重试的实际请求次数）",
          "attempts int not null default 1 check (attempts >= 1)" in usage_body)
    check("llm_usage 有 latency_ms", re.search(r"latency_ms int", usage_body) is not None)
    check("llm_usage 不建 auth.users 外键（账单归因不随账号删除消失）",
          "references auth.users" not in usage_body)
    check("llm_model_config 唯一约束 (purpose, provider, model)",
          "llm_model_config_unique unique (purpose, provider, model)" in code_l)
    check("模型配置表注释/约束不含密钥字段（密钥只走环境变量）",
          not re.search(r"\b(api_key|secret|token)\b", code_l.split("create table if not exists public.llm_model_config")[1].split(";")[0]))

    # ---------- 7. 工单状态机 ----------
    ticket_body = re.search(r"create table if not exists public\.support_tickets \((.*?)\n\);", code, flags=re.S)
    ticket_body = ticket_body.group(1).lower() if ticket_body else ""
    m = re.search(r"status text not null default 'open' check \(status in \(([^)]*)\)\)", ticket_body)
    declared = [s.strip().strip("'") for s in m.group(1).split(",")] if m else []
    check("工单状态枚举与预期一致", declared == TICKET_STATUSES, str(declared))
    guard = re.search(r"create or replace function private\.p3_ticket_guard\(\).*?as \$\$(.*?)\$\$;", code, flags=re.S)
    guard = guard.group(1).lower() if guard else ""
    for st in TICKET_STATUSES:
        if st == "closed":
            check("closed 是终态（无 when 分支，落到 else array[]）",
                  f"when '{st}'" not in guard and "else array[]::text[]" in guard)
        else:
            check(f"状态机为 {st} 定义了合法出口", re.search(rf"when '{st}'\s+then\s+array\[", guard) is not None)
    check("非法迁移显式报错（22023）", "非法工单状态迁移" in raw and "22023" in guard)
    check("工单归属 user_id / created_at 冻结", "工单归属与创建时间不可修改" in raw)
    check("工单消息表禁止 UPDATE", "before update on public.support_ticket_messages" in code_l)
    check("工单消息表允许随工单级联删除（不设 append-only delete 触发器）",
          "before update or delete on public.support_ticket_messages" not in code_l)

    # ---------- 8. 函数形态 ----------
    check("每个 create function 都有 language plpgsql",
          code_l.count("create or replace function") == code_l.count("language plpgsql"),
          f"{code_l.count('create or replace function')} vs {code_l.count('language plpgsql')}")
    fn_blocks = re.findall(r"create or replace function .*?\$\$;", code, flags=re.S)
    no_sp = [b[:70] for b in fn_blocks if "set search_path = ''" not in b.lower()]
    check("每个函数都固定 search_path = ''", not no_sp, str(no_sp[:2]))
    secdef = [b for b in fn_blocks if "security definer" in b.lower()]
    check("security definer 函数全部固定 search_path",
          all("set search_path = ''" in b.lower() for b in secdef), str(len(secdef)))
    # stable 函数不允许写库：把 insert/update 放进 stable 函数会在运行时报错
    writes_in_stable = []
    for b in fn_blocks:
        head = b.split("as $$")[0].lower()
        body = b.lower()
        if re.search(r"\bstable\b", head) and re.search(r"\b(insert into|update public\.|delete from)\b", body):
            writes_in_stable.append(head.split("(")[0][:70])
    check("声明为 stable 的函数不含写库语句", not writes_in_stable, ",".join(writes_in_stable))

    # ---------- 9. 文档不脱节 ----------
    contract = read(CONTRACT)
    readme = read(README)
    for t in TABLES:
        check(f"契约.md 覆盖表 {t}", f"`{t}`" in contract)
    for role in ("anon", "authenticated", "support", "ops", "super_admin", "service_role"):
        check(f"契约.md 覆盖角色 {role}", role in contract)
    for act in REQUIRED_AUDIT_ACTIONS:
        check(f"契约.md 覆盖审计动作 {act}", act in contract)
    for st in TICKET_STATUSES:
        check(f"契约.md 覆盖工单状态 {st}", st in contract)
    for label in ("已执行验证", "静态检查通过", "未验证"):
        check(f"契约.md 使用证据等级标签「{label}」", label in contract)
    check("契约.md 声明未在任何数据库执行", "未在任何" in contract and "未执行" in contract)
    # 决策 6：support 与 ops 不可比必须写明是设计选择（职责分离），不是遗漏
    check("契约.md 写明 support 与 ops 不可比是设计选择（职责分离）",
          "不可比是设计选择（职责分离），不是遗漏" in contract)
    check("契约.md 写明偏序方案的代价（扩大 ops 权限面）", "扩大 ops 的权限面" in contract)
    # 决策 8：不给 ops target 维度审计查询，但必须写清可执行的升级路径
    check("契约.md 含运维→超管的审计升级路径指引（决策 8）",
          "运维发现异常时的升级路径" in contract and "target_type" in contract)
    check("契约.md 写明 p3_audit_query 无 target 维度过滤（如实说明局限）",
          "没有 target 维度" in contract)
    # 决策 8 的技术债必须显式标注，不能看起来像已解决。
    # 注意：这些标记在全文出现多次（§5.1 与 §8 各有一处），所以必须**按章节切片**检查，
    # 否则删掉其中一处仍会因另一处存在而通过（变异 M57/M58 曾因此假通过）。
    sec51 = re.search(r"### 5\.1(.*?)\n## ", contract, flags=re.S)
    sec51 = sec51.group(1) if sec51 else ""
    check("契约.md §5.1 标注 target 维度调查依赖 psql 是已知技术债",
          "已知技术债" in sec51
          and "p3_audit_query(p_target_type, p_target_id)" in sec51
          and "正式公司前必须补" in sec51)
    sec8 = re.search(r"\n## 8\.(.*?)\Z", contract, flags=re.S)
    sec8 = sec8.group(1) if sec8 else ""
    # 决策 9：ADMIN_OPS_USER_BROWSING 保持关闭的裁定与理由必须在 §8 里。
    # 用整句匹配而不是单词 —— 「保持默认关闭」在 §8 内出现多次，只查单词会在删掉一处后仍通过。
    check("契约.md §8 记录决策 9（ADMIN_OPS_USER_BROWSING 保持默认关闭）及理由",
          "决策 9：`ADMIN_OPS_USER_BROWSING` 保持默认关闭，不改默认值" in sec8
          and "未脱敏的 `intro` / `expect`" in sec8
          and "产品决策，不是技术缺口" in sec8)

    check("README 使用 docker exec -i ... psql", "docker exec -i" in readme and "psql" in readme)
    check("README 没有把 supabase db query 当作可执行命令",
          re.search(r"^\s*(?:\$\s*|#\s*)?supabase db query", readme, re.M) is None)
    check("README 提到 P3_EXPECT_PROJECT_REF 门禁", "P3_EXPECT_PROJECT_REF" in readme)
    check("README 提到 scrub 脱敏", "scrub" in readme)
    check("README 明确 service_role 不得出现在前端", "service_role" in readme and "前端" in readme)

    # ---------- 10. 密钥卫生 ----------
    for path in (SQL_MAIN, CONTRACT, README):
        text = read(path)
        leaked = re.findall(r"eyJ[A-Za-z0-9._-]{20,}|sb_secret_[A-Za-z0-9_-]{8,}", text)
        check(f"{os.path.basename(path)} 不含硬编码 JWT / secret key", not leaked, str(leaked[:1]))

    total = len(results)
    failed = [r for r in results if not r["ok"]]
    summary = {
        "kind": "P3_STATIC_ONLY",
        "notice": "静态检查不代表数据库可执行；本 SQL 未在任何 Supabase 实例运行。",
        "total": total, "passed": total - len(failed), "failed": len(failed),
        "failed_items": [r["name"] for r in failed],
        "checks": results,
    }
    try:
        with open(REPORT, "w", encoding="utf-8") as fh:
            json.dump(summary, fh, ensure_ascii=False, indent=2)
        report_note = REPORT
    except (PermissionError, OSError) as exc:
        report_note = f"报告未落盘（{exc.__class__.__name__}），结果仅在终端"
    print(f"\n静态检查：{summary['passed']}/{total} 通过，{len(failed)} 失败 -> {report_note}")
    if failed:
        print("失败项：" + ", ".join(summary["failed_items"]))
    return 1 if failed else 0


QUIET = "--quiet" in sys.argv

if __name__ == "__main__":
    try:
        status = main()
    except PermissionError as exc:
        print(f"[BLOCK] 读取被拒绝（{exc.filename}）。")
        status = 2
    sys.exit(status)
