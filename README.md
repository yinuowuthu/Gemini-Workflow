# Gemini Workflow Plugin

面向科研与工程协作的 Antigravity 多模型编队插件。内置四阶段硬权限编队引擎、可视化控制台 **Formation Console**，以及 6 套可直接复用的科研写作与出图技能。

## 核心能力

- **四阶段硬权限编队**：
  1. **Stage 1 · 规划与拆解（跟随对话模型）**：在对话中先对齐目标、产出边界与验收口径，确认后调用 `formation_plan_lock` 锁定 DAG 计划、路径白名单与 SHA256 指纹。
  2. **Stage 2 · 隔离执行（外部 API）**：`formation_run` 在隔离区并发执行（并发上限 4，无 Shell 与写盘工具），内置 Python AST 语法预检与中文写作红线零 token 预检，产物仅落 `.formation/runs/<runId>/tasks/`，并硬控输入体积（160 KB/次、640 KB 总计）与调用预算。
  3. **Stage 3 · 独立审查（只读沙箱）**：`formation_review` 默认调用本机 OpenAI Codex CLI 只读沙箱（`-s read-only`，`gpt-6.2-sol`，支持 `low` / `medium` / `high` / `xhigh` / `max` 推理深度），也支持切换为任意 OpenAI 兼容 API；审查结论必须输出结构化 `PASS` / `BLOCK` 并写入哈希校验的 `review_gate.json`。
  4. **Stage 4 · 报告与交付（跟随对话模型）**：跨平台 Node.js `PreToolUse` 钩子（`hooks/formation_guard.mjs`）校验 `REVIEW_PASSED` 与产物 SHA256 后，仅放行白名单路径。
- **可视化控制台 Formation Console（MCP App）**：
  - **运行看板**：实时同步四阶段进度条、调用与字节预算遥测、DAG 节点状态与产物预览（支持一键复制）；支持一键启动 Stage 2、紧急取消、断点续跑、针对 `BLOCK` 问题的单节点局部修复重跑（未改动节点复用缓存）、导出 `_work/preview` 审图、触发独立 Review 与结束解锁；已归档的历史记录默认折叠，保持界面清爽。
  - **渠道与模型**：管理外部 API Key、添加自定义 OpenAI 兼容渠道、一键拉取可用模型并测试连通性，为 Stage 2 / 3 的 5 个执行与审查角色分配渠道和模型。
- **本地密钥隔离**：所有 API Key 与个性化配置仅保存在本机 `${PLUGIN_DATA}/settings.json`，不写入插件仓库，不进入模型上下文。

## 内置技能一览（下载即用）

| 技能 | 用途 | 核心约束 |
| --- | --- | --- |
| `formation-pipeline` | 四阶段硬权限编队规程 | 先对齐再锁计划、Stage 2 隔离执行、Review 不通过不放行 |
| `multi-agent-division` | 低上下文协作与效率脚本 | 薄索引读长文（`docx_index.py`）、分节落盘（`section_writer.py`）、哈希校验补丁（`safe_patch.py`） |
| `speak-human` | 中文自然写作与去 AI 味 | 禁用破折号与防御性找补表达、数字连着主体与条件，附免费预检脚本 `lint_text.py` |
| `cn-academic-docx` | 中文论文与项目报告 Word 排版 | 模板探测（`probe_template.py`）、国标三线表与 OMML 公式对象、宽表固定列宽防挤压、成稿巡检（`lint_docx.py`） |
| `sci-plot` | 科研数据图（matplotlib） | 按最终栏宽锁死物理尺寸与字号、宋体配 Times New Roman、600 dpi PNG + PDF、图内严禁说明小字 |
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
2. **Stage 1 规划锁完即停（只花 Claude）**：在左侧对话左下角切到规划模型（如 `Claude Opus 5.5`）提需求并对齐方案；主控调用 `formation_plan_lock` 锁完计划后**默认停手交棒**，不继续消耗规划模型额度。
3. **Stage 2 / 3 面板一键跑（0 对话消耗）→ Stage 4 轻装成稿**：在 **Formation Console → 运行看板** 直接点按钮完成 Stage 2 执行、产物预览、Stage 3 独立 Review 与局部修复（面板直连本地 MCP，完全不经过对话模型）。审查通过（`REVIEW_PASSED`）后，点面板里的 **复制 Stage 4 接手指令**，原地切回或**新开一条干净的 `Gemini 4 Neon` 对话**粘贴发出去即可完成最终成稿与落盘，零历史上下文负担。

## 目录结构

- `plugin.json`：插件清单
- `mcp_config.json`：跨平台 MCP Server 配置（`${PLUGIN_ROOT}` + `node`）
- `hooks.json` + `hooks/formation_guard.mjs`：跨平台硬权限 `PreToolUse` 钩子
- `mcp/server.mjs` / `mcp/core.mjs` / `mcp/providers.mjs` / `mcp/config.mjs`：零依赖编队 MCP Server 与配置引擎
- `mcp/ui/settings.html`：自包含 MCP App 面板（源码见 `mcp/ui/src/app.js`）
- `rules/AGENTS.md`：常驻中文写作规范与编队路由规则
- `agents/`：受限子代理（`gemini-reporter.md`、`local-verifier.md`）
- `skills/`：6 套科研写作、排版、出图与多智能体协作技能

## 运行测试

```bash
node mcp/test_formation.mjs
python hooks/test_guard.py
```
