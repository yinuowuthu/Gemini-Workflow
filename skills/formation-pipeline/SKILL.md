---
name: formation-pipeline
description: 四阶段硬权限多模型编队执行规程（Antigravity Opus 规划 -> Paratera DeepSeek 干活 -> OpenAI Codex GPT Sol 只读 Review -> Antigravity Gemini 写报告）。任何需要多模型严格分工、代码级权限隔离和 Review 闸门放行的科研或工程任务必须使用本技能。
---

# 四阶段硬权限多模型编队规程

本流程由 `gemini-workflow-formation` MCP Server 与 `PreToolUse` Hook（`hooks/formation_guard.py`）从代码层强制执行权限边界，不靠模型口头承诺。

## 阶段流转与硬门禁

```text
[Stage 1A: 需求对齐（先讨论，防走歪）]
  主会话先与用户简明确认：任务目标、拆分步骤、产出路径与关键口径/假设
    -> 未经用户确认不直接锁计划或开跑（用户已明确授权直接执行时除外）
          │
          ▼
[Stage 1B: 锁定规划]
  用户确认后，主会话调用 formation_plan_lock
    -> 严格校验 JSON DAG 计划 + 输入/输出白名单 + 报告路径白名单
    -> 写入 .formation/runs/<runId>/plan.json 与 .formation/active_run.json (stage=PLANNED)
    -> PreToolUse 钩子立即激活：锁定业务源码与最终报告路径，禁止越权写入
          │
          ▼
[Stage 2: DeepSeek 干活]
  调用 formation_run(runId)
    -> 固定路由 Paratera / DeepSeek-V4.1-Flash-1017（零工具，只读白名单输入）
    -> 并发 <= 2，产物仅写 .formation/runs/<runId>/tasks/<id>/
    -> 硬限输入字节、输出预留、调用次数与超时；落盘 SHA256
    -> 全部完成 -> stage=EXECUTED（若失败，可用 formation_resume 断点续跑）
          │
          ▼
[Stage 3: GPT Sol 独立 Review]
  调用 formation_review(runId, images?)
    -> 固定路由本机官方 OpenAI Codex CLI (`codex.cmd exec -s read-only -m gpt-6.2-sol`)
    -> 操作系统级只读沙箱，读取原始需求、plan.json 与隔离区产物（可选附 PNG 图片）
    -> 必须输出结构化 JSON：{ verdict: "PASS" | "BLOCK", blocking_issues, non_blocking, evidence, summary }
    -> 若 BLOCK：保持闸门关闭，按 blocking_issues 调整或最多修复 1 次重跑
    -> 若 PASS 且产物哈希与 state.json 完全一致：写入 review_gate.json，stage=REVIEW_PASSED
          │
          ▼
[Stage 4: Gemini 写报告 / 合并交付]
  1) 写报告：派发 `gemini-reporter` 子代理（tools 硬锁为 read_file/write_file/edit_file）或由主会话切 Gemini
     - PreToolUse 钩子核验 review_gate.json 的 status==REVIEW_PASSED 与哈希一致性后，
       仅放行 plan.json 中声明的 allowedReportOutputs 与 _work/
     - 严格按 speak-human + brief.md + cn-academic-docx 成稿
  2) 如需将已审代码/产物落回业务目录：调用 formation_apply(runId, dryRun=true/false)
     - 仅在 REVIEW_PASSED 后可用，自动备份原文件到 .formation/runs/<runId>/backups/
  3) 收尾：调用 formation_close(runId) 解除 active_run.json 锁，并运行 lint_docx.py / 验收测试
```

## MCP 工具速查

- `formation_plan_lock({ workspaceRoot, plan, allowedReportOutputs?, allowedApplyTargets?, specPath? })`
  - 校验并锁定计划，返回 `runId`、`planHash` 与隔离目录路径。
  - `plan` 结构：`{ version: 1, name, tasks: [{ id, role: "code"|"write"|"research"|"figure"|"review", instruction, dependsOn?, inputs?: [{ from: "workspace"|"task", path, task? }], outputs: [{ path, format?: "text"|"json"|"python"|"svg", mustContain?: [...] }] }] }`
  - `plan` 中禁止出现 `provider`、`model`、`script`、`limits` 等字段（服务端直接拒绝）。
- `formation_run({ workspaceRoot, runId })`
  - 执行已锁定的 DAG 任务图，返回精简摘要（<= 2000 字符）、节点状态与隔离区产物路径。
- `formation_resume({ workspaceRoot, runId })`
  - 校验 `plan + roles + limits` 指纹和已完成节点产物哈希，跳过未变化节点继续执行，不清零预算。
- `formation_review({ workspaceRoot, runId, focus?, images?, reasoningEffort? })`
  - 启动本机官方 OpenAI Codex CLI 只读沙箱（`gpt-6.2-sol`，默认 `reasoningEffort: "medium"`）审查该 `runId` 的所有产物，写入 `review_gate.json`。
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
