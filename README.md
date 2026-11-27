# Gemini Workflow Plugin

面向科研与工程任务的 Antigravity 多模型编队插件，包含四阶段硬权限编队引擎、可视化控制台 **Formation Console**，以及 6 套科研写作、排版与出图技能。

## 核心能力

- **四阶段硬权限编队**
  1. **Stage 1 · 对齐方向与锁计划（跟随对话模型，锁完即停）**：大文件先派低成本只读 `scout`（`flash`）摸底，再给用户看一张两列对照表，列出识别到的问题或需求点，以及每条的拟定处理方向。你确认方向后，主控调用 `formation_plan_lock` 锁定中文命名计划、路径白名单与 SHA256 指纹，随后停手交给控制台。Claude 主会话单循环限 5 次以内调用（`hooks/claude_turn_guard.mjs`），且无活跃编队时拦截越权改业务代码。
  2. **Stage 2 · 隔离沙箱执行（外部 API）**：`code` 节点在独立副本沙箱（`mcp/sandbox_agent.mjs`）内写代码并自测，支持并发 4 个节点，不触碰原工作区。沙箱提供文件检索（`search_files`）、批量读写（`read_files` / `write_files`）与受控产物提交（`promote_artifact` / `fromScratch` 自动采集），Python 仿真产出的 CSV、JSON 与文本文件可直接由宿主核验落盘，跳过 stdout 手抄。上下文达到 85% 时一次压回 55% 以保护缓存命中；单节点默认 50 轮保存版本化检查点并做本地分诊，遇到权限撞墙、连续失败或空转会提前止损，满足全部验收条件时由宿主主动结案。内置 `plot_kit.py`、`docx_kit.py`、系统字体只读放行，以及 Python 语法和中文写作红线预检。
  3. **Stage 3 · 独立审查与自动止损闭环（只读沙箱）**：`formation_review` 默认调用本机 OpenAI Codex CLI 只读沙箱（`gpt-6.2-sol`）读取完整 `review_bundle/`，出具结构化 `PASS` 或 `BLOCK` 并写入哈希校验的 `review_gate.json`。遇到 `BLOCK` 可在看板一键触发 **「自动修复并复审」**，最多 3 轮。若返修后产物与测试证据没有变化，跳过付费复审直接停下。若复审仍为 `BLOCK` 且阻断项与涉及节点都没有缩减，提前止损并给出停机原因。阻断项归属不明时提示手动指定节点。
  4. **Stage 4 · 报告与交付（一键切 Gemini）**：审查通过后，在看板点 **「一键交给对话完成 Stage 4」**，由 Gemini 完成中文正式成稿、脚本质检与 `formation_apply` 合并。跨平台 `PreToolUse` 钩子（`hooks/formation_guard.mjs`）核验 `REVIEW_PASSED` 与产物 SHA256 后仅放行白名单路径，全部验收通过后再调用 `formation_close` 解锁。
- **跨人 / 跨额度无缝交接**：支持在看板一键导出脱敏交接包（`.formation-handoff.json.gz`，通过 `mcp/handoff.mjs` 打包计划、已完成节点产物、沙箱检查点与输入快照，不含 API Key 与本地锁）。换另一台电脑、换成员或换有额度的渠道时，导入交接包即可保留已完成节点与已验证产物，重签本地模型配置并开启新一棒预算继续执行。
- **可视化控制台 Formation Console（MCP App）**
  - **运行看板**：顶部显示当前阶段引导、最近 5 条实时执行或审查动态，以及上一轮审查摘要和阻断项。看板支持一键启动 Stage 2、暂停保留进度、附带人工指导意见续跑、一键「自动修复并复审」、导出 `_work/preview` 审图、导出和导入交接包、二次确认「结束并解锁」与一键交给对话完成 Stage 4。多次暂停、累计超 100 轮或环境阻断时，面板要求先填写指导意见或勾选确认才放行续跑。总预算耗尽后进入终态，检查点已验齐时提供零调用封存入口。
  - **渠道与模型**：管理外部 API Key、添加自定义 OpenAI 兼容渠道、拉取模型列表并测试连通性，为 Stage 2 与 Stage 3 的各角色分别指定渠道和模型。
- **本地密钥隔离**：所有 API Key 与个性化配置只保存在本机 `${PLUGIN_DATA}/settings.json`，不写入插件仓库，也不进入模型上下文。

## 内置技能一览（下载即用）

| 技能 | 用途 | 核心约束 |
| --- | --- | --- |
| `formation-pipeline` | 四阶段硬权限编队规程 | 常态化中文命名、先对齐再锁计划、锁完即停、Stage 2 沙箱隔离、Review 不通过不放行 |
| `multi-agent-division` | 低上下文协作与效率脚本 | 薄索引读长文（`docx_index.py`）、分节落盘（`section_writer.py`）、哈希校验补丁（`safe_patch.py`） |
| `speak-human` | 中文自然写作与去 AI 味 | 禁用破折号与防御性找补表达、数字连着主体与条件，附免费预检脚本 `lint_text.py` |
| `cn-academic-docx` | 中文论文与项目报告 Word 排版 | 模板探测（`probe_template.py`）、内置 `docx_kit.py` 国标三线表/双通道字体/OMML 公式套件、成稿巡检（`lint_docx.py`） |
| `sci-plot` | 科研数据图（matplotlib） | 内置 `plot_kit.py` 出版级中英文混排套件、按最终栏宽锁死物理尺寸与字号、600 dpi PNG + PDF、图内严禁说明小字 |
| `visio-figure` | 系统框图与流程图 | Visio COM 按 em 比例出图（`.vsdx` / PNG / PDF）配 `measure.py` 量像素自检；图内严禁说明小字；复杂拓扑分流矢量 SVG |

## 推荐模型分工

| 阶段 | 角色 | 默认方式 / 渠道 | 推荐模型 | 说明 |
| --- | --- | --- | --- | --- |
| Stage 1 | `plan` 规划主控 | 跟随当前对话模型 | `Claude Opus 5.5 (Medium)` | 在对话框左下角切至该模型提需求并对齐方案 |
| Stage 2 | `code` / `write` / `research` | `paratera` (`https://llmapi.paratera.com/v1`) | `DeepSeek-V4.1-Flash-1017` | 隔离区并发写代码、数据处理与章节初稿 |
| Stage 3 | `review` / `figure` | `openai-codex-cli` | `gpt-6.2-sol` | 只读沙箱独立审查与成品图核验 |
| Stage 4 | `report` 报告撰写 | 跟随当前对话模型 | `Gemini 4 Neon (Medium)` | 审查通过后在对话框切回该模型汇总成稿 |

> Stage 1 和 Stage 4 直接复用你在 Antigravity 对话框中选择的模型（无需额外配置 API Key）；Stage 2 和 Stage 3 可在 **Formation Console → 渠道与模型** 中切换为任意 OpenAI 兼容接口（如 DeepSeek 官方、OpenRouter、硅基流动、Google Gemini 兼容接口等）。

## 安装与上手

### 1. 环境要求
- **Node.js ≥ 20**（需在 `PATH` 中可执行 `node`，用于 MCP Server 与 `PreToolUse` 钩子，零外部依赖，无需 `npm install`）
- **可选：OpenAI Codex CLI ≥ 0.172.0**（Stage 3 使用默认 `openai-codex-cli` 时需要：`npm install -g @openai/codex@latest` 后执行 `codex login`；若将 `review` 改配为 OpenAI 兼容 API 则无需安装）
- **可选：Python 3**（使用 `cn-academic-docx`、`sci-plot`、`speak-human/lint_text.py` 等本地脚本时需要）

### 2. 下载安装
将本仓库克隆到 Antigravity 全局插件目录即可自动加载：

```bash
git clone https://github.com/yinuowuthu/Gemini-Workflow.git ~/.gemini/config/plugins/gemini-workflow
```

Windows PowerShell：

```powershell
git clone https://github.com/yinuowuthu/Gemini-Workflow.git "$HOME\.gemini\config\plugins\gemini-workflow"
```

### 3. 三步开始使用（最省额度走法）
1. **配置外部渠道**：在 Antigravity 左侧边栏或侧边窗 `+` 菜单打开 **Formation Console**，切到 **渠道与模型**，填入 Paratera 或自定义渠道的 API Key，点击 **保存配置** 并 **测试连通**。
2. **Stage 1 规划锁完即停（只花 Claude）**：在左侧对话左下角切到规划模型（如 `Claude Opus 5.5`）提需求并对齐方案；主控调用 `formation_plan_lock` 锁完中文命名的计划后**立即停手交棒**，不继续消耗规划模型额度。
3. **Stage 2 / 3 面板一键跑（0 对话消耗）→ Stage 4 一键交接**：在 **Formation Console → 运行看板** 跟着顶部引导条一键完成 Stage 2 执行、暂停/续跑、Stage 3 实时审查与「自动修复并复审」（面板直连本地 MCP，完全不经过对话模型）。审查通过（`REVIEW_PASSED`）后，点面板里的 **「一键交给对话完成 Stage 4」**，切回或新开 `Gemini 4 Neon` 对话即可完成最终成稿、质检与落盘。

## 目录结构

- `plugin.json`：插件清单
- `mcp_config.json`：跨平台 MCP Server 配置（`${PLUGIN_ROOT}` + `node`）
- `hooks.json` + `hooks/formation_guard.mjs` + `hooks/claude_turn_guard.mjs`：跨平台硬权限 `PreToolUse` 与 Claude 5 轮硬熔断 `PreInvocation` 钩子
- `mcp/server.mjs` / `mcp/core.mjs` / `mcp/sandbox_agent.mjs` / `mcp/handoff.mjs` / `mcp/providers.mjs` / `mcp/config.mjs`：零依赖编队 MCP Server、隔离沙箱引擎、交接包与配置引擎
- `mcp/ui/settings.html`：自包含 MCP App 面板（源码见 `mcp/ui/src/app.js`）
- `rules/AGENTS.md`：常驻中文写作规范与编队路由规则
- `agents/`：受限子代理（`scout.md`、`gemini-reporter.md`、`local-verifier.md`）
- `skills/`：6 套科研写作、排版（含 `docx_kit.py`）、出图（含 `plot_kit.py`）与多智能体协作技能

## 运行测试

```bash
node mcp/test_formation.mjs
python hooks/test_guard.py
```
