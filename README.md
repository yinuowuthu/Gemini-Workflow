# Gemini Workflow Plugin

面向科研与工程协作的 Antigravity 多模型编队插件。内置四阶段硬权限编队引擎、可视化控制台 **Formation Console**，以及 6 套可直接复用的科研写作与出图技能。

## 核心能力

- **四阶段硬权限编队**：
  1. **Stage 1 · 规划与拆解（跟随对话模型，锁完即停）**：按需派低成本只读 `scout`（`flash`）摸底大文件后与用户对齐方案；Claude 主会话单循环硬限 ≤ 5 次调用（`hooks/claude_turn_guard.mjs`），且无活跃编队时同样禁止越权写业务代码。确认后调用 `formation_plan_lock` 锁定中文命名计划、路径白名单与 SHA256 指纹，**锁完即停交棒给控制台**。
  2. **Stage 2 · 隔离沙箱执行（外部 API）**：`code` 节点在独立副本沙箱（`mcp/sandbox_agent.mjs`）内使用原生 5 工具（`list_files` / `read_file` / `write_file` / `edit_file` / `run_test`）自修自测，并发上限 4，单节点默认 **50 轮**温和暂停（`paused` 保存检查点可一键续跑），内置 `plot_kit.py` / `docx_kit.py`、系统字体只读放行、Python AST 语法与中文硬红线零 token 预检，绝不触碰原工作区。
  3. **Stage 3 · 独立审查与自动修复闭环（只读沙箱）**：`formation_review` 默认调用本机 OpenAI Codex CLI 只读沙箱（`-s read-only` + `--json`，`gpt-6.2-sol`，看板实时显示已耗时与检查动态），读取完整 `review_bundle/`，出具结构化 `PASS` / `BLOCK` 并写入哈希校验的 `review_gate.json`。遇到 `BLOCK` 可在看板一键触发 **「自动修复并复审」**（按 `taskIds`/文件归属自动拆单、保留沙箱改稿并刷新上游输入，最多 3 次修复）。
  4. **Stage 4 · 报告与交付（一键切 Gemini）**：审查通过后通过看板 **「一键交给对话完成 Stage 4」** 交由 Gemini 完成中文正式成稿、质检与 `formation_apply` 合并；跨平台 Node.js `PreToolUse` 钩子（`hooks/formation_guard.mjs`）核验 `REVIEW_PASSED` 与产物 SHA256 后仅放行白名单路径，全部验收后再 `formation_close` 解锁。
- **可视化控制台 Formation Console（MCP App）**：
  - **运行看板**：每阶段顶部提供一句话「下一步引导条」与单一主按钮；实时同步四阶段进度、预算遥测、Stage 3 已耗时与 Codex 读取动态、DAG 节点状态与产物预览；支持一键启动 Stage 2、暂停（保留进度）、断点续跑、一键「自动修复并复审」（手动勾选收纳在「手动调整」中）、导出 `_work/preview` 审图、二次确认「结束并解锁」以及一键交给对话完成 Stage 4。
  - **渠道与模型**：管理外部 API Key、添加自定义 OpenAI 兼容渠道、一键拉取可用模型并测试连通性，为 Stage 2 / 3 的 5 个执行与审查角色分配渠道和模型。
- **本地密钥隔离**：所有 API Key 与个性化配置仅保存在本机 `${PLUGIN_DATA}/settings.json`，不写入插件仓库，不进入模型上下文。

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
- `mcp/server.mjs` / `mcp/core.mjs` / `mcp/sandbox_agent.mjs` / `mcp/providers.mjs` / `mcp/config.mjs`：零依赖编队 MCP Server、隔离沙箱引擎与配置引擎
- `mcp/ui/settings.html`：自包含 MCP App 面板（源码见 `mcp/ui/src/app.js`）
- `rules/AGENTS.md`：常驻中文写作规范与编队路由规则
- `agents/`：受限子代理（`scout.md`、`gemini-reporter.md`、`local-verifier.md`）
- `skills/`：6 套科研写作、排版（含 `docx_kit.py`）、出图（含 `plot_kit.py`）与多智能体协作技能

## 运行测试

```bash
node mcp/test_formation.mjs
python hooks/test_guard.py
```
