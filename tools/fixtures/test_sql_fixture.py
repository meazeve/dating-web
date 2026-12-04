#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SQL 夹具「真跑一遍」验证器（Python 3.8 兼容，仅标准库；通过 docker exec 调 psql）。

目的：证明 gen_test_users.py 生成的 main/*.sql 能在真实 PostgreSQL 上正确执行、且可重复执行（幂等）。
不写任何真实业务表，也不改任何其他文件。

隔离策略
--------
1. 在目标库里建一次性 schema（默认 fx_verify）：先 drop cascade 再 create，永不与真实对象冲突。
   --keep 时保留现场（表与数据都留在该 schema 里），默认删掉。
2. DDL 取自 supabase/migrations/0001_init.sql 与 supabase/p1_standalone/002_matching_jobs.sql：
   把文本里的 public. 改写成 fx_verify.，只保留 8 张夹具相关表的
   create table 与 compatibility_scores 的 (least,greatest) 唯一索引。
   故意不整份重放迁移：否则 "create extension vector"、"revoke ... from anon"、
   "create policy ... on public.users" 会作用到真实对象上。
3. 夹具 SQL 里写死了 public.users，因此同样把夹具文本 public.<表> 改为 fx_verify.<表>，
   并逐文件断言：改写后没有残留 public. 引用、写目标集合与预期完全一致。
4. 刻意偏差（有意为之，不是 bug）：matching_jobs 的 "references auth.users(id)" 被放宽，
   改指向 scratch 内的空壳表 fx_verify.auth_users_fx(id uuid)。夹具的 user_a/user_b 是 uuid5
   假 uuid，真实库里没有对应 auth.users 行，保留原 FK 必然 23503。其余 DDL（check 约束、
   pair 唯一索引）原样保留，所以约束仍然被试到。
5. 每段 SQL 都在事务里、search_path 只指向 scratch schema；每段执行后核对「执行后计数 == 执行前计数 + 期望增量」，
   这样才真正区分「插入成功」和「on conflict do nothing 什么都没插」。

输出：每个断言一行 PASS/FAIL（ASCII 标签），末尾 "PASS x/y"，退出码 0=全过，1=有 FAIL，2=环境/文件错误。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
DEFAULT_CONTAINER = "supabase_db_local-p1"
DEFAULT_SCRATCH = "fx_verify"
DB_USER = "postgres"
DB_NAME = "postgres"

FIXTURE_USERS = "01_test_users.main.sql"
FIXTURE_SCORES = "02_compatibility_scores.main.sql"
FIXTURE_JOBS = "03_matching_jobs.main.sql"
FIXTURE_ORDER = (FIXTURE_USERS, FIXTURE_SCORES, FIXTURE_JOBS)
USERS_JSONL = "users.jsonl"

# 0001_init.sql 里夹具用到的 6 张表（reports / ban_records / blocked_pairs / rejection_log 与本夹具无关）
INIT_TABLES = (
    "users", "profiles", "search_preferences",
    "compatibility_prompts", "compatibility_answers", "compatibility_scores",
)
JOBS_TABLE = "matching_jobs"
AUTH_SHIM_TABLE = "auth_users_fx"
ALL_TABLES = INIT_TABLES + (JOBS_TABLE,)

EXPECTED_REWRITES = {
    FIXTURE_USERS: {"users", "profiles", "search_preferences",
                    "compatibility_prompts", "compatibility_answers"},
    FIXTURE_SCORES: {"compatibility_scores"},
    FIXTURE_JOBS: {JOBS_TABLE},
}
# 每个夹具文件应当产生的「写语句条数」，用于发现被漏改或新加的写语句
EXPECTED_WRITE_MIN = {FIXTURE_USERS: 5, FIXTURE_SCORES: 1, FIXTURE_JOBS: 1}

BIG5_COLS = ("big5_openness", "big5_conscientiousness", "big5_extraversion",
             "big5_agreeableness", "big5_neuroticism")
TRAIT_DIMS = 47
PROMPT_IDS = tuple(range(101, 109))
ANSWERS_PER_USER = 3          # 夹具对 101/102/105 各答一题
SCORE_SLACK = 1e-3

REWRITE_RE = re.compile(r"(?<![A-Za-z0-9_\"])(?<!\$)\bpublic\.([A-Za-z_][A-Za-z0-9_]*)")
QUOTED_PUBLIC_RE = re.compile(r"public\.\s*[\"'\[]")
WRITE_RE = re.compile(
    r"\b(insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)",
    re.IGNORECASE)
FK_PAT = re.compile(r"references\s+auth\.users\s*\(\s*id\s*\)", re.IGNORECASE)


class HarnessError(Exception):
    """环境级错误（文件缺失 / 容器不可达 / 改写断言失败 / DDL 失败），不进入 PASS 计分。"""


# ---------------------------------------------------------------------------
# SQL 文本处理
# ---------------------------------------------------------------------------
def read_text(path):
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def drop_comments(sql):
    """去掉 -- 行注释与 /* */ 块注释。字符串里出现 "--" 的概率忽略（本夹具不含）。"""
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    return "\n".join(re.sub(r"--.*$", "", line) for line in sql.splitlines())


def split_statements(text):
    """轻量切分：识别单引号（'' 转义）、$tag$ 块、注释。用于找写语句和抠 create table，不追求完整语法。"""
    stmts, buf, i, n = [], [], 0, len(text)
    while i < n:
        ch = text[i]
        if text[i:i + 2] == "--":
            j = text.find("\n", i)
            i = n if j < 0 else j
            continue
        if text[i:i + 2] == "/*":
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            buf.append(" ")
            continue
        if ch == "'":
            j = i + 1
            while j < n:
                if text[j] == "'":
                    if text[j:j + 2] == "''":
                        j += 2
                        continue
                    break
                j += 1
            buf.append(text[i:j + 1])
            i = j + 1
            continue
        if ch == "$":
            m = re.match(r"\$[A-Za-z_0-9]*\$", text[i:])
            if m:
                tag = m.group(0)
                j = text.find(tag, i + len(tag))
                j = n if j < 0 else j + len(tag)
                buf.append(text[i:j])
                i = j
                continue
        if ch == ";":
            stmts.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf)
    if tail.strip():
        stmts.append(tail)
    return stmts


def writing_statements(text):
    """返回 [(schema, table, head)]，head 是语句开头 90 字，便于报错定位。"""
    out = []
    for stmt in split_statements(text):
        body = drop_comments(stmt)
        if not body.strip():
            continue
        for m in WRITE_RE.finditer(body):
            head = " ".join(body.strip().split())[:90]
            out.append((m.group(2).lower(), m.group(3).lower(), head))
    return out


def rewrite_public(text, target):
    if QUOTED_PUBLIC_RE.search(text):
        raise HarnessError('found a quoted public.<x> identifier (public."x"); refusing to rewrite blindly')
    return REWRITE_RE.sub(lambda m: target + "." + m.group(1), text)


# ---------------------------------------------------------------------------
# psql
# ---------------------------------------------------------------------------
def first_error_block(text):
    lines = (text or "").splitlines()
    for i, line in enumerate(lines):
        if re.search(r"\bERROR\b", line):
            block = [lines[i]]
            for nxt in lines[i + 1:i + 5]:
                if re.match(r"^\s*(DETAIL|HINT|CONTEXT|LINE \d+):?", nxt):
                    block.append(nxt)
            return "\n        ".join(x.rstrip() for x in block)
    tail = [x.rstrip() for x in lines if x.strip()]
    return "\n        ".join(tail[-5:]) if tail else "(empty stderr)"


class Exec(object):
    def __init__(self, container, workdir, timeout):
        self.container = container
        self.workdir = workdir
        self.timeout = timeout

    def run(self, sql, label=""):
        argv = ["docker", "exec", "-i", self.container, "psql", "-X", "-q", "-U", DB_USER,
                "-d", DB_NAME, "-v", "ON_ERROR_STOP=1"]
        fd, path = tempfile.mkstemp(prefix="fx_verify_", suffix=".sql", dir=self.workdir)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(sql if sql.endswith("\n") else sql + "\n")
            try:
                with open(path, "rb") as fh:
                    payload = fh.read().decode("utf-8")
                return subprocess.run(argv, input=payload, capture_output=True, text=True,
                                      encoding="utf-8", errors="replace", timeout=self.timeout)
            except FileNotFoundError:
                raise HarnessError("docker executable not found on PATH")
            except subprocess.TimeoutExpired:
                raise HarnessError("psql timed out after %ss [%s]" % (self.timeout, label))
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def rows(self, sql, label=""):
        proc = self.run("\\pset format unaligned\n\\pset tuples_only on\n\\pset fieldsep '|'\n"
                        + sql.strip().rstrip(";") + ";\n", label)
        if proc.returncode != 0:
            raise HarnessError("query failed [%s]: %s" % (label, first_error_block(proc.stderr)))
        return [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]

    def scalar(self, sql, label=""):
        rows = self.rows(sql, label)
        return rows[0] if rows else ""


# ---------------------------------------------------------------------------
# 夹具改写
# ---------------------------------------------------------------------------
def load_fixtures(fixture_dir):
    files = {}
    candidates = [os.path.join(fixture_dir, "main")]
    candidates.append(fixture_dir)
    for name in FIXTURE_ORDER:
        path = next((os.path.join(d, name) for d in candidates
                     if os.path.isfile(os.path.join(d, name))), None)
        if path is None:
            raise HarnessError("missing fixture file %r under %s (expected main/%s)" % (name, fixture_dir, name))
        files[name] = (path, read_text(path))
    jsonl_path = os.path.join(fixture_dir, USERS_JSONL)
    if not os.path.isfile(jsonl_path):
        raise HarnessError("missing %s (needed to derive expected counts)" % jsonl_path)
    users = []
    with open(jsonl_path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                users.append(json.loads(line))
    if not users:
        raise HarnessError("%s is empty" % jsonl_path)
    return files, users, jsonl_path


def rewrite_fixtures(files, scratch, ck):
    """把夹具里 public.<表> 改成 <scratch>.<表>；逐文件断言改写完整。"""
    out, problems = {}, []
    for name in FIXTURE_ORDER:
        path, raw = files[name]
        expect = EXPECTED_REWRITES[name]
        raw_pairs = set(WRITE_RE.findall(raw))
        raw_write_tables = set(t for (_, _, t) in raw_pairs if t in ALL_TABLES)
        foreign_schema = sorted(set((sc, _) for (sc, t, _) in raw_pairs if t in ALL_TABLES and sc.lower() != "public"))
        text = rewrite_public(raw, scratch)
        leftover = sorted(set(m.group(0) for m in re.finditer(
            r"(?<![A-Za-z0-9_\"])\bpublic\.(?:%s)\b" % "|".join(ALL_TABLES), text, re.IGNORECASE)))
        raw_leftover = sorted(set(m.group(0) for m in re.finditer(
            r"(?<![A-Za-z0-9_\"])\bpublic\.(?:%s)\b" % "|".join(ALL_TABLES), raw, re.IGNORECASE)))
        writes = writing_statements(text)
        write_tables = set(t for (_, t, _) in writes)
        non_scratch = sorted(set(sc for (sc, t, _) in writes if t in ALL_TABLES and sc != scratch))
        missing_expect = sorted(expect - write_tables)
        unused_expect = sorted(expect - raw_write_tables)
        counts = dict((t, sum(1 for (_, tt, _) in writes if tt == t)) for t in sorted(write_tables))
        ok = (not leftover and not non_scratch and not missing_expect and not unused_expect
              and len(writes) >= EXPECTED_WRITE_MIN[name])
        ck.check("S3 rewrite %s" % name, ok,
                 "public refs=%s written=%d by_table=%s leftover=%s missing=%s unused=%s non_scratch=%s"
                 % (sorted(raw_write_tables), len(writes), json.dumps(counts, sort_keys=True),
                    leftover, missing_expect, unused_expect, non_scratch))
        if foreign_schema:
            problems.append((name, foreign_schema))
        if not ok:
            problems.append((name, {"leftover": leftover, "missing": missing_expect,
                                    "unused": unused_expect, "non_scratch": non_scratch}))
        out[name] = text
    if problems:
        raise HarnessError("fixture rewrite assertion failed: %s" % json.dumps(problems, ensure_ascii=False))
    return out


# ---------------------------------------------------------------------------
# DDL 构建
# ---------------------------------------------------------------------------
def build_ddl(scratch, init_sql, jobs_sql, strict_fk=False):
    """返回 (ddl_text, deviations)。"""
    init_body = rewrite_public(init_sql, scratch)
    jobs_body = rewrite_public(jobs_sql, scratch)
    stmts = split_statements(init_body)

    create_blocks, uniq_idx = [], []
    for stmt in stmts:
        head = " ".join(drop_comments(stmt).split()).lower()
        if head.startswith("create table"):
            m = re.search(r"\b%s\.([a-z_][a-z0-9_]*)" % re.escape(scratch), head)
            if m and m.group(1) in INIT_TABLES:
                create_blocks.append(stmt.strip() + ";")
        elif head.startswith("create unique index") and ("%s.compatibility_scores" % scratch) in head:
            uniq_idx.append(stmt.strip() + ";")

    found = set()
    for block in create_blocks:
        m = re.search(r"\b%s\.([a-z_][a-z0-9_]*)" % re.escape(scratch), block.lower())
        found.add(m.group(1))
    if found != set(INIT_TABLES):
        raise HarnessError("DDL extraction mismatch: missing=%s" % sorted(set(INIT_TABLES) - found))
    if len(uniq_idx) != 1:
        raise HarnessError("expected exactly 1 unique index for compatibility_scores, found %d" % len(uniq_idx))

    jobs_creates = [s for s in split_statements(jobs_body)
                    if " ".join(drop_comments(s).split()).lower().startswith("create table")]
    if len(jobs_creates) != 1:
        raise HarnessError("expected exactly 1 create table in %s, found %d" % (FIXTURE_JOBS, len(jobs_creates)))
    jobs_create = jobs_creates[0]
    fk_count = len(FK_PAT.findall(jobs_create))
    if fk_count != 2:
        raise HarnessError("expected 2 'references auth.users(id)' clauses in matching_jobs DDL, found %d" % fk_count)

    ddl_parts = ["begin;", "set local search_path = %s, public, extensions;" % scratch]
    ddl_parts.extend(create_blocks)
    ddl_parts.extend(uniq_idx)
    deviations = []
    if strict_fk:
        # 诊断模式：把 FK 指向 scratch 内的空壳表，让 FK 真正生效并复现 23503
        shim = "create table %s.%s (id uuid primary key);" % (scratch, AUTH_SHIM_TABLE)
        jobs_fixed = FK_PAT.sub("references %s.%s(id)" % (scratch, AUTH_SHIM_TABLE), jobs_create)
        ddl_parts.append(shim)
        ddl_parts.append(jobs_fixed.strip() + ";")
        deviations.append(
            "STRICT-FK diagnostic mode: 'references auth.users(id)' is redirected to the empty shim "
            "%s.%s(id), so the FK is live. Expect fixture 03_matching_jobs to fail with 23503." % (scratch, AUTH_SHIM_TABLE))
    else:
        # 刻意偏差：去掉 references auth.users(id)。夹具里的 user_a/user_b 是 uuid5 假 uuid，
        # 真实库里没有对应 auth.users 行，保留 FK 必然 23503（--strict-fk 可复现这个失败）。
        jobs_fixed = FK_PAT.sub("", jobs_create)
        jobs_fixed = re.sub(r",\s*\n\s*(?=,\s*\n)", "\n", jobs_fixed)  # 清理「, ,」双逗号
        jobs_fixed = re.sub(r"\n\s*,", "", jobs_fixed)                  # 清理行首孤立逗号
        ddl_parts.append(jobs_fixed.strip() + ";")
        deviations.append(
            "matching_jobs: the two 'references auth.users(id)' clauses are DROPPED (deliberate deviation). "
            "Fixture user_a/user_b are uuid5 placeholders with no auth.users row, so the real FK fails with 23503 "
            "(reproduce with --strict-fk). Column types, NOT NULL, CHECK constraints and defaults are kept.")
    ddl_parts.extend(["commit;", ""])
    ddl = "\n\n".join(ddl_parts)
    deviations.append(
        "DDL replays only create table + the compatibility_scores (least,greatest) unique index from the "
        "migration files. RLS enable / revoke from anon / create policy on public.* are NOT replayed because "
        "they target real objects and do not affect whether the fixture inserts.")
    deviations.append(
        "0001_init.sql lines 127-129: the comment names 'compatibility_scores_pair_uniq' but the statement is "
        "'create unique index if not exists ...' with no name, so Postgres names it compatibility_scores_pair_uniq "
        "itself. The harness asserts that default name.")
    return ddl, deviations


# ---------------------------------------------------------------------------
# 断言 SQL
# ---------------------------------------------------------------------------
def count_sql(scratch):
    return ("select string_agg(t || '=' || c, ' ' order by t) from (\n"
            + "\n  union all\n".join("  select '%s' as t, count(*) as c from %s.%s" % (t, scratch, t)
                                    for t in ALL_TABLES)
            + "\n) q")


def parse_counts(line):
    out = {}
    for part in (line or "").split():
        if "=" in part:
            k, v = part.split("=", 1)
            out[k] = int(v)
    return out


def assertions_sql(scratch, expected, have_email, have_phone):
    s = scratch
    parts = [
        "begin;",
        "set local search_path = %s, public, auth, extensions;" % s,
        "create function %s.noop(text) returns void language plpgsql as $fn$ begin return; end $fn$;" % s,
        # assert_true：失败时把实测值打出来。PL/pgSQL 的 errcode 只收 SQLSTATE，用通用 P0001
        ("create function %s.assert_true(text, boolean, text) returns void language plpgsql as $fn$ "
         "begin if not $2 then raise exception 'ASSERT_FAIL %%: got %% [sqlstate P0001]', $1, $3 "
         "using errcode = 'P0001'; end if; end $fn$;" % s),
        # assert_zero：违规行数为 0 才算过；>0 时给出前两条样本
        ("create function %s.assert_zero(label_ text, violation_sql text, sample_sql text) returns void "
         "language plpgsql as $fn$ declare v bigint; d text; begin "
         "execute 'select count(*) from (' || violation_sql || ') q' into v; "
         "if v > 0 then execute 'select coalesce(string_agg(x::text, '' | ''), '''') from (select * from (' "
         "|| sample_sql || ') q limit 2) x' into d; "
         "raise exception 'ASSERT_FAIL %%: %% violation row(s): %% [sqlstate P0001]', label_, v, d "
         "using errcode = 'P0001'; end if; end $fn$;" % s),
    ]

    def eq(label, sql, want):
        return "select %s.assert_true('%s', (%s) = %d, (%s)::text);" % (s, label, sql, int(want), sql)

    def zero(label, violation, sample):
        return "select %s.assert_zero('%s', $q$%s$q$, $q$%s$q$);" % (s, label, violation, sample)

    e = expected
    parts.append("-- A row counts implied by users.jsonl")
    parts.append(eq("A1 users rows", "select count(*) from users", e["users"]))
    parts.append(eq("A2 profiles rows", "select count(*) from profiles", e["profiles"]))
    parts.append(eq("A3 search_preferences rows", "select count(*) from search_preferences", e["search_preferences"]))
    parts.append(eq("A4 compatibility_prompts rows", "select count(*) from compatibility_prompts",
                    e["compatibility_prompts"]))
    parts.append(eq("A5 compatibility_answers rows", "select count(*) from compatibility_answers",
                    e["compatibility_answers"]))
    parts.append(eq("A6 compatibility_scores rows", "select count(*) from compatibility_scores",
                    e["compatibility_scores"]))
    parts.append(eq("A7 matching_jobs rows", "select count(*) from matching_jobs", e["matching_jobs"]))
    parts.append(eq("A8 prompts are exactly ids 101..108",
                    "select count(*) from compatibility_prompts where id between 101 and 108", len(PROMPT_IDS)))
    parts.append(eq("A9 every user has exactly one profile",
                    "select count(*) from users u join profiles p on p.user_id = u.id", e["users"]))
    parts.append(eq("A10 every user has exactly one search_preferences row",
                    "select count(*) from users u join search_preferences p on p.user_id = u.id", e["users"]))
    parts.append(eq("A11 answers only reference fixture users",
                    "select count(*) from compatibility_answers a join users u on u.id = a.creator_id",
                    e["compatibility_answers"]))

    parts.append("-- B traits dimension")
    bad_dims = ("select user_id, vector_dims(traits) from profiles "
                "where traits is null or vector_dims(traits) <> %d" % TRAIT_DIMS)
    parts.append(zero("B1 every profiles.traits has vector_dims = 47", bad_dims,
                      "select user_id || ' dims=' || coalesce(vector_dims(traits)::text, 'null') from profiles "
                      "where traits is null or vector_dims(traits) <> %d" % TRAIT_DIMS))
    parts.append(eq("B2 traits non-null on every profile", "select count(*) from profiles where traits is not null",
                    e["profiles"]))

    big5 = ", ".join(BIG5_COLS)
    b5_cond = " or ".join("%s < 0 or %s > 100" % (c, c) for c in BIG5_COLS)
    parts.append("-- C big5 range (counter-checks the CHECK constraint)")
    parts.append(zero("C1 no raw big5 value outside 0..100",
                      "select user_id, %s from profiles where %s" % (big5, b5_cond),
                      "select user_id || ':' || %s from profiles where %s"
                      % (" || ',' || ".join("coalesce(%s::text, 'null')" % c for c in BIG5_COLS), b5_cond)))
    co = " and ".join("coalesce(%s, 50) between 0 and 100" % c for c in BIG5_COLS)
    parts.append(eq("C2 every profile satisfies coalesce(big5_*,50) between 0 and 100",
                    "select count(*) from profiles where %s" % co, e["profiles"]))
    parts.append(eq("C3 all 5 big5 columns non-null on every profile",
                    "select count(*) from profiles where %s" % " and ".join("%s is not null" % c for c in BIG5_COLS),
                    e["profiles"]))

    parts.append("-- D wants_kids")
    wk = "select user_id, wants_kids from profiles where wants_kids is null or wants_kids not in (-1, 0, 1)"
    parts.append(zero("D1 every wants_kids within (-1,0,1)", wk,
                      "select user_id || '=' || coalesce(wants_kids::text, 'null') from profiles "
                      "where wants_kids is null or wants_kids not in (-1, 0, 1)"))

    parts.append("-- E importance")
    imp = "select id, importance from compatibility_answers where importance < -1 or importance > 3"
    parts.append(zero("E1 no compatibility_answers.importance outside [-1,3]", imp,
                      "select id || '=' || importance::text from compatibility_answers "
                      "where importance < -1 or importance > 3"))
    parts.append(eq("E2 every answer points at question id 101..108",
                    "select count(*) from compatibility_answers where question_id between 101 and 108",
                    e["compatibility_answers"]))
    parts.append(eq("E3 answer payload non-null jsonb on every row",
                    "select count(*) from compatibility_answers where answer is not null",
                    e["compatibility_answers"]))

    parts.append("-- F compatibility_scores semantics")
    parts.append(zero("F1 gate_status=pass rows all have non-null score",
                      "select id, user_a, user_b from compatibility_scores where gate_status = 'pass' and score is null",
                      "select user_a || '#' || user_b from compatibility_scores "
                      "where gate_status = 'pass' and score is null"))
    parts.append(zero("F2 gate_status<>pass rows all have NULL score",
                      "select id from compatibility_scores where gate_status is distinct from 'pass' and score is not null",
                      "select coalesce(gate_status, 'null') || ':' || user_a || '#' || user_b "
                      "from compatibility_scores where gate_status is distinct from 'pass' and score is not null"))
    score_cond = ("desire_a2b is null or desire_b2a is null or desire_a2b <= 0 or desire_b2a <= 0 "
                  "or abs(score - sqrt(desire_a2b * desire_b2a)::real) >= %r" % SCORE_SLACK)
    parts.append(zero("F3 abs(score - sqrt(desire_a2b*desire_b2a)) < 1e-3 on every row",
                      "select id from compatibility_scores where score is not null and (%s)" % score_cond,
                      "select user_a || '#' || user_b || ' score=' || coalesce(score::text, 'null') "
                      "|| ' a2b=' || coalesce(desire_a2b::text, 'null') || ' b2a=' || coalesce(desire_b2a::text, 'null') "
                      "from compatibility_scores where score is not null and (%s)" % score_cond))
    dup = ("select least(user_a, user_b), greatest(user_a, user_b) from compatibility_scores "
           "group by 1, 2 having count(*) > 1")
    parts.append(zero("F4 no duplicate unordered pair in compatibility_scores", dup,
                      "select least(user_a, user_b) || '#' || greatest(user_a, user_b) from compatibility_scores "
                      "group by 1, 2 having count(*) > 1"))
    parts.append(eq("F5 unique index compatibility_scores_pair_uniq exists",
                    "select count(*) from pg_indexes where schemaname = '%s' "
                    "and tablename = 'compatibility_scores' and indexname = 'compatibility_scores_pair_uniq'" % s, 1))
    parts.append(zero("F6 willing_a2b/willing_b2a are 0/1 and gate_status in enum",
                      "select id from compatibility_scores where willing_a2b not in (0, 1) "
                      "or willing_b2a not in (0, 1) or gate_status not in ('pass', 'fail_a', 'fail_b', 'both')",
                      "select id::text || ':' || coalesce(gate_status, 'null') from compatibility_scores "
                      "where willing_a2b not in (0, 1) or willing_b2a not in (0, 1) "
                      "or gate_status not in ('pass', 'fail_a', 'fail_b', 'both')"))
    parts.append("-- F7 gate coverage: the fixture must produce at least one pass row (exact count is "
                 "reported separately by the harness, not asserted here)")
    parts.append(eq("F7 at least one gate_status=pass score row exists",
                    "select least(count(*), 1) from compatibility_scores where gate_status = 'pass'", 1))

    parts.append("-- G matching_jobs")
    parts.append(zero("G1 matching_jobs has no user_a = user_b row",
                      "select id from matching_jobs where user_a = user_b",
                      "select id::text from matching_jobs where user_a = user_b"))
    parts.append(zero("G2 matching_jobs gate_a/gate_b in (pass,fail,unknown)",
                      "select id from matching_jobs where gate_a not in ('pass', 'fail', 'unknown') "
                      "or gate_b not in ('pass', 'fail', 'unknown')",
                      "select id::text from matching_jobs where gate_a not in ('pass', 'fail', 'unknown') "
                      "or gate_b not in ('pass', 'fail', 'unknown')"))
    parts.append(zero("G3 matching_jobs pending/completed invariant holds",
                      "select id from matching_jobs where not ("
                      "(status = 'pending' and eligible is null and score is null and completed_at is null) or "
                      "(status = 'completed' and eligible is not null and completed_at is not null and "
                      "((eligible and score is not null) or (not eligible and score is null))))",
                      "select id::text from matching_jobs where not ("
                      "(status = 'pending' and eligible is null and score is null and completed_at is null) or "
                      "(status = 'completed' and eligible is not null and completed_at is not null and "
                      "((eligible and score is not null) or (not eligible and score is null))))"))
    # 刻意偏差的现场证据：默认模式下 matching_jobs 上没有 FK，--strict-fk 下才有 2 条
    fk_cnt = ("select count(*) from pg_constraint c join pg_class t on t.oid = c.conrelid "
              "join pg_namespace n on n.oid = t.relnamespace "
              "where n.nspname = '%s' and t.relname = 'matching_jobs' and c.contype = 'f'" % s)
    parts.append(eq("G4 matching_jobs has no live FK to auth.users (deviation recorded)", fk_cnt, 0))

    parts.append("-- H identity columns")
    if have_phone:
        ph = ("select id, phone from users where phone is not null and phone !~ '^199[0-9]{8}$'")
        parts.append(zero("H1 every users.phone is a 199-prefixed 11-digit placeholder", ph,
                          "select id || ':' || phone from users where phone is not null and phone !~ '^199[0-9]{8}$'"))
    if have_email:
        em = "select id, email from users where email is not null and email not like '%%@example.test'"
        parts.append(zero("H2 no generated email leaves @example.test", em,
                          "select id || ':' || email from users where email is not null "
                          "and email not like '%%@example.test'"))
    parts.append("commit;")
    return "\n".join(parts) + "\n"


def parse_failures(stderr):
    """把 psql stderr 里的 ASSERT_FAIL <label>: <msg> 解析成 [(label, msg)]，同 label 只留第一条。"""
    failures, seen = [], set()
    text = stderr or ""
    for m in re.finditer(r"ASSERT_FAIL ([A-Za-z0-9]+): ([^\n]*)", text):
        label = m.group(1)
        if label in seen:
            continue
        seen.add(label)
        failures.append((label, m.group(2).strip()))
    return failures


def assertion_labels(have_email, have_phone):
    labels = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11",
              "B1", "B2",
              "C1", "C2", "C3",
              "D1", "E1", "E2", "E3",
              "F1", "F2", "F3", "F4", "F5", "F6", "F7",
              "G1", "G2", "G3", "G4"]
    if have_phone:
        labels.append("H1")
    if have_email:
        labels.append("H2")
    return labels


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
class Checker(object):
    def __init__(self):
        self.results = []

    def check(self, label, ok, detail=""):
        ok = bool(ok)
        self.results.append((ok, label, detail))
        print("  %s  %s%s" % ("PASS" if ok else "FAIL", label, ("  -> " + detail) if detail else ""))
        return ok

    def note(self, label, detail=""):
        print("  INFO  %s%s" % (label, ("  -> " + detail) if detail else ""))

    def fail(self, label, detail=""):
        return self.check(label, False, detail)

    def summary(self):
        total = len(self.results)
        passed = sum(1 for r in self.results if r[0])
        print("\n== summary ==")
        for ok, label, detail in self.results:
            if not ok:
                print("  FAILED: %s  -> %s" % (label, detail))
        print("PASS %d/%d" % (passed, total))
        return passed == total and total > 0


def derive_expected(users):
    n = len(users)
    return {
        "users": n,
        "profiles": n,
        "search_preferences": n,
        "compatibility_prompts": len(PROMPT_IDS),
        "compatibility_answers": n * ANSWERS_PER_USER,
        "compatibility_scores": 2 * n,
        "matching_jobs": 3,
    }, n


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(os.path.join(here, "..", ".."))

    ap = argparse.ArgumentParser(
        description="Execute generated SQL fixtures against a real PostgreSQL (via docker exec) and assert results.")
    ap.add_argument("--fixture-dir", default=os.path.join(here, "fixtures-under-test"),
                    help="dir with main/*.sql and users.jsonl (default: fixtures-under-test next to this script)")
    ap.add_argument("--container", default=DEFAULT_CONTAINER,
                    help="docker container of the target PostgreSQL (default: %s)" % DEFAULT_CONTAINER)
    ap.add_argument("--keep", action="store_true",
                    help="keep the scratch schema for inspection (default: drop it)")
    ap.add_argument("--strict-fk", action="store_true",
                    help="diagnostic: keep a live FK on matching_jobs.user_a/user_b pointing at an empty shim "
                         "auth.users table, to reproduce the 23503 the raw fixture would hit")
    ap.add_argument("--scratch-schema", default=DEFAULT_SCRATCH,
                    help="scratch schema name (default: %s)" % DEFAULT_SCRATCH)
    ap.add_argument("--init-sql", default=os.path.join(repo_root, "supabase", "migrations", "0001_init.sql"),
                    help="schema source of truth (default: supabase/migrations/0001_init.sql)")
    ap.add_argument("--jobs-sql", default=os.path.join(repo_root, "supabase", "p1_standalone", "002_matching_jobs.sql"),
                    help="matching_jobs DDL (default: supabase/p1_standalone/002_matching_jobs.sql)")
    ap.add_argument("--timeout", type=int, default=600, help="per-psql-call timeout seconds (default 600)")
    args = ap.parse_args(argv)

    scratch = re.sub(r"[^a-z0-9_]", "_", (args.scratch_schema or "").lower())
    if not re.match(r"^[a-z_][a-z0-9_]*$", scratch):
        print("ERROR: invalid --scratch-schema %r" % args.scratch_schema)
        return 2

    ck = Checker()
    print("== sql fixture verifier ==")
    print("  container    : %s" % args.container)
    print("  fixture-dir  : %s" % args.fixture_dir)
    print("  scratch      : %s (keep=%s)" % (scratch, args.keep))

    workdir = tempfile.mkdtemp(prefix="fx_verify_work_")
    db = Exec(args.container, workdir, args.timeout)
    created = False
    try:
        print("\n-- 0. environment --")
        probe = db.run("select 1;", "probe")
        if not ck.check("S1 database reachable (docker exec psql select 1)", probe.returncode == 0,
                        "" if probe.returncode == 0 else first_error_block(probe.stderr)):
            raise HarnessError("database not reachable")
        ck.note("server_version", db.scalar("select current_setting('server_version')", "version"))
        vec = db.scalar("select count(*) from pg_extension where extname = 'vector'", "vector")
        if not ck.check("S2 pgvector extension installed", vec.strip() not in ("", "0"), "pg_extension rows=%s" % vec):
            raise HarnessError("pgvector missing; traits vector(47) cannot be created")

        init_sql = read_text(args.init_sql)
        jobs_sql = read_text(args.jobs_sql)
        files, users, jsonl_path = load_fixtures(args.fixture_dir)
        expected, n_users = derive_expected(users)
        ck.note("parsed %s" % os.path.basename(jsonl_path),
                "N=%d -> %s" % (n_users, json.dumps(expected, sort_keys=True)))

        rewritten = rewrite_fixtures(files, scratch, ck)
        ddl, deviations = build_ddl(scratch, init_sql, jobs_sql, strict_fk=args.strict_fk)
        for dev in deviations:
            ck.note("DEVIATION", dev)

        print("\n-- 1. scratch schema + DDL --")
        reset = db.run("drop schema if exists %s cascade;\ncreate schema %s;" % (scratch, scratch), "reset")
        if not ck.check("S4 scratch schema %s dropped and recreated" % scratch, reset.returncode == 0,
                        "" if reset.returncode == 0 else first_error_block(reset.stderr)):
            raise HarnessError("cannot create scratch schema")
        created = True

        ddl_run = db.run(ddl, "ddl")
        if not ck.check("S5 DDL executes cleanly (7 fixture tables + auth shim + pair unique index)",
                        ddl_run.returncode == 0,
                        "" if ddl_run.returncode == 0 else first_error_block(ddl_run.stderr)):
            raise HarnessError("DDL failed")

        # ---- 第一次执行：逐语句增量核对 ----
        print("\n-- 2. fixture run #1 --")
        base = parse_counts(db.scalar(count_sql(scratch), "count0"))
        inc = {FIXTURE_USERS: {"users": expected["users"], "profiles": expected["profiles"],
                               "search_preferences": expected["search_preferences"],
                               "compatibility_prompts": expected["compatibility_prompts"],
                               "compatibility_answers": expected["compatibility_answers"]},
               FIXTURE_SCORES: {"compatibility_scores": expected["compatibility_scores"]},
               FIXTURE_JOBS: {"matching_jobs": expected["matching_jobs"]}}
        for name in FIXTURE_ORDER:
            proc = db.run(rewritten[name], "run1:" + name)
            ok = ck.check("R1 exec #1 %s exits 0" % name, proc.returncode == 0,
                          "" if proc.returncode == 0 else first_error_block(proc.stderr))
            if not ok:
                raise HarnessError("fixture run #1 failed on %s" % name)
            after = parse_counts(db.scalar(count_sql(scratch), "count1:" + name))
            for table, want_delta in sorted(inc[name].items()):
                got_delta = after.get(table, 0) - base.get(table, 0)
                ck.check("R2 exec #1 %s inserted %d new %s rows (delta=%d)" % (name, want_delta, table, got_delta),
                         got_delta == want_delta)
                base[table] = after.get(table, 0)
        counts_after_1 = dict(base)

        # ---- SQL 断言 ----
        print("\n-- 3. SQL assertions --")
        have_phone = db.scalar(
            "select count(*) from information_schema.columns where table_schema = '%s' "
            "and table_name = 'users' and column_name = 'phone'" % scratch).strip() == "1"
        have_email = db.scalar(
            "select count(*) from information_schema.columns where table_schema = '%s' "
            "and table_name = 'users' and column_name = 'email'" % scratch).strip() == "1"
        if not have_phone:
            ck.note("H1 SKIPPED", "profiles-compat users table has no phone column")
        if not have_email:
            ck.note("H2 SKIPPED", "users table has no email column in 0001_init.sql "
                                  "(fixture emails only exist in standalone/*.sql), email-domain assertion not applicable")
        gate_dist = db.rows("select gate_status, count(*) from %s.compatibility_scores group by 1 order by 1"
                            % scratch, "gate dist")
        ck.note("gate_status distribution", " ".join(r.replace("|", "=") for r in gate_dist))
        a_sql = assertions_sql(scratch, expected, have_email, have_phone)
        a_run = db.run(a_sql, "assertions")
        labels = assertion_labels(have_email, have_phone)
        failures = parse_failures(a_run.stderr)
        failed_labels = set(l for (l, _) in failures)
        if a_run.returncode == 0:
            for label in labels:
                ck.check("%s sql assertion" % label, True)
        else:
            # psql 遇错即停，只有到失败点为止的断言真正跑过；后面的标成 NOT REACHED，不算 PASS。
            for label in labels:
                if label in failed_labels:
                    msg = next(m for (l, m) in failures if l == label)
                    ck.check("%s sql assertion" % label, False, msg)
            unexpected = [f for f in failures if f[0] not in labels]
            for label, msg in unexpected:
                ck.check("%s sql assertion" % label, False, msg)
            if not failures:
                ck.check("Z0 assertion batch executed", False, first_error_block(a_run.stderr))
            for label in labels:
                if label not in failed_labels:
                    ck.note("%s NOT REACHED" % label, "batch aborted at an earlier assertion")

        # ---- 幂等：整套夹具再跑一遍 ----
        print("\n-- 4. idempotency: full fixture run #2 --")
        for name in FIXTURE_ORDER:
            proc = db.run(rewritten[name], "run2:" + name)
            ck.check("I1 exec #2 %s exits 0 (no error on rerun)" % name, proc.returncode == 0,
                     "" if proc.returncode == 0 else first_error_block(proc.stderr))
        counts_after_2 = parse_counts(db.scalar(count_sql(scratch), "count2"))
        for table in ALL_TABLES:
            before = counts_after_1.get(table, 0)
            after = counts_after_2.get(table, 0)
            ck.check("I2 rerun left %s row count unchanged (%d -> %d)" % (table, before, after), before == after)
        if counts_after_2 == counts_after_1:
            ck.check("I3 all row counts identical after run #2", True,
                     json.dumps(counts_after_2, sort_keys=True))
        else:
            diff = dict((k, (counts_after_1.get(k), counts_after_2.get(k)))
                        for k in set(counts_after_1) | set(counts_after_2)
                        if counts_after_1.get(k) != counts_after_2.get(k))
            ck.check("I3 all row counts identical after run #2", False, json.dumps(diff, sort_keys=True))

        return 0 if ck.summary() else 1
    except HarnessError as exc:
        print("\nERROR: %s" % exc)
        ck.fail("Z9 harness completed", str(exc))
        ck.summary()
        return 2
    finally:
        if created and not args.keep:
            drop = db.run("drop schema if exists %s cascade;" % scratch, "drop scratch")
            if drop.returncode == 0:
                print("\n  INFO  scratch schema %s dropped" % scratch)
            else:
                print("\n  WARN  could not drop scratch schema %s: %s"
                      % (scratch, first_error_block(drop.stderr)))
        elif created and args.keep:
            print("\n  INFO  scratch schema %s kept (--keep); inspect it then run: "
                  "drop schema %s cascade;" % (scratch, scratch))
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
