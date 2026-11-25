---
name: sci-plot
description: 论文与技术报告的科研数据图（matplotlib 曲线图、柱状图、误差棒图、箱线图、热力图）规范化生成与自检。按最终排版物理宽度锁死尺寸与字号，解决中英文字体混排乱码，输出 300+ dpi PNG 与矢量 PDF，适用于中文期刊、学位论文与工程测试报告的数据可视化。
---

# 科研数据图规范（matplotlib）

本技能管实验数据图（曲线、柱状、散点、误差棒、热力图、子图拼排）；系统组成图、流程图、架构图走 `visio-figure`。

## 1. 物理尺寸与字号锁死（核心原则）

不要画一张超大画布再靠 Word 缩小，否则字号和线宽都会失真。直接按最终插入宽度建画布：

- **双栏单图 / 窄图**：宽度 `8.5 cm`（`3.35 in`），高度 `6.0～6.8 cm`（`2.36～2.68 in`）。
- **单栏通栏图 / 双子图并排**：宽度 `15.0～17.0 cm`（`5.9～6.7 in`），高度 `6.0～8.0 cm`（`2.36～3.15 in`）。
- **字号对应最终印刷大小（贴合 Word 五号清晰阅读，避免插入后偏小）**：
  - 坐标轴标题：10.5～11.5 pt（五号偏大）
  - 刻度标签与图例：9.5～10.5 pt
  - 子图编号 `(a)` `(b)`：10.5～11.0 pt 粗体，位于子图左上角或下方居中，全文统一

## 2. 中英文字体与负号配置

中文宋体（SimSun）配西文与数字 Times New Roman，数学公式用 STIX 字体，避免中文方框和负号乱码：

```python
import matplotlib as mpl
import matplotlib.pyplot as plt

mpl.rcParams.update({
    "font.family": "serif",
    "font.serif": ["Times New Roman", "SimSun"],
    "mathtext.fontset": "stix",
    "axes.unicode_minus": False,
    "font.size": 9,
    "axes.labelsize": 9.5,
    "axes.titlesize": 10,
    "xtick.labelsize": 8.5,
    "ytick.labelsize": 8.5,
    "legend.fontsize": 8.5,
    "axes.linewidth": 0.8,
    "lines.linewidth": 1.4,
    "lines.markersize": 4.5,
    "xtick.direction": "in",
    "ytick.direction": "in",
    "xtick.major.width": 0.8,
    "ytick.major.width": 0.8,
    "savefig.dpi": 600,
    "savefig.bbox": "tight",
    "savefig.pad_inches": 0.04,
})
```

## 3. 版式与配色规范

1. **学术简洁风格**：去掉上边框与右边框（`ax.spines["top"].set_visible(False)`，`ax.spines["right"].set_visible(False)`），或保留全框配内向刻度，同一篇论文全文统一。
2. **坐标轴规范**：必须写明“物理量名称 / 单位”或“物理量名称 (单位)”，全文统一；数值与单位格式遵循 `cn-academic-docx`（如 `时间 / s`、`误差 / mm`、`频率 / MHz`）。
3. **色盲友好与黑白打印可区分**：
   - 推荐 Okabe-Ito 配色：`["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9"]`。
   - 多条曲线**同时区分线型与标记**（实线/虚线/点划线 + 圆/方/三角），确保黑白打印依然能分辨。
4. **网格与图例**：辅助网格仅用极浅灰虚线（`alpha=0.25, linestyle="--"`）；图例去重框（`frameon=False`）或半透明白底，绝不遮挡数据曲线或误差棒。
5. **不写图内大标题**：论文和 Word 报告已有下方图题（如“图 3 不同算法跟踪误差对比”），单图不重复加 `ax.set_title`，多子图仅标 `(a)` `(b)` 或简短子图名。
6. **严禁图内说明小字（硬红线）**：
   - 禁止在图内添加任何解释性长句、副标题、底部 `注：...`、括号补充说明、装饰性结论框或满图柱顶数值标注；
   - 图内只保留必要元素：坐标轴「物理量 / 单位」、刻度、简洁图例、必要子图编号 `(a)(b)`，以及极少数确需指出的关键拐点/阈值短标签（≤ 6 字）；
   - 所有背景解释、百分比拆解、方法说明一律回归正文或下方图题，保持画面干净克制。

## 4. 内置绘图库、导出与验收

- **内置工具库 `plot_kit.py`**（位于 `~/.gemini/config/plugins/gemini-workflow/skills/sci-plot/`，沙箱内可直接 `import plot_kit`）：封装 `OKABE_ITO`、`setup_sci_style`、`create_figure(width_cm, height_cm, nrows, ncols)`、`style_axes(ax, xlabel, ylabel, panel_label)`、`save_figure(fig, out_dir, stem, dpi=600)`，自带 Times New Roman + SimSun 零缺字/零粗体警告配置与双格式导出。

1. **双格式落盘**：同时保存 `<name>.png`（`dpi=600`，插 Word，至少 300 dpi）与 `<name>.pdf`（矢量图，插 LaTeX），数据脚本同时把关键统计量打印或写入 `_work/` JSON 供正文核对。
2. **必须实际审图**：出图后必须用 `read_file` 看 PNG，或通过 `formation_review(images=[...])` 让独立审查者看图。重点查五项：
   - 中文和负号是否正常渲染；
   - 坐标轴物理量与单位是否齐全；
   - 图例、刻度文字、误差棒是否相互遮挡或裁切；
   - 缩放到论文实际栏宽时字号是否清晰；
   - 图上数字与正文/数据表口径是否完全一致；
   - **图内零说明小字**：无多余注释框、无副标题、无底部小字备注。
