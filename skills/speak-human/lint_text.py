#!/usr/bin/env python3
"""Zero-token deterministic pre-check for Chinese academic/project drafts (speak-human).

Usage:
    python lint_text.py <file1> [file2 ...] [--json]

Exit codes:
    0: No BLOCK-level violations (may still have WARN advisories).
    1: One or more BLOCK-level violations found (dash, defensive wording, unnumbered refs).
    2: Usage or file read error.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# Hard red-line patterns (BLOCK)
DASH_RE = re.compile(r"——|--(?![a-zA-Z0-9-])")

DEFENSIVE_TERMS = [
    "不能证明",
    "不足以说明",
    "不代表",
    "不等于",
    "不意味着",
    "不能确认",
    "不保证",
    "不能承诺",
    "尚不能",
    "无法证明",
    "更准确地说",
    "需要注意的是",
    "尚待",
    "仍需",
    "暂定",
    "仅作为",
    "仅用于",
    "只能说明",
    "在一定程度上",
]
DEFENSIVE_RE = re.compile("|".join(re.escape(t) for t in DEFENSIVE_TERMS))

UNNUMBERED_REF_RE = re.compile(r"见下图|见上图|如下图所示|如图所示|见下表|如表所示|见下式|见上式|如下式所示")
PIPELINE_TRACE_RE = re.compile(
    r"verified\s+via\s+(?:Crossref|OpenAlex|arXiv)\b|经(?:在线|联网)核验|通过\s*(?:Crossref|OpenAlex|arXiv)\b[^，。；\n]{0,16}核验"
    r"|表宽含列间距[^）)\n]{0,40}不超过[^）)\n]{0,20}上限|scout_brief_[A-Za-z0-9_-]+|lit_corpus\.bib",
    re.IGNORECASE,
)

# Advisory patterns (WARN)
NEG_FRAMING_RE = re.compile(r"并非|并不是|不是[^，。；\n]{1,20}而是")
TRANSLATIONESE_RE = re.compile(r"就[^，。；\n]{1,12}而言|在[^，。；\n]{1,12}层面|进行了|得以")
AI_COINED_RE = re.compile(r"强韧性|模态特异分布|无参聚合|显著落差|极不均衡|远远不足")
CJK_ASCII_NO_SPACE_RE = re.compile(r"[\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff]")


def strip_code_and_inline(lines: list[str]) -> list[tuple[int, str, str]]:
    """Skip fenced code blocks; return (lineno, cleaned_no_inline_code, raw_line)."""
    out: list[tuple[int, str, str]] = []
    in_fence = False
    for idx, raw in enumerate(lines, start=1):
        stripped = raw.strip()
        if stripped.startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        cleaned = re.sub(r"`[^`]*`", "", raw)
        out.append((idx, cleaned, raw))
    return out


def snippet(line: str, start: int, end: int, radius: int = 16) -> str:
    lo = max(0, start - radius)
    hi = min(len(line), end + radius)
    return line[lo:hi].strip().replace("\n", " ")


def lint_file(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    raw_lines = text.splitlines()
    checked = strip_code_and_inline(raw_lines)

    blocks: list[dict] = []
    warns: list[dict] = []
    cjk_space_hits = 0

    is_bib = path.suffix.lower() == ".bib"
    for lineno, line, raw_line in checked:
        if not raw_line.strip():
            continue
        if is_bib and raw_line.lstrip().startswith("%"):
            continue

        for m in DASH_RE.finditer(line):
            blocks.append(
                {
                    "line": lineno,
                    "rule": "dash",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        for m in DEFENSIVE_RE.finditer(line):
            blocks.append(
                {
                    "line": lineno,
                    "rule": "defensive",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        for m in UNNUMBERED_REF_RE.finditer(line):
            blocks.append(
                {
                    "line": lineno,
                    "rule": "unnumbered_ref",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        for m in PIPELINE_TRACE_RE.finditer(raw_line):
            blocks.append(
                {
                    "line": lineno,
                    "rule": "pipeline_trace",
                    "match": m.group(0),
                    "snippet": snippet(raw_line, m.start(), m.end()),
                }
            )

        for m in NEG_FRAMING_RE.finditer(line):
            warns.append(
                {
                    "line": lineno,
                    "rule": "neg_framing",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        for m in TRANSLATIONESE_RE.finditer(line):
            warns.append(
                {
                    "line": lineno,
                    "rule": "translationese",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        for m in AI_COINED_RE.finditer(line):
            warns.append(
                {
                    "line": lineno,
                    "rule": "coined_or_overclaim",
                    "match": m.group(0),
                    "snippet": snippet(line, m.start(), m.end()),
                }
            )

        colon_semi = line.count("：") + line.count("；")
        if colon_semi >= 3:
            warns.append(
                {
                    "line": lineno,
                    "rule": "dense_colon_semicolon",
                    "match": f"count={colon_semi}",
                    "snippet": line.strip()[:48],
                }
            )

        cjk_space_hits += len(CJK_ASCII_NO_SPACE_RE.findall(line))

    if cjk_space_hits > 0:
        warns.append(
            {
                "line": 0,
                "rule": "cjk_ascii_spacing",
                "match": f"hits={cjk_space_hits}",
                "snippet": "汉字与英文/数字之间缺少空格（按材料风格统一）",
            }
        )

    return {
        "file": str(path),
        "block_count": len(blocks),
        "warn_count": len(warns),
        "blocks": blocks,
        "warns": warns,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Zero-token Chinese draft pre-checker (speak-human).")
    parser.add_argument("files", nargs="+", help="Markdown or text files to check")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = parser.parse_args(argv)

    results = []
    total_blocks = 0
    for f in args.files:
        p = Path(f)
        if not p.is_file():
            print(f"[ERROR] File not found: {f}", file=sys.stderr)
            return 2
        res = lint_file(p)
        total_blocks += res["block_count"]
        results.append(res)

    if args.json:
        print(json.dumps({"ok": total_blocks == 0, "results": results}, ensure_ascii=False, indent=2))
    else:
        for res in results:
            status = "PASS" if res["block_count"] == 0 else "BLOCK"
            print(f"[{status}] {res['file']} (BLOCK={res['block_count']}, WARN={res['warn_count']})")
            for b in res["blocks"][:30]:
                print(f"  BLOCK L{b['line']} [{b['rule']}] {b['match']!r} -> {b['snippet']}")
            for w in res["warns"][:15]:
                loc = f"L{w['line']}" if w["line"] else "ALL"
                print(f"  WARN  {loc} [{w['rule']}] {w['match']!r} -> {w['snippet']}")

    return 0 if total_blocks == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
