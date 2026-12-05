#!/usr/bin/env python3
"""自进化写回：把对话中的新知写回 Skill 资产，带四道防污染闸与留痕。

用法:
  python evolve.py --mode fields --input round.json --root ..
  python evolve.py --mode questions --input round.json --root ..
  python evolve.py --mode probes --input round.json --root ..
  python evolve.py --rollback 1 --root ..

input JSON 结构:
{
  "turn": 6,
  "extracted": [{"field":"", "value":"", "confidence":0.9,
                 "raw_quote":"", "type":"soft_pref"}],
  "candidate_questions": ["问题文本"]
}
"""
import argparse
import json
from datetime import datetime
from pathlib import Path

CORE_FILES = {"judge-core.md", "express-core.md", "collect-core.md",
              "criteria-index.md", "topics-index.md", "SKILL.md"}
DENIED_TYPES = {"hard_gate"}


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def load(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def save(path, data):
    Path(path).write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8")


def append_log(root, entry):
    log_path = Path(root) / "assets" / "change-log.json"
    log = load(log_path, {"version": 1, "entries": []})
    log.setdefault("entries", []).append(entry)
    save(log_path, log)


def collision(a, b):
    """粗糙字面重合率：短句包含或长公共子串近似。"""
    sa, sb = set(a), set(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / min(len(sa), len(sb))


def write_fields(root, payload, log):
    path = Path(root) / "assets" / "profile-draft.json"
    profile = load(path, {"version": 1, "fields": {}})
    profile.setdefault("fields", {})
    for item in payload.get("extracted", []):
        field = item.get("field")
        if item.get("type") in DENIED_TYPES:
            log.append({"ts": now(), "target": "profile-draft.json",
                        "action": "blocked", "key": field,
                        "version_note": "hard_gate 只能由人修改"})
            continue
        if not item.get("raw_quote") or item.get("confidence", 0) < 0.6:
            log.append({"ts": now(), "target": "profile-draft.json",
                        "action": "blocked", "key": field,
                        "version_note": "缺原话或 confidence<0.6"})
            continue
        prev = profile["fields"].get(field)
        profile["fields"][field] = {
            "value": item.get("value"),
            "confidence": item.get("confidence"),
            "raw_quote": item.get("raw_quote"),
            "type": item.get("type"),
            "seen_turns": (prev or {}).get("seen_turns", []) + [payload.get("turn")],
        }
        log.append({"ts": now(), "target": "profile-draft.json",
                    "action": "update" if prev else "add", "key": field,
                    "evidence": f"第 {payload.get('turn')} 轮｜{item.get('raw_quote')}",
                    "prev": prev, "version_note": f"写入字段 {field}"})
    save(path, profile)


def write_questions(root, payload, log, category):
    path = Path(root) / "assets" / "preset-questions.json"
    presets = load(path, {"version": 1, "questions": []})
    presets.setdefault("questions", [])
    for text in payload.get("candidate_questions", []):
        dup = next((q for q in presets["questions"]
                    if collision(q.get("text", ""), text) > 0.8), None)
        if dup:
            dup.setdefault("seen_turns", []).append(payload.get("turn"))
            log.append({"ts": now(), "target": "preset-questions.json",
                        "action": "merge", "key": dup.get("id"),
                        "version_note": "字面重合>0.8，合并而非新增"})
            continue
        qid = f"{category[:3]}.{len(presets['questions']) + 1:03d}"
        entry = {"id": qid, "text": text, "category": category,
                 "stage": payload.get("stage", "V"), "priority": 3,
                 "source_turn": payload.get("turn"),
                 "evidence": payload.get("evidence", ""),
                 "seen_turns": [payload.get("turn")]}
        presets["questions"].append(entry)
        log.append({"ts": now(), "target": "preset-questions.json",
                    "action": "add", "key": qid,
                    "evidence": payload.get("evidence", ""),
                    "prev": None, "version_note": f"新增{category}问题：{text}"})
    save(path, presets)


def rollback(root, steps):
    log_path = Path(root) / "assets" / "change-log.json"
    log = load(log_path, {"entries": []})
    entries = log.get("entries", [])
    if steps > len(entries):
        raise SystemExit(f"只有 {len(entries)} 条记录，无法回滚 {steps} 步")
    targets = {}
    for e in entries[-steps:][::-1]:
        target = e.get("target")
        if not target or e.get("action") == "blocked":
            continue
        targets.setdefault(target, []).append(e)
    for target, edits in targets.items():
        path = Path(root) / "assets" / Path(target).name
        data = load(path, None)
        if data is None:
            continue
        for e in edits:
            if e["action"] == "add":
                arr_key = "questions" if "preset" in target else None
                if arr_key:
                    data[arr_key] = [q for q in data[arr_key]
                                     if q.get("id") != e.get("key")]
            elif e.get("prev") is not None:
                if "fields" in data:
                    data["fields"][e["key"]] = e["prev"]
        save(path, data)
    log["entries"] = entries[:-steps]
    save(log_path, log)
    print(f"已回滚 {steps} 步")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["fields", "questions", "probes"])
    ap.add_argument("--input", help="round JSON 路径")
    ap.add_argument("--root", default="..", help="Skill 根目录")
    ap.add_argument("--rollback", type=int, default=0)
    args = ap.parse_args()

    if args.rollback:
        rollback(args.root, args.rollback)
        return

    payload = load(args.input, None)
    if payload is None:
        raise SystemExit(f"无法读取输入: {args.input}")

    for target in CORE_FILES:
        if any(target in str(x) for x in payload.get("targets", [])):
            raise SystemExit(f"拒绝写入内核文件: {target}")

    log = []
    if args.mode == "fields":
        write_fields(args.root, payload, log)
    elif args.mode == "questions":
        write_questions(args.root, payload, log, "frequent")
    elif args.mode == "probes":
        write_questions(args.root, payload, log, "probe")

    summary = {
        "ts": now(), "mode": args.mode, "turn": payload.get("turn"),
        "actions": len(log), "note": "逐条记录见 entries",
    }
    append_log(args.root, summary)
    # 逐条留痕：blocked / add / merge / update 全部入账，否则无法审计与回滚
    for entry in log:
        entry.setdefault("mode", args.mode)
        append_log(args.root, entry)
    print(json.dumps({"ok": True, "mode": args.mode,
                      "writes": len(log), "blocked": sum(
                          1 for e in log if e.get("action") == "blocked")},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()
