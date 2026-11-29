---
name: formation-pipeline
description: 四阶段硬权限多模型编队执行规程（Antigravity Opus 规划 -> Paratera DeepSeek 干活 -> OpenAI Codex GPT Sol 只读 Review -> Antigravity Gemini 写报告）。任何需要多模型严格分工、代码级权限隔离和 Review 闸门放行的科研或工程任务必须使用本技能。
---

# 四阶段硬权限多模型编队规程

本流程由 `gemini-workflow-formation` MCP Server 与 `PreToolUse` Hook（`hooks/formation_guard.mjs`）从代码层强制执行权限边界，不靠模型口头承诺。

## 阶段流转与硬门禁

```text
[Stage 1A: 需求对齐（仅需摸底已有大文件时派只读 scout；严禁在对话里派子代理代干活）]
  0) 按需摸底：仅当涉及拆 docx/抽批注、翻代码库、查实验输出或外部文献检索时，主会话第 1 次调用派发只读 `scout` 子代理（显式传 Model="flash"）落盘 `_work/scout_brief_<tag>.md`（<= 200 行 / 16 KB）并立刻结束本轮坐等回报；若任务从零新建、需求已清晰，无需派 `scout`。严禁派任何子代理直接写代码或生成交付物。
     （Claude 主会话及未解析的 auto 会话由 PreInvocation Hook 代码级硬限单次循环 <= 5 次调用：第 4 次预警收尾，第 5 次仅限纯文字回复禁止再调工具，第 6 次物理熔断）
  1) 需求对齐：锁计划前展示两列对照表，列名为「识别到的问题 / 需求点」和「拟定处理方向（一句话）」
    -> 报告批注、写代码、做实验、画图等任务都适用，表里省略文件名、字段和实现细节
    -> 用户确认方向后再锁计划，具体实现留到 Stage 2 实测
    -> 外部文献/网页检索由 scout 在 Stage 1 完成并落盘到 _work/，Stage 2 无联网
          │
          ▼
[Stage 1B: 锁定规划（常态化中文命名 + 锁完即停）]
  用户确认后，主会话调用 formation_plan_lock
    -> plan.name 必须使用清晰可读的中文任务名（如“商飞1124报告修订与排队建模”），禁止仅用英文缩写或代号
    -> 严格校验 JSON DAG 计划 + 输入/输出白名单 + 报告路径白名单
    -> 有两个及以上并行节点或存在跨节点装配时，必须在 plan.sharedContract 统一锁定共享文件名、摘要和图表标签的唯一归属、统计口径与分组数、表格列头、格式和分辨率门槛。读取上游产物时声明 dependsOn 和 inputs。
    -> 装配、模板和质检节点须在 dependsOn 和 inputs 接入验收所需的真实上游文件。按锁定计划用真实文件验证完整集合、文件名、数量及标签和摘要等共享定义的归属。合成夹具只补充边界测试。缺少真实输入时列出具体文件，修正计划后再验收。
    -> 将原始目标明确要求的 PDF、DOCX、XLSX、PPTX、HTML 等成品路径逐项加入 allowedReportOutputs，锁计划后核对 planWarnings。
    -> 按预算拆分：节点 ≤ 12，单次输入 ≤ 384 KiB，总输入 ≤ 256 MiB，单产物 ≤ 128 KiB，单节点全部产物合计 ≤ 256 KiB。code 沙箱每段最多 50 轮，整轮默认最多 1000 次调用、60 分钟。
       锁计划时预检工作区输入，并估算非沙箱节点内联的上游产物大小。大文档可先用 docx_index.py 转成索引或切片。
    -> 职责解耦与防连坐：任何面向人阅读的文档（论文、综述、报告），Stage 2 彻底收窄为「干净的证据/文献库 + 数据计算 + 绘图与排版工具脚本」，不写面向读者的正式正文、不把多张表焊死在文末，完整成稿与版面主编权留给 Stage 4 的 Gemini；若确需 Stage 2 产素材，严禁把 `code` 排版脚本挂在 `write` 节点下游（脚本应通过 CLI 参数读取文本），防止改两行文字导致下游代码节点连坐重跑
    -> 写入 .formation/runs/<runId>/plan.json 与 .formation/active_run.json (stage=PLANNED)
    -> PreToolUse 钩子立即锁定业务源码与最终报告路径。文件工具与可识别的命令行写入都按当前阶段和目标路径校验。只读命令及 _work/ 下的过程文件按原有权限执行。
    -> 【强制锁完即停】：锁完计划后默认必须停手，不自行调 formation_run / formation_review，也不再派任何子代理；
       提示用户直接在 Formation Console 运行看板点按钮推进 Stage 2 与 Stage 3（0 消耗对话模型额度）
          │
          ▼
[Stage 2: 隔离执行（在面板一键点击，0 消耗对话额度）]
  在 Formation Console 点击「启动 Stage 2 执行」
    -> 默认路由 Paratera / DeepSeek-V4.1-Flash-1017（可在 Settings 面板自定义；code 节点走隔离沙箱工具循环，内置 plot_kit / docx_kit 与系统字体只读支持；write/research 走单轮结构化输出）
    -> 并发 <= 4，产物仅写 .formation/runs/<runId>/tasks/<id>/；内置 Python AST 语法与中文硬红线零 token 前置快检
    -> 支持暂停（保留进度）与 50 轮温和暂停（paused 状态保存检查点），随时一键继续执行
    -> 全部完成 -> stage=EXECUTED
          │
          ▼
[Stage 3: 独立 Review 与自动修复闭环（含实时进度条与零 Token 预检）]
  0) 若 Stage 2 产出了 Visio JSON / 绘图脚本需要渲染成 PNG 审图：
     在面板点击「导出到 _work/preview」后渲染 PNG 再传入审图
  1) 在面板点击「触发独立 Review」。默认采用审查渠道配置的思考强度，可在面板临时调整。用 Codex CLI 审图时，在「审查附图」逐行填写工作区相对路径，自动复审沿用这些路径，也可在面板更新。
    -> 服务端自动对隔离区中文文稿跑零 token 硬红线预检并打包完整 review_bundle/（禁止主会话用命令行直接访问 .formation/）
    -> 默认路由本机官方 OpenAI Codex CLI (`codex.cmd exec -s read-only -m gpt-6.2-sol --json`)，看板实时显示已耗时与读取动态
    -> 输出结构化 JSON：{ verdict: "PASS" | "BLOCK", blocking_issues（含 taskIds / kind）, non_blocking, evidence, summary }
    -> 若 BLOCK：保持闸门关闭。可路由到节点的阻断项支持「自动修复并复审」（每 run 最多 3 次修复），计划级阻断项交回 Stage 1 确认。节点暂停、失败或阻断时，也可点「复制排错提示词」，粘贴回主对话定位原因。
    -> 若 PASS 且产物哈希与 state.json 完全一致：写入 review_gate.json，stage=REVIEW_PASSED
          │
          ▼
[Stage 4: 一键切 Gemini 撰写 / 质检 / 合并交付（全部验收后再解锁）]
  0) 强制入口：在面板点击「一键交给对话完成 Stage 4」（或新开已确认的 Gemini 主会话接手），禁止在 Claude 主会话继续跑质检和收尾。
  1) 核验状态与主编定稿：先调 formation_status 核验 REVIEW_PASSED 与白名单，再派发 `gemini-reporter` 子代理（tools 硬锁为 read_file/write_file/edit_file，无 run_command）或在 Gemini 主会话以**最终主编**身份定稿
     - Stage 2 交付的是经核验的数据、脚本、文献库与素材零件；Stage 4 负责写出有深度的学术/报告正文（学术综述的文献与数字严格认核验材料，机理剖析、公式推导与批判性对比放开由 Gemini 发挥，避免点名式流水账）
     - 出版级去痕与排版落位：彻底清除 `verified via ...`、`经在线核验`、表宽厘米自检断言、内部脚本/语料文件名等流水线痕迹；各表格落位到首次引用章节而非堆在文末；复杂框图/分类树优先走 `visio-figure` 避免 `matplotlib` 盲画
     - 派发时必须在 Prompt 中显式提供 runId、隔离区产物完整相对路径（.formation/runs/<runId>/tasks/...）与 allowedReportOutputs 白名单；所有中间脚本/JSON 放 _work/
     - PreToolUse 钩子核验 review_gate.json 的 status==REVIEW_PASSED 与哈希一致性后，
       仅放行已锁定的 allowedReportOutputs 与 _work/
     - 严格按 speak-human + brief.md + cn-academic-docx 成稿；需要跑 Python/Visio 脚本时先在 _work/ 生成并质检
  2) 先在活动锁内完成质检与合并（质检失败保留活动锁，绝不提前关闭）：
     - 中文稿：lint_text.py
     - Word：probe_template.py / 生成脚本 / lint_docx.py
     - 框图/数据图：visio-figure/build.ps1 + measure.py / matplotlib 绘图脚本 + read_file 审图
     - 如需将已审代码/产物落回业务目录：调用 formation_apply(runId, dryRun=true/false)（写前自动备份到 .formation/runs/<runId>/backups/）
  3) 最后解锁收尾：确认最终报告路径、质检结果与业务代码合并全部通过后，最后一步才调用 formation_close(runId) 归档 active_run.json 并恢复工作区常态权限。
```

## MCP 工具速查

- `formation_plan_lock({ workspaceRoot, userGoal, plan, allowedReportOutputs?, allowedApplyTargets?, specPath?, inheritFromRunId? })`
  - 锁计划时必填非空的 `userGoal`。最多 6000 字符，更长的需求请在 `userGoal` 概述，完整规格写入 `specPath`。既有运行可以按原锁定内容继续。API Review 整包上限为 256 KiB，包含目标、规格、计划、产物和测试证据。
  - 局部修改计划时，传入同一工作区的 `inheritFromRunId`。`inheritedTasks` 已通过契约、依赖、输入指纹、产物与证据校验，面板显示「已继承」。`seededTasks` 在上一轮可核验的 UTF-8 文本上修订，面板显示「带底稿修订」。共享契约变化时，拥有可用旧稿的节点进入底稿修订。`pendingTasks` 包含所有待执行节点，含 `seededTasks`。跑完待执行节点后，把全部产物提交 Stage 3 独立 Review。**严禁主对话为了节省 token 绕过 Stage 2/3 自行拼装交付。**
  - 仅补录 `allowedReportOutputs` 或 `allowedApplyTargets` 时，提交原计划与更新后的完整白名单。若节点均可完全继承，新运行直接进入 `EXECUTED`，可在面板触发新的 Stage 3 审查。
  - `plan` 结构为 `{ version: 1, name, sharedContract?, tasks: [{ id, role: "code"|"write"|"research"|"figure"|"review", instruction, dependsOn?, inputs?: [{ from: "workspace"|"task", path, task? }], outputs: [{ path, format?: "text"|"json"|"python"|"svg", mustContain?: [...] }] }] }`。`sharedContract` 最多 4000 字符，所有 Stage 2 节点和 Stage 3 审查都能读取。
  - `plan` 中禁止出现 `provider`、`model`、`script`、`limits` 等字段（服务端直接拒绝）。
  - **节点拆分与路径对齐原则（防 50 轮超载）**：
    - 改代码（写脚本+单测）与跑全量仿真/产出多份数据表应拆为串联节点，单节点职责单一、声明产物尽量 ≤ 4 个核心文件；
    - 尽量保持输入路径与声明输出路径目录结构对齐，减少执行模型开局手工拼装目录树的无效轮次；
    - Stage 2 仅交付 UTF-8 文本。Word、图片、压缩包等二进制成品请改为交付生成脚本（如 `.py`），在 Stage 4 本机渲染。
    - `requireTest`、`testCommand` 和 `fromScratch` 需要已启用沙箱的 OpenAI 兼容 `code` 渠道。Python 统一通过 `os.environ["FORMATION_TEST_OUTPUT_DIR"]` 获取测试输出目录。必测节点的脚本生成文件逐项声明 `outputs[].fromScratch`，相对于该目录，由宿主从同一个通过的批次采集。非必测节点可用 `promote_artifact` 提交生成的文本。
- `formation_run({ workspaceRoot, runId })`
  - 执行已锁定的 DAG 任务图，返回精简摘要（<= 2000 字符）、节点状态与隔离区产物路径。
- `formation_resume({ workspaceRoot, runId, guidance? })`
  - 校验 `plan + roles + limits` 指纹和已完成节点产物哈希，跳过未变化节点继续执行，不清零预算；可选传入 `guidance`（字符串或 `taskId -> string`）作为人工纠偏意见注入续跑，不消耗 `reviewRepairs` 次数。
- `formation_review({ workspaceRoot, runId, focus?, images?, reasoningEffort? })`
  - 按配置的渠道审查全部产物及经哈希校验的沙箱测试证据，写入 `review_gate.json`。默认渠道为本机 Codex CLI 只读沙箱。CLI 复审省略 `reasoningEffort` 时，优先沿用当前运行上次显式指定的档位，其次使用渠道配置。`images` 仅用于 Codex CLI。
- `formation_status({ workspaceRoot, runId? })`
  - 查询当前激活或指定 `runId` 的阶段、预算、节点状态与闸门状态。
- `formation_apply({ workspaceRoot, runId, mappings: [{ taskId, outputPath, targetPath }], dryRun? })`
  - 仅在 `REVIEW_PASSED` 后允许把隔离区产物复制到 `allowedApplyTargets` 白名单内的业务路径（写前自动备份）。
- `formation_close({ workspaceRoot, runId, reason? })`
  - 结束本次编队并归档 `.formation/active_run.json`，恢复工作区常态权限。

## 模型路由硬规则（不可覆盖）

- `code` / `write` / `research` -> `paratera / DeepSeek-V4.1-Flash-1017`（可在 Formation Settings 面板中自定义渠道与模型）
- `figure` / `review` -> `openai-codex-cli / gpt-6.2-sol`（官方 `codex.cmd exec -s read-only`）

## 常见阻断与排查

- **`PreToolUse` 拒绝写入**：检查是否已通过 `formation_review`（`stage == REVIEW_PASSED`），以及目标文件是否在 `allowedReportOutputs` / `_work/` 中。
- **`PARATERA_API_KEY` 未找到**：按优先级检查系统环境变量 `PARATERA_API_KEY`、`~/.gemini/antigravity/plugin_data/gemini-workflow/paratera.env`，或本机 `~/.dsh/.credentials.yaml` 的 `refs.PARATERA_API_KEY`。
- **Codex CLI 未登录或额度受限**：在终端运行 `codex login` 确认 ChatGPT Plus 账号已登录；服务端绝不静默切换付费中转。
