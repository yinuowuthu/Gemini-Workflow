# -*- coding: utf-8 -*-
"""分节落盘：长输出写一节存一节，中途挂了最多丢一节。

子代理写长文时，如果一次性把全文放在回复里，生成到一半出错就全没了，
重跑等于重新付一次钱。这个工具把输出拆成节文件，每写完一节就落盘并记账，
续跑时先看状态，从第一个没写的节接着来。

用法：
  python section_writer.py init   <任务名> --sections 1,2,3,4
  python section_writer.py put    <任务名> <节名> --file 临时文件
  python section_writer.py put    <任务名> <节名> --text "正文"
  python section_writer.py status <任务名>
  python section_writer.py next   <任务名>
  python section_writer.py assemble <任务名> --out 全文.md

节文件放在 _work/sections/<任务名>/ 下，状态记在同目录 state.json。
put 只覆盖本节的文件，不动其他节，所以失败重跑不会重写已完成的节。
"""
import argparse
import json
import os
import sys
import tempfile
from datetime import datetime

BASE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "_work", "sections")


def task_dir(name):
    return os.path.join(BASE, name)


def state_path(name):
    return os.path.join(task_dir(name), "state.json")


def load(name):
    p = state_path(name)
    if not os.path.exists(p):
        raise SystemExit("找不到任务 %s，先跑 init" % name)
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def save(name, state):
    os.makedirs(task_dir(name), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=task_dir(name), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, state_path(name))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def section_file(name, section):
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in section)
    return os.path.join(task_dir(name), "%s.md" % safe)


def cmd_init(args):
    sections = [s.strip() for s in args.sections.split(",") if s.strip()]
    if not sections:
        raise SystemExit("--sections 不能为空")
    state = {
        "task": args.task,
        "created": datetime.now().isoformat(timespec="seconds"),
        "sections": sections,
        "done": {},
    }
    save(args.task, state)
    os.makedirs(task_dir(args.task), exist_ok=True)
    print("已建任务 %s，共 %d 节：%s" % (args.task, len(sections), ", ".join(sections)))
    return 0


def cmd_put(args):
    state = load(args.task)
    if args.section not in state["sections"]:
        raise SystemExit("节 %s 不在任务里，可选：%s" % (args.section, ", ".join(state["sections"])))
    if args.file:
        with open(args.file, encoding="utf-8") as f:
            text = f.read()
    elif args.text is not None:
        text = args.text
    else:
        text = sys.stdin.read()
    if not text.strip():
        raise SystemExit("这一节是空的，不记账")
    path = section_file(args.task, args.section)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    state["done"][args.section] = {
        "chars": len(text),
        "at": datetime.now().isoformat(timespec="seconds"),
        "file": os.path.relpath(path, os.path.dirname(BASE)),
    }
    save(args.task, state)
    left = [s for s in state["sections"] if s not in state["done"]]
    print("已写 %s（%d 字）。还剩 %d 节%s" % (
        args.section, len(text), len(left), ("：" + ", ".join(left)) if left else "，全部完成"))
    return 0


def cmd_status(args):
    state = load(args.task)
    done, total = len(state["done"]), len(state["sections"])
    print("任务 %s：%d/%d 节已落盘" % (args.task, done, total))
    for s in state["sections"]:
        info = state["done"].get(s)
        if info:
            print("  [x] %-10s %6d 字  %s" % (s, info["chars"], info["at"]))
        else:
            print("  [ ] %-10s 未写" % s)
    return 0


def cmd_next(args):
    state = load(args.task)
    for s in state["sections"]:
        if s not in state["done"]:
            print(s)
            return 0
    print("全部完成")
    return 0


def cmd_assemble(args):
    state = load(args.task)
    missing = [s for s in state["sections"] if s not in state["done"]]
    if missing:
        print("警告：还没写 %s，先拼已有的" % ", ".join(missing), file=sys.stderr)
    parts = []
    for s in state["sections"]:
        if s in state["done"]:
            with open(section_file(args.task, s), encoding="utf-8") as f:
                parts.append(f.read().rstrip("\n"))
    out = "\n\n".join(parts) + "\n"
    with open(args.out, "w", encoding="utf-8") as f:
        f.write(out)
    print("已拼接到 %s，%d 节，%d 字" % (args.out, len(parts), len(out)))
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("init"); p.add_argument("task"); p.add_argument("--sections", required=True); p.set_defaults(fn=cmd_init)
    p = sub.add_parser("put"); p.add_argument("task"); p.add_argument("section")
    p.add_argument("--file"); p.add_argument("--text"); p.set_defaults(fn=cmd_put)
    p = sub.add_parser("status"); p.add_argument("task"); p.set_defaults(fn=cmd_status)
    p = sub.add_parser("next"); p.add_argument("task"); p.set_defaults(fn=cmd_next)
    p = sub.add_parser("assemble"); p.add_argument("task"); p.add_argument("--out", required=True); p.set_defaults(fn=cmd_assemble)

    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
