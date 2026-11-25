#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Word (.docx) 一键转 PDF 并逐页渲染为 PNG，用于 Stage 4 版面目检。

用法：
  python docx_render.py 报告.docx [--out-dir _work/pages] [--dpi 150]

说明：
  - Windows 优先通过 PowerShell Word COM 无弹窗导出 PDF；
  - 若无 Word，则自动兜底调用 LibreOffice (soffice --headless)；
  - 使用 PyMuPDF (fitz) 将 PDF 逐页渲染为 page_01.png, page_02.png...
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass


def convert_docx_to_pdf_word_com(docx_path: Path, pdf_path: Path) -> bool:
    if os.name != "nt":
        return False
    ps = shutil.which("powershell") or shutil.which("powershell.exe")
    if not ps:
        return False
    src = str(docx_path.resolve()).replace("'", "''")
    dst = str(pdf_path.resolve()).replace("'", "''")
    script = (
        "$ErrorActionPreference = 'Stop'; "
        "$word = $null; $doc = $null; "
        "try { "
        "$word = New-Object -ComObject Word.Application; "
        "$word.Visible = $false; "
        "$word.DisplayAlerts = 0; "
        f"$doc = $word.Documents.Open('{src}', $false, $true); "
        "$doc.Fields.Update() | Out-Null; "
        f"$doc.ExportAsFixedFormat('{dst}', 17); "
        "} finally { "
        "if ($doc -ne $null) { $doc.Close($false) | Out-Null }; "
        "if ($word -ne $null) { $word.Quit() | Out-Null }; "
        "}"
    )
    res = subprocess.run(
        [ps, "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    return res.returncode == 0 and pdf_path.is_file() and pdf_path.stat().st_size > 0


def convert_docx_to_pdf_libreoffice(docx_path: Path, pdf_path: Path) -> bool:
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return False
    res = subprocess.run(
        [soffice, "--headless", "--convert-to", "pdf", "--outdir", str(pdf_path.parent.resolve()), str(docx_path.resolve())],
        capture_output=True,
        text=True,
        timeout=120,
    )
    generated = pdf_path.parent / (docx_path.stem + ".pdf")
    if res.returncode == 0 and generated.is_file():
        if generated.resolve() != pdf_path.resolve():
            shutil.move(str(generated), str(pdf_path))
        return True
    return False


def render_pdf_to_pngs(pdf_path: Path, out_dir: Path, dpi: int = 150):
    import pymupdf as fitz  # PyMuPDF

    pages = []
    doc = fitz.open(str(pdf_path))
    try:
        zoom = dpi / 72.0
        mat = fitz.Matrix(zoom, zoom)
        for idx, page in enumerate(doc, 1):
            pix = page.get_pixmap(matrix=mat, alpha=False)
            out_png = out_dir / f"page_{idx:02d}.png"
            pix.save(str(out_png))
            pages.append({
                "page": idx,
                "path": str(out_png.resolve()),
                "width": pix.width,
                "height": pix.height,
            })
    finally:
        doc.close()
    return pages


def main(argv=None):
    parser = argparse.ArgumentParser(description="将 .docx 导出 PDF 并逐页渲染 PNG 用于版面目检")
    parser.add_argument("docx", help="输入 Word 文件路径")
    parser.add_argument("--out-dir", default="", help="输出目录（默认与 docx 同目录下的 <stem>_pages）")
    parser.add_argument("--dpi", type=int, default=150, help="PNG 渲染 DPI（默认 150）")
    args = parser.parse_args(argv)

    docx_path = Path(args.docx).resolve()
    if not docx_path.is_file():
        print(f"ERROR: file not found: {docx_path}", file=sys.stderr)
        return 2

    out_dir = Path(args.out_dir).resolve() if args.out_dir else (docx_path.parent / f"{docx_path.stem}_pages")
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = out_dir / f"{docx_path.stem}.pdf"

    engine = ""
    if convert_docx_to_pdf_word_com(docx_path, pdf_path):
        engine = "word-com"
    elif convert_docx_to_pdf_libreoffice(docx_path, pdf_path):
        engine = "libreoffice"
    else:
        print("ERROR: failed to convert docx to pdf (neither Word COM nor LibreOffice succeeded)", file=sys.stderr)
        return 1

    pages = render_pdf_to_pngs(pdf_path, out_dir, dpi=args.dpi)
    summary = {
        "ok": True,
        "engine": engine,
        "docx": str(docx_path),
        "pdf": str(pdf_path),
        "page_count": len(pages),
        "pages": pages,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
