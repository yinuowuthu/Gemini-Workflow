// Persistent per-plugin channel & per-role model configuration for gemini-workflow.
// Stored in ${PLUGIN_DATA}/settings.json (never inside the plugin repo or workspace).
// Plans (plan.json) remain strictly forbidden from overriding provider/model/limits;
// only the user can change channels and per-role models via the settings UI or settings.json.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const ROLES = Object.freeze(['code', 'write', 'research', 'figure', 'review']);
export const HOST_ROLES = Object.freeze(['plan', 'report']);
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const DEFAULT_HOST_ROLES = Object.freeze({
  plan: Object.freeze({ channel: 'antigravity-native', model: 'Claude Opus 5.5 (Medium)' }),
  report: Object.freeze({ channel: 'antigravity-native', model: 'Gemini 4 Neon (Medium)' }),
});

export const ANTIGRAVITY_NATIVE_MODELS = Object.freeze([
  'Claude Opus 5.5 (High)',
  'Claude Opus 5.5 (Medium)',
  'Claude Opus 5.5 (Low)',
  'Claude Sonnet 5.5 (High)',
  'Claude Sonnet 5.5 (Medium)',
  'Claude Sonnet 5.5 (Low)',
  'Gemini 4 Neon (XHigh)',
  'Gemini 4 Neon (High)',
  'Gemini 4 Neon (Medium)',
  'Gemini 4 Neon (Low)',
  'Gemini 4 Carbon (High)',
  'Gemini 4 Carbon (Medium)',
  'Gemini 4 Carbon (Low)',
  'Gemini 4 Argon (High)',
  'Gemini 4 Argon (Medium)',
  'Gemini 4 Argon (Low)',
  'Gemini 4 Hydrogen (XHigh)',
  'Gemini 4 Hydrogen (High)',
  'Gemini 4 Hydrogen (Medium)',
  'Gemini 4 Hydrogen (Low)',
  'Gemini 3.8 Flash (High)',
  'Gemini 3.8 Flash (Medium)',
  'Gemini 3.8 Flash (Low)',
  'Orchestrator (Neon)',
  'Orchestrator (Carbon)',
  'Orchestrator (Argon)',
  'GPT-OSS 120B (Medium)',
]);

export const DEFAULT_CHANNELS = Object.freeze({
  'antigravity-native': Object.freeze({
    type: 'antigravity-native',
    label: 'Antigravity 原生模型（无需 API Key）',
  }),
  paratera: Object.freeze({
    type: 'openai-compatible',
    label: 'Paratera（默认）',
    baseUrl: 'https://llmapi.paratera.com/v1',
    apiKey: '',
  }),
  'openai-codex-cli': Object.freeze({
    type: 'openai-codex-cli',
    label: 'OpenAI Codex CLI（本机 ChatGPT 登录）',
    codexPath: '',
    reasoningEffort: 'high',
  }),
});

export const DEFAULT_ROLE_ASSIGNMENTS = Object.freeze({
  code: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  write: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  research: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  figure: Object.freeze({ channel: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
  review: Object.freeze({ channel: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
});

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function cfgErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function getPluginDataDir(env = process.env) {
  if (env.PLUGIN_DATA && String(env.PLUGIN_DATA).trim()) {
    return String(env.PLUGIN_DATA).trim();
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'gemini-workflow');
}

export function getSettingsFilePath(env = process.env) {
  return path.join(getPluginDataDir(env), 'settings.json');
}

export function createDefaultSettings(env = process.env) {
  return {
    version: 1,
    channels: {
      'antigravity-native': {
        ...DEFAULT_CHANNELS['antigravity-native'],
      },
      paratera: {
        ...DEFAULT_CHANNELS.paratera,
        baseUrl: env.PARATERA_BASE_URL || DEFAULT_CHANNELS.paratera.baseUrl,
      },
      'openai-codex-cli': {
        ...DEFAULT_CHANNELS['openai-codex-cli'],
        codexPath: env.CODEX_CLI_PATH || '',
        reasoningEffort: REASONING_EFFORTS.includes(env.CODEX_REVIEW_EFFORT)
          ? env.CODEX_REVIEW_EFFORT
          : 'high',
      },
    },
    roles: {
      code: { ...DEFAULT_ROLE_ASSIGNMENTS.code },
      write: { ...DEFAULT_ROLE_ASSIGNMENTS.write },
      research: { ...DEFAULT_ROLE_ASSIGNMENTS.research },
      figure: { ...DEFAULT_ROLE_ASSIGNMENTS.figure },
      review: { ...DEFAULT_ROLE_ASSIGNMENTS.review },
    },
    hostRoles: {
      plan: { ...DEFAULT_HOST_ROLES.plan },
      report: { ...DEFAULT_HOST_ROLES.report },
    },
  };
}

export function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export async function resolveParateraFallbackKey(env = process.env) {
  const direct = env.PARATERA_API_KEY;
  if (typeof direct === 'string' && direct.trim() && direct.trim() !== '${PARATERA_API_KEY}') {
    return { key: direct.trim(), source: 'env' };
  }

  const envFile = path.join(getPluginDataDir(env), 'paratera.env');
  try {
    const raw = await fs.readFile(envFile, 'utf8');
    const m = raw.match(/^\s*PARATERA_API_KEY\s*=\s*(.+?)\s*$/m);
    if (m) {
      const val = m[1].trim().replace(/^["']|["']$/g, '');
      if (val) return { key: val, source: 'paratera.env' };
    }
  } catch {
    /* optional */
  }

  const credFile = env.PARATERA_CREDENTIALS_FILE || path.join(os.homedir(), '.dsh', '.credentials.yaml');
  try {
    const raw = await fs.readFile(credFile, 'utf8');
    const refsIdx = raw.search(/^refs:\s*$/m);
    const section = refsIdx >= 0 ? raw.slice(refsIdx) : raw;
    const endIdx = section.slice(5).search(/^\S+:\s*$/m);
    const refsBlock = endIdx >= 0 ? section.slice(0, 5 + endIdx) : section;
    const m = refsBlock.match(/^\s+PARATERA_API_KEY:\s*(.+?)\s*$/m);
    if (m) {
      const val = m[1].trim().replace(/^["']|["']$/g, '');
      if (val) return { key: val, source: 'credentials.yaml' };
    }
  } catch {
    /* optional */
  }

  return { key: '', source: 'none' };
}

export async function resolveChannelApiKey(channelId, channelCfg, env = process.env) {
  const saved = typeof channelCfg?.apiKey === 'string' ? channelCfg.apiKey.trim() : '';
  if (saved) return { key: saved, source: 'settings' };
  if (channelId === 'paratera') {
    const curUrl = String(channelCfg?.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    const defaultUrl = String(env.PARATERA_BASE_URL || DEFAULT_CHANNELS.paratera.baseUrl)
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
    if (!curUrl || curUrl === defaultUrl || curUrl.startsWith('https://llmapi.paratera.com/')) {
      return resolveParateraFallbackKey(env);
    }
  }
  return { key: '', source: 'none' };
}

export function normalizeAndValidateSettings(raw, existing = null, env = process.env) {
  const defaults = createDefaultSettings(env);
  const prev = existing || defaults;
  const input = raw && typeof raw === 'object' ? raw : {};

  const outChannels = {};
  const rawChannels = input.channels && typeof input.channels === 'object' ? input.channels : prev.channels;

  for (const [id, ch] of Object.entries(rawChannels || {})) {
    if (!CHANNEL_ID_RE.test(id)) {
      throw cfgErr('EINVALIDCONFIG', `invalid channel id "${id}" (use lowercase letters, digits, - or _)`);
    }
    if (!ch || typeof ch !== 'object') {
      throw cfgErr('EINVALIDCONFIG', `channel "${id}" must be an object`);
    }
    const type = ch.type;
    const prevCh = prev.channels?.[id];

    if (type === 'openai-compatible') {
      const baseUrl = String(ch.baseUrl || '').trim();
      if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
        throw cfgErr('EINVALIDCONFIG', `channel "${id}" baseUrl must be a valid http(s) URL`);
      }
      const normUrl = baseUrl.replace(/\/+$/, '');
      const prevUrl = prevCh?.type === 'openai-compatible' ? String(prevCh.baseUrl || '').replace(/\/+$/, '') : '';
      // Never silently forward an old API key to a different baseUrl
      let apiKey = prevCh?.type === 'openai-compatible' && prevUrl === normUrl ? String(prevCh.apiKey || '') : '';
      if (ch.clearApiKey === true) {
        apiKey = '';
      } else if (typeof ch.apiKey === 'string' && ch.apiKey.trim()) {
        apiKey = ch.apiKey.trim();
      }
      outChannels[id] = {
        type: 'openai-compatible',
        label: String(ch.label || id).trim().slice(0, 64) || id,
        baseUrl: normUrl,
        apiKey,
      };
    } else if (type === 'openai-codex-cli') {
      const effort = REASONING_EFFORTS.includes(ch.reasoningEffort) ? ch.reasoningEffort : 'high';
      outChannels[id] = {
        type: 'openai-codex-cli',
        label: String(ch.label || 'OpenAI Codex CLI').trim().slice(0, 64) || 'OpenAI Codex CLI',
        codexPath: String(ch.codexPath || '').trim(),
        reasoningEffort: effort,
      };
    } else if (type === 'antigravity-native') {
      outChannels[id] = {
        type: 'antigravity-native',
        label: String(ch.label || DEFAULT_CHANNELS['antigravity-native'].label).trim().slice(0, 64),
      };
    } else {
      throw cfgErr('EINVALIDCONFIG', `channel "${id}" has unsupported type "${type}"`);
    }
  }

  // Always ensure built-in antigravity-native channel is available even when migrating older settings.json
  if (!outChannels['antigravity-native']) {
    outChannels['antigravity-native'] = { ...defaults.channels['antigravity-native'] };
  }
  if (Object.keys(outChannels).length === 0) {
    Object.assign(outChannels, defaults.channels);
  }

  const outRoles = {};
  const rawRoles = input.roles && typeof input.roles === 'object' ? input.roles : prev.roles;
  for (const role of ROLES) {
    const r = rawRoles?.[role] || prev.roles?.[role] || defaults.roles[role];
    const channel = String(r?.channel || '').trim();
    const model = String(r?.model || '').trim();
    if (!channel || !outChannels[channel]) {
      throw cfgErr('EINVALIDCONFIG', `role "${role}" references unknown channel "${channel}"`);
    }
    if (!model || model.length > 128) {
      throw cfgErr('EINVALIDCONFIG', `role "${role}" must specify a non-empty model name`);
    }
    outRoles[role] = { channel, model };
  }

  const outHostRoles = {};
  const rawHostRoles = input.hostRoles && typeof input.hostRoles === 'object' ? input.hostRoles : prev.hostRoles;
  for (const hr of HOST_ROLES) {
    const r = rawHostRoles?.[hr] || prev.hostRoles?.[hr] || defaults.hostRoles[hr];
    const channel = String(r?.channel || '').trim() || 'antigravity-native';
    if (!outChannels[channel]) {
      throw cfgErr('EINVALIDCONFIG', `hostRole "${hr}" references unknown channel "${channel}"`);
    }
    const model = String(r?.model || '').trim() || defaults.hostRoles[hr].model;
    outHostRoles[hr] = {
      channel,
      model: model.slice(0, 128),
    };
  }

  return {
    version: 1,
    channels: outChannels,
    roles: outRoles,
    hostRoles: outHostRoles,
  };
}

export async function loadSettings(env = process.env) {
  const defaults = createDefaultSettings(env);
  const filePath = getSettingsFilePath(env);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return normalizeAndValidateSettings(parsed, defaults, env);
  } catch (e) {
    if (e.code === 'ENOENT') return defaults;
    return defaults;
  }
}

export async function saveSettings(input, env = process.env) {
  const existing = await loadSettings(env);
  const next = normalizeAndValidateSettings(input, existing, env);
  const dir = getPluginDataDir(env);
  const filePath = getSettingsFilePath(env);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.settings-${randomUUID()}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
  return next;
}

export function buildRoleRoutes(settings) {
  const routes = {};
  for (const role of ROLES) {
    const r = settings.roles[role];
    routes[role] = { provider: r.channel, model: r.model };
  }
  return routes;
}

export async function sanitizeSettingsForUi(settings, env = process.env) {
  const channels = {};
  for (const [id, ch] of Object.entries(settings.channels || {})) {
    if (ch.type === 'openai-compatible') {
      const resolved = await resolveChannelApiKey(id, ch, env);
      channels[id] = {
        type: ch.type,
        label: ch.label,
        baseUrl: ch.baseUrl,
        hasApiKey: Boolean(resolved.key),
        apiKeySource: resolved.source,
        apiKeyPreview: maskSecret(resolved.key),
      };
    } else if (ch.type === 'antigravity-native') {
      channels[id] = {
        type: ch.type,
        label: ch.label,
      };
    } else {
      channels[id] = {
        type: ch.type,
        label: ch.label,
        codexPath: ch.codexPath || '',
        reasoningEffort: ch.reasoningEffort || 'high',
      };
    }
  }
  return {
    version: settings.version,
    settingsFile: getSettingsFilePath(env),
    channels,
    roles: settings.roles,
    hostRoles: settings.hostRoles || createDefaultSettings(env).hostRoles,
    nativeModels: [...ANTIGRAVITY_NATIVE_MODELS],
  };
}
