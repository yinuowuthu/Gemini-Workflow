---
name: formation-pipeline
description: 四阶段硬权限多模型编队执行规程（Antigravity Opus 规划 -> Paratera DeepSeek 干活 -> OpenAI Codex GPT Sol 只读 Review -> Antigravity Gemini 写报告）。任何需要多模型严格分工、代码级权限隔离和 Review 闸门放行的科研或工程任务必须使用本技能。
---

# 四阶段硬权限多模型编队规程

本流程由 `gemini-workflow-formation` MCP Server 与 `PreToolUse` Hook（`hooks/formation_guard.mjs`）从代码层强制执行权限边界，不靠模型口头承诺。

## 阶段流转与硬门禁

```text
[Stage 1A: 派发摸底 & 需求对齐（主会话坐等，Claude 单次循环硬限 <= 5 次调用）]
  0) 摸底外包：凡涉及拆 docx/抽批注、翻代码库、查实验输出或外部文献检索，主会话第 1 次调用直接派发 `scout` 子代理（默认 model=flash，调用时仍显式传 Model="flash"），
     指定任务专属摘要路径 _work/scout_brief_<tag>.md（<= 200 行 / 16 KB），派发后立刻结束本轮坐等回报；主会话严禁自己连跑多轮碎命令摸底。
     （Claude 主会话及未解析的 auto 会话由 PreInvocation Hook 代码级硬限单次循环 <= 5 次调用：第 4 次预警收尾，第 5 次仅限纯文字回复禁止再调工具，第 6 次物理熔断）
  1) 需求对齐：主会话只读专属薄摘要，与用户简明确认任务目标、拆分步骤、产出路径与关键口径/假设
    -> 未经用户确认一律不锁计划（如需自动推进 Stage 2/3，单独由用户口头或按钮授权）
    -> 外部文献/网页检索由 scout 在 Stage 1 完成并落盘到 _work/，Stage 2 无联网
          │
          ▼
[Stage 1B: 锁定规划]
  用户确认后，主会话调用 formation_plan_lock
    -> 严格校验 JSON DAG 计划 + 输入/输出白名单 + 报告路径白名单
    -> 按预算拆粒度：节点 <= 12，单次输入 <= 160 KB，总输入 <= 2 MB，单产物 <= 128 KB；支持局部 search/replace 补丁（edits）修改已有大文件，且 code 节点声明 > 2 文件时 Stage 2 自动按文件分步执行，无需人工硬拆
       （锁计划时自动预检工作区输入文件大小；大文档先用 docx_index.py 转薄索引或切片，严禁整份塞进 inputs）
    -> 写入 .formation/runs/<runId>/plan.json 与 .formation/active_run.json (stage=PLANNED)
    -> PreToolUse 钩子立即激活：锁定业务源码与最终报告路径，禁止越权写入
    -> 【省额度交棒】：锁完计划后默认停手，不继续在对话里调 formation_run / formation_review（除非用户明确要求全自动跑完），
       提示用户切到 Formation Console 运行看板点按钮推进 Stage 2 与 Stage 3（0 消耗 Claude/Gemini 对话额度）
          │
          ▼
[Stage 2: 隔离执行（推荐在面板一键点击，0 消耗对话额度）]
  在 Formation Console 点击「启动 Stage 2 执行」（或主会话调 formation_run）
    -> 默认路由 Paratera / DeepSeek-V4.1-Flash-1017（可在 Settings 面板自定义；零工具，只读白名单输入）
    -> 并发 <= 4，产物仅写 .formation/runs/<runId>/tasks/<id>/；内置 Python AST 语法与中文硬红线零 token 前置快检
    -> 硬限输入字节、输出预留（2097152 匹配 65536 × 32 次调用，单节点最多自动修复 3 次）、调用次数与超时；落盘 SHA256
    -> 全部完成 -> stage=EXECUTED（若失败，可用 formation_resume 断点续跑）
          │
          ▼
[Stage 3: 独立 Review（含内置零 Token 预检与审图预览）]
  0) 若 Stage 2 产出了 Visio JSON / 绘图脚本需要渲染成 PNG 审图：
     调用 formation_apply({ workspaceRoot, runId, previewToWork: true, dryRun: false, mappings })
     -> 安全只读复制到 _work/preview/<runId>/，主会话渲染 PNG 到 _work/preview/ 后再传给 formation_review(images=[...])
  1) 调用 formation_review(runId, images?, reasoningEffort?)
    -> 服务端自动对隔离区中文文稿跑零 token 硬红线预检（破折号/防御词/无编号引用）并附入审查包（禁止主会话用命令行直接访问 .formation/）
    -> 默认路由本机官方 OpenAI Codex CLI (`codex.cmd exec -s read-only -m gpt-6.2-sol`)，内置 240s 超时防挂死
    -> 额度分级：日常默认 reasoningEffort="high"（支持 low / medium / high / xhigh / max；终审/复杂复算可切 "max"，xhigh/max 超时自动放宽至 600s）
    -> 操作系统级只读沙箱，读取原始需求、plan.json 与隔离区产物（单次上限 256 KB，超限零 token 快速返回 BLOCK 提示拆节点）
    -> 必须输出结构化 JSON：{ verdict: "PASS" | "BLOCK", blocking_issues, non_blocking, evidence, summary }
    -> 若 BLOCK：保持闸门关闭，调用 formation_resume({ workspaceRoot, runId, repairTasks: [{ id, feedback }] })
       仅重跑被打回节点及下游，其余已通过节点直接复用缓存不重扣费（每 run 最多 1 次 Review 后原地修复）
    -> 若 PASS 且产物哈希与 state.json 完全一致：写入 review_gate.json，stage=REVIEW_PASSED
          │
          ▼
[Stage 4: 切 Gemini 撰写 / 质检 / 合并交付（全部验收后再解锁）]
  0) 强制入口：必须切回或新开一条已确认的 Gemini 主会话接手（可粘贴面板「复制 Stage 4 接手指令」），禁止在 Claude 主会话继续跑质检和收尾。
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
- `formation_run({ workspaceRoot, runId })`
  - 执行已锁定的 DAG 任务图，返回精简摘要（<= 2000 字符）、节点状态与隔离区产物路径。
- `formation_resume({ workspaceRoot, runId })`
  - 校验 `plan + roles + limits` 指纹和已完成节点产物哈希，跳过未变化节点继续执行，不清零预算。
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
