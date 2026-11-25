#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""中文学术论文与工程技术报告 Word (.docx) 规范化构建工具库。

封装 cn-academic-docx 的高频底层 OOXML 规范：
- A4 纵向、2.5 cm 页边距与标准页眉/页脚（PAGE / NUMPAGES 域）
- 双通道字体（w:ascii/w:hAnsi/w:cs=Times New Roman, w:eastAsia=SimSun/SimHei）
- 字符级首行缩进（w:firstLineChars="200"）
- 居中插图 + 五号居中图题（SEQ Figure 域）
- 国标三线表（1.5 pt 顶底线、0.75 pt 栏目线、无竖线、tblLayout=fixed 固定列宽、SEQ Table 域）
- 常规四舍五入 ROUND_HALF_UP（避免 Python %.1f 偶舍入口径分歧）
"""

from decimal import Decimal, ROUND_HALF_UP
import io
from pathlib import Path
import re
import zipfile

from docx import Document
from docx.enum.table import WD_ALIGN_VERTICAL, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Cm, Pt, RGBColor

__all__ = [
    "round_half_up",
    "set_run_fonts",
    "add_styled_run",
    "add_field",
    "open_template_doc",
    "create_report_doc",
    "add_title",
    "add_heading_cn",
    "add_body",
    "replace_paragraph_preserve_style",
    "add_equation",
    "add_figure",
    "add_three_line_table",
    "add_markdown_body",
]

M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
_MATH_FUNCS = {"sin", "cos", "tan", "exp", "log", "ln", "max", "min", "arg", "lim", "det", "tr"}
_GREEK_OPS = {
    r"\alpha": "α", r"\beta": "β", r"\gamma": "γ", r"\delta": "δ", r"\epsilon": "ε",
    r"\theta": "θ", r"\lambda": "λ", r"\mu": "μ", r"\pi": "π", r"\rho": "ρ",
    r"\sigma": "σ", r"\tau": "τ", r"\phi": "φ", r"\omega": "ω",
    r"\Delta": "Δ", r"\Sigma": "Σ", r"\Omega": "Ω",
    r"\times": "×", r"\cdot": "·", r"\le": "≤", r"\ge": "≥", r"\neq": "≠",
    r"\approx": "≈", r"\pm": "±", r"\infty": "∞",
}


def round_half_up(value, digits=1):
    """常规四舍五入并格式化为定长小数字符串，避免 Python 银行家舍入分歧。"""
    q = Decimal("1" if digits <= 0 else "0." + "0" * (digits - 1) + "1")
    d = Decimal(str(value)).quantize(q, rounding=ROUND_HALF_UP)
    return f"{d:.{digits}f}"


def _parse_rgb(hex_color):
    s = str(hex_color).lstrip("#")
    return RGBColor(int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def set_run_fonts(run, east_asia="SimSun", ascii_font="Times New Roman", size_pt=None, bold=None, color_hex=None):
    """为单个 run 写入完整四通道字体及字号、粗体、颜色。"""
    rPr = run._r.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), ascii_font)
    rFonts.set(qn("w:hAnsi"), ascii_font)
    rFonts.set(qn("w:cs"), ascii_font)
    rFonts.set(qn("w:eastAsia"), east_asia)
    run.font.name = ascii_font
    if size_pt is not None:
        run.font.size = Pt(size_pt)
    if bold is not None:
        run.bold = bold
    if color_hex:
        run.font.color.rgb = _parse_rgb(color_hex)
    return run


def add_styled_run(p, text, east_asia="SimSun", ascii_font="Times New Roman", size_pt=12, bold=False, color_hex=None):
    """向段落追加带双通道字体的文字 run。"""
    run = p.add_run(str(text))
    return set_run_fonts(run, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold, color_hex=color_hex)


def add_field(p, instr, display_text="", east_asia="SimSun", ascii_font="Times New Roman", size_pt=10.5, bold=False):
    """在段落中插入 Word 复杂域（SEQ / PAGE / NUMPAGES / REF 等）。"""
    r_begin = p.add_run()
    set_run_fonts(r_begin, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold)
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    r_begin._r.append(fld_begin)

    r_instr = p.add_run()
    set_run_fonts(r_instr, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold)
    instr_el = OxmlElement("w:instrText")
    instr_el.set(qn("xml:space"), "preserve")
    instr_el.text = f" {instr} "
    r_instr._r.append(instr_el)

    r_sep = p.add_run()
    set_run_fonts(r_sep, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold)
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    r_sep._r.append(fld_sep)

    r_val = p.add_run(str(display_text))
    set_run_fonts(r_val, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold)

    r_end = p.add_run()
    set_run_fonts(r_end, east_asia=east_asia, ascii_font=ascii_font, size_pt=size_pt, bold=bold)
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    r_end._r.append(fld_end)
    return r_val


def _set_paragraph_bottom_border(p, sz=6, color="444444"):
    pPr = p._p.get_or_add_pPr()
    pBdr = pPr.find(qn("w:pBdr"))
    if pBdr is None:
        pBdr = OxmlElement("w:pBdr")
        pPr.append(pBdr)
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), str(sz))
    bottom.set(qn("w:space"), "4")
    bottom.set(qn("w:color"), color)
    pBdr.append(bottom)


def _set_first_line_chars(p, chars_hundredths=200, font_size_pt=12):
    pPr = p._p.get_or_add_pPr()
    ind = pPr.find(qn("w:ind"))
    if ind is None:
        ind = OxmlElement("w:ind")
        pPr.append(ind)
    ind.set(qn("w:firstLineChars"), str(int(chars_hundredths)))
    twips = int(round((chars_hundredths / 100.0) * font_size_pt * 20))
    ind.set(qn("w:firstLine"), str(twips))


def _configure_default_fonts(doc):
    normal = doc.styles["Normal"]
    normal.font.name = "Times New Roman"
    normal.font.size = Pt(12)
    rPr = normal.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), "Times New Roman")
    rFonts.set(qn("w:hAnsi"), "Times New Roman")
    rFonts.set(qn("w:cs"), "Times New Roman")
    rFonts.set(qn("w:eastAsia"), "SimSun")


def open_template_doc(template_path):
    """加载 .docx 或 .dotx 模板并保留主题、样式、页眉页脚与编号定义。"""
    p = Path(template_path)
    if p.suffix.lower() != ".dotx":
        return Document(str(p))
    buf = io.BytesIO()
    with zipfile.ZipFile(p, "r") as zin, zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "[Content_Types].xml":
                text = data.decode("utf-8").replace(
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
                )
                data = text.encode("utf-8")
            zout.writestr(item, data)
    buf.seek(0)
    return Document(buf)


def create_report_doc(header_left="", header_right="", margin_cm=2.5, header_cm=1.5, footer_cm=1.75):
    """创建 A4 纵向、四周 2.5 cm 页边距、带规范页眉与页脚页码域的 Word 文档。"""
    doc = Document()
    _configure_default_fonts(doc)
    sec = doc.sections[0]
    sec.page_width = Cm(21.0)
    sec.page_height = Cm(29.7)
    sec.top_margin = Cm(margin_cm)
    sec.bottom_margin = Cm(margin_cm)
    sec.left_margin = Cm(margin_cm)
    sec.right_margin = Cm(margin_cm)
    sec.header_distance = Cm(header_cm)
    sec.footer_distance = Cm(footer_cm)

    # 页眉（小五 9 pt + 0.75 磅下横线）
    if header_left or header_right:
        hdr = sec.header
        hp = hdr.paragraphs[0]
        hp.paragraph_format.space_before = Pt(0)
        hp.paragraph_format.space_after = Pt(2)
        if header_left and header_right:
            hp.alignment = WD_ALIGN_PARAGRAPH.LEFT
            pPr = hp._p.get_or_add_pPr()
            tabs = OxmlElement("w:tabs")
            tab = OxmlElement("w:tab")
            tab.set(qn("w:val"), "right")
            tab.set(qn("w:pos"), str(int(round((21.0 - 2 * margin_cm) / 2.54 * 1440))))
            tabs.append(tab)
            pPr.append(tabs)
            add_styled_run(hp, header_left, size_pt=9, color_hex="555555")
            add_styled_run(hp, "\t" + header_right, size_pt=9, color_hex="555555")
        else:
            hp.alignment = WD_ALIGN_PARAGRAPH.CENTER
            add_styled_run(hp, header_left or header_right, size_pt=9, color_hex="555555")
        _set_paragraph_bottom_border(hp, sz=6, color="666666")

    # 页脚（小五 9 pt 居中：第 X 页 / 共 Y 页）
    ftr = sec.footer
    fp = ftr.paragraphs[0]
    fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    fp.paragraph_format.space_before = Pt(0)
    fp.paragraph_format.space_after = Pt(0)
    add_styled_run(fp, "第 ", size_pt=9, color_hex="555555")
    add_field(fp, "PAGE", "1", size_pt=9)
    add_styled_run(fp, " 页 / 共 ", size_pt=9, color_hex="555555")
    add_field(fp, "NUMPAGES", "1", size_pt=9)
    add_styled_run(fp, " 页", size_pt=9, color_hex="555555")

    return doc


def add_title(doc, text, size_pt=22, color_hex="1F4E79"):
    """二号黑体居中题名，段后 12 磅。"""
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(12)
    p.paragraph_format.line_spacing = 1.2
    add_styled_run(p, text, east_asia="SimHei", ascii_font="Times New Roman", size_pt=size_pt, bold=True, color_hex=color_hex)
    return p


def add_heading_cn(doc, text, level=1, primary_hex="1F4E79"):
    """规范一/二/三级中文标题（黑体 + Times New Roman，设 keep_with_next，末尾不加标点）。"""
    spec = {
        1: (15, 14, 8, primary_hex),
        2: (14, 10, 6, "222222"),
        3: (12, 6, 4, "222222"),
    }
    size_pt, sb, sa, color_hex = spec.get(level, spec[3])
    style_name = f"Heading {min(max(int(level), 1), 3)}"
    p = doc.add_paragraph(style=style_name if style_name in doc.styles else None)
    p.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p.paragraph_format.space_before = Pt(sb)
    p.paragraph_format.space_after = Pt(sa)
    p.paragraph_format.line_spacing = 1.25
    p.paragraph_format.keep_with_next = True
    add_styled_run(p, text.strip(), east_asia="SimHei", ascii_font="Times New Roman", size_pt=size_pt, bold=True, color_hex=color_hex)
    return p


def add_body(doc, text, first_line_chars=200, line_spacing=1.25, size_pt=12, space_after_pt=4):
    """小四宋体正文段，字符级首行缩进两字符，1.25 倍行距，两端对齐。"""
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(space_after_pt)
    p.paragraph_format.line_spacing = line_spacing
    if first_line_chars:
        _set_first_line_chars(p, chars_hundredths=first_line_chars, font_size_pt=size_pt)
    add_styled_run(p, text.strip(), east_asia="SimSun", ascii_font="Times New Roman", size_pt=size_pt)
    return p


def replace_paragraph_preserve_style(p, new_text):
    """原地替换段落文本，保留原首 run 的字体/字号/颜色/下划线格式，不洗坏模板样式。"""
    if not p.runs:
        add_styled_run(p, new_text)
        return p
    p.runs[0].text = str(new_text)
    for extra in p.runs[1:]:
        extra.text = ""
    return p


def _m_el(tag):
    return OxmlElement(f"m:{tag}")


def _m_run(text, upright=False):
    r = _m_el("r")
    if upright:
        rPr = _m_el("rPr")
        sty = _m_el("sty")
        sty.set(f"{{{M_NS}}}val", "p")
        rPr.append(sty)
        r.append(rPr)
    w_rPr = OxmlElement("w:rPr")
    rFonts = OxmlElement("w:rFonts")
    rFonts.set(qn("w:ascii"), "Cambria Math")
    rFonts.set(qn("w:hAnsi"), "Cambria Math")
    w_rPr.append(rFonts)
    r.append(w_rPr)
    t = _m_el("t")
    t.text = text
    r.append(t)
    return r


def _extract_braced(s, pos):
    if pos >= len(s) or s[pos] != "{":
        return (s[pos], pos + 1) if pos < len(s) else ("", pos)
    depth = 0
    start = pos + 1
    for i in range(pos, len(s)):
        if s[i] == "{":
            depth += 1
        elif s[i] == "}":
            depth -= 1
            if depth == 0:
                return s[start:i], i + 1
    return s[start:], len(s)


def _append_omml_nodes(parent, expr):
    s = expr.strip()
    i = 0
    n = len(s)
    while i < n:
        if s[i].isspace():
            i += 1
            continue
        if s.startswith(r"\frac", i):
            num, i = _extract_braced(s, i + 5)
            den, i = _extract_braced(s, i)
            f = _m_el("f")
            num_el = _m_el("num")
            den_el = _m_el("den")
            _append_omml_nodes(num_el, num)
            _append_omml_nodes(den_el, den)
            f.append(num_el)
            f.append(den_el)
            parent.append(f)
            continue
        if s[i] == "\\":
            m = re.match(r"\\[A-Za-z]+", s[i:])
            if m:
                cmd = m.group(0)
                i += len(cmd)
                sym = _GREEK_OPS.get(cmd, cmd[1:])
                parent.append(_m_run(sym, upright=True))
                continue
        # 基础原子：标识符、数字或单字符符号
        m_id = re.match(r"[A-Za-z]+|\d+(?:\.\d+)?", s[i:])
        if m_id:
            tok = m_id.group(0)
            i += len(tok)
            upright = tok.isdigit() or tok[0].isdigit() or tok in _MATH_FUNCS
            base = _m_run(tok, upright=upright)
        else:
            ch = s[i]
            i += 1
            base = _m_run(ch, upright=True)

        # 检查紧随其后的下标 _ 或上标 ^
        sub_txt = None
        sup_txt = None
        while i < n and s[i] in ("_", "^"):
            op = s[i]
            val, i = _extract_braced(s, i + 1)
            if op == "_":
                sub_txt = val
            else:
                sup_txt = val

        if sub_txt is not None and sup_txt is not None:
            node = _m_el("sSubSup")
            e = _m_el("e")
            e.append(base)
            sub = _m_el("sub")
            _append_omml_nodes(sub, sub_txt)
            sup = _m_el("sup")
            _append_omml_nodes(sup, sup_txt)
            node.extend([e, sub, sup])
            parent.append(node)
        elif sub_txt is not None:
            node = _m_el("sSub")
            e = _m_el("e")
            e.append(base)
            sub = _m_el("sub")
            _append_omml_nodes(sub, sub_txt)
            node.extend([e, sub])
            parent.append(node)
        elif sup_txt is not None:
            node = _m_el("sSup")
            e = _m_el("e")
            e.append(base)
            sup = _m_el("sup")
            _append_omml_nodes(sup, sup_txt)
            node.extend([e, sup])
            parent.append(node)
        else:
            parent.append(base)


def add_equation(doc, expr, eq_num=1, note_symbols=None, total_width_cm=16.0):
    """插入独占一行的 Word 原生 OMML 公式（三列无框表 15%/70%/15%，右侧圆括号编号，无标点）。"""
    widths_cm = [round(total_width_cm * 0.15, 2), round(total_width_cm * 0.70, 2), round(total_width_cm * 0.15, 2)]
    widths_twips = [int(round(w / 2.54 * 1440)) for w in widths_cm]

    table = doc.add_table(rows=1, cols=3)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    tblPr = table._tbl.tblPr
    for tag in ("w:tblW", "w:tblLayout", "w:tblBorders"):
        old = tblPr.find(qn(tag))
        if old is not None:
            tblPr.remove(old)
    tblW = OxmlElement("w:tblW")
    tblW.set(qn("w:w"), str(sum(widths_twips)))
    tblW.set(qn("w:type"), "dxa")
    tblPr.append(tblW)
    tblLayout = OxmlElement("w:tblLayout")
    tblLayout.set(qn("w:type"), "fixed")
    tblPr.append(tblLayout)
    tblPr.append(parse_xml(
        f'<w:tblBorders {nsdecls("w")}>'
        '<w:top w:val="none"/><w:bottom w:val="none"/><w:left w:val="none"/>'
        '<w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>'
        "</w:tblBorders>"
    ))
    tblGrid = table._tbl.tblGrid
    for gc in list(tblGrid):
        tblGrid.remove(gc)
    for tw in widths_twips:
        gc = OxmlElement("w:gridCol")
        gc.set(qn("w:w"), str(tw))
        tblGrid.append(gc)

    row = table.rows[0]
    row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
    for j in range(3):
        cell = row.cells[j]
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        _set_cell_width_twips(cell, widths_twips[j])
        _set_cell_margins(cell, top=40, bottom=40, left=40, right=40)
        _set_cell_borders(cell, top=None, bottom=None)

    # 中列：OMML 公式对象
    mid_p = row.cells[1].paragraphs[0]
    mid_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    mid_p.paragraph_format.space_before = Pt(2)
    mid_p.paragraph_format.space_after = Pt(2)
    omath = _m_el("oMath")
    _append_omml_nodes(omath, expr)
    mid_p._p.append(omath)

    # 右列：圆括号编号（不带标点）
    right_p = row.cells[2].paragraphs[0]
    right_p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    right_p.paragraph_format.space_before = Pt(2)
    right_p.paragraph_format.space_after = Pt(2)
    add_styled_run(right_p, f"（{eq_num}）", size_pt=12)

    if note_symbols:
        add_body(doc, note_symbols, first_line_chars=0, space_after_pt=4)
    return table


def add_figure(doc, image_path, caption_text, width_cm=15.0, seq_num=1, note=None):
    """居中嵌入高分辨率插图 + 下方五号居中图题（SEQ Figure 域）+ 可选小五图注。"""
    img_p = doc.add_paragraph()
    img_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    img_p.paragraph_format.space_before = Pt(6)
    img_p.paragraph_format.space_after = Pt(3)
    img_p.paragraph_format.keep_with_next = True
    img_p.add_run().add_picture(str(Path(image_path)), width=Cm(width_cm))

    cap = doc.add_paragraph()
    cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
    cap.paragraph_format.space_before = Pt(0)
    cap.paragraph_format.space_after = Pt(3 if note else 8)
    cap.paragraph_format.line_spacing = 1.15
    add_styled_run(cap, "图 ", size_pt=10.5)
    add_field(cap, r"SEQ Figure \* ARABIC", str(seq_num), size_pt=10.5)
    add_styled_run(cap, " " + caption_text.strip(), size_pt=10.5)

    if note:
        np_ = doc.add_paragraph()
        np_.alignment = WD_ALIGN_PARAGRAPH.LEFT
        np_.paragraph_format.space_before = Pt(0)
        np_.paragraph_format.space_after = Pt(8)
        np_.paragraph_format.line_spacing = 1.15
        add_styled_run(np_, note.strip(), size_pt=9, color_hex="444444")
    return cap


def _set_cell_borders(cell, top=None, bottom=None):
    tcPr = cell._tc.get_or_add_tcPr()
    tcBorders = tcPr.find(qn("w:tcBorders"))
    if tcBorders is None:
        tcBorders = OxmlElement("w:tcBorders")
        tcPr.append(tcBorders)
    for side in ("top", "bottom", "left", "right"):
        existing = tcBorders.find(qn(f"w:{side}"))
        if existing is not None:
            tcBorders.remove(existing)
    for side, sz in (("top", top), ("bottom", bottom)):
        el = OxmlElement(f"w:{side}")
        if sz:
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), str(sz))
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), "000000")
        else:
            el.set(qn("w:val"), "none")
        tcBorders.append(el)
    for side in ("left", "right"):
        el = OxmlElement(f"w:{side}")
        el.set(qn("w:val"), "none")
        tcBorders.append(el)


def _set_cell_margins(cell, top=70, bottom=70, left=100, right=100):
    tcPr = cell._tc.get_or_add_tcPr()
    tcMar = tcPr.find(qn("w:tcMar"))
    if tcMar is not None:
        tcPr.remove(tcMar)
    tcMar = parse_xml(
        f'<w:tcMar {nsdecls("w")}>'
        f'<w:top w:w="{top}" w:type="dxa"/>'
        f'<w:bottom w:w="{bottom}" w:type="dxa"/>'
        f'<w:left w:w="{left}" w:type="dxa"/>'
        f'<w:right w:w="{right}" w:type="dxa"/>'
        f"</w:tcMar>"
    )
    tcPr.append(tcMar)


def _set_cell_width_twips(cell, twips):
    tcPr = cell._tc.get_or_add_tcPr()
    tcW = tcPr.find(qn("w:tcW"))
    if tcW is None:
        tcW = OxmlElement("w:tcW")
        tcPr.append(tcW)
    tcW.set(qn("w:w"), str(int(twips)))
    tcW.set(qn("w:type"), "dxa")


def _auto_col_widths(headers, rows, total_width_cm):
    weights = []
    for col_idx, h in enumerate(headers):
        max_len = max(len(str(h)), *(len(str(r[col_idx])) for r in rows)) if rows else len(str(h))
        weights.append(max(max_len, 4))
    total_w = sum(weights)
    return [round(total_width_cm * w / total_w, 2) for w in weights]


def add_three_line_table(
    doc,
    headers,
    rows,
    caption_text,
    col_widths_cm=None,
    total_width_cm=16.0,
    seq_num=1,
    note=None,
    col_aligns=None,
):
    """插入国标三线表（上方五号居中 SEQ Table 题注、1.5 pt 顶底线、0.75 pt 栏目线、fixed 列宽、防拆行）。"""
    cap = doc.add_paragraph()
    cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
    cap.paragraph_format.space_before = Pt(6)
    cap.paragraph_format.space_after = Pt(4)
    cap.paragraph_format.line_spacing = 1.15
    cap.paragraph_format.keep_with_next = True
    add_styled_run(cap, "表 ", size_pt=10.5)
    add_field(cap, r"SEQ Table \* ARABIC", str(seq_num), size_pt=10.5)
    add_styled_run(cap, " " + caption_text.strip(), size_pt=10.5)

    ncols = len(headers)
    widths_cm = list(col_widths_cm) if col_widths_cm else _auto_col_widths(headers, rows, total_width_cm)
    widths_twips = [int(round(w / 2.54 * 1440)) for w in widths_cm]
    total_twips = sum(widths_twips)

    table = doc.add_table(rows=1 + len(rows), cols=ncols)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False

    tblPr = table._tbl.tblPr
    for tag in ("w:tblW", "w:tblLayout", "w:tblBorders"):
        old = tblPr.find(qn(tag))
        if old is not None:
            tblPr.remove(old)

    tblW = OxmlElement("w:tblW")
    tblW.set(qn("w:w"), str(total_twips))
    tblW.set(qn("w:type"), "dxa")
    tblPr.append(tblW)

    tblLayout = OxmlElement("w:tblLayout")
    tblLayout.set(qn("w:type"), "fixed")
    tblPr.append(tblLayout)

    tblBorders = parse_xml(
        f'<w:tblBorders {nsdecls("w")}>'
        '<w:top w:val="single" w:sz="12" w:space="0" w:color="000000"/>'
        '<w:bottom w:val="single" w:sz="12" w:space="0" w:color="000000"/>'
        '<w:left w:val="none"/>'
        '<w:right w:val="none"/>'
        '<w:insideH w:val="none"/>'
        '<w:insideV w:val="none"/>'
        "</w:tblBorders>"
    )
    tblPr.append(tblBorders)

    # 显式重写 tblGrid
    tblGrid = table._tbl.tblGrid
    for gc in list(tblGrid):
        tblGrid.remove(gc)
    for tw in widths_twips:
        gc = OxmlElement("w:gridCol")
        gc.set(qn("w:w"), str(tw))
        tblGrid.append(gc)

    align_map = {
        "left": WD_ALIGN_PARAGRAPH.LEFT,
        "center": WD_ALIGN_PARAGRAPH.CENTER,
        "right": WD_ALIGN_PARAGRAPH.RIGHT,
    }

    # 表头行（跨页重复 + 不可拆分 + 1.5 pt 顶线 + 0.75 pt 栏目线）
    hdr_row = table.rows[0]
    trPr = hdr_row._tr.get_or_add_trPr()
    trPr.append(OxmlElement("w:tblHeader"))
    trPr.append(OxmlElement("w:cantSplit"))
    for j, text in enumerate(headers):
        cell = hdr_row.cells[j]
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        _set_cell_width_twips(cell, widths_twips[j])
        _set_cell_margins(cell, top=80, bottom=80, left=80, right=80)
        _set_cell_borders(cell, top=12, bottom=6)
        p = cell.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.1
        add_styled_run(p, text, east_asia="SimHei", size_pt=10.5, bold=True)

    # 数据行（不可拆分，末行加 1.5 pt 底线）
    last_idx = len(rows) - 1
    for i, row_vals in enumerate(rows):
        row = table.rows[i + 1]
        rPr = row._tr.get_or_add_trPr()
        rPr.append(OxmlElement("w:cantSplit"))
        for j, val in enumerate(row_vals):
            cell = row.cells[j]
            cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
            _set_cell_width_twips(cell, widths_twips[j])
            _set_cell_margins(cell, top=60, bottom=60, left=80, right=80)
            _set_cell_borders(cell, top=None, bottom=12 if i == last_idx else None)
            p = cell.paragraphs[0]
            align_key = col_aligns[j] if col_aligns and j < len(col_aligns) else "center"
            p.alignment = align_map.get(align_key, WD_ALIGN_PARAGRAPH.CENTER)
            p.paragraph_format.space_before = Pt(0)
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = 1.1
            add_styled_run(p, val, east_asia="SimSun", size_pt=10.5)

    if note:
        np_ = doc.add_paragraph()
        np_.alignment = WD_ALIGN_PARAGRAPH.LEFT
        np_.paragraph_format.space_before = Pt(4)
        np_.paragraph_format.space_after = Pt(8)
        np_.paragraph_format.line_spacing = 1.15
        add_styled_run(np_, note.strip(), size_pt=9, color_hex="444444")
    else:
        spacer = doc.add_paragraph()
        spacer.paragraph_format.space_before = Pt(0)
        spacer.paragraph_format.space_after = Pt(4)
    return table


def add_markdown_body(doc, md_text, on_fig=None, on_table=None, fig_trigger="图 1", table_trigger="表 1"):
    """解析标准 Markdown（# 题名 / ## 一级标题 / ### 二级标题 / 普通段落）并自动在引用后嵌入图和表。"""
    fig_inserted = False
    table_inserted = False
    blocks = [b.strip() for b in md_text.replace("\r\n", "\n").split("\n\n") if b.strip()]
    for block in blocks:
        lines = [ln.strip() for ln in block.split("\n") if ln.strip()]
        if not lines:
            continue
        first = lines[0]
        if first.startswith("# "):
            add_title(doc, first[2:].strip())
            continue
        if first.startswith("## "):
            add_heading_cn(doc, first[3:].strip(), level=1)
            continue
        if first.startswith("### "):
            add_heading_cn(doc, first[4:].strip(), level=2)
            continue
        if first.startswith("|") and len(lines) >= 2 and "---" in lines[1]:
            # 跳过 Markdown 占位表格，由 on_table 渲染为国标三线表
            continue
        para_text = "".join(lines) if all(not ln.startswith(("-", "*")) for ln in lines) else " ".join(lines)
        add_body(doc, para_text)
        if on_fig and not fig_inserted and fig_trigger in para_text:
            on_fig(doc)
            fig_inserted = True
        if on_table and not table_inserted and table_trigger in para_text:
            on_table(doc)
            table_inserted = True
    if on_fig and not fig_inserted:
        on_fig(doc)
    if on_table and not table_inserted:
        on_table(doc)
