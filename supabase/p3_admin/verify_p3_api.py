#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P3 运维/客服后台 真实实例越权验证。

边界：
  - 不写仓库密钥；全部从环境变量读。
  - 先跑防误连生产门禁：URL 里的 project ref 与 P3_EXPECT_PROJECT_REF 不符直接 BLOCK，且不发任何请求。
  - 本轮从未真正运行过（不连云端、不执行迁移），报告一律 executed=false。
  - 脚本自己清理本次创建的测试账号；**审计 / 角色 / 封禁记录按设计不可删除**，会显式列出残留，不静默。

环境变量：
  P3_API_URL              必填，例如 https://<ref>.supabase.co 或 http://127.0.0.1:54321
  P3_ANON_KEY             必填，publishable / anon key
  P3_SERVICE_ROLE_KEY     必填，仅用于建号、旁证读取与清理；不落盘到报告
  P3_EXPECT_PROJECT_REF   必填，防误连生产（本地 127.0.0.1 填 local-p1）
  P3_SUPERADMIN_EMAIL     必填，已被 private.p3_bootstrap_super_admin 引导的超管账号
  P3_SUPERADMIN_PASSWORD  必填
  P3_REPORT_PATH          可选，报告输出路径

前置（人工执行，脚本不代替）：
  1. 在目标实例执行 p3_admin/001_admin.sql
  2. notify pgrst, 'reload schema'
  3. 用 psql 执行 select private.p3_bootstrap_super_admin('<uuid>', 'bootstrap')

运行：
  python verify_p3_api.py --dry-run      # 只列将跑的断言，不发请求（离线可跑）
  python verify_p3_api.py                # 真实执行

退出码：0 全通过；1 有 FAIL；2 BLOCK（门禁/配置/前置）；3 未执行（dry-run）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
import uuid

API = os.environ.get("P3_API_URL", "").rstrip("/")
ANON = os.environ.get("P3_ANON_KEY", "")
SERVICE = os.environ.get("P3_SERVICE_ROLE_KEY", "")
EXPECT_REF = os.environ.get("P3_EXPECT_PROJECT_REF", "").strip()
SA_EMAIL = os.environ.get("P3_SUPERADMIN_EMAIL", "")
SA_PASSWORD = os.environ.get("P3_SUPERADMIN_PASSWORD", "")
REPORT = os.environ.get("P3_REPORT_PATH") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "verify_p3_api_report.json")

# 本机已知坑：全局 HTTP 代理会劫持 127.0.0.1，必须显式清空
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

TABLES = ["admin_roles", "admin_audit_log", "admin_user_bans", "support_tickets",
          "support_ticket_messages", "llm_model_config", "llm_usage"]

results: list[dict] = []


def scrub(text: str) -> str:
    text = str(text)
    text = re.sub(r"eyJ[A-Za-z0-9._-]{8,}", "<JWT-redacted>", text)
    text = re.sub(r"sb_(publishable|secret)_[A-Za-z0-9_-]{4,}", r"sb_\1_<redacted>", text)
    return text[:300]


def record(section: str, name: str, expect: str, actual: str, verdict: str) -> None:
    results.append({"section": section, "name": name, "expect": expect,
                    "actual": scrub(actual), "verdict": verdict})
    print(f"[{verdict:5s}] {section} / {name} | expect={expect} actual={scrub(actual)}")


def code_of(body) -> str:
    return str(body.get("code", "")) if isinstance(body, dict) else ""


def denied(status: int, body) -> bool:
    """PostgREST 的拒绝形态：401/403，或 42501 insufficient_privilege。"""
    return status in (401, 403) or code_of(body) == "42501"


def call(method: str, path: str, body=None, key: str | None = None,
         bearer: str | None = None, prefer: str | None = None, timeout: int = 25):
    """返回 (status, parsed)。401/403 等错误也作为正常结果返回，不抛异常。"""
    url = API + path
    headers = {"Accept": "application/json"}
    token = bearer or key
    if key:
        headers["apikey"] = key
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if prefer:
        headers["Prefer"] = prefer
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try:
                return resp.status, (json.loads(raw) if raw.strip() else None)
            except json.JSONDecodeError:
                return resp.status, raw
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, (json.loads(raw) if raw.strip() else None)
        except json.JSONDecodeError:
            return exc.code, raw
    except (urllib.error.URLError, OSError) as exc:
        raise SystemExit(f"[BLOCK] 连不上 {API}：{exc}")


def rpc(name: str, payload: dict, token: str | None, anon: bool = False):
    return call("POST", f"/rest/v1/rpc/{name}", payload,
                key=ANON, bearer=None if anon else token)


def table(method: str, name: str, token: str | None, query: str = "select=*&limit=1",
          body=None, key: str | None = None):
    return call(method, f"/rest/v1/{name}?{query}", body,
                key=key or ANON, bearer=token)


# ---------------------------------------------------------------- 门禁
def gate() -> bool:
    ok = True
    missing = [k for k, v in (
        ("P3_API_URL", API), ("P3_ANON_KEY", ANON), ("P3_SERVICE_ROLE_KEY", SERVICE),
        ("P3_EXPECT_PROJECT_REF", EXPECT_REF), ("P3_SUPERADMIN_EMAIL", SA_EMAIL),
        ("P3_SUPERADMIN_PASSWORD", SA_PASSWORD)) if not v]
    if missing:
        record("G0", "环境变量齐全", "6 个变量均设置", f"缺失={missing}", "BLOCK")
        return False

    host = re.sub(r"^https?://", "", API).split("/")[0]
    m = re.match(r"^([a-z0-9]{20})\.supabase\.co$", host)
    ref = m.group(1) if m else ("local-p1" if host.startswith(("127.0.0.1", "localhost")) else host)
    if ref != EXPECT_REF:
        record("G0", "防止把生产当测试", f"ref == {EXPECT_REF}", f"ref={ref}", "BLOCK")
        return False
    record("G0", "防止把生产当测试", f"ref == {EXPECT_REF}", f"ref={ref}", "PASS")

    status, _ = call("GET", "/auth/v1/health")
    record("G0", "Auth 健康", "2xx", status, "PASS" if 200 <= status < 300 else "BLOCK")
    ok = ok and 200 <= status < 300

    # 前置：7 张表已建且匿名被拒。PGRST205 = 迁移没跑
    for t in TABLES:
        status, body = table("GET", t, None)
        c = code_of(body)
        if c == "PGRST205":
            record("G0", f"前置 {t} 已建且匿名被拒", "401/42501", f"{status} PGRST205 未迁移", "BLOCK")
            ok = False
        elif denied(status, body):
            record("G0", f"前置 {t} 已建且匿名被拒", "401/42501", f"{status} {c}", "PASS")
        else:
            record("G0", f"前置 {t} 已建且匿名被拒", "401/42501", f"{status} 匿名可读，权限未收紧", "BLOCK")
            ok = False
    return ok


# ---------------------------------------------------------------- 账号
def make_account(tag: str) -> dict:
    email = f"p3-{tag}-{uuid.uuid4().hex[:10]}@example.com"
    password = "P3" + uuid.uuid4().hex[:12] + "!a"
    status, body = call("POST", "/auth/v1/admin/users",
                        {"email": email, "password": password, "email_confirm": True},
                        key=SERVICE)
    if status not in (200, 201):
        raise SystemExit(f"[BLOCK] admin 建号失败：{status} {scrub(json.dumps(body, ensure_ascii=False))}")
    uid = body["id"]
    status, body = call("POST", "/auth/v1/token?grant_type=password",
                        {"email": email, "password": password}, key=ANON)
    if status != 200:
        raise SystemExit(f"[BLOCK] 账号登录失败：{status} {scrub(json.dumps(body, ensure_ascii=False))}")
    return {"email": email, "id": uid, "token": body["access_token"]}


def login_super_admin() -> dict:
    status, body = call("POST", "/auth/v1/token?grant_type=password",
                        {"email": SA_EMAIL, "password": SA_PASSWORD}, key=ANON)
    if status != 200:
        raise SystemExit(f"[BLOCK] 超管登录失败：{status} {scrub(json.dumps(body, ensure_ascii=False))}")
    return {"id": body.get("user", {}).get("id"), "token": body["access_token"]}


# ---------------------------------------------------------------- 断言
def run(sa: dict, plain: dict, sup: dict, ops: dict) -> None:
    # ---------- 1. 匿名 ----------
    for t in TABLES:
        for method in ("GET", "POST", "PATCH", "DELETE"):
            body = {"user_id": str(uuid.uuid4())} if method in ("POST", "PATCH") else None
            status, resp = table(method, t, None, body=body)
            record("匿名", f"匿名 {method} {t}", "401/403/42501", f"{status} {code_of(resp)}",
                   "PASS" if denied(status, resp) else "FAIL")
    for fn, payload in (("p3_my_tickets", {}), ("p3_create_ticket",
                        {"p_subject": "x", "p_category": "other", "p_body": "y"}),
                        ("p3_list_roles", {}), ("p3_grant_role",
                        {"p_user_id": str(uuid.uuid4()), "p_role": "ops", "p_reason": "x"})):
        status, resp = rpc(fn, payload, None, anon=True)
        record("匿名", f"匿名调用 {fn}", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if denied(status, resp) else "FAIL")

    # ---------- 2. 普通登录用户（无角色） ----------
    for t in TABLES:
        status, resp = table("GET", t, plain["token"])
        record("普通用户", f"读后台表 {t}", "401/403/42501", f"{status} {code_of(resp)}",
               "PASS" if denied(status, resp) else "FAIL")
    for fn, payload in (("p3_list_roles", {}), ("p3_list_bans", {}), ("p3_get_model_config", {}),
                        ("p3_support_list_tickets", {}), ("p3_audit_query", {}),
                        ("p3_llm_usage_summary", {"p_from": "2020-01-01T00:00:00Z",
                                                  "p_to": "2030-01-01T00:00:00Z"})):
        status, resp = rpc(fn, payload, plain["token"])
        record("普通用户", f"越权调用 {fn}", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_grant_role",
                       {"p_user_id": plain["id"], "p_role": "super_admin", "p_reason": "自封"},
                       plain["token"])
    record("普通用户", "越权给自己授 super_admin", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = table("POST", "support_tickets", plain["token"],
                         query="select=*", body={"user_id": plain["id"], "subject": "直插", "category": "other"})
    record("普通用户", "绕过 RPC 直接插工单", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_my_tickets", {}, plain["token"])
    record("普通用户", "只能看自己的工单", "200 且空数组", f"{status} {json.dumps(resp, ensure_ascii=False)[:120]}",
           "PASS" if status == 200 and resp == [] else "FAIL")

    # 普通用户建工单 + 不能读别人的
    status, resp = rpc("p3_create_ticket",
                       {"p_subject": "P3 验证工单", "p_category": "account", "p_body": "普通用户提交"},
                       plain["token"])
    ticket_id = (resp or {}).get("ticket_id") if isinstance(resp, dict) else None
    record("普通用户", "经 RPC 建自己的工单", "200 + ticket_id", f"{status} {ticket_id}",
           "PASS" if status == 200 and ticket_id else "FAIL")
    status, resp = rpc("p3_my_tickets", {}, plain["token"])
    rows = resp if isinstance(resp, list) else []
    record("普通用户", "自己的工单可见", "1 条", f"{status} rows={len(rows)}",
           "PASS" if status == 200 and len(rows) == 1 else "FAIL")
    if ticket_id:
        status, resp = rpc("p3_reply_ticket", {"p_ticket_id": ticket_id, "p_body": "他人越权回复"},
                           ops["token"])
        record("普通用户", "他人不能回复本人工单", "非 2xx", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")

    # ---------- 3. 客服 ----------
    status, resp = rpc("p3_support_list_tickets", {}, sup["token"])
    record("客服", "列出工单", "200", f"{status} rows={len(resp) if isinstance(resp, list) else '?'}",
           "PASS" if status == 200 else "FAIL")
    for fn, payload, why in (
        ("p3_list_roles", {}, "读角色表"),
        ("p3_grant_role", {"p_user_id": plain["id"], "p_role": "ops", "p_reason": "客服提权"}, "改角色"),
        ("p3_revoke_role", {"p_user_id": ops["id"], "p_role": "ops", "p_reason": "客服撤权"}, "撤角色"),
        ("p3_get_model_config", {}, "读模型配置"),
        ("p3_set_model_config", {"p_purpose": "match", "p_provider": "x", "p_model": "y",
                                 "p_reason": "客服改配置"}, "改模型配置"),
        ("p3_list_bans", {}, "读封禁表"),
        ("p3_ban_user", {"p_user_id": plain["id"], "p_reason": "客服封人"}, "封禁用户"),
        ("p3_audit_query", {}, "读审计"),
        ("p3_llm_usage_summary", {"p_from": "2020-01-01T00:00:00Z",
                                  "p_to": "2030-01-01T00:00:00Z"}, "看用量"),
    ):
        status, resp = rpc(fn, payload, sup["token"])
        record("客服", f"越权：{why}（{fn}）", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if denied(status, resp) else "FAIL")

    if ticket_id:
        status, resp = rpc("p3_support_ticket_detail", {"p_ticket_id": ticket_id}, sup["token"])
        ok = status == 200 and isinstance(resp, dict) and "user" in resp
        record("客服", "读工单关联用户信息", "200 + user 快照", f"{status} keys={list(resp)[:4] if isinstance(resp, dict) else resp}",
               "PASS" if ok else "FAIL")
        # 决策 1：客服看到的 email 必须脱敏（@ 前最多 2 字符）
        got_email = (resp or {}).get("user", {}).get("email") if isinstance(resp, dict) else None
        masked = bool(got_email) and re.match(r"^[^@]{0,2}\*\*\*@[^@]+$", str(got_email)) is not None
        record("客服", "email 已脱敏（@ 前 ≤2 字符）", "匹配 ^[^@]{0,2}\\*\\*\\*@",
               f"got={got_email} 原始={plain['email']}",
               "PASS" if masked and got_email != plain["email"] else "FAIL")
        profile = (resp or {}).get("user", {}).get("profile", {}) if isinstance(resp, dict) else {}
        record("客服", "intro/expect 不脱敏（判断工单需要）", "原样返回",
               f"keys={sorted(profile) if isinstance(profile, dict) else profile}",
               "PASS" if isinstance(profile, dict) else "FAIL")
        # 决策 1 终裁：明文 email 只对 super_admin 可见
        status, resp = rpc("p3_support_ticket_detail", {"p_ticket_id": ticket_id}, sa["token"])
        sa_email = (resp or {}).get("user", {}).get("email") if isinstance(resp, dict) else None
        record("超管", "super_admin 看到明文 email", f"== {plain['email']}",
               f"{status} got={sa_email}",
               "PASS" if status == 200 and sa_email == plain["email"] else "FAIL")
        # 客服不得直读 p1_profiles 拿他人资料（RLS 只给本人）
        status, resp = table("GET", "p1_profiles", sup["token"], query="select=*")
        rows = resp if isinstance(resp, list) else []
        record("客服", "直读 p1_profiles 只能看到自己", "0 行或拒绝",
               f"{status} rows={len(rows)}",
               "PASS" if denied(status, resp) or all(r.get("user_id") == sup["id"] for r in rows) else "FAIL")
        # 工单状态机
        status, resp = rpc("p3_support_reply",
                           {"p_ticket_id": ticket_id, "p_body": "已受理", "p_new_status": "in_progress"},
                           sup["token"])
        record("客服", "open -> in_progress", "200", f"{status} {code_of(resp)}",
               "PASS" if status == 200 else "FAIL")
        status, resp = rpc("p3_support_reply",
                           {"p_ticket_id": ticket_id, "p_body": "关闭", "p_new_status": "closed"},
                           sup["token"])
        record("客服", "in_progress -> closed", "200", f"{status} {code_of(resp)}",
               "PASS" if status == 200 else "FAIL")
        status, resp = rpc("p3_support_reply",
                           {"p_ticket_id": ticket_id, "p_body": "试图重开", "p_new_status": "in_progress"},
                           sup["token"])
        record("客服", "closed -> in_progress（非法迁移）", "非 2xx", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")
        status, resp = rpc("p3_reply_ticket", {"p_ticket_id": ticket_id, "p_body": "关单后回复"},
                           plain["token"])
        record("普通用户", "工单关闭后不能再回复", "非 2xx", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")

    # ---------- 4. 运维 ----------
    status, resp = rpc("p3_list_roles", {}, ops["token"])
    record("运维", "读角色表", "200", f"{status} rows={len(resp) if isinstance(resp, list) else '?'}",
           "PASS" if status == 200 else "FAIL")
    for fn, payload, why in (
        ("p3_grant_role", {"p_user_id": ops["id"], "p_role": "super_admin", "p_reason": "自我提权"}, "给自己授 super_admin"),
        ("p3_grant_role", {"p_user_id": ops["id"], "p_role": "ops", "p_reason": "自我提权"}, "给自己授 ops"),
        ("p3_revoke_role", {"p_user_id": ops["id"], "p_role": "ops", "p_reason": "自我撤销"}, "撤销自己的角色"),
        ("p3_ban_user", {"p_user_id": ops["id"], "p_reason": "自我封禁"}, "封禁自己"),
    ):
        status, resp = rpc(fn, payload, ops["token"])
        record("运维", f"自我提权：{why}", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_grant_role",
                       {"p_user_id": plain["id"], "p_role": "ops", "p_reason": "运维授角色"},
                       ops["token"])
    record("运维", "越权给他人授角色（仅超管可做）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_set_model_config",
                       {"p_purpose": "match", "p_provider": "test-provider", "p_model": "test-model",
                        "p_params": {"temperature": 0.2}, "p_is_active": True,
                        "p_reason": "P3 验证写入"}, ops["token"])
    record("运维", "改模型配置（本职允许）", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_get_model_config", {}, ops["token"])
    record("运维", "读模型配置", "200", f"{status} rows={len(resp) if isinstance(resp, list) else '?'}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_ban_user", {"p_user_id": plain["id"], "p_reason": "P3 验证封禁"}, ops["token"])
    record("运维", "封禁普通用户", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_unban_user", {"p_user_id": plain["id"], "p_reason": "P3 验证解封"}, ops["token"])
    record("运维", "解封普通用户", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_audit_query", {}, ops["token"])
    record("运维", "读审计（仅超管）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")

    # ---------- 5. LLM 用量写入 ----------
    req_id = str(uuid.uuid4())
    payload = {"p_request_id": req_id, "p_user_id": plain["id"], "p_purpose": "match",
               "p_provider": "test-provider", "p_model": "test-model",
               "p_endpoint": "chat/completions", "p_prompt_tokens": 10,
               "p_completion_tokens": 20, "p_total_tokens": 30, "p_cost_cny": 0.001,
               "p_priced": True, "p_status": "ok", "p_error_kind": None,
               "p_latency_ms": 120, "p_attempts": 1}
    status, resp = call("POST", "/rest/v1/rpc/p3_record_llm_usage", payload, key=SERVICE)
    record("用量", "service_role 写入用量", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = call("POST", "/rest/v1/rpc/p3_record_llm_usage", payload, key=SERVICE)
    record("用量", "同 request_id 重放", "replayed=true",
           f"{status} {json.dumps(resp, ensure_ascii=False)[:80]}",
           "PASS" if status == 200 and isinstance(resp, dict) and resp.get("replayed") is True else "FAIL")
    status, resp = rpc("p3_record_llm_usage", payload, ops["token"])
    record("用量", "运维越权写用量", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    # 未计价 / 失败调用：cost_cny 必须能为 null，且 error_kind 与 status 必须自洽
    unpriced = dict(payload, p_request_id=str(uuid.uuid4()), p_cost_cny=None, p_priced=False,
                    p_status="error", p_error_kind="timeout", p_prompt_tokens=0,
                    p_completion_tokens=0, p_total_tokens=0)
    status, resp = call("POST", "/rest/v1/rpc/p3_record_llm_usage", unpriced, key=SERVICE)
    record("用量", "失败调用 cost_cny=null 可写入", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    bad = dict(payload, p_request_id=str(uuid.uuid4()), p_status="ok", p_error_kind="timeout")
    status, resp = call("POST", "/rest/v1/rpc/p3_record_llm_usage", bad, key=SERVICE)
    record("用量", "status=ok 却带 error_kind 被约束拒绝", "非 2xx", f"{status} {code_of(resp)}",
           "PASS" if status >= 400 else "FAIL")
    bad = dict(payload, p_request_id=str(uuid.uuid4()), p_cost_cny=None, p_priced=True)
    status, resp = call("POST", "/rest/v1/rpc/p3_record_llm_usage", bad, key=SERVICE)
    record("用量", "priced=true 却 cost_cny=null 被约束拒绝", "非 2xx", f"{status} {code_of(resp)}",
           "PASS" if status >= 400 else "FAIL")
    status, resp = table("POST", "llm_usage", None, query="select=*", body=payload, key=SERVICE)
    record("用量", "service_role 绕过 RPC 直接插表", "拒绝（无 INSERT 授权）", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_export_llm_usage",
                       {"p_from": "2020-01-01T00:00:00Z", "p_to": "2030-01-01T00:00:00Z"}, ops["token"])
    rows = resp if isinstance(resp, list) else []
    record("用量", "导出用量（写 data_export 审计）", "200 且含 error_kind 字段",
           f"{status} rows={len(rows)} keys={sorted(rows[0])[:6] if rows else []}",
           "PASS" if status == 200 and rows and "error_kind" in rows[0] else "FAIL")

    # ---------- 5b. 服务端事件审计（service_role 专用） ----------
    status, resp = call("POST", "/rest/v1/rpc/p3_audit_event",
                        {"p_actor_id": None, "p_actor_role": None, "p_action": "login_failed",
                         "p_target_type": "app", "p_target_id": "ops",
                         "p_detail": {"reason": "invalid_credentials"}}, key=SERVICE)
    record("审计", "service_role 追加服务端事件", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_audit_event",
                       {"p_actor_id": ops["id"], "p_actor_role": "ops", "p_action": "authz_denied",
                        "p_target_type": "endpoint", "p_target_id": "GET /x", "p_detail": {}},
                       ops["token"])
    record("审计", "运维越权调 p3_audit_event", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = call("POST", "/rest/v1/rpc/p3_audit_event",
                        {"p_actor_id": None, "p_actor_role": None, "p_action": "role_grant",
                         "p_target_type": "role", "p_target_id": "forged", "p_detail": {}}, key=SERVICE)
    record("审计", "p3_audit_event 只能写服务端事件动作", "非 2xx（业务动作不走此入口）",
           f"{status} {code_of(resp)}", "PASS" if status >= 400 else "FAIL")
    for act in ("user_ban", "profile_view", "data_export", "model_config_change", "ticket_reply"):
        status, resp = call("POST", "/rest/v1/rpc/p3_audit_event",
                            {"p_actor_id": None, "p_actor_role": None, "p_action": act,
                             "p_target_type": "user", "p_target_id": "x", "p_detail": {}}, key=SERVICE)
        record("审计", f"p3_audit_event 拒绝业务动作 {act}", "非 2xx", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")

    # ---------- 5c. 运维查看用户资料必须留痕 ----------
    status, resp = rpc("p3_ops_user_snapshot", {"p_user_id": plain["id"]}, ops["token"])
    record("运维", "查看用户资料（写 profile_view 审计）", "200 + user 快照",
           f"{status} keys={list(resp)[:5] if isinstance(resp, dict) else resp}",
           "PASS" if status == 200 and isinstance(resp, dict) and "user_id" in resp else "FAIL")
    got_email = (resp or {}).get("email") if isinstance(resp, dict) else None
    masked = bool(got_email) and re.match(r"^[^@]{0,2}\*\*\*@[^@]+$", str(got_email)) is not None
    record("运维", "email 已脱敏（@ 前 ≤2 字符）", "匹配 ^[^@]{0,2}\\*\\*\\*@",
           f"got={got_email}", "PASS" if masked and got_email != plain["email"] else "FAIL")
    status, resp = rpc("p3_ops_user_snapshot", {"p_user_id": plain["id"]}, sup["token"])
    record("客服", "越权：运维快照（客服无权）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_ops_user_snapshot", {"p_user_id": plain["id"]}, sa["token"])
    sa_email = (resp or {}).get("email") if isinstance(resp, dict) else None
    record("超管", "super_admin 快照看到明文 email", f"== {plain['email']}",
           f"{status} got={sa_email}",
           "PASS" if status == 200 and sa_email == plain["email"] else "FAIL")

    # ---------- 4b. 决策 2：审计自查 ----------
    status, resp = rpc("p3_audit_query_self", {"p_limit": 100}, ops["token"])
    self_rows = resp if isinstance(resp, list) else []
    only_self = all(r.get("actor_id") == ops["id"] for r in self_rows)
    record("审计", "运维自查审计", "200 且只含自己的 actor_id",
           f"{status} rows={len(self_rows)} only_self={only_self}",
           "PASS" if status == 200 and self_rows and only_self else "FAIL")
    status, resp = rpc("p3_audit_query_self", {"p_limit": 100}, sup["token"])
    record("客服", "越权：审计自查（客服无权）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_audit_query", {"p_limit": 100}, ops["token"])
    record("运维", "读全量审计（仅超管）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_audit_query", {"p_limit": 200}, sa["token"])
    all_rows = resp if isinstance(resp, list) else []
    record("审计", "超管读全量审计", "200 且含他人 actor_id",
           f"{status} rows={len(all_rows)}",
           "PASS" if status == 200 and any(r.get("actor_id") != sa["id"] for r in all_rows) else "FAIL")

    # ---------- 4c. 决策 5：用户关闭工单 ----------
    status, resp = rpc("p3_create_ticket",
                       {"p_subject": "P3 关闭流程验证", "p_category": "other", "p_body": "待客服解决"},
                       plain["token"])
    ticket2 = (resp or {}).get("ticket_id") if isinstance(resp, dict) else None
    record("普通用户", "建第二张工单（关闭流程用）", "200", f"{status} {ticket2}",
           "PASS" if status == 200 and ticket2 else "FAIL")
    if ticket2:
        status, resp = rpc("p3_close_ticket", {"p_ticket_id": ticket2}, plain["token"])
        record("关闭", "open 状态用户直接关闭", "拒绝（客服尚未处理）", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")
        status, resp = rpc("p3_support_reply",
                           {"p_ticket_id": ticket2, "p_body": "已处理", "p_new_status": "resolved"},
                           sup["token"])
        record("关闭", "客服标记 resolved", "200", f"{status} {code_of(resp)}",
               "PASS" if status == 200 else "FAIL")
        status, resp = rpc("p3_close_ticket", {"p_ticket_id": ticket2}, ops["token"])
        record("关闭", "他人不能关闭本人工单", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")
        status, resp = rpc("p3_close_ticket", {"p_ticket_id": ticket2}, plain["token"])
        record("关闭", "resolved -> closed（用户确认关闭）", "200", f"{status} {code_of(resp)}",
               "PASS" if status == 200 else "FAIL")
        status, resp = rpc("p3_close_ticket", {"p_ticket_id": ticket2}, plain["token"])
        record("关闭", "closed 后不能再次关闭/重开", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")
        status, resp = rpc("p3_reply_ticket", {"p_ticket_id": ticket2, "p_body": "重开"}, plain["token"])
        record("关闭", "closed 后不能回复（终态）", "拒绝", f"{status} {code_of(resp)}",
               "PASS" if status >= 400 else "FAIL")

    # ---------- 6. 审计不可篡改 ----------
    status, resp = table("GET", "admin_audit_log", None, query="select=id,action,detail&limit=200", key=SERVICE)
    audit_rows = resp if isinstance(resp, list) else []
    record("审计", "service_role 可读审计（旁证）", "200 且非空",
           f"{status} rows={len(audit_rows)}",
           "PASS" if status == 200 and audit_rows else "FAIL")
    seen_actions = {r.get("action") for r in audit_rows}
    for act in ("role_grant", "role_revoke", "profile_view", "model_config_change",
                "data_export", "user_ban", "user_unban", "ticket_create", "ticket_reply",
                "ticket_status_change", "login_failed"):
        record("审计", f"审计留痕 {act}", "存在", f"seen={sorted(seen_actions)[:14]}",
               "PASS" if act in seen_actions else "FAIL")
    has_detail = any(isinstance(r.get("detail"), dict) for r in audit_rows) if audit_rows else False
    record("审计", "服务端事件带 detail jsonb", "存在", f"has_detail={has_detail}",
           "PASS" if has_detail else "FAIL")
    for role, key, token in (("超管", ANON, sa["token"]), ("运维", ANON, ops["token"]),
                             ("service_role", SERVICE, None)):
        for method in ("PATCH", "DELETE"):
            status, resp = table(method, "admin_audit_log", token,
                                 query="id=eq.1", body={"reason": "篡改"} if method == "PATCH" else None,
                                 key=key)
            record("审计", f"{role} {method} 审计日志", "拒绝", f"{status} {code_of(resp)}",
                   "PASS" if denied(status, resp) else "FAIL")
    status, resp = table("POST", "admin_audit_log", None, query="select=*",
                         body={"actor_role": "super_admin", "actor_type": "user", "action": "role_grant",
                               "target_type": "role", "target_id": "forged"}, key=SERVICE)
    record("审计", "service_role 伪造审计行", "拒绝（无 INSERT 授权）", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")

    # ---------- 7. 角色撤销后立即失效 ----------
    status, resp = rpc("p3_support_list_tickets", {}, sup["token"])
    before = status == 200
    status, resp = rpc("p3_revoke_role",
                       {"p_user_id": sup["id"], "p_role": "support", "p_reason": "P3 验证撤销"}, sa["token"])
    record("撤销", "超管撤销客服角色", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_support_list_tickets", {}, sup["token"])
    record("撤销", "撤销后立即失效（同一 token）", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if before and denied(status, resp) else "FAIL")
    status, resp = rpc("p3_support_ticket_detail", {"p_ticket_id": ticket_id or str(uuid.uuid4())}, sup["token"])
    record("撤销", "撤销后不能再读用户资料", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_grant_role",
                       {"p_user_id": sup["id"], "p_role": "support", "p_reason": "P3 验证恢复"}, sa["token"])
    record("撤销", "重新授予角色", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")
    status, resp = rpc("p3_support_list_tickets", {}, sup["token"])
    record("撤销", "恢复后立即可用（证明失效确由撤销导致）", "200", f"{status} {code_of(resp)}",
           "PASS" if status == 200 else "FAIL")

    # ---------- 8. 不可物理删除 ----------
    status, resp = table("DELETE", "admin_roles", None, query="user_id=eq." + sup["id"], key=SERVICE)
    record("不可删", "service_role 物理删除角色记录", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = table("DELETE", "admin_user_bans", None, query="user_id=eq." + plain["id"], key=SERVICE)
    record("不可删", "service_role 物理删除封禁记录", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")
    status, resp = rpc("p3_revoke_role",
                       {"p_user_id": sa["id"], "p_role": "super_admin", "p_reason": "自撤"}, sa["token"])
    record("不可删", "超管撤销自己的角色", "拒绝", f"{status} {code_of(resp)}",
           "PASS" if denied(status, resp) else "FAIL")


# ---------------------------------------------------------------- 清理
def cleanup(sa: dict, accounts: list[dict]) -> list[str]:
    """清理本次创建的账号。审计 / 角色 / 封禁记录按设计不可删除，只做软撤销并显式报告残留。"""
    problems: list[str] = []
    for acc in accounts:
        for role in ("support", "ops"):
            status, resp = rpc("p3_revoke_role",
                               {"p_user_id": acc["id"], "p_role": role, "p_reason": "P3 验证清理"},
                               sa["token"])
            if status not in (200, 404) and code_of(resp) != "P0002":
                problems.append(f"revoke:{role}:{status}")
    for acc in accounts:
        status, body = call("GET", f"/auth/v1/admin/users/{acc['id']}", key=SERVICE)
        if status == 200:
            status, body = call("DELETE", f"/auth/v1/admin/users/{acc['id']}", key=SERVICE)
        if status >= 400:
            problems.append(f"auth.users:{acc['id'][:8]}:{status}")
    return problems


DRY_RUN_PLAN = [
    ("G0", "P3_EXPECT_PROJECT_REF 硬比对 + Auth 健康 + 7 张表匿名 401（缺表=PGRST205 → BLOCK）"),
    ("匿名", "7 张表 × GET/POST/PATCH/DELETE 全部 401/403/42501；4 个 RPC 匿名调用被拒"),
    ("普通用户", "读 7 张后台表全拒；越权调 6 个特权 RPC 被拒；自授 super_admin 被拒；绕过 RPC 直插工单被拒"),
    ("普通用户", "p3_my_tickets 只返回自己的；经 RPC 建单成功；他人不能回复本人工单；关单后不能回复"),
    ("客服", "可列工单、可读工单关联用户信息（写 profile_view 审计，email 脱敏、intro/expect 原样）；直读 p1_profiles 只能看到自己"),
    ("超管", "super_admin 调 p3_support_ticket_detail / p3_ops_user_snapshot 看到**明文** email（决策 1：明文只对超管可见）"),
    ("客服", "越权：读角色表 / 改角色 / 撤角色 / 读改模型配置 / 读封禁 / 封人 / 读全量审计 / 审计自查 / 看用量 / 运维快照 全部被拒"),
    ("客服", "工单状态机：open→in_progress→closed 合法；closed→in_progress 非法（22023）"),
    ("运维", "可读角色表、可改模型配置、可封禁/解封、可查看用户资料（email 脱敏，写 profile_view 审计）；读全量审计被拒"),
    ("运维", "审计自查：p3_audit_query_self 返回 200 且只含自己的 actor_id"),
    ("运维", "自我提权：给自己授 super_admin / ops、撤销自己角色、封禁自己、给他人授角色 全部被拒"),
    ("关闭", "用户关闭工单：open 直接关闭被拒；客服标记 resolved 后用户可关闭；他人不能关闭；closed 后不能再次关闭/回复（终态）"),
    ("用量", "service_role 写入成功、同 request_id 重放 replayed=true；失败调用 cost_cny=null 可写；"
             "status=ok 带 error_kind、priced=true 但 cost_cny=null 均被约束拒绝；运维越权写被拒；service_role 直插表被拒"),
    ("审计", "service_role 可经 p3_audit_event 追加服务端事件（含 detail），但 6 种业务变更动作与 authenticated 调用全部被拒；"
             "10 种业务动作 + login_failed 全部留痕；超管/运维/service_role 的 PATCH 与 DELETE 全部被拒；直插表被拒"),
    ("撤销", "撤销客服角色后同一 token 立即失效（列工单、读用户资料均被拒）；重新授予后立即恢复"),
    ("不可删", "service_role 物理删除角色/封禁记录被拒；超管撤销自己角色被拒"),
    ("清理", "软撤销本次授予的角色并删除测试 auth 账号；审计/角色/封禁残留按设计保留并显式报告"),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="只打印断言清单，不发请求")
    args = parser.parse_args()

    if args.dry_run:
        for section, desc in DRY_RUN_PLAN:
            print(f"[PLAN ] {section:9s} {desc}")
        print(f"\n共 {len(DRY_RUN_PLAN)} 组断言未执行（executed=false）。真实执行需要 "
              f"P3_API_URL / P3_ANON_KEY / P3_SERVICE_ROLE_KEY / P3_EXPECT_PROJECT_REF / "
              f"P3_SUPERADMIN_EMAIL / P3_SUPERADMIN_PASSWORD。")
        return 3

    if not gate():
        print("\n[BLOCK] 门禁未通过，未执行任何验证。")
        return 2

    accounts: list[dict] = []
    sa: dict = {"id": None, "token": ""}
    try:
        sa = login_super_admin()
        plain = make_account("plain")
        sup = make_account("support")
        ops = make_account("ops")
        accounts = [plain, sup, ops]
        record("准备", "超管登录 + 3 个测试账号", "4 个 token",
               f"sa={str(sa['id'])[:8]} plain={plain['id'][:8]} sup={sup['id'][:8]} ops={ops['id'][:8]}",
               "PASS" if all([sa["token"], plain["token"], sup["token"], ops["token"]]) else "FAIL")
        for acc, role in ((sup, "support"), (ops, "ops")):
            status, resp = rpc("p3_grant_role",
                               {"p_user_id": acc["id"], "p_role": role, "p_reason": "P3 验证准备"},
                               sa["token"])
            record("准备", f"超管授予 {role}", "200", f"{status} {code_of(resp)}",
                   "PASS" if status == 200 else "FAIL")
        run(sa, plain, sup, ops)
    finally:
        problems = cleanup(sa, accounts) if sa.get("token") else ["超管未登录，跳过清理"]
        record("清理", "软撤销角色 + 删除测试 auth 账号", "无异常",
               "ok" if not problems else ",".join(problems),
               "PASS" if not problems else "FAIL")
        record("清理", "审计/角色/封禁残留", "按设计保留（append-only / 禁物理删除）",
               "保留，需人工 drop table 重建才能清空", "PASS")

    failed = [r for r in results if r["verdict"] in ("FAIL", "BLOCK")]
    report = {"kind": "P3_API", "executed": True, "api": scrub(API),
              "total": len(results), "failed": len(failed), "results": results}
    try:
        with open(REPORT, "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
        print(f"\n{len(results) - len(failed)}/{len(results)} 通过 -> {REPORT}")
    except (PermissionError, OSError):
        print(f"\n{len(results) - len(failed)}/{len(results)} 通过（报告写入被拒绝，未落盘）")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
