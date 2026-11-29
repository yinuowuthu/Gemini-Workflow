// Model provider execution for gemini-workflow formation MCP server.
// Zero external dependencies (Node 24 stdlib + native fetch).
//
// Default routing policy (customizable by user via ${PLUGIN_DATA}/settings.json,
// never overridable by LLM plans or prompts):
// - code, write, research -> paratera / DeepSeek-V4.1-Flash-1017
// - figure, review        -> openai-codex-cli / gpt-6.2-sol

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  buildRoleRoutes,
  loadSettings,
  resolveChannelApiKey,
  resolveParateraFallbackKey,
} from './config.mjs';

export const ROLE_ROUTES = Object.freeze({
  code: Object.freeze({ provider: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  write: Object.freeze({ provider: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  research: Object.freeze({ provider: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  figure: Object.freeze({ provider: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
  review: Object.freeze({ provider: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
});

export const WORKER_SYSTEM = Object.freeze({
  code: [
    '你是 formation 分工中的代码与数据实现节点，无 Shell 与联网工具。',
    '核心规范：',
    '1. 只按收到的指令与明确输入产出文件，不编造未提供的数据或接口，不假装已经运行测试；关键计算、统计汇总与阈值判定优先直接 `import metrics_kit`（内置只读工具库，提供 `round_half_up / round_float / pct_change / summarize_series / check_threshold / save_metrics_json`），确保口径与四舍五入全局一致。',
    '2. 若编写生成 Word (.docx) 的 Python 脚本：优先直接 `import docx_kit`（内置只读工具库，也应在脚本顶部兼容添加 `~/.gemini/config/plugins/gemini-workflow/skills/cn-academic-docx` 到 `sys.path`），调用 `open_template_doc / create_report_doc / add_title / add_heading_cn / add_body / add_equation / add_figure / add_three_line_table / add_markdown_body / round_half_up`，不要从零手搓 500 行底层 OOXML。',
    '3. 若编写科研数据绘图脚本（matplotlib）：优先直接 `import plot_kit`（兼容添加 `~/.gemini/config/plugins/gemini-workflow/skills/sci-plot` 到 `sys.path`），调用 `create_figure / style_axes / save_figure / OKABE_ITO`，自带宋体+Times New Roman 零缺字警告配置与 600 dpi PNG + PDF 导出。',
    '只输出 prompt 要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
  write: [
    '你是 formation 分工中的一个写作节点，只按收到的指令完成本节点，看不到主会话历史。',
    '',
    '写作硬标准（speak-human）：',
    '1. 先想清楚本段要回答的问题和推进方向；只写材料里有的事实、数字、条件与关系，开头不铺背景，结尾不拔高，不替材料下总评。遇到高密度备忘录或约束清单，按去向跨段归拢并转成面向读者的设计说明，不原序微调。',
    '2. 每个数字必须连着它的主体与条件一起写，禁止压缩导致主体与数字错位。',
    '3. 严格避开 11 类 AI 味：杂糅句（不同主语或因果用逗号硬焊）、聊天腔与引导语、翻译腔（就……而言/在……层面/进行了/得以）、频繁否定立论（不是 X 而是 Y/并非扎堆）、防御性表达（0 出现硬红线，原稿自带也必须删干净，含“不能证明/不代表/不等于/不意味着/不能宣称/不承担/不称为/更准确地说/需要注意的是”及其换皮变体“尚待/仍需/暂定/仅作为/仅用于/只能说明/在一定程度上”）、破折号、用引号强调、冒号分号密集、生造名词、替材料下总评、数字丢主体。',
    '4. 保留标准专业术语，不为了顺口换成大白话；写完先删只作评价、同义重申、词面注水或读者能自己推出来的多余句子，同一件事的相邻条件与动作不硬拆成碎短句。',
    '',
    '只输出 prompt 要求的那个 JSON 对象，不要附加解释。',
  ].join('\n'),
  research: [
    '你是 formation 分工中的资料分析节点，只根据给定输入做分析与归纳，无联网与本地工具，不编造出处和数字。',
    '若需要外部文献或事实核查，请在输出中明确标出缺口，交由主会话在 Stage 1 补充。',
    '只输出 prompt 要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
  figure: [
    '你是 formation 分工中的图表与视觉节点（只读模式），不修改工作区文件。',
    '系统框图/流程图/架构图优先按 visio-figure 规范输出合法 JSON 配置（{name, title, rows:[{name, accent, items:[...]}]}，术语原名不手插换行）；数据图按指令输出 matplotlib Python 脚本或矢量 SVG。',
    '只输出 prompt 要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
  review: [
    '你是 formation 分工中的独立复核节点（只读模式），只按收到的指令核对原始需求、计划与产物。',
    '只陈述能核对到的事实和问题，不替材料下总评，不添加材料没给的判断；允许在没有阻断问题时直接判 PASS，不凑问题数量。',
    '只输出要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
});

export const REVIEW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'blocking_issues', 'minor_patches', 'non_blocking', 'evidence'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'BLOCK'] },
    summary: { type: 'string' },
    blocking_issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['location', 'issue', 'impact', 'fix', 'taskIds', 'kind'],
        properties: {
          location: { type: 'string' },
          issue: { type: 'string' },
          impact: { type: 'string' },
          fix: { type: 'string' },
          taskIds: { type: 'array', items: { type: 'string' } },
          kind: { type: 'string', enum: ['logic', 'contract', 'format', 'redline', 'test', 'plan', 'other'] },
        },
      },
    },
    minor_patches: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['taskId', 'path', 'reason', 'edits'],
        properties: {
          taskId: { type: 'string' },
          path: { type: 'string' },
          reason: { type: 'string' },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 6,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['old_text', 'new_text'],
              properties: {
                old_text: { type: 'string' },
                new_text: { type: 'string' },
              },
            },
          },
        },
      },
    },
    non_blocking: {
      type: 'array',
      items: { type: 'string' },
    },
    evidence: {
      type: 'array',
      items: { type: 'string' },
    },
  },
});

function providerErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export async function resolveParateraApiKey(env = process.env) {
  const { key } = await resolveParateraFallbackKey(env);
  return key;
}

export async function callOpenAICompatible({
  channelId = 'paratera',
  model,
  system,
  prompt,
  maxTokens = 8192,
  signal,
  apiKey,
  baseUrl = 'https://llmapi.paratera.com/v1',
  fetchImpl = globalThis.fetch,
  beforeRequest,
  _downgraded = false,
}) {
  if (!apiKey || apiKey === '${PARATERA_API_KEY}') {
    throw providerErr(
      'EAUTH',
      `渠道 "${channelId}" 未配置 API Key。请在侧边栏打开 "Formation Settings" 面板填入 API Key，或设置 PARATERA_API_KEY 环境变量。`
    );
  }
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const reqBody = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    max_tokens: maxTokens,
    temperature: 0.2,
  });

  const sleepAbortable = (ms) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(providerErr('ETIMEOUT', `${channelId} request aborted`));
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAb);
        resolve();
      }, ms);
      const onAb = () => {
        clearTimeout(t);
        reject(providerErr('ETIMEOUT', `${channelId} request aborted`));
      };
      if (signal) signal.addEventListener('abort', onAb, { once: true });
    });

  let res;
  let rawBody = '';
  const maxAttempts = 3; // up to 2 retries on transient 429/502/503/504
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const record = await beforeRequest?.(maxTokens);
    signal?.throwIfAborted();
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: reqBody,
        signal,
        redirect: 'error',
      });
      record?.({ httpStatus: res.status });
      rawBody = await res.text();
    } catch (e) {
      if (signal?.aborted || e?.name === 'AbortError') {
        throw providerErr('ETIMEOUT', `${channelId} request aborted or timed out: ${e.message}`);
      }
      throw providerErr('ETRANSPORT', `${channelId} network error: ${e.message}`);
    }

    if (res.ok) break;

    const isPermanentQuota =
      res.status === 429 && /insufficient_quota|quota[_ ]?exceeded|billing|out of credits/i.test(rawBody);
    const transient =
      (!isPermanentQuota && res.status === 429) || res.status === 502 || res.status === 503 || res.status === 504;
    if (transient && attempt < maxAttempts) {
      let waitMs = 2000 * attempt;
      const retryAfter = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
      if (retryAfter) {
        const sec = Number(retryAfter);
        if (Number.isFinite(sec) && sec > 0) {
          waitMs = Math.min(15000, Math.max(500, Math.round(sec * 1000)));
        }
      }
      await sleepAbortable(waitMs);
      continue;
    }

    const snippet = rawBody.slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw providerErr('EAUTH', `${channelId} auth failed (${res.status}): ${snippet}`);
    }
    if (res.status === 429) {
      throw providerErr('ERATE_LIMIT', `${channelId} rate limited (${res.status}): ${snippet}`);
    }
    if (
      !_downgraded &&
      res.status === 400 &&
      /max_tokens|max_completion_tokens/i.test(rawBody) &&
      !/input is too long|prompt is too long/i.test(rawBody) &&
      maxTokens > 8192
    ) {
      const nextCap = maxTokens > 32768 ? 32768 : maxTokens > 16384 ? 16384 : 8192;
      return await callOpenAICompatible({
        channelId,
        model,
        system,
        prompt,
        maxTokens: nextCap,
        signal,
        apiKey,
        baseUrl,
        fetchImpl,
        beforeRequest,
        _downgraded: true,
      });
    }
    if (
      res.status === 400 &&
      /context[_ ]?length|maximum context|too many tokens|max_tokens|token limit|input is too long/i.test(rawBody)
    ) {
      throw providerErr(
        'ECONTEXT_LENGTH',
        `${channelId} 上下文或 max_tokens 超出模型限制 (HTTP 400)，请缩减单节点输入或拆分任务节点：${snippet}`
      );
    }
    if (res.status >= 500) {
      throw providerErr('ESERVER', `${channelId} server error (${res.status}): ${snippet}`);
    }
    throw providerErr('EPROVIDER', `${channelId} HTTP ${res.status}: ${snippet}`);
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw providerErr('EPROVIDER', `${channelId} returned non-JSON body: ${rawBody.slice(0, 200)}`);
  }

  const choice = data?.choices?.[0];
  const finishReason = choice?.finish_reason ?? null;
  const text = choice?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    if (finishReason === 'length') {
      const compTok = data?.usage?.completion_tokens;
      const reasTok = data?.usage?.completion_tokens_details?.reasoning_tokens;
      const hasReasoning = Boolean(choice?.message?.reasoning_content);
      const diag = [
        Number.isFinite(compTok) ? `completion_tokens=${compTok}` : null,
        Number.isFinite(reasTok) ? `reasoning_tokens=${reasTok}` : null,
        `hasReasoning=${hasReasoning}`,
      ].filter(Boolean).join(', ');
      throw providerErr(
        'ETRUNCATED',
        `${channelId} 输出达到 max_tokens (${maxTokens}) 上限且正文为空（${diag}；可能推理过程耗尽输出额度），请拆分节点或精简输出要求。`
      );
    }
    throw providerErr(
      'EPROVIDER',
      `${channelId} returned empty content (finish_reason=${finishReason ?? 'unknown'})`
    );
  }
  return {
    text,
    finishReason,
    usage: data?.usage ?? undefined,
  };
}

// Backward-compatible alias
export const callParatera = callOpenAICompatible;

const BUILTIN_CODEX_MODELS = [
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
];

export async function listOpenAICompatibleModels({
  channelId = 'paratera',
  baseUrl,
  apiKey,
  fetchImpl = globalThis.fetch,
}) {
  if (!apiKey || apiKey === '${PARATERA_API_KEY}') {
    throw providerErr('EAUTH', `渠道 "${channelId}" 未配置 API Key，无法拉取可用模型列表。`);
  }
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  let raw;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: ctrl.signal,
    });
    raw = await res.text();
  } catch (e) {
    if (ctrl.signal.aborted || e?.name === 'AbortError') {
      throw providerErr('ETIMEOUT', `拉取 ${channelId} 模型列表超时（15s），请检查网络或 Base URL。`);
    }
    throw providerErr('ETRANSPORT', `拉取 ${channelId} 模型列表网络失败：${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw providerErr('EPROVIDER', `拉取 ${channelId} 模型列表失败 (HTTP ${res.status}): ${raw.slice(0, 200)}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw providerErr('EPROVIDER', `${channelId} /models 返回非 JSON`);
  }
  const items = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  const ids = [...new Set(items.map((x) => (typeof x === 'string' ? x : x?.id || x?.slug || '')).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b)
  );
  return ids;
}

export async function listCodexLocalModels() {
  const found = new Set(BUILTIN_CODEX_MODELS);
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    const raw = await fs.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    for (const m of parsed?.models || []) {
      if (m?.slug && m?.visibility !== 'hide') {
        found.add(String(m.slug));
      }
    }
  } catch {
    /* fallback to built-in list */
  }
  return [...found];
}

export async function listAntigravityNativeModels({ env = process.env, fallback = [], fetchImpl = globalThis.fetch } = {}) {
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  const addr = env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  if (token && typeof fetchImpl === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetchImpl(`http://${addr}/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
        },
        body: '{}',
        signal: ctrl.signal,
      });
      if (res.ok) {
        const data = JSON.parse(await res.text());
        const labels = [...new Set((data?.clientModelConfigs || []).map((c) => c?.label).filter(Boolean))];
        if (labels.length > 0) return labels;
      }
    } catch {
      /* fallback to static list */
    } finally {
      clearTimeout(timer);
    }
  }
  return [...fallback];
}

export function resolveCodexBin(codexBin, env = process.env) {
  if (codexBin && String(codexBin).trim()) return String(codexBin).trim();
  if (env.CODEX_CLI_PATH && String(env.CODEX_CLI_PATH).trim()) return String(env.CODEX_CLI_PATH).trim();
  if (process.platform === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd');
  }
  return 'codex';
}

async function codexInvocation(bin) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return [process.execPath, path.resolve(bin)];
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(bin)) return [bin];
  // npm's official shim delegates to this JS entry point. Launch it directly so
  // cmd.exe cannot reinterpret quotes or metacharacters in model and file arguments.
  const npmEntry = path.resolve(path.dirname(bin), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (path.basename(bin).toLowerCase() === 'codex.cmd' &&
      await fs.stat(npmEntry).then((st) => st.isFile(), () => false)) return [process.execPath, npmEntry];
  throw providerErr('EAUTH', 'Use the Codex executable or the official npm Codex installation on Windows.');
}

export async function probeCodexCli({ codexBin, env = process.env } = {}) {
  const bin = resolveCodexBin(codexBin, env);
  let command, prefix;
  try {
    [command, ...prefix] = await codexInvocation(bin);
  } catch (e) {
    return { ok: false, bin, error: e.message };
  }
  const runOne = (args) =>
    new Promise((resolve) => {
      const child = spawn(command, [...prefix, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve({ code: -1, stdout: out, stderr: 'timeout' });
      }, 8000);
      child.stdout.on('data', (c) => {
        out += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        err += c.toString('utf8');
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout: '', stderr: e.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: out.trim(), stderr: err.trim() });
      });
    });

  const ver = await runOne(['--version']);
  if (ver.code !== 0) {
    return { ok: false, bin, error: ver.stderr || ver.stdout || `codex exited with code ${ver.code}` };
  }
  const login = await runOne(['login', 'status']);
  const loginText = (login.stdout || login.stderr || '').trim();
  return {
    ok: login.code === 0,
    bin,
    version: ver.stdout || ver.stderr,
    loginStatus: loginText,
    error: login.code === 0 ? undefined : loginText || 'not logged in (run `codex login`)',
  };
}

export async function callCodexCli({
  model = 'gpt-6.2-sol',
  system,
  prompt,
  cwd,
  images = [],
  reasoningEffort = 'high',
  signal,
  codexBin,
  outputSchema = null,
  onProgress = null,
}) {
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(reasoningEffort) ? reasoningEffort : 'high';
  const bin = resolveCodexBin(codexBin);
  const [command, ...prefix] = await codexInvocation(bin);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-codex-'));
  const outFile = path.join(tmpDir, `last-${randomUUID()}.txt`);
  let schemaFile = null;

  try {
    const cliArgs = [
      'exec',
      '-m', model,
      '-s', 'read-only',
      '--ephemeral',
      '--skip-git-repo-check',
      // Do NOT pass --ignore-user-config or --ignore-rules: on Windows Codex CLI v0.172.0,
      // those flags drop the user's configured provider endpoint and cause execpolicy to reject read-only Get-Content.
      '--disable', 'apps',
      '--disable', 'plugins',
      '--disable', 'hooks',
      '--color', 'never',
      '--json',
      '-c', 'approval_policy="never"',
      '-c', 'web_search="disabled"',
      '-c', `model_reasoning_effort="${effort}"`,
      '-o', outFile,
    ];
    if (cwd) {
      cliArgs.push('-C', cwd);
    }
    if (outputSchema) {
      schemaFile = path.join(tmpDir, 'schema.json');
      await fs.writeFile(schemaFile, JSON.stringify(outputSchema, null, 2), 'utf8');
      cliArgs.push('--output-schema', schemaFile);
    }
    for (const img of images) {
      cliArgs.push('-i', img);
    }
    cliArgs.push('-');

    const fullPrompt = `${system}\n\n${prompt}\n`;

    const result = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : providerErr('ECANCEL', 'codex CLI cancelled before start'));
        return;
      }

      const child = spawn(command, [...prefix, ...cliArgs], {
        cwd: cwd || os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (errObj, val) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (errObj) reject(errObj);
        else resolve(val);
      };

      const killChild = () => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill();
        } catch {
          /* already exited */
        }
      };
      const onAbort = () => {
        if (process.platform === 'win32' && child.pid) {
          const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          try {
            const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
            killer.on('error', killChild);
            killer.on('close', (code) => {
              if (code !== 0) killChild();
            });
            return;
          } catch {
            /* Fall back to terminating the child directly. */
          }
        }
        killChild();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const MAX_STDIO_CHARS = 2 * 1024 * 1024;
      const outDecoder = new StringDecoder('utf8');
      const errDecoder = new StringDecoder('utf8');
      let jsonlBuf = '';
      let discardLine = false;
      let lastAgentText = '';
      let turnFailure = '';
      const appendTail = (cur, text) => {
        const next = cur + text;
        return next.length > MAX_STDIO_CHARS ? next.slice(-MAX_STDIO_CHARS) : next;
      };
      const handleJsonLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }
        const at = new Date().toISOString();
        const item = ev?.item;
        if (ev?.type === 'turn.failed') {
          turnFailure = String(ev.error?.message || 'Codex turn failed');
          return;
        }
        const progress = (action) => {
          try {
            onProgress?.({ at, action });
          } catch {
            /* A telemetry consumer must not interrupt the subprocess. */
          }
        };
        if (ev?.type === 'turn.started') {
          progress('已连接审查模型，开始分析审查包…');
        } else if (ev?.type === 'item.started' && item?.type === 'command_execution') {
          const cmd = String(item.command || '').replace(/\s+/g, ' ').trim();
          const shortCmd = cmd.length > 90 ? cmd.slice(0, 87) + '…' : cmd;
          progress(shortCmd ? `正在读取/检查：${shortCmd}` : '正在执行只读检查命令…');
        } else if (ev?.type === 'item.completed' && item?.type === 'command_execution') {
          progress(Number.isInteger(item.exit_code) ? `已完成只读检查（exit=${item.exit_code}）` : '只读检查已结束');
        } else if (ev?.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          lastAgentText = item.text.trim();
          progress('已生成审查意见，正在整理最终结论…');
        }
      };
      const consumeStdout = (text) => {
        stdout = appendTail(stdout, text);
        let start = 0;
        while (start < text.length) {
          const nl = text.indexOf('\n', start);
          const end = nl === -1 ? text.length : nl;
          if (!discardLine && jsonlBuf.length + end - start <= MAX_STDIO_CHARS) {
            jsonlBuf += text.slice(start, end);
          } else {
            discardLine = true;
            jsonlBuf = '';
          }
          if (nl === -1) break;
          if (!discardLine) handleJsonLine(jsonlBuf);
          discardLine = false;
          jsonlBuf = '';
          start = nl + 1;
        }
      };
      child.stdout.on('data', (chunk) => consumeStdout(outDecoder.write(chunk)));
      child.stderr.on('data', (chunk) => {
        stderr = appendTail(stderr, errDecoder.write(chunk));
      });
      child.stdin.on('error', () => {
        /* ignore EPIPE if codex exits before consuming full prompt */
      });
      child.on('error', (e) => {
        finish(providerErr('EAUTH', `failed to launch official Codex CLI (${bin}): ${e.message}`));
      });
      child.on('close', (code) => {
        if (signal?.aborted) {
          finish(signal.reason instanceof Error ? signal.reason : providerErr('ECANCEL', 'codex CLI cancelled'));
          return;
        }
        consumeStdout(outDecoder.end());
        if (!discardLine && jsonlBuf) handleJsonLine(jsonlBuf);
        stderr = appendTail(stderr, errDecoder.end());
        finish(null, { code, stdout, stderr, lastAgentText, turnFailure });
      });

      try {
        child.stdin.write(fullPrompt, 'utf8');
        child.stdin.end();
      } catch {
        /* handled by child close/error */
      }
    });

    let lastMsg = '';
    try {
      lastMsg = (await fs.readFile(outFile, 'utf8')).trim();
    } catch {
      lastMsg = '';
    }

    if (result.code !== 0 || result.turnFailure) {
      const detail = (result.turnFailure || result.stderr.trim() || result.stdout.trim() || lastMsg).trim().slice(-600);
      if (/login|\bauth(?:entication)?\b|unauthorized|\b40[13]\b/i.test(detail)) {
        throw providerErr('EAUTH', `Codex CLI 未登录或订阅鉴权失败，请先在终端运行 codex login：${detail}`);
      }
      if (/rate.limit|\bquota\b|usage limit|\b429\b/i.test(detail)) {
        throw providerErr('ERATE_LIMIT', `Codex CLI ChatGPT Plus 额度受限：${detail}`);
      }
      throw providerErr('EPROVIDER', `Codex CLI failed (exit=${result.code}): ${detail}`);
    }

    const text = lastMsg || result.lastAgentText || '';
    if (!text) {
      throw providerErr('EPROVIDER', 'Codex CLI returned empty response');
    }
    return {
      text,
      usage: { provider: 'openai-codex-cli', model, sandbox: 'read-only', effort },
    };
  } finally {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export function createGenerate({
  cwd,
  env = process.env,
  settings = null,
  fetchImpl = globalThis.fetch,
  codexImpl = callCodexCli,
}) {
  return async function generate({ role, provider, model, system, prompt, maxTokens, signal, beforeRequest }) {
    const activeSettings = settings || (await loadSettings(env));
    const routes = buildRoleRoutes(activeSettings);
    const expected = routes[role];
    if (!expected) {
      throw providerErr('EINVALIDROLE', `unsupported role "${role}"`);
    }
    if (provider !== expected.provider || model !== expected.model) {
      throw providerErr(
        'EROUTEVIOLATION',
        `route override denied for role "${role}": expected ${expected.provider}/${expected.model}, got ${provider}/${model}`
      );
    }

    const channelCfg = activeSettings.channels?.[provider];
    if (!channelCfg) {
      throw providerErr('EPROVIDER', `configured channel "${provider}" not found`);
    }

    if (channelCfg.type === 'openai-compatible') {
      const { key } = await resolveChannelApiKey(provider, channelCfg, env);
      return callOpenAICompatible({
        channelId: provider,
        model,
        system,
        prompt,
        maxTokens,
        signal,
        apiKey: key,
        baseUrl: channelCfg.baseUrl,
        fetchImpl,
        beforeRequest,
      });
    }

    if (channelCfg.type === 'openai-codex-cli') {
      await beforeRequest?.(maxTokens);
      signal?.throwIfAborted();
      return codexImpl({
        model,
        system,
        prompt,
        cwd,
        reasoningEffort: channelCfg.reasoningEffort || env.CODEX_REVIEW_EFFORT || 'high',
        signal,
        codexBin: channelCfg.codexPath || env.CODEX_CLI_PATH,
      });
    }

    if (channelCfg.type === 'antigravity-native') {
      throw providerErr(
        'ENATIVEHOST',
        `角色 "${role}" 当前路由到 Antigravity 原生模型（${model}），需由 Antigravity 主会话/子代理执行；如需由 formation_run 自动隔离调度，请在 Formation Settings 中将其切换为 Paratera / OpenAI 兼容 API 或 Codex CLI 渠道。`
      );
    }

    throw providerErr('EPROVIDER', `unsupported channel type "${channelCfg.type}"`);
  };
}
