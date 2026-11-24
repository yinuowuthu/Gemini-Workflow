# -*- coding: utf-8 -*-
"""把 .docx 压成一份薄索引，供主会话阅读。

主会话读索引判断「哪一段需要动」，要改再按索引单段取回。
直接读全文或读整份 JSON 导出，会把几万 token 塞进主会话上下文，
之后每一步都重发一遍——实测一次 51 分钟的改稿，79% 的账单花在这上面。

用法：
  python docx_index.py <input.docx> [--out index.md] [--head 40]

输出：
  [段落序号] 首句…            样式与上一段相同时省略
  [表NN] 行×列 表头…
段落序号与 python-docx 的 doc.paragraphs 下标一致，可直接用于打补丁。
"""
import argparse
import sys

from docx import Document

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def est_tokens(s: str) -> int:
    han = sum(1 for c in s if "\u4e00" <= c <= "\u9fff")
    return int(han / 1.6 + (len(s) - han) / 4) + 1


def is_toc(style: str) -> bool:
    s = (style or "").lower()
    return s.startswith("toc") or s.startswith("目录")


def cell_text(cell) -> str:
    return " ".join(p.text.strip() for p in cell.paragraphs if p.text.strip())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("docx")
    ap.add_argument("--out", default=None)
    ap.add_argument("--head", type=int, default=32, help="首句截断字数")
    args = ap.parse_args()

    doc = Document(args.docx)
    body = doc.element.body
    paras = doc.paragraphs

    lines, full_chars = [], 0
    pi, ti = -1, 0
    prev_style = None
    toc_first = None

    def flush_toc(end: int) -> None:
        nonlocal toc_first
        if toc_first is not None:
            lines.append("[%03d-%03d] 目次 %d 条（略）" % (toc_first, end, end - toc_first + 1))
            toc_first = None

    for child in body:
        if child.tag == W + "p":
            pi += 1
            if pi >= len(paras):
                continue
            p = paras[pi]
            t = p.text.strip()
            full_chars += len(t)
            style = (p.style.name if p.style is not None else "") or "-"
            if is_toc(style):
                if toc_first is None:
                    toc_first = pi
                continue
            flush_toc(pi - 1)
            if not t:
                continue
            head = " ".join(t.split())[: args.head]
            if style == prev_style:
                lines.append("[%03d] %s" % (pi, head))
            else:
                lines.append("[%03d] %s | %s" % (pi, style, head))
            prev_style = style
        elif child.tag == W + "tbl":
            flush_toc(pi)
            ti += 1
            if ti - 1 >= len(doc.tables):
                continue
            tbl = doc.tables[ti - 1]
            nrow = len(tbl.rows)
            ncol = len(tbl.columns) if tbl.rows else 0
            hdr = []
            if tbl.rows:
                for c in tbl.rows[0].cells[:6]:
                    hdr.append(cell_text(c)[:10])
            for r in tbl.rows:
                for c in r.cells:
                    full_chars += len(cell_text(c))
            lines.append("[表%02d] %d×%d %s" % (ti, nrow, ncol, " / ".join(hdr)))
            prev_style = None
    flush_toc(pi)

    idx_chars = sum(len(s) for s in lines) + 60
    stats = "段落 %d / 表格 %d / 全文 %s 字 ≈ %s token / 本索引 ≈ %s token / 压缩 %.1f 倍" % (
        len(paras), len(doc.tables), f"{full_chars:,}",
        f"{est_tokens('中' * full_chars):,}", f"{est_tokens('中' * idx_chars):,}",
        est_tokens("中" * full_chars) / max(est_tokens("中" * idx_chars), 1),
    )
    out = stats + "\n\n" + "\n".join(lines) + "\n"

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(out)
        print("已写入 %s" % args.out)
        print(stats)
    else:
        sys.stdout.write(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
