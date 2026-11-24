# Visio 框图生成器（按比例排版版）
# 全图以“字”为单位计量，1 em = 一个正文字高。字占图宽的比例恒为 1/pageW_em，不随文案长度漂移。
# 用法：& ([scriptblock]::Create((Get-Content build.ps1 -Raw -Encoding UTF8))) -Config .\fig.json -Out .\_figures
param(
  [string]$Config = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'

$here = Join-Path $HOME '.gemini\config\plugins\gemini-workflow\skills\visio-figure'
if ($MyInvocation.MyCommand.Path) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $Config) { $Config = Join-Path $here 'example.json' }
if (-not (Test-Path $Config)) { throw "找不到配置：$Config" }
$cfg = Get-Content $Config -Raw -Encoding UTF8 | ConvertFrom-Json

if ($Out) { $outDir = $Out } else { $outDir = Join-Path (Get-Location).Path '_figures' }
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }
$name = $cfg.name
$log = Join-Path $outDir "$name.log"
function L($m) { Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $m) -Encoding UTF8 }
Set-Content -Path $log -Value '' -Encoding UTF8

# ---------------- 比例表：单位是 em，改这里等于改风格 ----------------
$BODY_PT   = 24.0      # 基准字号，只影响出图分辨率，不影响观感比例
$TITLE_EM  = 1.15      # 标题 = 1.15 个正文
$LINE_EM   = 1.30      # 行高
$BOXH_EM   = 2.85      # 单行文字框高
$BOX_PAD   = 0.75      # 框内左右留白合计，0.375 每侧
$COLGAP_EM = 0.45      # 列间净空
$ROWGAP_EM = 0.98      # 行间净空
$BAND_EM   = 4.05      # 左侧层名色带宽
$BANDGAP_EM = 0.30     # 色带与第一列之间
$MARGIN_EM = 0.75      # 左右外边距
$TOP_EM    = 0.42      # 图顶到标题
$TITLEH_EM = 1.26      # 标题带高
$TITLEGAP_EM = 0.42    # 标题到第一行
$BOT_EM    = 0.60      # 最下沿留白
$WRAP_AT   = 5         # 超过这个字数折行，不让字缩小
$PAD_RATIO = 0.045     # 导出后四边补白比例
$OUT_W     = 1400      # 成品 PNG 宽度 px
$SC_RES    = 3.0       # 出图分辨率倍率

$C_EDGE  = 'RGB(140,156,174)'
$C_FILL  = 'RGB(248,250,252)'
$C_ACC   = 'RGB(219,232,246)'
$C_TXT   = 'RGB(28,36,46)'
$C_BGFIL = 'RGB(226,235,244)'
$C_LBL   = 'RGB(32,44,58)'
$C_ARR   = 'RGB(96,110,128)'
$C_TTL   = 'RGB(18,26,36)'
$FONT    = '"微软雅黑"'

$rows = @($cfg.rows)
$nRow = $rows.Count
if ($nRow -lt 1) { throw 'config rows 为空' }
foreach ($r in $rows) { if (@($r.items).Count -ne 3) { throw "每行必须 3 个块，当前 $($r.name) 是 $(@($r.items).Count) 个" } }

# ---------------- 文案折行：字不缩，框不挤 ----------------
$maxLineLen = 0
$maxLines = 1
foreach ($r in $rows) {
  foreach ($it in $r.items) {
    $nLines = if ($it.Length -gt $WRAP_AT) { 2 } else { 1 }
    if ($nLines -gt $maxLines) { $maxLines = $nLines }
    $per = if ($nLines -eq 2) { [math]::Min(4, $it.Length - 2) } else { $it.Length }
    if ($per -gt $maxLineLen) { $maxLineLen = $per }
  }
}
$boxW_em  = [math]::Max($maxLineLen + $BOX_PAD, 4.75)   # 4.75 em 是四字标签的下限，各图框宽保持一致
$boxH_em  = $BOXH_EM + ($maxLines - 1) * $LINE_EM
$rowsH_em = $nRow * $boxH_em + ($nRow - 1) * $ROWGAP_EM
$pageW_em = 2 * $MARGIN_EM + $BAND_EM + $BANDGAP_EM + 3 * $boxW_em + 2 * $COLGAP_EM
$pageH_em = $BOT_EM + $rowsH_em + $TITLEGAP_EM + $TITLEH_EM + $TOP_EM

$ratioW = 1.0 / $pageW_em
$ratioH = 1.0 / $pageH_em
L ("name={0} rows={1} 每个模块最多 {2} 字 {3} 行 -> 框 {4}x{5} em，图 {6}x{7} em" -f $name, $nRow, $maxLineLen, $maxLines, $boxW_em, $boxH_em, [math]::Round($pageW_em,2), [math]::Round($pageH_em,2))
L ("正文占图宽 {0:P1}，占图高 {1:P1}；标题放大 {2} 倍" -f $ratioW, $ratioH, $TITLE_EM)
if ($ratioH -lt 0.055) { L "WARN 字占图高低于 5.5%，行数太多，减行或拆图" }
if ($pageW_em -gt 26) { L "WARN 图宽超过 26 em，横向太散，考虑改成两列或者拆图" }

$U = ($BODY_PT / 72.0) * $SC_RES    # 英寸 / em
$bodyPtU = $BODY_PT * $SC_RES
$titlePtU = $BODY_PT * $TITLE_EM * $SC_RES

$xBand = $MARGIN_EM
$xBox0 = $MARGIN_EM + $BAND_EM + $BANDGAP_EM
$xBoxN = $xBox0 + 3 * $boxW_em + 2 * $COLGAP_EM
$yTitle1 = $pageH_em - $TOP_EM
$yTitle0 = $yTitle1 - $TITLEH_EM
$yTop = $yTitle0 - $TITLEGAP_EM

$colCx = @()
for ($i = 0; $i -lt 3; $i++) { $colCx += ($xBox0 + $boxW_em / 2 + $i * ($boxW_em + $COLGAP_EM)) }

# ---------------- 画 ----------------
Get-Process VISIO -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1
$app = New-Object -ComObject Visio.Application
$app.Visible = 0
$app.AlertResponse = 7
$doc = $app.Documents.Add('')
$pg = $doc.Pages.Item(1)
$pg.PageSheet.CellsU('PageWidth').FormulaU = "$($pageW_em * $U) in"
$pg.PageSheet.CellsU('PageHeight').FormulaU = "$($pageH_em * $U) in"
L ("page {0} x {1} in" -f [math]::Round($pageW_em * $U, 2), [math]::Round($pageH_em * $U, 2))

function Set-Type($shp, $pt, $clr, $bold) {
  $shp.CellsU('Char.Size').FormulaU = "$pt pt"
  $shp.CellsU('Char.Font').FormulaU = $FONT
  $shp.CellsU('Char.Color').FormulaU = $clr
  if ($bold) { $shp.CellsU('Char.Style').FormulaU = '1' }
  $shp.CellsU('Para.HorzAlign').FormulaU = '1'
  $shp.CellsU('VerticalAlign').FormulaU = '1'
}

$ttl = $pg.DrawRectangle(($xBand * $U), ($yTitle0 * $U), ($xBoxN * $U), ($yTitle1 * $U))
$ttl.Text = $cfg.title
Set-Type $ttl $titlePtU $C_TTL $true
$ttl.CellsU('Para.HorzAlign').FormulaU = '0'
$ttl.CellsU('LinePattern').FormulaU = '0'
$ttl.CellsU('FillPattern').FormulaU = '0'
L 'title'

for ($ri = 0; $ri -lt $nRow; $ri++) {
  $row = $rows[$ri]
  $cy = $yTop - $boxH_em / 2 - $ri * ($boxH_em + $ROWGAP_EM)

  $bd = $pg.DrawRectangle(($xBand * $U), (($cy - $boxH_em / 2) * $U), (($xBand + $BAND_EM) * $U), (($cy + $boxH_em / 2) * $U))
  $bd.Text = $row.name
  Set-Type $bd $bodyPtU $C_LBL $true
  $bd.CellsU('FillForegnd').FormulaU = $C_BGFIL
  $bd.CellsU('LinePattern').FormulaU = '0'
  $bd.CellsU('Rounding').FormulaU = "$(0.07 * $SC_RES) in"

  for ($ci = 0; $ci -lt 3; $ci++) {
    $cx = $colCx[$ci]
    $txt = $row.items[$ci]
    if ($txt.Length -gt 10) { L "WARN 标签过长：$txt" }
    $bx = $pg.DrawRectangle((($cx - $boxW_em / 2) * $U), (($cy - $boxH_em / 2) * $U), (($cx + $boxW_em / 2) * $U), (($cy + $boxH_em / 2) * $U))
    $bx.Text = $txt
    Set-Type $bx $bodyPtU $C_TXT $false
    if ($row.accent) { $bx.CellsU('FillForegnd').FormulaU = $C_ACC } else { $bx.CellsU('FillForegnd').FormulaU = $C_FILL }
    $bx.CellsU('LineColor').FormulaU = $C_EDGE
    $bx.CellsU('LineWeight').FormulaU = "$(0.1 * $SC_RES) pt"
    $bx.CellsU('Rounding').FormulaU = "$(0.07 * $SC_RES) in"
  }
  L "row $($row.name)"
}

$arrowLen = $ROWGAP_EM - 0.20
for ($ri = 0; $ri -lt $nRow - 1; $ri++) {
  $bottomEdge = $yTop - $boxH_em - $ri * ($boxH_em + $ROWGAP_EM)
  $y_from = $bottomEdge - 0.10
  $y_to = $y_from - $arrowLen
  foreach ($cx in $colCx) {
    $ln = $pg.DrawLine(($cx * $U), ($y_from * $U), ($cx * $U), ($y_to * $U))
    $ln.CellsU('EndArrow').FormulaU = '4'
    $ln.CellsU('EndArrowSize').FormulaU = '2'
    $ln.CellsU('LineWeight').FormulaU = "$(0.12 * $SC_RES) pt"
    $ln.CellsU('LineColor').FormulaU = $C_ARR
  }
}
L 'arrows'

$vsdx = Join-Path $outDir "$name.vsdx"
$rawPng = Join-Path $outDir "$name`_raw.png"
$pdf = Join-Path $outDir "$name.pdf"
if (Test-Path $vsdx) { Remove-Item $vsdx -Force }
if (Test-Path $rawPng) { Remove-Item $rawPng -Force }
$doc.SaveAs($vsdx)
$pg.Export($rawPng)
L 'png'
try { $doc.ExportAsFixedFormat(1, $pdf, 1, 0); L 'pdf' } catch { L "pdf ERR: $($_.Exception.Message)" }
$doc.Close()
$app.Quit()

# ---------------- 补白 + 下采样 ----------------
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($rawPng)
$px = [int]($src.Width * $PAD_RATIO)
$py = [int]($src.Height * $PAD_RATIO)
$bmp = New-Object System.Drawing.Bitmap(($src.Width + 2 * $px), ($src.Height + 2 * $py))
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$g.DrawImage($src, $px, $py, $src.Width, $src.Height)
$g.Dispose()
$padPath = Join-Path $outDir "$name`_pad.png"
$bmp.Save($padPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose(); $src.Dispose()

$s2 = [System.Drawing.Image]::FromFile($padPath)
$tw = $OUT_W
$th = [int]($s2.Height * $tw / $s2.Width)
$fin = New-Object System.Drawing.Bitmap($tw, $th)
$g2 = [System.Drawing.Graphics]::FromImage($fin)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g2.Clear([System.Drawing.Color]::White)
$g2.DrawImage($s2, 0, 0, $tw, $th)
$g2.Dispose()
$finalPng = Join-Path $outDir "$name.png"
$fin.Save($finalPng, [System.Drawing.Imaging.ImageFormat]::Png)
$fin.Dispose(); $s2.Dispose()
Remove-Item $padPath -Force

L ("done {0}x{1}，正文约 {2}px 高，标题约 {3}px" -f $tw, $th, [int]($th * $ratioH), [int]($th * $TITLE_EM / $pageH_em))
Get-ChildItem (Join-Path $outDir "$name*") | Select-Object Name, Length | Format-Table -AutoSize | Out-String
