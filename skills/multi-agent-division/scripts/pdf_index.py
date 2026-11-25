#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""大 PDF 文档薄索引、按页精准取文与关键词定位脚本（基于 PyMuPDF / fitz）。

用法：
  python pdf_index.py 文档.pdf                  # 输出总页数、书签目录与每页首行薄索引
  python pdf_index.py 文档.pdf --pages 3-5      # 仅提取第 3~5 页正文（1-based，闭区间）
  python pdf_index.py 文档.pdf --search 吞吐量   # 检索关键词所在页码与上下文片段
"""

import argparse
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass


def parse_page_range(spec: str, total: int):
    pages = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            start = max(1, int(a.strip()))
            end = min(total, int(b.strip()))
            pages.update(range(start, end + 1))
        else:
            p = int(part)
            if 1 <= p <= total:
                pages.add(p)
    return sorted(pages)


def main(argv=None):
    parser = argparse.ArgumentParser(description="大 PDF 薄索引与按页取文工具")
    parser.add_argument("pdf", help="PDF 文件路径")
    parser.add_argument("--pages", default="", help="提取页码，如 1,3-5")
    parser.add_argument("--search", default="", help="关键词搜索（不区分大小写）")
    parser.add_argument("--max-chars", type=int, default=16000, help="输出最大字符数（默认 16000）")
    args = parser.parse_args(argv)

    pdf_path = Path(args.pdf)
    if not pdf_path.is_file():
        print(f"ERROR: file not found: {pdf_path}", file=sys.stderr)
        return 2

    import fitz

    doc = fitz.open(str(pdf_path))
    try:
        total = len(doc)
        if args.pages:
            selected = parse_page_range(args.pages, total)
            out = []
            used = 0
            for pno in selected:
                text = doc[pno - 1].get_text("text").strip()
                block = f"=== Page {pno}/{total} ===\n{text}\n"
                if used + len(block) > args.max_chars:
                    remain = max(0, args.max_chars - used)
                    out.append(block[:remain] + "\n...[truncated]")
                    break
                out.append(block)
                used += len(block)
            print("\n".join(out))
            return 0

        if args.search:
            needle = args.search.lower()
            hits = []
            for idx in range(total):
                text = doc[idx].get_text("text")
                for line in text.splitlines():
                    if needle in line.lower():
                        hits.append(f"P{idx + 1}: {line.strip()[:120]}")
                        if len(hits) >= 40:
                            break
                if len(hits) >= 40:
                    break
            print(f"文件: {pdf_path.name}（共 {total} 页），关键词「{args.search}」命中 {len(hits)} 条：")
            for h in hits:
                print("  " + h)
            return 0

        print(f"文件: {pdf_path.name} | 总页数: {total}")
        toc = doc.get_toc()
        if toc:
            print("\n== 书签目录 ==")
            for level, title, pno in toc[:60]:
                indent = "  " * max(0, level - 1)
                print(f"{indent}- P{pno}: {title.strip()}")
        print("\n== 逐页首行摘要 ==")
        for idx in range(min(total, 80)):
            lines = [ln.strip() for ln in doc[idx].get_text("text").splitlines() if ln.strip()]
            head = " | ".join(lines[:2])[:100] if lines else "(空白或纯图页)"
            print(f"  P{idx + 1:02d}: {head}")
        if total > 80:
            print(f"  ...（共 {total} 页，仅列前 80 页；请用 --search 或 --pages 精准定位）")
    finally:
        doc.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
