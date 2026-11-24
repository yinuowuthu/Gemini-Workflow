#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""巡检中文论文与项目报告成稿的格式硬项。

用法：python lint_docx.py 稿件.docx [--template 模板.docx]
输出：FAIL（阻断交付）、WARN（需人工确认）、统计。
有 FAIL 时退出码 1，否则 0。

检查项对应 SKILL.md 第 9 节，只用 python-docx 与 lxml/Pillow。
"""

import io
import re
import sys

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
M = "{http://schemas.openxmlformats.org/officeDocument/2006/math}"

FORBIDDEN = ["见下图", "见上图", "如下图所示", "如上图所示", "见下式", "见上式",
             "见下页图", "见下表", "见上表", "如下表所示"]
END_PUNCT = "，。；,.;：:、"
NUM_RE = re.compile(r"[（(]\s*(\d+(?:[-–—.]\d+)*)\s*[）)]")
FIG_RE = re.compile(r"图\s*(\d+(?:[-–—.]\d+)*)")
TAB_RE = re.compile(r"表\s*(\d+(?:[-–—.]\d+)*)")
EQ_REF_RE = re.compile(r"式\s*[（(]\s*(\d+(?:[-–—.]\d+)*)\s*[）)]")
REF_ITEM_RE = re.compile(r"^\s*\[\s*(\d+)\s*\]")
CITE_RE = re.compile(r"[\[［]\s*(\d+(?:\s*[,，\-–~～]\s*\d+)*)\s*[\]］]")

UNITS = {
    "kg", "g", "mg", "μg", "ug", "t", "km", "m", "mm", "cm", "μm", "um", "nm",
    "ms", "s", "min", "h", "hz", "khz", "mhz", "ghz", "pa", "kpa", "mpa", "gpa",
    "n", "kn", "j", "kj", "w", "kw", "mw", "v", "kv", "mv", "a", "ma", "k",
    "mol", "l", "ml", "db", "rad", "bit", "bps",
}
TOKEN_RE = re.compile(r"^(\d+(?:[.,]\d+)?)([A-Za-zμ/]+)$")

fails = []
warns = []


def fail(msg):
    fails.append(msg)


def warn(msg):
    warns.append(msg)


def texts_outside_math(p):
    """段落内不在公式对象里的文字。"""
    out = []
    for t in p._p.iter(W + "t"):
        node = t.getparent()
        inside = False
        while node is not None:
            if node.tag in (M + "oMath", M + "oMathPara"):
                inside = True
                break
            node = node.getparent()
        if not inside and t.text:
            out.append(t.text)
    return "".join(out)


def has_math(p):
    return p._p.find(M + "oMath") is not None or p._p.find(".//" + M + "oMath") is not None


def heading_level(p):
    name = p.style.name or ""
    m = re.match(r"(?:Heading|标题)\s*(\d)", name)
    if m:
        return int(m.group(1))
    pPr = p._p.pPr
    if pPr is not None:
        lvl = pPr.find(W + "outlineLvl")
        if lvl is not None:
            try:
                return int(lvl.get(W + "val")) + 1
            except (TypeError, ValueError):
                return None
    return None


def run_signature(p):
    """标题的字体与字号，字号换算成磅。"""
    for run in p.runs:
        rPr = run._element.rPr
        if rPr is None:
            continue
        rFonts = rPr.find(W + "rFonts")
        east = rFonts.get(W + "eastAsia") if rFonts is not None else None
        ascii_ = rFonts.get(W + "ascii") if rFonts is not None else None
        size = None
        sz = rPr.find(W + "sz")
        if sz is not None:
            try:
                size = f"{int(sz.get(W + 'val')) / 2:g}pt"
            except (TypeError, ValueError):
                size = None
        if east or ascii_ or size:
            return (east or ascii_ or "默认字体", size or "默认字号")
    return None


def is_caption(p, kind):
    """返回 'strong'、'weak' 或 None。strong 用于判位置。"""
    text = p.text.strip()
    if not re.match(r"^%s\s*\d" % kind, text) or len(text) > 60:
        return None
    if any(c in text for c in "，。；,;"):
        return None
    style = (p.style.name or "").lower()
    if "题注" in (p.style.name or "") or "caption" in style:
        return "strong"
    if p.alignment == WD_ALIGN_PARAGRAPH.CENTER:
        return "strong"
    return "weak" if len(text) <= 25 else None


def prev_has_image(p):
    prev = p._p.getprevious()
    if prev is None:
        return False
    if prev.tag == W + "tbl":
        return True
    if prev.tag == W + "p":
        for tag in ("drawing", "pict", "object"):
            if prev.find(".//" + W + tag) is not None:
                return True
    return False


def next_is_table(p):
    nxt = p._p.getnext()
    return nxt is not None and nxt.tag == W + "tbl"


def check_paragraphs(doc):
    defined_fig, defined_tab, defined_eq = set(), set(), set()
    formula_paras = []
    refs_fig, refs_tab, refs_eq = set(), set(), set()
    seq_caption, ref_field = False, False
    toc_heading = False
    has_toc_field = False
    headings = {}

    for idx, p in enumerate(doc.paragraphs, 1):
        text = p.text.strip()
        outside = texts_outside_math(p)
        instr = "".join(t.text or "" for t in p._p.iter(W + "instrText"))
        if "TOC" in instr:
            has_toc_field = True
        if "SEQ" in instr:
            seq_caption = True
        if "REF" in instr:
            ref_field = True

        for bad in FORBIDDEN:
            if bad in text:
                fail(f"段落[{idx}] 出现无编号指代「{bad}」：{text[:40]}")

        if has_math(p):
            formula_paras.append(idx)
            nums = NUM_RE.findall(outside)
            defined_eq.update(nums)
            rest = NUM_RE.sub("", outside).strip()
            if rest:
                fail(f"段落[{idx}] 公式段里混有正文，属行内公式：{rest[:30]}")
            if len(nums) >= 2:
                fail(f"段落[{idx}] 一个公式段含多个编号 {nums}，应一条一行")
            if outside.rstrip() and outside.rstrip()[-1] in END_PUNCT:
                fail(f"段落[{idx}] 公式末尾带标点：……{outside.rstrip()[-12:]}")
            math_text = "".join(t.text or "" for t in p._p.iter(M + "t"))
            if math_text.count("=") >= 2 and re.search(r"[，,；;]", math_text):
                warn(f"段落[{idx}] 公式对象内含逗号且有多个等号，确认是否一行多式")

        caption_kind = is_caption(p, "图")
        if caption_kind:
            num = FIG_RE.match(text)
            if num:
                defined_fig.add(num.group(1))
            if not prev_has_image(p):
                if caption_kind == "strong":
                    fail(f"段落[{idx}] 图题不在图下方：{text[:30]}")
                else:
                    warn(f"段落[{idx}] 疑似图题但上方无图，确认是否为正文句：{text[:30]}")
            if p.alignment != WD_ALIGN_PARAGRAPH.CENTER and getattr(p.style, "alignment", None) != WD_ALIGN_PARAGRAPH.CENTER:
                warn(f"段落[{idx}] 图题未设居中：{text[:30]}")
        else:
            caption_kind = is_caption(p, "表")
            if caption_kind:
                num = TAB_RE.match(text)
                if num:
                    defined_tab.add(num.group(1))
                if not next_is_table(p):
                    if caption_kind == "strong":
                        fail(f"段落[{idx}] 表题下方没有表格：{text[:30]}")
                    else:
                        warn(f"段落[{idx}] 疑似表题但下方无表，确认是否为正文句：{text[:30]}")
                if p.alignment != WD_ALIGN_PARAGRAPH.CENTER and getattr(p.style, "alignment", None) != WD_ALIGN_PARAGRAPH.CENTER:
                    warn(f"段落[{idx}] 表题未设居中：{text[:30]}")

        if text in ("目录", "目 录", "目　录"):
            toc_heading = True

        if not caption_kind:
            refs_fig.update(FIG_RE.findall(text))
            refs_tab.update(TAB_RE.findall(text))
            refs_eq.update(EQ_REF_RE.findall(text))

        lvl = heading_level(p)
        if lvl is not None:
            sig = run_signature(p)
            if sig:
                headings.setdefault(lvl, set()).add(sig)

        if re.match(r"^\s*\d+\.\d+\.\d+\.\d+", text):
            fail(f"段落[{idx}] 出现四级小数编号：{text[:30]}")

    return (defined_fig, defined_tab, defined_eq, refs_fig, refs_tab, refs_eq,
            formula_paras, seq_caption, ref_field, toc_heading, has_toc_field, headings)


def check_refs_consistency(defined, referenced, label):
    missing = sorted(referenced - defined)
    unused = sorted(defined - referenced)
    for num in missing:
        fail(f"正文引用{label} {num}，文档里没有这个编号")
    for num in unused:
        warn(f"{label} {num} 存在但没有在正文被引用")


def check_headings(headings):
    for lvl, sigs in sorted(headings.items()):
        if len(sigs) > 1:
            detail = "；".join(f"{a}/{b}" for a, b in sorted(sigs))
            fail(f"{lvl} 级标题字体或字号不一致：{detail}")


def check_numbers_and_punct(doc, ref_item_paras):
    cn_unit = re.compile(r"[0-9]\s*(秒|米|毫米|厘米|公里|千米|千克|公斤|赫兹|帕|伏|安|瓦|小时|分钟)")
    half_punct = re.compile(r"[\u4e00-\u9fff][,;!?]|[\u4e00-\u9fff]\.(?![0-9A-Za-z])")

    for idx, p in enumerate(doc.paragraphs, 1):
        text = p.text
        if not text.strip():
            continue
        if idx in ref_item_paras:
            continue

        for token in re.findall(r"[0-9][0-9.,]*[A-Za-zμ/]+", text):
            m = TOKEN_RE.match(token)
            if not m:
                continue
            num, unit = m.group(1), m.group(2).lower()
            if unit not in UNITS:
                continue
            if unit == "s" and len(num) == 4 and num.isdigit() and 1900 <= int(num) <= 2100:
                continue
            fail(f"段落[{idx}] 数值与单位之间缺空格：{token}")

        if re.search(r"\d℃", text):
            m = re.search(r".{0,6}\d℃", text)
            fail(f"段落[{idx}] ℃ 前缺空格：{m.group(0) if m else '℃'}")
        if re.search(r"\d\s+%", text):
            fail(f"段落[{idx}] 百分号与数值之间多了空格")
        for m in cn_unit.finditer(text):
            fail(f"段落[{idx}] 单位写成中文全称：{m.group(0)}")

        if "--" in text and "http" not in text:
            fail(f"段落[{idx}] 用 -- 代替破折号：{text[:30]}")
        if "http" not in text:
            m = half_punct.search(text)
            if m:
                fail(f"段落[{idx}] 中文后接半角标点：……{text[max(0, m.start() - 6):m.start() + 3]}")


def check_references(doc):
    items = {}
    item_paras = set()
    for idx, p in enumerate(doc.paragraphs, 1):
        m = REF_ITEM_RE.match(p.text)
        if m:
            items[int(m.group(1))] = idx
            item_paras.add(idx)
    if not items:
        return item_paras
    numbers = sorted(items)
    if numbers != list(range(1, len(numbers) + 1)):
        fail(f"文献表编号不连续：{numbers}")
    cited = set()
    for p in doc.paragraphs:
        if REF_ITEM_RE.match(p.text):
            continue
        for m in CITE_RE.finditer(p.text):
            body = m.group(1)
            for part in re.split(r"\s*[,，]\s*", body):
                if re.match(r"^\d+\s*[-–~～]\s*\d+$", part):
                    a, b = re.split(r"\s*[-–~～]\s*", part)
                    cited.update(range(int(a), int(b) + 1))
                elif part.isdigit():
                    cited.add(int(part))
    for num in sorted(cited - set(numbers)):
        fail(f"正文引用文献 [{num}]，文献表里没有")
    for num in sorted(set(numbers) - cited):
        warn(f"文献 [{num}] 在文献表里但正文未引用")
    return item_paras


def check_images(doc):
    for rel in doc.part.related_parts.values():
        if not rel.content_type.startswith("image/"):
            continue
        try:
            from PIL import Image
            img = Image.open(io.BytesIO(rel.blob))
            dpi = img.info.get("dpi")
            if dpi and max(dpi) < 298:
                warn(f"位图 {rel.partname} 分辨率 {dpi[0]:.0f}x{dpi[1]:.0f} dpi，低于 300")
        except Exception:
            continue


def check_template(doc, template_path):
    tpl = Document(template_path)
    a, b = tpl.sections[0], doc.sections[0]
    for label, x, y in (("上边距", a.top_margin, b.top_margin),
                        ("下边距", a.bottom_margin, b.bottom_margin),
                        ("左边距", a.left_margin, b.left_margin),
                        ("右边距", a.right_margin, b.right_margin)):
        if x is not None and y is not None and abs(x.mm - y.mm) > 1:
            fail(f"模板{label} {x.mm:.1f} mm，成稿 {y.mm:.1f} mm")
    tpl_styles = {s.name for s in tpl.styles if s.type is not None}
    doc_styles = {s.name for s in doc.styles if s.type is not None}
    used = {p.style.name for p in doc.paragraphs}
    missing = sorted((tpl_styles - doc_styles) & used)
    if missing:
        warn(f"成稿缺少模板样式：{', '.join(missing[:6])}")


def main(argv):
    if len(argv) < 2:
        print("用法：python lint_docx.py 稿件.docx [--template 模板.docx]")
        return 2
    path = argv[1]
    template = None
    if "--template" in argv:
        i = argv.index("--template")
        if i + 1 < len(argv):
            template = argv[i + 1]

    doc = Document(path)
    (defined_fig, defined_tab, defined_eq, refs_fig, refs_tab, refs_eq,
     formula_paras, seq_caption, ref_field, toc_heading, has_toc_field,
     headings) = check_paragraphs(doc)

    check_refs_consistency(defined_fig, refs_fig, "图")
    check_refs_consistency(defined_tab, refs_tab, "表")
    check_refs_consistency(defined_eq, refs_eq, "式")
    check_headings(headings)
    item_paras = check_references(doc)
    check_numbers_and_punct(doc, item_paras)
    check_images(doc)
    if template:
        check_template(doc, template)

    if toc_heading and not has_toc_field:
        fail("有「目录」标题但没有 TOC 域，目录疑为手打")
    if defined_fig or defined_tab:
        if not seq_caption:
            warn("图题表题没有 SEQ 域，编号为手打，改稿后会错位")
        if not ref_field:
            warn("正文图表编号没有 REF 交叉引用域，编号为手打")
    if not formula_paras:
        warn("全文没有检测到公式对象（w:oMath），确认是否漏排公式或贴了图片")

    print("== 结论 ==")
    print(f"FAIL {len(fails)} 项，WARN {len(warns)} 项")
    if fails:
        print()
        print("== 阻断交付 ==")
        for msg in fails:
            print("  FAIL " + msg)
    if warns:
        print()
        print("== 需人工确认 ==")
        for msg in warns:
            print("  WARN " + msg)
    print()
    print("== 统计 ==")
    print(f"  段落 {len(doc.paragraphs)}，表格 {len(doc.tables)}，内嵌图 {len(doc.inline_shapes)}")
    print(f"  公式段 {len(formula_paras)}，图 {len(defined_fig)}，表 {len(defined_tab)}，式 {len(defined_eq)}")
    print(f"  文献表条目 {len(item_paras)}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
