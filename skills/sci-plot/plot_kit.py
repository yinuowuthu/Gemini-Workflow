#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""科研数据图（matplotlib）规范化绘制工具库。

封装 sci-plot 的高频基础配置：
- 物理尺寸锁死（厘米 -> 英寸）
- Times New Roman + SimSun 零缺字警告、零粗体警告中英文混排配置
- Okabe-Ito 色盲友好配色与线型/标记组合
- 去上/右边框、内向刻度、极浅灰虚线网格、规范子图编号 (a)(b)
- 600 dpi PNG + 矢量 PDF 双格式落盘
"""

from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib as mpl
import matplotlib.pyplot as plt

__all__ = [
    "OKABE_ITO",
    "LINE_STYLES",
    "MARKERS",
    "setup_sci_style",
    "create_figure",
    "style_axes",
    "save_figure",
]

OKABE_ITO = ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9"]
LINE_STYLES = ["-", "--", "-.", ":"]
MARKERS = ["o", "s", "^", "D", "v", "P"]


def setup_sci_style(base_size=10.5):
    """配置中文宋体 + 西文 Times New Roman、STIX 数学字体与学术坐标轴样式（0 缺字/粗体警告，贴合 Word 五号清晰阅读字号）。"""
    mpl.rcParams.update({
        "font.family": ["Times New Roman", "SimSun", "DejaVu Sans"],
        "mathtext.fontset": "stix",
        "axes.unicode_minus": False,
        "font.size": base_size,
        "axes.labelsize": base_size + 0.5,
        "axes.titlesize": base_size + 1.0,
        "xtick.labelsize": base_size - 0.5,
        "ytick.labelsize": base_size - 0.5,
        "legend.fontsize": base_size - 0.5,
        "axes.linewidth": 0.9,
        "lines.linewidth": 1.6,
        "lines.markersize": 5.5,
        "xtick.direction": "in",
        "ytick.direction": "in",
        "xtick.major.width": 0.9,
        "ytick.major.width": 0.9,
        "savefig.dpi": 600,
        "savefig.bbox": "tight",
        "savefig.pad_inches": 0.04,
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
    })


def create_figure(width_cm=15.0, height_cm=6.5, nrows=1, ncols=1, **kwargs):
    """按最终排版物理宽度（cm）创建画布并自动应用科研样式。"""
    setup_sci_style()
    figsize = (width_cm / 2.54, height_cm / 2.54)
    fig, axes = plt.subplots(nrows=nrows, ncols=ncols, figsize=figsize, **kwargs)
    if ncols > 1:
        fig.subplots_adjust(wspace=0.38)
    return fig, axes


def style_axes(ax, xlabel="", ylabel="", panel_label="", grid=True, top_right_off=True):
    """统一学术子图外观：去上/右边框、浅灰虚线网格、坐标轴标题与可选 (a)/(b) 子图号。"""
    if top_right_off:
        ax.spines["top"].set_visible(False)
        ax.spines["right"].set_visible(False)
    if xlabel:
        ax.set_xlabel(xlabel)
    if ylabel:
        ax.set_ylabel(ylabel)
    if grid:
        ax.grid(True, linestyle="--", linewidth=0.5, alpha=0.25, color="#888888")
        ax.set_axisbelow(True)
    if panel_label:
        # 仅使用 Times New Roman 粗体绘制纯 ASCII 子图编号，避免 SimSun 无粗体警告
        ax.text(
            -0.14,
            1.04,
            panel_label,
            transform=ax.transAxes,
            fontsize=11.0,
            fontweight="bold",
            fontfamily="Times New Roman",
            va="bottom",
            ha="left",
        )
    return ax


def save_figure(fig, out_dir, stem, dpi=600):
    """同时导出 600 dpi PNG 与矢量 PDF，返回 (png_path, pdf_path)。"""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    png_path = out / f"{stem}.png"
    pdf_path = out / f"{stem}.pdf"
    fig.savefig(png_path, dpi=dpi, facecolor="white", bbox_inches="tight", pad_inches=0.04)
    fig.savefig(pdf_path, format="pdf", facecolor="white", bbox_inches="tight", pad_inches=0.04)
    plt.close(fig)
    return png_path, pdf_path
