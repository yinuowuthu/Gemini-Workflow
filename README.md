# Gemini Workflow Plugin

面向科研与工程协作的四阶段硬权限多模型编队 Antigravity 插件，打包中文学术写作标准（`speak-human`）、Word 规范化（`cn-academic-docx`）、Visio 框图（`visio-figure`）、科研数据图（`sci-plot`）与低上下文效率脚本（`multi-agent-division`）。

## 核心特性

- **四阶段硬权限隔离**：
  1. **规划（Stage 1）**：主会话先对齐需求，再调用 `formation_plan_lock` 锁定 DAG 计划、输入/输出白名单与 SHA256 指纹。
  2. **执行（Stage 2）**：`formation_run` 零 Shell/写盘工具隔离执行（并发 ≤ 4），内置 Python AST 语法与中文硬红线零 token 预检，产物仅落 `.formation/runs/<runId>/tasks/`，硬控输入字节（80 KB/次、320 KB 总计）与调用预算。
  3. **独立 Review（Stage 3）**：`formation_review` 默认走本机官方 OpenAI Codex CLI 只读沙箱（`-s read-only`，`gpt-6.2-sol`，日常默认 `high`、终审可切 `max`；自动禁用无关 Apps/Plugins 省 7,000+ token），也支持切换为任意 OpenAI 兼容 API 渠道；单包上限 128 KB，超限零 token 快速拦截；必须返回结构化 `PASS` / `BLOCK` 并写入哈希校验的 `review_gate.json`。
  4. **写报告与交付（Stage 4）**：跨平台 Node.js `PreToolUse` 钩子（`hooks/formation_guard.mjs`）校验 `REVIEW_PASSED` 与产物 SHA256 后仅放行白名单路径。
- **可视化配置面板（MCP App）**：内置 **Formation Settings** 面板（侧边栏 / `+` 菜单直接打开），支持填写自己的 API Key、添加自定义 OpenAI 兼容渠道、为 5 个角色（`code` / `write` / `research` / `figure` / `review`）自由指定渠道与模型，并一键测试连通性。
- **密钥隔离**：所有 API Key 与个性化渠道仅保存在本机 `${PLUGIN_DATA}/settings.json`（不写入插件仓库、不进入模型上下文）。

## 默认渠道与模型（开箱即用）

| 角色 | 默认渠道 | 默认模型 | 说明 |
| --- | --- | --- | --- |
| `plan` (Stage 1) | `antigravity-native` | `Claude Opus 5.5 (Medium)` | Stage 1 规划与拆解 |
| `code` / `write` / `research` (Stage 2) | `paratera` (`https://llmapi.paratera.com/v1`) | `DeepSeek-V4.1-Flash-1017` | Stage 2 代码、写作与资料分析 |
| `figure` / `review` (Stage 3) | `openai-codex-cli` | `gpt-6.2-sol` | Stage 3 只读审查与视觉审图 |
| `report` (Stage 4) | `antigravity-native` | `Gemini 4 Neon (Medium)` | Stage 4 报告撰写与交付 |

> 以上所有环节均可在 **Formation Settings** 面板中切换为自己的渠道和模型（支持任意 OpenAI 兼容接口或本机 Codex CLI）。

## 安装与使用（分享给他人）

### 1. 环境要求
- **Node.js ≥ 20**（需在 `PATH` 中可直接运行 `node`，用于 MCP Server 与 `PreToolUse` 钩子；无需 `npm install`）
- **可选：OpenAI Codex CLI ≥ 0.172.0**（如果 Stage 3 使用默认 `openai-codex-cli` 渠道：`npm install -g @openai/codex@latest` 后执行 `codex login`；如果把 `review` 切到 OpenAI 兼容 API 渠道，则无需安装 Codex CLI）
- **可选：Python 3**（仅在使用 `cn-academic-docx`、`docx_index.py` 等文档工具脚本时需要）

### 2. 下载安装
将本仓库克隆到 Antigravity 全局插件目录即可自动发现（无需额外注册）：

```bash
git clone https://github.com/yinuowuthu/Gemini-Workflow.git ~/.gemini/config/plugins/gemini-workflow
```

Windows PowerShell：

```powershell
git clone https://github.com/yinuowuthu/Gemini-Workflow.git "$HOME\.gemini\config\plugins\gemini-workflow"
```

### 3. 填入自己的 API Key 与模型
1. 在 Antigravity 左侧边栏或侧边窗 `+` 菜单打开 **Formation Settings**（或在对话里让助手调用 `formation_settings`）。
2. 在 **Paratera（默认）** 渠道填入你自己的 API Key，或点击 **+ 添加自定义 OpenAI 兼容渠道**（如 DeepSeek 官方、OpenRouter、硅基流动、OneAPI 等）。
3. 在 **各环节模型分配** 中按需调整每个角色的渠道与模型，点击 **保存配置**，再点击 **测试连通** 确认畅通即可。

## 目录结构

- `plugin.json`：插件清单
- `mcp_config.json`：跨平台 MCP Server 配置（`${PLUGIN_ROOT}` + `node`）
- `hooks.json` + `hooks/formation_guard.mjs`：跨平台硬权限 `PreToolUse` 钩子
- `mcp/server.mjs` / `mcp/core.mjs` / `mcp/providers.mjs` / `mcp/config.mjs`：零依赖编队 MCP Server 与渠道/模型配置引擎
- `mcp/ui/settings.html`：自包含 MCP App 配置面板（前端源码见 `mcp/ui/src/app.js`）
- `rules/AGENTS.md`：常驻中文写作标准与编队规则
- `agents/`：受限子代理（`gemini-reporter.md`、`local-verifier.md`）
- `skills/`：`formation-pipeline`、`multi-agent-division`、`speak-human`、`cn-academic-docx`、`visio-figure`、`sci-plot`

## 运行单元测试

```bash
node mcp/test_formation.mjs
python hooks/test_guard.py
```
