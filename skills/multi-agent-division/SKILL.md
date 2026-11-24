---
name: multi-agent-division
description: 多智能体分工、成本控制与低上下文协作规范。适用于多步骤科研与工程任务（改报告、回复审阅意见、改代码重跑、补资料），以及任何准备大量改代码或写长文之前的任务拆解、效率脚本调用与验收。
---

# 多智能体分工与成本控制

## 固定分工（全走官方 / 学校赠送额度，零中转）

| 阶段 / 角色 | 模型与渠道 | 执行方式与硬权限 | 职责 |
| --- | --- | --- | --- |
| 1. 主控与规划（Lead） | Antigravity 原生 Claude Opus | 主会话 / `formation_plan_lock` | 拆解任务、定口径和规格、锁死白名单与计划哈希、验收与汇报 |
| 2. 代码、数据与初稿 | Paratera `DeepSeek-V4.1-Flash-1017`（学校算力） | `formation_run` MCP（无 Shell、隔离区落盘） | 读白名单输入、写代码与脚本、出数据/表、写短段与初稿 |
| 3. 独立审查与审图（Review） | OpenAI 官方 ChatGPT Plus `gpt-6.2-sol` | `formation_review` MCP（`codex.cmd exec -s read-only` OS 级只读） | 独立核对原始需求、计划与隔离区产物、看图审图、独立复算；输出 `PASS` / `BLOCK` 闸门 |
| 4. 正式报告撰写 | Antigravity 原生 Gemini | `gemini-reporter` 受限子代理（仅 `read_file`/`write_file`/`edit_file`）或主会话切 Gemini | 仅在 `REVIEW_PASSED` 闸门解锁后，读取已审产物，按 `speak-human` 与 `cn-academic-docx` 出稿 |
| 备选调研 / 关键段落 | Paratera `Kimi-K3.1-Pro` | `formation_run` 的 `research`/`write` 角色 | 仅在需要深度资料分析时按需启用；输入务必压小，不派长文初稿 |

可直接完成的少量读写和配置修改由主控处理；需要独立交付或跨模型分工的任务必须走 `formation-pipeline` 技能中的硬权限管线。

## 怎么拆

派活模板见 [references/dispatch-template.md](./references/dispatch-template.md)。

1. **先定口径**：多个任务会共用同一数字、单位、分位数或时间窗口时，先写 `_work/spec_*.md`，所有任务显式引用它。
2. **明确白名单**：每单写清输入文件（绝对或工作区相对路径）、允许输出路径、禁止碰的文件、自检命令与判定标准。
3. **控制并发与粒度**：同时运行不超过 4 个并行节点；写入范围互不重叠才并行，生成类脚本保持单写入者。
4. **先备份再合并**：改动业务源文件前确认在 git 中或已备份；已定稿的批量字面替换优先用 `safe_patch.py`。

## 低上下文铁律与内置效率脚本

三个脚本已打包在本技能的 `scripts/` 目录（`~/.gemini/config/plugins/gemini-workflow/skills/multi-agent-division/scripts/`）：

1. **文档薄索引（`docx_index.py`）**：文档正文不进主会话。先跑 `python scripts/docx_index.py 报告.docx --out _work/index.md`，主会话只读索引，需要判断某一段时按索引单段取回。
2. **分节落盘（`section_writer.py`）**：长输出写一节存一节到 `_work/sections/<任务>/`（`init / put / status / next / assemble`），中途断了最多丢一节。验收先跑 `status` 查盘，只认磁盘文件不认口头汇报。
3. **确定性批量替换（`safe_patch.py`）**：定稿后的编号映射和批量字面替换按 JSON 计划执行（详见 `scripts/SAFE_PATCH.md`），先 dry-run 校验 SHA256 与唯一命中次数，确认无误再加 `--apply` 备份写入。

其他成本控制：
- 同类修改一轮改完，回查用脚本统计违规条数，不逐段重读全文。
- 主会话上下文接近 4 万 token 时，把已完成项、未完成项和下一步写进 `_work/state.md`，用 `/compact` 或另起会话继续。
- 子代理回报默认不超过 10 行（产物路径、检查结果、未完成项），不把整份产物贴回主会话。

## 失败续跑与中断分类

- **断点续跑**：`formation_run` / `formation_resume` 自动校验节点输入与产物 SHA256，已完成且未变的节点直接跳过，不重复扣费；原生子代理中断时优先用 `send_message` 续原会话。
- **截断 ≠ 上下文溢出**：输出被截断时检查已写入文件并从断点继续，不整项重派；仅在明确的上下文溢出时先缩减输入再续。
- **接口/额度错误**：网络、限流、鉴权或余额错误先修原因，不盲目重开代理撞接口，不静默切换到收费中转。

## 验收

- **免费预检先行**：`formation_review` 内置隔离区中文硬红线零 token 预检；对 `_work/` 草稿与 Stage 4 正式报告交付前跑 `skills/speak-human/lint_text.py`（编队激活期间不通过命令行访问 `.formation/`）。
- 数字优先用脚本、断言或独立计算式复核；高风险结论交 `formation_review`（GPT Sol）独立复算；小改/纯文本复核可用 `reasoningEffort="low"` 省额度。
- 文字检查任务覆盖、数字口径与引用，正式成稿遵循 `speak-human`，不卡字数与段数，逐句查杂糅。
- 框图用 `visio-figure/measure.py` 量化，数据图遵循 `sci-plot` 规范，并用 `read_file` 或 `formation_review` 附图片实际审图。
- Word 成稿交付前必须运行 `cn-academic-docx` 的 `lint_docx.py`（`gemini-reporter` 无命令行权限时由主会话代跑）。
