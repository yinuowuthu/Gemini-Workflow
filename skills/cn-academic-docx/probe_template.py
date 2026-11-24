#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""探测 Word 模板结构，供 T1 模板继承分支决策。

用法：python probe_template.py 模板.docx
输出：样式清单、分节与页面设置、页眉页脚、编号定义、占位文本、图片数量。
只读，不改文件。
"""

import sys
import zipfile

from docx import Document
from docx.enum.style import WD_STYLE_TYPE

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

STYLE_KIND = {
    WD_STYLE_TYPE.PARAGRAPH: "段落",
    WD_STYLE_TYPE.CHARACTER: "字符",
    WD_STYLE_TYPE.TABLE: "表格",
    WD_STYLE_TYPE.LIST: "列表",
}

PLACEHOLDER_MARKS = (
    "【", "】", "××", "XX", "xx", "占位", "双击", "请输入", "此处",
    "填写", "标题文字", "示例文字", "点击", "插入",
)


def main(path):
    doc = Document(path)

    print(f"文件：{path}")
    print()

    print("== 样式 ==")
    for kind, label in STYLE_KIND.items():
        names = [s.name for s in doc.styles if s.type == kind]
        if not names:
            continue
        print(f"[{label}] 共 {len(names)} 个")
        for name in names:
            mark = "" if not any(c in name for c in ("Heading", "标题")) else "  <- 标题类"
            print(f"  {name}{mark}")
    print()

    print("== 分节与页面 ==")
    for i, sec in enumerate(doc.sections, 1):
        print(f"节 {i}")
        print(f"  纸张 {sec.page_width.mm:.1f} x {sec.page_height.mm:.1f} mm")
        print(
            "  边距 上{:.1f} 下{:.1f} 左{:.1f} 右{:.1f} mm".format(
                sec.top_margin.mm, sec.bottom_margin.mm,
                sec.left_margin.mm, sec.right_margin.mm,
            )
        )
        print(f"  页眉距边 {sec.header_distance.mm:.1f} mm，页脚距边 {sec.footer_distance.mm:.1f} mm")
        print(f"  页眉：{'链接上一节' if sec.header.is_linked_to_previous else '独立'}"
              f" | 文本：{_flat(sec.header)}")
        print(f"  页脚：{'链接上一节' if sec.footer.is_linked_to_previous else '独立'}"
              f" | 文本：{_flat(sec.footer)}")
        xml = sec._sectPr.xml
        for key, label in (("pgNumType", "页码格式"), ("titlePg", "首页不同")):
            if f"w:{key}" in xml:
                print(f"  {label}：有")
    print()

    print("== 段落抽查（前 30 段）==")
    for i, p in enumerate(doc.paragraphs[:30], 1):
        text = p.text.strip()
        if not text:
            continue
        print(f"  [{i}] 样式={p.style.name} | {text[:60]}")
    print()

    print("== 疑似占位文本 ==")
    hits = 0
    for i, p in enumerate(doc.paragraphs, 1):
        text = p.text.strip()
        if text and any(m in text for m in PLACEHOLDER_MARKS):
            print(f"  段落[{i}] {text[:60]}")
            hits += 1
    for ti, table in enumerate(doc.tables, 1):
        for ri, row in enumerate(table.rows, 1):
            for ci, cell in enumerate(row.cells, 1):
                text = cell.text.strip()
                if text and any(m in text for m in PLACEHOLDER_MARKS):
                    print(f"  表[{ti}] 行{ri} 列{ci} {text[:40]}")
                    hits += 1
    if not hits:
        print("  未发现")
    print()

    print("== 结构统计 ==")
    print(f"  段落 {len(doc.paragraphs)} 个，表格 {len(doc.tables)} 个，内嵌图 {len(doc.inline_shapes)} 个")
    print(f"  含分节符的段落：{_sect_paragraphs(doc)}")
    print()

    print("== 包内关键部件 ==")
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
    for part in ("word/numbering.xml", "word/styles.xml", "word/theme/theme1.xml",
                 "word/settings.xml", "docProps/core.xml"):
        print(f"  {part}：{'有' if part in names else '无'}")
    if "word/numbering.xml" in names:
        with zipfile.ZipFile(path) as z:
            data = z.read("word/numbering.xml").decode("utf-8", "ignore")
        print(f"  自定义编号定义 {data.count('<w:abstractNum ')} 组")
    print()

    print("== 域 ==")
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml").decode("utf-8", "ignore")
    for key, label in (("TOC", "目录 TOC 域"), ("SEQ", "题注 SEQ 域"), ("REF", "交叉引用 REF 域"),
                       ("PAGEREF", "页码 PAGEREF 域"), ("oMath", "公式对象")):
        print(f"  {label}：{'有' if key in xml else '无'}")


def _flat(part):
    texts = []
    for p in part.paragraphs:
        t = p.text.strip()
        if t:
            texts.append(t)
    return " / ".join(texts) if texts else "（空）"


def _sect_paragraphs(doc):
    count = 0
    for p in doc.paragraphs:
        if "w:sectPr" in p._p.xml:
            count += 1
    return count


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法：python probe_template.py 模板.docx")
        sys.exit(2)
    main(sys.argv[1])
