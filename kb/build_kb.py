#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
kb 构建与校验脚本
用法：
    python build_kb.py            # 校验 + 生成 csv / sql
    python build_kb.py --check    # 只校验
产出：
    data/kb_qa_seed.csv
    supabase_seed.sql
"""
import csv
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
MD_FILES = sorted(ROOT.glob("[0-9][0-9]_*.md"))

QA_FIELDS = ["id", "question", "answer", "tags", "stage", "source", "confidence", "scope", "lang", "risk"]
STAGES = {"S", "V", "R", "X", "general"}
CONF = {"high", "mid", "low"}
RISK = {"none", "low", "high"}


def die(msg):
    print("[FAIL] " + msg)
    sys.exit(1)


def check_criteria():
    p = DATA / "criteria.json"
    obj = json.loads(p.read_text(encoding="utf-8"))
    items = obj["criteria"]
    ids = [c["id"] for c in items]
    if len(ids) != len(set(ids)):
        die("criteria.json 存在重复 id")
    for c in items:
        for k in ("id", "group", "svr_stage", "type", "weight_default", "question", "probe", "pass_signal", "fail_signal", "unknown_handling", "ask_direction"):
            if k not in c:
                die(f"criteria {c.get('id')} 缺字段 {k}")
        if c["svr_stage"] not in {"S", "V", "R"}:
            die(f"criteria {c['id']} svr_stage 非法")
        if c["type"] not in {"gate", "resolvable", "permanent"}:
            die(f"criteria {c['id']} type 非法")
        if not (0 <= c["weight_default"] <= 1):
            die(f"criteria {c['id']} 权重越界")
    print(f"[OK] criteria.json  {len(items)} 条，{len({c['group'] for c in items})} 组")
    return items


def check_topics():
    p = DATA / "topics.json"
    obj = json.loads(p.read_text(encoding="utf-8"))
    items = obj["topics"]
    ids = [t["id"] for t in items]
    if len(ids) != len(set(ids)):
        die("topics.json 存在重复 id")
    for t in items:
        for k in ("id", "stage", "theme", "opener", "followups", "avoid", "signal", "sensitive"):
            if k not in t:
                die(f"topics {t.get('id')} 缺字段 {k}")
        if t["stage"] not in {"S", "V", "R", "X"}:
            die(f"topics {t['id']} stage 非法")
        if not isinstance(t["followups"], list) or not t["followups"]:
            die(f"topics {t['id']} followups 必须是非空数组")
    print(f"[OK] topics.json    {len(items)} 条")
    return items


def check_qa():
    p = DATA / "kb_qa_seed.jsonl"
    rows = []
    for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            o = json.loads(line)
        except json.JSONDecodeError as e:
            die(f"kb_qa_seed.jsonl 第 {i} 行不是合法 JSON：{e}")
        for k in QA_FIELDS:
            if k not in o:
                die(f"kb_qa_seed.jsonl 第 {i} 行缺字段 {k}")
        if o["stage"] not in STAGES:
            die(f"{o['id']} stage 非法：{o['stage']}")
        if o["confidence"] not in CONF:
            die(f"{o['id']} confidence 非法")
        if o["risk"] not in RISK:
            die(f"{o['id']} risk 非法")
        if not isinstance(o["tags"], list):
            die(f"{o['id']} tags 必须是数组")
        if len(o["answer"]) < 20:
            die(f"{o['id']} answer 太短（<20 字），大概率没写完")
        rows.append(o)
    ids = [r["id"] for r in rows]
    if len(ids) != len(set(ids)):
        die("kb_qa_seed.jsonl 存在重复 id")
    print(f"[OK] kb_qa_seed      {len(rows)} 条问答，平均答案 {sum(len(r['answer']) for r in rows)//len(rows)} 字")
    return rows


def check_md():
    if not MD_FILES:
        die("没找到 markdown 文档")
    total = 0
    for f in MD_FILES:
        txt = f.read_text(encoding="utf-8")
        n = len(txt.splitlines())
        total += n
        # 每篇必须有参考段
        if "## 参考" not in txt:
            die(f"{f.name} 缺「## 参考」段")
    print(f"[OK] markdown       {len(MD_FILES)} 篇，共 {total} 行")
    return total


def write_csv(rows):
    out = DATA / "kb_qa_seed.csv"
    with out.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=QA_FIELDS)
        w.writeheader()
        for r in rows:
            rr = dict(r)
            rr["tags"] = "|".join(rr["tags"])
            w.writerow(rr)
    print(f"[OK] 写出 {out.relative_to(ROOT)}（UTF-8 BOM，Excel 可直接打开）")


def sql_quote(s):
    return "'" + str(s).replace("'", "''") + "'"


def write_sql(rows, criteria, topics):
    head = """-- ============================================================
-- dating APP · 领域知识库 seed（kb_docs）
-- 生成时间：由 build_kb.py 自动生成，请勿手改
--
-- 为什么单独建 kb_docs，而不塞进 kb_qa：
--   kb_qa 是 per-user 的（user_id = auth.uid()，见 p3_profile/001_profile_full.sql），
--   存的是"这个人自己补充的问答"；
--   本文件是"所有用户共享的关系科学知识"，必须全局只读。
--   混表会导致 RLS 无法同时表达"全局可读"和"仅本人可写"。
-- ============================================================

create table if not exists public.kb_docs (
  id            text primary key,
  title         text not null,
  body          text not null,
  tags          text[] default '{}',
  stage         text check (stage in ('S','V','R','X','general')),
  source        text,
  confidence    text check (confidence in ('high','mid','low')),
  risk          text check (risk in ('none','low','high')),
  lang          text default 'zh',
  version       text default '1.0.0',
  is_active     boolean default true,
  embedding     vector(1024),
  created_at    timestamptz default now(),
  updated_at    timestamptz default now()
);

create index if not exists kb_docs_stage_idx on public.kb_docs (stage) where is_active;
create index if not exists kb_docs_tags_idx  on public.kb_docs using gin (tags);
create index if not exists kb_docs_fts_idx   on public.kb_docs
  using gin (to_tsvector('simple', title || ' ' || body));

-- 全局只读：所有人可 select，只有 service_role 能写
alter table public.kb_docs enable row level security;

drop policy if exists kb_docs_read on public.kb_docs;
create policy kb_docs_read on public.kb_docs
  for select using (is_active);

-- 写入策略留空：seed 用 service_role 跑，客户端无写权限

-- ---------- 问答 ----------
"""
    parts = [head]
    for r in rows:
        tags = "array[" + ",".join(sql_quote(t) for t in r["tags"]) + "]::text[]"
        parts.append(
            "insert into public.kb_docs (id, title, body, tags, stage, source, confidence, risk, lang) values ("
            + ", ".join([
                sql_quote(r["id"]),
                sql_quote(r["question"]),
                sql_quote(r["answer"]),
                tags,
                sql_quote(r["stage"]),
                sql_quote(r["source"]),
                sql_quote(r["confidence"]),
                sql_quote(r["risk"]),
                sql_quote(r["lang"]),
            ])
            + ") on conflict (id) do update set title=excluded.title, body=excluded.body, "
              "tags=excluded.tags, stage=excluded.stage, source=excluded.source, "
              "confidence=excluded.confidence, risk=excluded.risk, updated_at=now();"
        )

    parts.append("""
-- ---------- 结构化资产（判据库 / 话题库）----------
-- 这两份是 JSON 资产，不进 kb_docs（不参与语义检索，由编排器直接读取）。
-- 如需入库，建两张配置表：
create table if not exists public.kb_criteria (
  id            text primary key,
  grp           text not null,
  svr_stage     text,
  type          text,
  weight_default numeric(3,2),
  question      text,
  probe         text,
  pass_signal   text,
  fail_signal   text,
  unknown_handling text,
  ask_direction text,
  is_active     boolean default true
);

create table if not exists public.kb_topics (
  id        text primary key,
  stage     text,
  theme     text,
  opener    text,
  followups text[],
  avoid     text,
  signal    text,
  sensitive smallint default 0,
  is_active boolean default true
);
""")

    parts.append("-- ---------- kb_criteria ----------")
    for c in criteria:
        parts.append(
            "insert into public.kb_criteria (id, grp, svr_stage, type, weight_default, question, probe, pass_signal, fail_signal, unknown_handling, ask_direction) values ("
            + ", ".join([
                sql_quote(c["id"]), sql_quote(c["group"]), sql_quote(c["svr_stage"]),
                sql_quote(c["type"]), str(c["weight_default"]), sql_quote(c["question"]),
                sql_quote(c["probe"]), sql_quote(c["pass_signal"]), sql_quote(c["fail_signal"]),
                sql_quote(c["unknown_handling"]), sql_quote(c["ask_direction"]),
            ])
            + ") on conflict (id) do update set grp=excluded.grp, svr_stage=excluded.svr_stage, "
              "type=excluded.type, weight_default=excluded.weight_default, question=excluded.question, "
              "probe=excluded.probe, pass_signal=excluded.pass_signal, fail_signal=excluded.fail_signal, "
              "unknown_handling=excluded.unknown_handling, ask_direction=excluded.ask_direction;"
        )

    parts.append("-- ---------- kb_topics ----------")
    for t in topics:
        fu = "array[" + ",".join(sql_quote(x) for x in t["followups"]) + "]::text[]"
        parts.append(
            "insert into public.kb_topics (id, stage, theme, opener, followups, avoid, signal, sensitive) values ("
            + ", ".join([
                sql_quote(t["id"]), sql_quote(t["stage"]), sql_quote(t["theme"]),
                sql_quote(t["opener"]), fu, sql_quote(t["avoid"]), sql_quote(t["signal"]),
                str(t["sensitive"]),
            ])
            + ") on conflict (id) do update set stage=excluded.stage, theme=excluded.theme, "
              "opener=excluded.opener, followups=excluded.followups, avoid=excluded.avoid, "
              "signal=excluded.signal, sensitive=excluded.sensitive;"
        )

    parts.append("""
-- ---------- 校验 ----------
-- select stage, count(*) from public.kb_docs group by stage order by stage;
-- select count(*) from public.kb_criteria;   -- 期望 32
-- select count(*) from public.kb_topics;     -- 期望 26
""")

    out = ROOT / "supabase_seed.sql"
    out.write_text("\n".join(parts), encoding="utf-8")
    print(f"[OK] 写出 supabase_seed.sql（{len(rows)} 问答 + {len(criteria)} 判据 + {len(topics)} 话题）")


def main():
    check_only = "--check" in sys.argv
    print("=== kb 校验 ===")
    criteria = check_criteria()
    topics = check_topics()
    rows = check_qa()
    check_md()
    if not check_only:
        print("=== 生成 ===")
        write_csv(rows)
        write_sql(rows, criteria, topics)
    print("=== 完成 ===")


if __name__ == "__main__":
    main()
