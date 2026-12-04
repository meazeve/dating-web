#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P2-A 真实实例验证：匿名 / 本人 / 跨账号 / 伪 user_id / 幂等 / 未确认不入池。

边界（与 agent协作/14、16 号一致）：
  - 不写仓库密钥；全部从环境变量读。
  - 默认会先跑防误连生产门禁；项目 ref 与 P1_EXPECT_PROJECT_REF 不符直接 BLOCK。
  - 本轮从未真正运行过（Docker 不可达、云端未授权），因此报告一律标记 executed=false。
  - 脚本自己清理本次创建的测试账号与数据；清理失败会显式报出，不静默。

环境变量：
  P1_API_URL            必填，例如 https://<ref>.supabase.co 或 http://127.0.0.1:54321
  P1_ANON_KEY           必填，publishable / anon key
  P1_SERVICE_ROLE_KEY   必填，仅用于建号、旁证读取与清理；不落盘到报告
  P1_EXPECT_PROJECT_REF 必填，防误连生产（本地 127.0.0.1 填 local-p1）
  P2_REPORT_PATH        可选，报告输出路径

前置（人工执行，脚本不代替）：
  1. 在目标实例执行 p1_standalone/001_profiles.sql
  2. 执行 001_onboarding.sql
  3. 执行 002_field_registry_seed.sql

运行：
  python verify_p2_api.py --dry-run      # 只列将跑的断言，不发请求（离线可跑）
  python verify_p2_api.py                # 真实执行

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

API = os.environ.get("P1_API_URL", "").rstrip("/")
ANON = os.environ.get("P1_ANON_KEY", "")
SERVICE = os.environ.get("P1_SERVICE_ROLE_KEY", "")
EXPECT_REF = os.environ.get("P1_EXPECT_PROJECT_REF", "").strip()
REPORT = os.environ.get("P2_REPORT_PATH") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "verify_p2_api_report.json")

# 本机已知坑：全局 HTTP 代理会劫持 127.0.0.1，必须显式清空
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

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


RPC_START = "/rest/v1/rpc/p2_start_onboarding"
RPC_CONFIRM = "/rest/v1/rpc/p2_confirm_onboarding"


def rpc(name: str, payload: dict, token: str | None, anon: bool = False):
    return call("POST", f"/rest/v1/rpc/{name}", payload,
                key=ANON, bearer=None if anon else token)


# ---------------------------------------------------------------- 门禁
def gate() -> bool:
    ok = True
    if not API or not ANON or not SERVICE or not EXPECT_REF:
        record("G0", "环境变量齐全", "URL/ANON/SERVICE/EXPECT_REF 均设置",
               f"缺失={[k for k, v in (('P1_API_URL', API), ('P1_ANON_KEY', ANON), ('P1_SERVICE_ROLE_KEY', SERVICE), ('P1_EXPECT_PROJECT_REF', EXPECT_REF)) if not v]}",
               "BLOCK")
        return False
    host = re.sub(r"^https?://", "", API).split("/")[0]
    m = re.match(r"^([a-z0-9]{20})\.supabase\.co$", host)
    ref = m.group(1) if m else ("local-p1" if host.startswith(("127.0.0.1", "localhost")) else host)
    if ref != EXPECT_REF:
        record("G0", "防止把生产当测试", f"ref == {EXPECT_REF}", f"ref={ref}", "BLOCK")
        ok = False
    else:
        record("G0", "防止把生产当测试", f"ref == {EXPECT_REF}", f"ref={ref}", "PASS")

    status, _ = call("GET", "/auth/v1/health")
    record("G0", "Auth 健康", "2xx", status, "PASS" if 200 <= status < 300 else "BLOCK")
    ok = ok and 200 <= status < 300

    # 前置：anon 探 P2 表。符合设计 = 401/42501；PGRST205 = 迁移没跑
    for table in ("onboarding_session", "onboarding_message", "onboarding_profile_draft"):
        status, body = call("GET", f"/rest/v1/{table}?select=*&limit=1", key=ANON)
        code = ""
        if isinstance(body, dict):
            code = str(body.get("code", ""))
        if status == 401 or code == "42501":
            record("G0", f"前置 {table} 已建且匿名被拒", "401/42501", f"{status} {code}", "PASS")
        elif code == "PGRST205":
            record("G0", f"前置 {table} 已建且匿名被拒", "401/42501",
                   f"{status} PGRST205 未迁移", "BLOCK")
            ok = False
        else:
            record("G0", f"前置 {table} 已建且匿名被拒", "401/42501",
                   f"{status} 匿名可读，权限未收紧", "BLOCK")
            ok = False
    return ok


# ---------------------------------------------------------------- 测试账号
def make_account(tag: str) -> dict:
    email = f"p2-{tag}-{uuid.uuid4().hex[:10]}@example.com"
    password = "P2" + uuid.uuid4().hex[:12] + "!a"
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


FULL_FIELDS = {
    "display_name": {"status": "answered", "value": "P2 测试用户", "confidence": 0.95,
                     "type": "fact", "source": "user_edit"},
    "gender": {"status": "answered", "value": "female", "confidence": 0.99, "type": "fact"},
    "birth_date": {"status": "answered", "value": "1996-05-20", "confidence": 0.9, "type": "fact"},
    "city": {"status": "answered", "value": "杭州", "confidence": 0.9, "type": "fact"},
    "height_cm": {"status": "answered", "value": 165, "confidence": 0.9, "type": "fact"},
    "education_level": {"status": "answered", "value": "bachelor", "confidence": 0.85, "type": "fact"},
    "occupation": {"status": "answered", "value": "产品经理", "confidence": 0.8, "type": "fact"},
    "relationship_status": {"status": "answered", "value": ["long_term"], "confidence": 0.9, "type": "value"},
    "wants_kids": {"status": "answered", "value": "maybe", "confidence": 0.7, "type": "value"},
    "bio_text": {"status": "answered", "value": "喜欢徒步和做饭。", "confidence": 0.9, "type": "value"},
    "expect_text": {"status": "answered", "value": "希望对方愿意沟通。", "confidence": 0.9, "type": "value"},
    "gender_preference": {"status": "answered", "value": ["male"], "confidence": 0.9, "type": "hard_gate"},
}
UNKNOWN_FIELDS = {k: {"status": "unknown"} for k in FULL_FIELDS}


def answer_of(body) -> dict:
    """PostgREST 对返回复合类型的 RPC 可能给对象或单元素数组，这里统一。"""
    if isinstance(body, list):
        return body[0] if body else {}
    return body or {}


# ---------------------------------------------------------------- 断言
def run(a: dict, b: dict) -> None:
    S = "p2"

    # 1. 匿名
    for name, path, payload in (
        ("匿名读会话", "/rest/v1/onboarding_session?select=*", None),
        ("匿名读草稿", "/rest/v1/onboarding_profile_draft?select=*", None),
        ("匿名读确认版本", "/rest/v1/onboarding_profile_version?select=*", None),
        ("匿名读 kb_gaps", "/rest/v1/kb_gaps?select=*", None),
    ):
        status, body = call("GET", path, key=ANON)
        record("匿名", name, "401 或 42501", status, "PASS" if status in (401, 403) else "FAIL")
    status, body = rpc("p2_start_onboarding", {"p_force_new": False}, None, anon=True)
    record("匿名", "匿名调用建会话 RPC", "拒绝", status, "PASS" if status in (401, 403, 404) else "FAIL")

    # 2. 建会话 / 恢复
    status, body = rpc("p2_start_onboarding", {"p_force_new": False}, a["token"])
    sess_a = answer_of(body)
    record("会话", "A 建会话", "200/201 + S0_opening",
           f"{status} {sess_a.get('state')}", "PASS" if status == 200 and sess_a.get("state") == "S0_opening" else "FAIL")
    status2, body2 = rpc("p2_start_onboarding", {"p_force_new": False}, a["token"])
    sess_a2 = answer_of(body2)
    record("会话", "A 重复调用恢复同一会话", "同一 id",
           f"{sess_a.get('id')} vs {sess_a2.get('id')}",
           "PASS" if sess_a2.get("id") == sess_a.get("id") else "FAIL")

    # 3. 跨账号读
    status, body = rpc("p2_start_onboarding", {"p_force_new": False}, b["token"])
    sess_b = answer_of(body)
    status, body = call("GET", "/rest/v1/onboarding_session?select=id,user_id", key=ANON, bearer=b["token"])
    seen = {row["id"] for row in (body or [])} if isinstance(body, list) else set()
    record("跨账号", "B 读不到 A 的会话", "仅 B 自己的",
           f"{status} 可见={sorted(seen)}",
           "PASS" if status == 200 and sess_a["id"] not in seen and seen <= {sess_b.get("id")} else "FAIL")

    # 4. 伪 user_id 写入
    status, body = call("POST", "/rest/v1/onboarding_profile_draft",
                        {"user_id": a["id"], "session_id": sess_a["id"],
                         "fields_jsonb": {"display_name": {"status": "answered", "value": "冒名"}}},
                        key=ANON, bearer=b["token"])
    record("越权写", "B 以 A 的 user_id 插入草稿", "403", status, "PASS" if status in (401, 403) else "FAIL")

    status, body = call("POST", "/rest/v1/onboarding_message",
                        {"session_id": sess_a["id"], "user_id": a["id"], "role": "user",
                         "content": "越权消息", "client_message_id": str(uuid.uuid4())},
                        key=ANON, bearer=b["token"])
    record("越权写", "B 往 A 的会话插消息", "403", status, "PASS" if status in (401, 403) else "FAIL")

    status, body = call("POST", "/rest/v1/onboarding_message",
                        {"session_id": sess_a["id"], "user_id": a["id"], "role": "agent",
                         "content": "伪造 agent 消息"},
                        key=ANON, bearer=a["token"])
    record("越权写", "A 直接伪造 agent 消息", "403", status, "PASS" if status in (401, 403) else "FAIL")

    # 5. 本人写草稿 + 归属冻结
    status, body = call("POST", "/rest/v1/onboarding_profile_draft",
                        {"user_id": a["id"], "session_id": sess_a["id"],
                         "fields_jsonb": UNKNOWN_FIELDS}, key=ANON, bearer=a["token"])
    record("本人写", "A 插入本人草稿", "201", status, "PASS" if status in (200, 201) else "FAIL")

    status, body = call("PATCH", "/rest/v1/onboarding_profile_draft?user_id=eq." + a["id"],
                        {"user_id": b["id"]}, key=ANON, bearer=a["token"])
    record("归属冻结", "A 把草稿归属改成 B", "403/4xx 拒绝", status, "PASS" if status >= 400 else "FAIL")

    status, body = call("PATCH", "/rest/v1/onboarding_profile_draft?user_id=eq." + a["id"],
                        {"fields_jsonb": FULL_FIELDS, "version_no": 2}, key=ANON, bearer=a["token"])
    record("本人写", "A 更新草稿到 version 2", "204/200", status, "PASS" if status in (200, 204) else "FAIL")

    # 6. 未到 S4 时确认必须失败
    key1 = str(uuid.uuid4())
    status, body = rpc("p2_confirm_onboarding",
                       {"p_session_id": sess_a["id"], "p_confirm_idempotency_key": key1,
                        "p_draft_version": 2, "p_fields": FULL_FIELDS,
                        "p_open_questions": [], "p_terms_version": "v0-test"},
                       a["token"])
    msg = json.dumps(body, ensure_ascii=False) if body is not None else ""
    record("状态机", "S0 会话直接确认被拒", "非 2xx 且提到确认阶段",
           f"{status} {msg}", "PASS" if status >= 400 and "确认阶段" in msg else "FAIL")

    # 7. 未确认的规则不得入池（本脚本用 service_role 推会话，仅测试用）
    # 先显式写入条款版本：脚本不替用户"默认接受条款"（契约 §3 term_not_accepted）
    status, body = call("PATCH", "/rest/v1/onboarding_session?id=eq." + sess_a["id"],
                        {"terms_accepted_at": "2026-12-04T00:00:00Z", "terms_version": "v0-test"},
                        key=SERVICE)
    record("状态机", "service 标记条款已接受", "204", status, "PASS" if status in (200, 204) else "FAIL")
    status, body = call("PATCH", "/rest/v1/onboarding_session?id=eq." + sess_a["id"],
                        {"state": "S4_confirm"}, key=SERVICE)
    record("状态机", "service 推进到 S4", "204", status, "PASS" if status in (200, 204) else "FAIL")

    status, body = request_confirm_ok(sess_a, 2, FULL_FIELDS, key1, a["token"])
    verdict = "PASS"
    reason = ""
    if status in (200, 201):
        payload = answer_of(body)
        reason = payload.get("admission_reason", "")
        verdict = "PASS" if payload.get("admitted") is False and reason == "field_set_unconfirmed" else "FAIL"
        record("准入", "字段名单未确认 -> 不入池且原因明确", "admitted=false, field_set_unconfirmed",
               f"{status} admitted={payload.get('admitted')} reason={reason}", verdict)
        record("准入", "会话落到 S5_confirmed_not_eligible", "S5_confirmed_not_eligible",
               payload.get("state"), "PASS" if payload.get("state") == "S5_confirmed_not_eligible" else "FAIL")
    else:
        record("准入", "确认事务", "200/201", f"{status} {json.dumps(body, ensure_ascii=False)}", "FAIL")

    # 8. 幂等重放
    status, body = request_confirm_ok(sess_a, 2, FULL_FIELDS, key1, a["token"])
    payload = answer_of(body)
    record("幂等", "同 idempotency_key 重放", "replayed=true",
           f"{status} replayed={payload.get('replayed')}",
           "PASS" if status in (200, 201) and payload.get("replayed") is True else "FAIL")

    status, body = call("GET", "/rest/v1/onboarding_profile_version?select=id&session_id=eq." + sess_a["id"],
                        key=ANON, bearer=a["token"])
    record("幂等", "重放不产生第二条版本", "1 行",
           f"{status} rows={len(body) if isinstance(body, list) else '?'}",
           "PASS" if status == 200 and isinstance(body, list) and len(body) == 1 else "FAIL")

    # 9. 确认版本不可改写（含 service_role）
    for role, token, key in (("A", a["token"], ANON), ("service", SERVICE, SERVICE)):
        status, body = call("PATCH", "/rest/v1/onboarding_profile_version?session_id=eq." + sess_a["id"],
                            {"admitted": True}, key=key, bearer=token)
        record("append-only", f"{role} 改写已确认版本", "拒绝",
               f"{status} {scrub(json.dumps(body, ensure_ascii=False)) if body else ''}",
               "PASS" if status >= 400 else "FAIL")

    # 10. 跨账号读版本 / kb_gaps
    status, body = call("GET", "/rest/v1/onboarding_profile_version?select=*", key=ANON, bearer=b["token"])
    rows = body if isinstance(body, list) else []
    record("跨账号", "B 读不到 A 的确认版本", "0 行",
           f"{status} rows={len(rows)}",
           "PASS" if status == 200 and not any(r.get("user_id") == a["id"] for r in rows) else "FAIL")

    status, body = call("GET", "/rest/v1/kb_gaps?select=*", key=ANON, bearer=b["token"])
    rows = body if isinstance(body, list) else []
    record("跨账号", "B 读不到 A 的 kb_gaps", "0 行",
           f"{status} rows={len(rows)}",
           "PASS" if status == 200 and not any(r.get("user_id") == a["id"] for r in rows) else "FAIL")

    # 11. 约束
    status, body = rpc("p2_start_onboarding", {"p_force_new": True}, a["token"])
    sess_a3 = answer_of(body)
    status, body = call("POST", "/rest/v1/onboarding_message",
                        {"session_id": sess_a3.get("id"), "user_id": a["id"], "role": "user",
                         "content": "超长" * 3000, "client_message_id": str(uuid.uuid4())},
                        key=ANON, bearer=a["token"])
    record("约束", "4000 字以上消息被拒", "400",
           f"{status} {scrub(json.dumps(body, ensure_ascii=False)) if body else ''}",
           "PASS" if status == 400 else "FAIL")


def request_confirm_ok(sess, draft_version, fields, idem, token):
    return rpc("p2_confirm_onboarding",
               {"p_session_id": sess["id"], "p_confirm_idempotency_key": idem,
                "p_draft_version": draft_version, "p_fields": fields,
                "p_open_questions": [], "p_terms_version": "v0-test"},
               token)


# ---------------------------------------------------------------- 清理
def cleanup(accounts: list[dict]) -> list[str]:
    problems = []
    for acc in accounts:
        for table, column in (("kb_gaps", "user_id"), ("onboarding_profile_draft", "user_id"),
                              ("onboarding_profile_version", "user_id"),
                              ("onboarding_message", "user_id"), ("onboarding_session", "user_id")):
            status, _ = call("DELETE", f"/rest/v1/{table}?{column}=eq.{acc['id']}", key=SERVICE)
            if status >= 400:
                problems.append(f"{table}:{status}")
    # auth 用户最后删（外键 cascade 兜底）
    for acc in accounts:
        status, _ = call("GET", f"/auth/v1/admin/users/{acc['id']}", key=SERVICE)
        if status == 200:
            status, _ = call("DELETE", f"/auth/v1/admin/users/{acc['id']}", key=SERVICE)
        if status >= 400:
            problems.append(f"auth.users:{status}")
    return problems


DRY_RUN_PLAN = [
    ("G0", "ref 门禁 + Auth 健康 + 三张 P2 表匿名 401"),
    ("匿名", "读会话/草稿/确认版本/kb_gaps 均 401；调用 RPC 被拒"),
    ("会话", "A 建会话为 S0_opening；重复调用恢复同一会话"),
    ("跨账号", "B 读不到 A 的会话/确认版本/kb_gaps"),
    ("越权写", "B 用 A 的 user_id 插草稿/消息被拒；A 伪造 agent 消息被拒"),
    ("归属冻结", "A 改草稿 user_id 被拒"),
    ("状态机", "service 标记条款 + 推进到 S4"),
    ("状态机", "S0 直接确认被拒（P0001 → 4xx）"),
    ("准入", "字段名单未确认 -> admitted=false / field_set_unconfirmed / S5_confirmed_not_eligible"),
    ("幂等", "同 key 重放 replayed=true 且只有 1 条版本"),
    ("append-only", "A 与 service_role 改写确认版本均被拒"),
    ("约束", "超 4000 字消息被 400 拒绝"),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="只打印断言清单，不发请求")
    args = parser.parse_args()

    if args.dry_run:
        for section, desc in DRY_RUN_PLAN:
            print(f"[PLAN ] {section:11s} {desc}")
        print(f"\n共 {len(DRY_RUN_PLAN)} 组断言未执行（executed=false）。"
              f"真实执行需要 P1_API_URL / P1_ANON_KEY / P1_SERVICE_ROLE_KEY / P1_EXPECT_PROJECT_REF。")
        return 3

    if not gate():
        print("\n[BLOCK] 门禁未通过，未执行任何验证。")
        return 2

    accounts = []
    try:
        a = make_account("a")
        accounts.append(a)
        b = make_account("b")
        accounts.append(b)
        record("准备", "两个已确认测试账号", "uuid 不同", f"A={a['id'][:8]} B={b['id'][:8]}",
               "PASS" if a["id"] != b["id"] else "FAIL")
        run(a, b)
    finally:
        problems = cleanup(accounts)
        record("清理", "删除本次测试账号与数据", "无残留", "ok" if not problems else ",".join(problems),
               "PASS" if not problems else "FAIL")
    failed = [r for r in results if r["verdict"] in ("FAIL", "BLOCK")]
    report = {"kind": "P2_API", "executed": True, "api": scrub(API),
              "total": len(results), "failed": len(failed), "results": results}
    try:
        with open(REPORT, "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False, indent=2)
        print(f"\n{len(results) - len(failed)}/{len(results)} 通过 -> {REPORT}")
    except PermissionError:
        print(f"\n{len(results) - len(failed)}/{len(results)} 通过（报告写入被拒绝，未落盘）")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
