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
    -> 按预算拆粒度：节点 <= 12，单次输入 <= 384 KB，总输入 <= 256 MB，单产物 <= 128 KB；code 节点走独立沙箱 5 工具自修循环（单节点默认 50 轮温和暂停可续跑、整轮最多 1000 次调用、60 分钟超时）
       （锁计划时自动预检工作区输入文件大小；大文档先用 docx_index.py 转薄索引或切片，严禁整份塞进 inputs）
    -> 职责解耦与防连坐：Stage 2 专注代码、数据计算、绘图脚本与 Word 排版脚本，正式中文报告正文默认留到 Stage 4 由 Gemini 撰写；若确需 Stage 2 产初稿，严禁把 `code` 排版脚本挂在 `write` 节点下游（脚本应通过 CLI 参数读取文本），防止改两行文字导致下游代码节点连坐重跑
    -> 写入 .formation/runs/<runId>/plan.json 与 .formation/active_run.json (stage=PLANNED)
    -> PreToolUse 钩子立即激活：锁定业务源码与最终报告路径，禁止越权写入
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
  1) 在面板点击「触发独立 Review」（日常默认 medium，终审/复杂复算可选 high / max）
    -> 服务端自动对隔离区中文文稿跑零 token 硬红线预检并打包完整 review_bundle/（禁止主会话用命令行直接访问 .formation/）
    -> 默认路由本机官方 OpenAI Codex CLI (`codex.cmd exec -s read-only -m gpt-6.2-sol --json`)，看板实时显示已耗时与读取动态
    -> 输出结构化 JSON：{ verdict: "PASS" | "BLOCK", blocking_issues（含 taskIds / kind）, non_blocking, evidence, summary }
    -> 若 BLOCK：保持闸门关闭，面板主按钮切换为「自动修复并复审」，自动按 taskIds/文件归属拆单并接续沙箱成果增量修复、刷新上游输入后自动复审（每 run 最多 3 次修复）
    -> 若 PASS 且产物哈希与 state.json 完全一致：写入 review_gate.json，stage=REVIEW_PASSED
          │
          ▼
[Stage 4: 一键切 Gemini 撰写 / 质检 / 合并交付（全部验收后再解锁）]
  0) 强制入口：在面板点击「一键交给对话完成 Stage 4」（或新开已确认的 Gemini 主会话接手），禁止在 Claude 主会话继续跑质检和收尾。
  1) 核验状态与写报告：先调 formation_status 核验 REVIEW_PASSED 与白名单，再派发 `gemini-reporter` 子代理（tools 硬锁为 read_file/write_file/edit_file，无 run_command）或在 Gemini 主会话写稿
     - 派发时必须在 Prompt 中显式提供 runId、隔离区产物完整相对路径（.formation/runs/<runId>/tasks/...）与 allowedReportOutputs 白名单；所有中间脚本/JSON 放 _work/
     - PreToolUse 钩子核验 review_gate.json 的 status==REVIEW_PASSED 与哈希一致性后，
       仅放行 plan.json 中声明的 allowedReportOutputs 与 _work/
     - 严格按 speak-human + brief.md + cn-academic-docx 成稿；需要跑 Python/Visio 脚本时先在 _work/ 生成并质检
  2) 先在活动锁内完成质检与合并（质检失败保留活动锁，绝不提前关闭）：
     - 中文稿：lint_text.py
     - Word：probe_template.py / 生成脚本 / lint_docx.py
     - 框图/数据图：visio-figure/build.ps1 + measure.py / matplotlib 绘图脚本 + read_file 审图
     - 如需将已审代码/产物落回业务目录：调用 formation_apply(runId, dryRun=true/false)（写前自动备份到 .formation/runs/<runId>/backups/）
  3) 最后解锁收尾：确认最终报告路径、质检结果与业务代码合并全部通过后，最后一步才调用 formation_close(runId) 归档 active_run.json 并恢复工作区常态权限。
```

## MCP 工具速查

- `formation_plan_lock({ workspaceRoot, userGoal, plan, allowedReportOutputs?, allowedApplyTargets?, specPath? })`
  - 校验并锁定计划，返回 `runId`、`planHash` 与隔离目录路径；务必传入 `userGoal`（用户初始需求原文），Stage 3 独立审查会直接对照 `USER_GOAL` 核验产出是否对齐初始要求。
  - `plan` 结构：`{ version: 1, name, tasks: [{ id, role: "code"|"write"|"research"|"figure"|"review", instruction, dependsOn?, inputs?: [{ from: "workspace"|"task", path, task? }], outputs: [{ path, format?: "text"|"json"|"python"|"svg", mustContain?: [...] }] }] }`
  - `plan` 中禁止出现 `provider`、`model`、`script`、`limits` 等字段（服务端直接拒绝）。
  - **节点拆分与路径对齐原则（防 50 轮超载）**：
    - 改代码（写脚本+单测）与跑全量仿真/产出多份数据表应拆为串联节点，单节点职责单一、声明产物尽量 ≤ 4 个核心文件；
    - 尽量保持输入路径与声明输出路径目录结构对齐，减少执行模型开局手工拼装目录树的无效轮次；
    - 需交付 Python 生成的 CSV/JSON/MD 等数据时，在节点指令中明确提示先输出到 `.sandbox-tests/` 再调用 `promote_artifact` 直接提交，避免打印 stdout 手抄。
- `formation_run({ workspaceRoot, runId })`
  - 执行已锁定的 DAG 任务图，返回精简摘要（<= 2000 字符）、节点状态与隔离区产物路径。
- `formation_resume({ workspaceRoot, runId, guidance? })`
  - 校验 `plan + roles + limits` 指纹和已完成节点产物哈希，跳过未变化节点继续执行，不清零预算；可选传入 `guidance`（字符串或 `taskId -> string`）作为人工纠偏意见注入续跑，不消耗 `reviewRepairs` 次数。
- `formation_review({ workspaceRoot, runId, focus?, images?, reasoningEffort? })`
  - 启动本机官方 OpenAI Codex CLI 只读沙箱（`gpt-6.2-sol`，日常默认 `reasoningEffort: "high"`，终审可传 `"max"`）审查该 `runId` 的所有产物，写入 `review_gate.json`。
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
