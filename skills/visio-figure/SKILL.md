---
name: visio-figure
description: 用 Visio COM 出框图、流程图、架构图。整图以字（em）为单位排版，字号按最终插图宽度锁死，导出后按比例补白，产出 vsdx、PNG、PDF 三件套，并附一个量像素的自检脚本。适用于系统组成图、技术方案框图、流程示意图的从零生成，也用于按既有内容重排。
---

# 出图

这套东西是用户逐版挑出来的。他一眼看出来的是字太小和空白太多，别的都能商量，这两条不能动。

## 跑一次

在项目目录里跑，配置写在项目里，脚本从技能目录调。注意调用 Visio COM 需要本机桌面环境权限（如在沙箱中受限需申请沙箱外执行）。

```powershell
$sk  = Join-Path $HOME '.gemini\config\plugins\gemini-workflow\skills\visio-figure'
$cfg = '.\fig_组成.json'          # 自己写，格式见下
Get-Process VISIO -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
$sb = [scriptblock]::Create((Get-Content "$sk\build.ps1" -Raw -Encoding UTF8))
& $sb -Config $cfg -Out '.\_figures'
```

不传 `-Out` 就落在当前目录的 `_figures\`。必须用 `[scriptblock]::Create` 再调用，直接 `Invoke-Expression` 拿不到参数，报错也只剩一行。

产物四个同名文件。`<name>.png` 是成品，宽度固定 1400 px。`<name>.pdf` 是矢量版，插 LaTeX 用这个。`<name>.vsdx` 是源文件，可以拿去改。`<name>_raw.png` 是导出原图，没补白，别直接用。`<name>.log` 里记了这次的换算结果。

## 字号按比例

1 em 等于一个正文字高，整张图的尺寸都写成 em。这样正文占图宽恒为 1/pageW_em，跟文案长度、行数、页面设置都无关。

四字标签下正文占图宽 4.8%，输出 1400 px 时正文 66 px 高，图 1400×868。六字标签折成两行，图变高到 1400×1140，正文还是 66 px。

页面上的绝对 pt 只影响导出分辨率，不是风格参数。`$BODY_PT = 24` 配 `$SC_RES = 3` 是为了 1 em = 1 in，改它只改清晰度。

## 折行，不缩字

标签超过五个字由 Visio 按框宽自动折行，六字断成 4+2。图变高，字不动。

别手工往文案里插换行。插了之后 Visio 把整段当一段重排，文字整体靠左，实测左内边距 11 px、右 45 px，看着像排歪了。这个错犯过一次，`measure.py` 里专门留了这项检查。

字占图高低于 5.5% 时（行数堆太多）脚本写 WARN。这时候减行或者拆图，不要调字号。

## 留白

`Page.Export` 导的是整页，页边距会一起进图，比例随图幅漂。所以让内容铺满页面，导出后用 System.Drawing 按 4.5% 补一圈白，再双三次下采样到 1400 px。实测左右留白 93 到 98 px。

## 版式常量

在 `build.ps1` 顶部，单位 em。

| 项 | 值 | 说明 |
| --- | --- | --- |
| 框宽 | 4.75 | 四字标签的下限，短标签也按这个宽，各图保持一致 |
| 单行框高 | 2.85 | 每多一行加 1.3 |
| 行间 | 0.98 | 箭头在这条缝里 |
| 列间 | 0.45 | |
| 左侧色带 | 4.05 | 放层名，圆角，无边框 |
| 左右外边距 | 0.75 | |
| 标题 | 1.15 em 粗体 | 必须比正文大，早先有一版倒置过 |
| 箭头线 | 0.12 em | |

## 配置

```json
{
  "name": "组成",
  "title": "任务系统总体组成",
  "rows": [
    { "name": "应用层", "accent": false, "items": ["任务规划", "态势显示", "效果评估"] },
    { "name": "服务层", "accent": true,  "items": ["数据融合", "模型解算", "指令分发"] },
    { "name": "数据层", "accent": false, "items": ["观测数据", "模型参数", "日志记录"] }
  ]
}
```

`name` 决定文件名。每行三个块，行数随意，箭头自动连。`accent` 为 true 的那行填色重一点，一般放中间层。文案填术语原名，别为了字数改词。

技能目录下有 `example.json` 和 `example_long.json` 两个能直接跑的样例。

## 自检

出图之后量一遍，不要凭感觉。

```powershell
python "$sk\measure.py" .\_figures\组成.png
```

它报外围留白是否对称、每个框的左右内边距、每行文字的高度。判据是同一张图里各框内边距相差不超过 6 px，正文行高一致。不居中的框会直接标出来。

同时用 `read_file` 看图，或者通过 `formation_review` 附带图片路径让 GPT Sol 审图，别凭空说“看起来不错”。用户看一眼才算数。

## COM 的坑

PowerShell 变量名大小写不敏感，`$band` 和 `$BAND` 是同一个变量。颜色常量被图形对象覆盖之后报的错是 `Unable to cast COM object`，跟真正的原因没关系。所以常量统一 `$C_` 前缀，缩放用 `$SC`（`$S` 会被函数参数里的 `$s` 吃掉）。

`Page.Drop` 第一个参数必须传母版对象。传名字会报 `Cannot convert the "X" value of type "string" to type "Object"`。

保存过的 vsdx 不要在同一次会话里重开再改，会挂死。每张图一次建完，改就整条重跑，跑前杀 VISIO 再等两秒。

主题改不了。`ThemeIndex` 0 到 30 都能设，导出字节完全一样，形状一直保留 `FillForegnd = THEMEVAL()`。配色只能逐个形状写死。

## 素材库（可选）

如需扩展模具，可将 `bhdicaire/visioStencils` 稀疏检出到本地目录（例如 `<workspace>\_visio_stencils`），只拉取 `Stencils\Methodologies`、`Stencils\IT Generic`、`Templates\Methodologies`（约 103 MB，含 BPMN 2、ArchiMate 3、C4）。

```powershell
$st = $app.Documents.OpenEx($path, 64)   # 64 = 只读
$m  = $st.Masters.Item($i)
$shp = $pg.Drop($m, $x * $SC, $y * $SC)
```

要更多模具就增量加，`git -C <dir> sparse-checkout add "Stencils/xxx"`，别整库拉，那是 6.4 GB。

## 验收

用户认的是这个观感，改版式的时候盯住四件事：字占图宽 4.8% 上下、标题比正文大一级、四边留白对称、**图内零说明小字**。这四条一破就等于重做。

## 硬红线：图内严禁说明小字

- 框内只写核心名词或短语（尽量 ≤ 8 字），不塞多行解释、括号注释或英文副标题。
- 禁止在图底加 `注：...`、图内加灰色小字说明、箭头上挂长句、角落贴装饰性角标。解释性内容全部写进正文或图题。

## 复杂拓扑图分流（非三列分层图）

`build.ps1` 的 JSON 模板只适合“分层框图 / 系统总体组成图”。遇到**闭环反馈、分支汇聚、跨层调用、泳道图**等复杂拓扑，禁止硬塞进三列模板：

- **需交付 `.vsdx`（如项目报告流程图）**：按同一套 em 字号比例与配色常量写专用 Visio COM 脚本（或生成基础节点后在 Visio 中手动微调关键连线），同样过 `measure.py` 验留白与居中。
- **不强制 `.vsdx`（如论文/方案草图）**：改用纯矢量 SVG（严格对齐网格、正交圆角折线、≤ 3 个低饱和专业色、图内零说明小字），高清渲染为 600 dpi PNG + 矢量 PDF。
