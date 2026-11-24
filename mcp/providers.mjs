// Model provider execution for gemini-workflow formation MCP server.
// Zero external dependencies (Node 24 stdlib + native fetch).
//
// Default routing policy (customizable by user via ${PLUGIN_DATA}/settings.json,
// never overridable by LLM plans or prompts):
// - code               -> paratera / DeepSeek-V4.1-Flash-1017
// - write, research    -> paratera / Kimi-K3.1-Pro
// - figure, review     -> openai-codex-cli / gpt-6.2-sol

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
    '你是 formation 分工中的代码与数据实现节点。',
    '只按收到的指令与明确输入产出文件，不编造未提供的数据或接口，不假装已经运行测试。',
    '只输出 prompt 要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
  write: [
    '你是 formation 分工中的一个写作节点，只按收到的指令完成本节点，看不到主会话历史。',
    '',
    '写作硬标准（speak-human）：',
    '1. 先想清楚本段要回答的问题和推进方向；只写材料里有的事实、数字、条件与关系，开头不铺背景，结尾不拔高，不替材料下总评。',
    '2. 每个数字必须连着它的主体与条件一起写，禁止压缩导致主体与数字错位。',
    '3. 严格避开 11 类 AI 味：杂糅句（不同主语或因果用逗号硬焊）、聊天腔与引导语、翻译腔（就……而言/在……层面/进行了/得以）、频繁否定立论（不是 X 而是 Y/并非扎堆）、防御性找补（材料未要求时硬加“需要注意的是/在一定程度上/尚待进一步验证”）、破折号、用引号强调、冒号分号密集、生造名词、替材料下总评、数字丢主体。',
    '4. 保留标准专业术语，不为了顺口换成大白话；写完先删只作评价或读者能自己推出来的多余句子。',
    '',
    '只输出 prompt 要求的那个 JSON 对象，不要附加解释。',
  ].join('\n'),
  research: [
    '你是 formation 分工中的资料分析节点，只根据给定输入做分析与归纳，无联网与本地工具，不编造出处和数字。',
    '只输出 prompt 要求的单个 JSON 对象，不要附加解释。',
  ].join('\n'),
  figure: [
    '你是 formation 分工中的图表与视觉审查节点（只读模式），只按收到的指令生成结构化文本或 SVG，不修改工作区文件。',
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
  required: ['verdict', 'summary', 'blocking_issues', 'non_blocking', 'evidence'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'BLOCK'] },
    summary: { type: 'string' },
    blocking_issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['location', 'issue', 'impact', 'fix'],
        properties: {
          location: { type: 'string' },
          issue: { type: 'string' },
          impact: { type: 'string' },
          fix: { type: 'string' },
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
}) {
  if (!apiKey || apiKey === '${PARATERA_API_KEY}') {
    throw providerErr(
      'EAUTH',
      `渠道 "${channelId}" 未配置 API Key。请在侧边栏打开 "Formation Settings" 面板填入 API Key，或设置 PARATERA_API_KEY 环境变量。`
    );
  }
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        max_tokens: maxTokens,
        temperature: 0.2,
      }),
      signal,
    });
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') {
      throw providerErr('ETIMEOUT', `${channelId} request aborted or timed out: ${e.message}`);
    }
    throw providerErr('ETRANSPORT', `${channelId} network error: ${e.message}`);
  }

  const rawBody = await res.text();
  if (!res.ok) {
    const snippet = rawBody.slice(0, 300);
    if (res.status === 401 || res.status === 403) {
      throw providerErr('EAUTH', `${channelId} auth failed (${res.status}): ${snippet}`);
    }
    if (res.status === 429) {
      throw providerErr('ERATE_LIMIT', `${channelId} rate limited (${res.status}): ${snippet}`);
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
  const text = choice?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    throw providerErr(
      'EPROVIDER',
      `${channelId} returned empty content (finish_reason=${choice?.finish_reason ?? 'unknown'})`
    );
  }
  return {
    text,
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
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (e) {
    throw providerErr('ETRANSPORT', `拉取 ${channelId} 模型列表网络失败：${e.message}`);
  }
  const raw = await res.text();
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

export async function probeCodexCli({ codexBin, env = process.env } = {}) {
  const bin = resolveCodexBin(codexBin, env);
  const runOne = (args) =>
    new Promise((resolve) => {
      const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
      const child = isWinCmd
        ? spawn('cmd.exe', ['/d', '/s', '/c', bin, ...args], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
        : spawn(bin, args, {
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
  reasoningEffort = 'medium',
  signal,
  codexBin,
  outputSchema = null,
}) {
  const effort = ['low', 'medium', 'high'].includes(reasoningEffort) ? reasoningEffort : 'medium';
  const bin = resolveCodexBin(codexBin);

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
      '--ignore-user-config',
      '--ignore-rules',
      '--color', 'never',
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
        reject(providerErr('ECANCEL', 'codex CLI cancelled before start'));
        return;
      }

      const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
      const child = isWinCmd
        ? spawn('cmd.exe', ['/d', '/s', '/c', bin, ...cliArgs], {
            cwd: cwd || os.tmpdir(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          })
        : spawn(bin, cliArgs, {
            cwd: cwd || os.tmpdir(),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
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

      const onAbort = () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(providerErr('ETIMEOUT', 'codex CLI aborted or timed out'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (e) => {
        finish(providerErr('EAUTH', `failed to launch official Codex CLI (${bin}): ${e.message}`));
      });
      child.on('close', (code) => {
        finish(null, { code, stdout, stderr });
      });

      child.stdin.write(fullPrompt, 'utf8');
      child.stdin.end();
    });

    let lastMsg = '';
    try {
      lastMsg = (await fs.readFile(outFile, 'utf8')).trim();
    } catch {
      lastMsg = '';
    }

    if (result.code !== 0 && !lastMsg) {
      const detail = (result.stderr || result.stdout || '').trim().slice(-600);
      if (/login|auth|unauthorized|401|403/i.test(detail)) {
        throw providerErr('EAUTH', `Codex CLI 未登录或订阅鉴权失败，请先在终端运行 codex login：${detail}`);
      }
      if (/rate|quota|limit|429/i.test(detail)) {
        throw providerErr('ERATE_LIMIT', `Codex CLI ChatGPT Plus 额度受限：${detail}`);
      }
      throw providerErr('EPROVIDER', `Codex CLI exited with code ${result.code}: ${detail}`);
    }

    const text = lastMsg || result.stdout.trim();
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
  return async function generate({ role, provider, model, system, prompt, maxTokens, signal }) {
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
      });
    }

    if (channelCfg.type === 'openai-codex-cli') {
      return codexImpl({
        model,
        system,
        prompt,
        cwd,
        reasoningEffort: channelCfg.reasoningEffort || env.CODEX_REVIEW_EFFORT || 'medium',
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
