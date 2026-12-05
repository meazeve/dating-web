#!/usr/bin/env python3
"""按本轮状态挑选最小上下文包，实现披露式渐进。

只输出本轮需要的判据(<=5)、话题(1)、预设问题(<=1)。
判据/话题全文从 app 工程的 criteria.json / topics.json 读取；
缺失时回退到本 Skill 的 references 索引，不阻断对话。

用法:
  python pick_context.py --stage V --judged C01,C03 --turn 3
  python pick_context.py --kb-root /path/to/gitee/kb/data   # 显式指定

判据/话题库按多候选路径自动定位；找不到时回退到本 Skill 的
references 索引生成最小包，并在 notice 里标明，绝不静默吐空包。
"""
import argparse
import json
import os
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
SKILL_ROOT = HERE.parent
NON_PROBE = {"C04", "C05", "C08", "C20"}
STAGE_ORDER = {"S": 0, "V": 1, "R": 2, "X": 3}

KB_CANDIDATES = [
    Path(os.environ.get("DATING_KB_ROOT", "")) if os.environ.get("DATING_KB_ROOT") else None,
    Path.cwd() / "gitee" / "kb" / "data",
    SKILL_ROOT.parent / "gitee" / "kb" / "data",
    Path("D:/Users/pyz86/Desktop/AI产品/dating APP/gitee/kb/data"),
]


def load_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def find_kb(explicit=None):
    cands = ([Path(explicit)] if explicit else []) + [c for c in KB_CANDIDATES if c]
    for c in cands:
        if (c / "criteria.json").exists() and (c / "topics.json").exists():
            return c
    return None


def fallback_from_index(kind, ids):
    """从 references 索引表解析紧凑行，生成最小对象。"""
    path = SKILL_ROOT / "references" / ("criteria-index.md" if kind == "criteria" else "topics-index.md")
    text = load_text(path)
    wanted = set(ids)
    out = []
    for line in text.splitlines():
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if kind == "criteria":
            if len(cells) < 5 or not re.fullmatch(r"C\d{2}", cells[0]):
                continue
            if cells[0] not in wanted:
                continue
            out.append({"id": cells[0], "type": cells[2],
                        "weight_default": float(cells[3]) if cells[3].replace('.', '', 1).isdigit() else 0.5,
                        "question": cells[4]})
        else:
            if len(cells) < 3 or not re.fullmatch(r"T\d{2}", cells[0]):
                continue
            if cells[0] not in wanted:
                continue
            out.append({"id": cells[0], "stage": cells[1], "theme": cells[2]})
    return out


def load_text(path):
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return ""


def pick_criteria(all_c, judged, stage, k=4):
    judged = set(judged)
    pool = [c for c in all_c
            if c.get("id") not in judged
            and c.get("id") not in NON_PROBE]
    gates = [c for c in pool if c.get("type") == "gate"][:2]
    stage_rank = lambda c: 0 if c.get("svr_stage") == stage else 1
    rest = sorted([c for c in pool if c not in gates],
                  key=lambda c: (stage_rank(c), -c.get("weight_default", 0)))
    return (gates + rest)[:k]


def pick_topic(all_t, used, stage):
    used = set(used)
    exact = [t for t in all_t if t.get("stage") == stage and t["id"] not in used]
    if stage == "V" and len(used) < 3:
        return exact[0] if exact else None
    return exact[0] if exact else None


def pick_preset(presets, stage, asked, category=None):
    asked = set(asked)
    pool = [q for q in presets if q["id"] not in asked]
    if category:
        pool = [q for q in pool if q.get("category") == category]
    if not pool:
        return None
    pool.sort(key=lambda q: (0 if q.get("stage") == stage else 1,
                             -q.get("priority", 0)))
    return pool[0]


def slim_criterion(c):
    return {k: c.get(k) for k in
            ("id", "type", "weight_default", "probe", "pass_signal",
             "fail_signal", "unknown_handling", "ask_direction")
            if k in c}


def slim_topic(t):
    return {k: t.get(k) for k in
            ("id", "stage", "theme", "opener", "followups", "avoid",
             "signal", "sensitive")
            if k in t}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", choices=["S", "V", "R", "X"], default="S")
    ap.add_argument("--judged", default="", help="逗号分隔的已判判据 id")
    ap.add_argument("--topics-used", default="", help="逗号分隔的已用话题 id")
    ap.add_argument("--asked", default="", help="逗号分隔的已问预设问题 id")
    ap.add_argument("--turn", type=int, default=1)
    ap.add_argument("--kb-root", default=None,
                    help="显式指定 gitee/kb/data；不指定则自动定位")
    ap.add_argument("--preset", default=str(SKILL_ROOT / "assets" / "preset-questions.json"))
    ap.add_argument("--performance-risk", action="store_true",
                    help="存在表演性回答，优先注入 probe 类场景复核题")
    args = ap.parse_args()

    judged = [x for x in args.judged.split(",") if x]
    used = [x for x in args.topics_used.split(",") if x]
    asked = [x for x in args.asked.split(",") if x]

    kb = find_kb(args.kb_root)
    notices = []
    if kb:
        criteria = load_json(kb / "criteria.json", {}).get("criteria", [])
        topics = load_json(kb / "topics.json", {}).get("topics", [])
        source = str(kb)
    else:
        criteria, topics = [], []
        notices.append("kb_not_found: 使用 references 索引兜底，probe/signal 不完整")

    cands = pick_criteria(criteria, judged, args.stage)
    topic = pick_topic(topics, used, args.stage)
    if not cands and not criteria:
        # 兜底：从索引按阶段取 gate 优先的紧凑条目
        idx = load_text(SKILL_ROOT / "references" / "criteria-index.md")
        stage_ids = re.findall(r"\|\s*(C\d{2})\s*\|\s*[^|]+\|\s*(gate|resolvable|permanent)\s*\|", idx)
        pool = [cid for cid, typ in stage_ids if cid not in judged and cid not in NON_PROBE]
        cands = fallback_from_index("criteria", pool[:4])
    if not topic and not topics:
        idx = load_text(SKILL_ROOT / "references" / "topics-index.md")
        tid = re.search(r"\|\s*(T\d{2})\s*\|\s*" + args.stage + r"\s*\|", idx)
        if tid:
            topic = fallback_from_index("topics", [tid.group(1)])[0] if False else {
                "id": tid.group(1), "stage": args.stage}

    presets = load_json(args.preset, {}).get("questions", [])
    preset = pick_preset(
        presets, args.stage, asked,
        category="probe" if args.performance_risk else None)

    package = {
        "turn": args.turn,
        "stage": args.stage,
        "source": source if kb else "references-index-fallback",
        "criteria": [slim_criterion(c) for c in cands],
        "criteria_count": len(cands),
        "topic": slim_topic(topic) if topic else None,
        "preset_question": preset,
        "notice": "; ".join(notices) if notices else None,
    }
    if len(cands) < 2:
        notices.append("criteria_low: 本轮判据不足，考虑 need_human")
        package["notice"] = "; ".join(notices)
    if args.stage == "R" and len(used) < 3:
        notices.append("stage_gate: V 未覆盖 3 话题，不得进 R")
        package["notice"] = "; ".join(notices)

    print(json.dumps(package, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
