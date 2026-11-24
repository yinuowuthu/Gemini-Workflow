import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const CUSTOM_SENTINEL = '__custom__';

const CHANNEL_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', label: 'OpenRouter (Claude/Gemini/GPT)', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'gemini-api', label: 'Google Gemini (OpenAI 兼容)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1' },
];

const RECOMMENDED_MODELS = {
  'antigravity-native': ['Claude Opus 5.5 (High)', 'Claude Sonnet 5.5 (High)', 'Gemini 4 Neon (High)', 'Gemini 4 Neon (Medium)'],
  paratera: ['DeepSeek-V4.1-Flash-1017', 'Kimi-K3.1-Pro'],
  'openai-codex-cli': ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol'],
};

const DEFAULT_NATIVE_MODELS = [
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
];

const PIPELINE_STAGES = [
  {
    badge: 'Stage 1',
    kind: 'host',
    title: '规划与拆解（Lead）',
    desc: '由 Antigravity 主会话直接执行 formation_plan_lock，不消耗外部 API Key（需在顶部模型选择器切到对应模型）',
    roles: [
      { key: 'plan', name: '规划主控', defaultModel: 'Claude Opus 5.5 (High)' },
    ],
  },
  {
    badge: 'Stage 2',
    kind: 'mcp',
    title: '隔离执行节点',
    desc: '通过 formation_run 零工具隔离执行，每个角色可独立指定渠道与模型',
    roles: [
      { key: 'code', name: '代码与数据', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'write', name: '写作节点', defaultChannel: 'paratera', defaultModel: 'Kimi-K3.1-Pro' },
      { key: 'research', name: '资料分析', defaultChannel: 'paratera', defaultModel: 'Kimi-K3.1-Pro' },
    ],
  },
  {
    badge: 'Stage 3',
    kind: 'mcp',
    title: '独立审查与审图',
    desc: '通过 formation_review 只读核验并签发 REVIEW_PASSED 闸门（默认 Codex CLI，也可切到任意 API 渠道）',
    roles: [
      { key: 'review', name: '独立 Review', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
      { key: 'figure', name: '图表与视觉', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
    ],
  },
  {
    badge: 'Stage 4',
    kind: 'host',
    title: '报告撰写与交付（Reporter）',
    desc: 'Review 通过后由 Antigravity 原生模型 / gemini-reporter 子代理按写作规范出稿',
    roles: [
      { key: 'report', name: '报告撰写', defaultModel: 'Gemini 4 Neon (High)' },
    ],
  },
];

const app = new App({ name: 'Formation Settings', version: '1.2.1' }, {});

let state = {
  settingsFile: '',
  channels: {},
  roles: {},
  hostRoles: {
    plan: { channel: 'antigravity-native', model: 'Claude Opus 5.5 (High)' },
    report: { channel: 'antigravity-native', model: 'Gemini 4 Neon (High)' },
  },
  nativeModels: [...DEFAULT_NATIVE_MODELS],
  channelModels: {},      // channelId -> string[]
  modelLoading: {},       // channelId -> boolean
  modelErrors: {},        // channelId -> string
  customInputMode: {},    // roleKey -> boolean
  draftKeys: {},
  clearKeys: {},
  testResults: {},
  busy: false,
  banner: null,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setBanner(type, text) {
  state.banner = text ? { type, text } : null;
  render();
}

function applyServerData(data) {
  if (!data || typeof data !== 'object' || !data.channels) return;
  state.settingsFile = data.settingsFile || '';
  state.channels = JSON.parse(JSON.stringify(data.channels || {}));
  state.roles = JSON.parse(JSON.stringify(data.roles || {}));
  if (data.hostRoles) {
    state.hostRoles = JSON.parse(JSON.stringify(data.hostRoles));
  }
  if (Array.isArray(data.nativeModels) && data.nativeModels.length > 0) {
    state.nativeModels = [...data.nativeModels];
    state.channelModels['antigravity-native'] = [...data.nativeModels];
  }
  state.draftKeys = {};
  state.clearKeys = {};
  render();
}

function parseToolResult(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res?.content?.find((c) => c.type === 'text')?.text;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, error: { message: text } };
    }
  }
  return { ok: false, error: { message: 'Empty server response' } };
}

async function fetchModelsForChannel(channelId, silent = false) {
  const ch = state.channels[channelId];
  if (!ch) return;
  state.modelLoading[channelId] = true;
  state.modelErrors[channelId] = '';
  render();
  try {
    if (!silent && (state.draftKeys[channelId]?.trim() || state.clearKeys[channelId])) {
      await saveAll(false);
    }
    const res = await app.callServerTool({
      name: 'formation_settings_models',
      arguments: { channelId },
    });
    const data = parseToolResult(res);
    if (data.ok && Array.isArray(data.models)) {
      state.channelModels[channelId] = data.models;
      state.modelErrors[channelId] = '';
    } else {
      const msg = data.error?.message || '拉取模型列表失败';
      if (!silent) state.modelErrors[channelId] = msg;
    }
  } catch (e) {
    if (!silent) state.modelErrors[channelId] = e.message;
  } finally {
    state.modelLoading[channelId] = false;
    render();
  }
}

async function prefetchAllConfiguredChannels() {
  const targets = Object.entries(state.channels)
    .filter(([, ch]) => ch.type === 'antigravity-native' || ch.type === 'openai-codex-cli' || ch.hasApiKey)
    .map(([id]) => id);
  // Keep concurrency <= 2 to stay within host in-flight limits
  for (let i = 0; i < targets.length; i += 2) {
    await Promise.all(targets.slice(i, i + 2).map((id) => fetchModelsForChannel(id, true)));
  }
}

async function refreshFromServer() {
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({ name: 'formation_settings_get', arguments: {} });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '读取配置失败');
    } else {
      applyServerData(data);
    }
  } catch (e) {
    setBanner('error', `读取配置失败：${e.message}`);
  } finally {
    state.busy = false;
    render();
  }
  await prefetchAllConfiguredChannels();
}

async function saveAll(reset = false) {
  state.busy = true;
  state.banner = null;
  render();
  try {
    let args;
    if (reset) {
      args = { reset: true };
    } else {
      const channelsPayload = {};
      for (const [id, ch] of Object.entries(state.channels)) {
        if (ch.type === 'openai-compatible') {
          channelsPayload[id] = {
            type: 'openai-compatible',
            label: ch.label || id,
            baseUrl: ch.baseUrl || '',
            ...(state.draftKeys[id]?.trim() ? { apiKey: state.draftKeys[id].trim() } : {}),
            ...(state.clearKeys[id] ? { clearApiKey: true } : {}),
          };
        } else if (ch.type === 'antigravity-native') {
          channelsPayload[id] = {
            type: 'antigravity-native',
            label: ch.label || 'Antigravity 原生模型（无需 API Key）',
          };
        } else {
          channelsPayload[id] = {
            type: 'openai-codex-cli',
            label: ch.label || 'OpenAI Codex CLI',
            codexPath: ch.codexPath || '',
            reasoningEffort: ch.reasoningEffort || 'medium',
          };
        }
      }
      args = { channels: channelsPayload, roles: state.roles, hostRoles: state.hostRoles };
    }

    const res = await app.callServerTool({ name: 'formation_settings_save', arguments: args });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '保存失败');
    } else {
      applyServerData(data);
      setBanner('success', reset ? '已恢复默认渠道与模型配置。' : '配置已保存到本地（密钥仅存于 PLUGIN_DATA，不进模型上下文）。');
    }
  } catch (e) {
    setBanner('error', `保存失败：${e.message}`);
  } finally {
    state.busy = false;
    render();
  }
}

async function testChannel(channelId) {
  state.testResults[channelId] = { loading: true };
  render();
  try {
    const ch = state.channels[channelId];
    if (state.draftKeys[channelId]?.trim() || state.clearKeys[channelId]) {
      await saveAll(false);
    }
    const roleEntry = Object.values(state.roles).find((r) => r.channel === channelId);
    const res = await app.callServerTool({
      name: 'formation_settings_test',
      arguments: { channelId, model: roleEntry?.model || '' },
    });
    const data = parseToolResult(res);
    if (data.ok) {
      const detail =
        ch?.type === 'antigravity-native'
          ? `${data.reply || '可用'} (${data.latencyMs}ms)`
          : ch?.type === 'openai-codex-cli'
            ? `${data.version || 'codex'} · ${data.loginStatus || '已登录'} (${data.latencyMs}ms)`
            : `${data.model} 返回 "${data.reply}" (${data.latencyMs}ms)`;
      state.testResults[channelId] = { ok: true, text: `连通正常：${detail}` };
    } else {
      state.testResults[channelId] = {
        ok: false,
        text: `失败：${data.error?.message || data.error || '未知错误'}`,
      };
    }
  } catch (e) {
    state.testResults[channelId] = { ok: false, text: `失败：${e.message}` };
  }
  render();
}

function applyPreset(presetId) {
  const p = CHANNEL_PRESETS.find((x) => x.id === presetId);
  if (!p) return;
  const idEl = document.getElementById('new-ch-id');
  const labelEl = document.getElementById('new-ch-label');
  const urlEl = document.getElementById('new-ch-url');
  if (idEl) idEl.value = p.id;
  if (labelEl) labelEl.value = p.label;
  if (urlEl) urlEl.value = p.baseUrl;
  document.getElementById('new-ch-key')?.focus();
}

function addCustomChannel() {
  const idEl = document.getElementById('new-ch-id');
  const labelEl = document.getElementById('new-ch-label');
  const urlEl = document.getElementById('new-ch-url');
  const keyEl = document.getElementById('new-ch-key');

  const id = (idEl?.value || '').trim().toLowerCase();
  const label = (labelEl?.value || '').trim() || id;
  const baseUrl = (urlEl?.value || '').trim();
  const apiKey = (keyEl?.value || '').trim();

  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
    setBanner('error', '渠道 ID 仅支持小写字母、数字、- 和 _（例如 deepseek、openrouter）。');
    return;
  }
  if (state.channels[id]) {
    setBanner('error', `渠道 "${id}" 已存在。`);
    return;
  }
  if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
    setBanner('error', '请输入有效的 http(s) Base URL（例如 https://api.deepseek.com/v1）。');
    return;
  }

  state.channels[id] = {
    type: 'openai-compatible',
    label,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    hasApiKey: Boolean(apiKey),
    apiKeySource: apiKey ? 'settings' : 'none',
    apiKeyPreview: apiKey ? '待保存' : '',
  };
  if (apiKey) state.draftKeys[id] = apiKey;
  if (idEl) idEl.value = '';
  if (labelEl) labelEl.value = '';
  if (urlEl) urlEl.value = '';
  if (keyEl) keyEl.value = '';
  setBanner('info', `已添加渠道 "${id}"，请点击右上角“保存配置”并拉取模型列表。`);
}

function removeCustomChannel(id) {
  if (id === 'antigravity-native' || id === 'paratera' || id === 'openai-codex-cli') return;
  const usedBy = Object.entries(state.roles)
    .filter(([, r]) => r.channel === id)
    .map(([k]) => k);
  if (usedBy.length > 0) {
    setBanner('error', `无法删除渠道 "${id}"：当前被角色 ${usedBy.join(', ')} 使用，请先切换它们的渠道。`);
    return;
  }
  delete state.channels[id];
  delete state.draftKeys[id];
  delete state.clearKeys[id];
  delete state.testResults[id];
  delete state.channelModels[id];
  setBanner('info', `已移除渠道 "${id}"，请点击“保存配置”生效。`);
}

function buildModelOptionsHtml(channelId, currentModel) {
  const recommended = RECOMMENDED_MODELS[channelId] || [];
  const fetched = state.channelModels[channelId] || [];
  const recSet = new Set(recommended);
  const rest = fetched.filter((m) => !recSet.has(m));

  const allKnown = new Set([...recommended, ...fetched]);
  const hasCustomCurrent = currentModel && !allKnown.has(currentModel);

  let html = '';
  if (hasCustomCurrent) {
    html += `<optgroup label="当前已选"><option value="${esc(currentModel)}" selected>${esc(currentModel)}</option></optgroup>`;
  }
  if (recommended.length > 0) {
    html += `<optgroup label="推荐模型">${recommended
      .map((m) => `<option value="${esc(m)}" ${currentModel === m ? 'selected' : ''}>${esc(m)}</option>`)
      .join('')}</optgroup>`;
  }
  if (rest.length > 0) {
    html += `<optgroup label="渠道全部可用模型 (${fetched.length})">${rest
      .map((m) => `<option value="${esc(m)}" ${currentModel === m ? 'selected' : ''}>${esc(m)}</option>`)
      .join('')}</optgroup>`;
  }
  html += `<option value="${CUSTOM_SENTINEL}">✏️ 手动输入自定义模型...</option>`;
  return html;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const channelIds = Object.keys(state.channels);

  const bannerHtml = state.banner
    ? `<div class="banner banner-${esc(state.banner.type)}">${esc(state.banner.text)}</div>`
    : '';

  const channelsHtml = channelIds
    .map((id) => {
      const ch = state.channels[id];
      const testRes = state.testResults[id];
      const isBuiltin = id === 'antigravity-native' || id === 'paratera' || id === 'openai-codex-cli';
      const fetchedCount = (state.channelModels[id] || []).length;
      const isLoadingModels = Boolean(state.modelLoading[id]);
      const modelErr = state.modelErrors[id];

      const modelsBadge = isLoadingModels
        ? `<span class="badge badge-muted">正在拉取模型...</span>`
        : fetchedCount > 0
          ? `<span class="badge badge-info">已拉取 ${fetchedCount} 个模型</span>`
          : '';

      const testHtml = testRes
        ? testRes.loading
          ? `<div class="test-msg muted">正在测试连通性...</div>`
          : `<div class="test-msg ${testRes.ok ? 'ok' : 'err'}">${esc(testRes.text)}</div>`
        : '';
      const errHtml = modelErr ? `<div class="test-msg err">${esc(modelErr)}</div>` : '';

      if (ch.type === 'openai-compatible') {
        const keyBadge = ch.hasApiKey
          ? `<span class="badge badge-ok">已配置 · ${esc(ch.apiKeyPreview || ch.apiKeySource)}</span>`
          : `<span class="badge badge-warn">未配置 Key</span>`;
        return `
          <div class="card">
            <div class="card-head">
              <div class="head-left">
                <strong>${esc(ch.label || id)}</strong>
                <code class="tag">${esc(id)}</code>
                ${keyBadge}
                ${modelsBadge}
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>拉取可用模型</button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>测试连通</button>
                ${!isBuiltin ? `<button class="btn btn-sm btn-danger" data-action="remove" data-ch="${esc(id)}">删除</button>` : ''}
              </div>
            </div>
            <div class="grid-2">
              <label class="field">
                <span>Base URL (OpenAI 兼容)</span>
                <input type="text" data-bind="ch-url" data-ch="${esc(id)}" value="${esc(ch.baseUrl || '')}" placeholder="https://llmapi.paratera.com/v1" />
              </label>
              <label class="field">
                <span>API Key（留空保持不变）</span>
                <input type="password" data-bind="ch-key" data-ch="${esc(id)}" value="${esc(state.draftKeys[id] || '')}" placeholder="${ch.hasApiKey ? '已保存，输入新密钥可覆盖' : '填入你的 API Key'}" />
              </label>
            </div>
            ${ch.hasApiKey && ch.apiKeySource === 'settings' ? `
              <label class="check-row">
                <input type="checkbox" data-bind="ch-clear" data-ch="${esc(id)}" ${state.clearKeys[id] ? 'checked' : ''} />
                <span>保存时清除当前渠道已存密钥</span>
              </label>
            ` : ''}
            ${errHtml}
            ${testHtml}
          </div>
        `;
      }

      if (ch.type === 'antigravity-native') {
        return `
          <div class="card">
            <div class="card-head">
              <div class="head-left">
                <strong>${esc(ch.label || id)}</strong>
                <code class="tag">${esc(id)}</code>
                <span class="badge badge-host">宿主原生 · 免 Key</span>
                ${modelsBadge}
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>刷新模型</button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>检测状态</button>
              </div>
            </div>
            <p class="subtitle" style="margin:0">直接使用当前 Antigravity 账号内置的 Claude 5.5 / Gemini 4 / Orchestrator 等模型（由宿主会话或子代理运行）。</p>
            ${errHtml}
            ${testHtml}
          </div>
        `;
      }

      return `
        <div class="card">
          <div class="card-head">
            <div class="head-left">
              <strong>${esc(ch.label || id)}</strong>
              <code class="tag">${esc(id)}</code>
              <span class="badge badge-info">只读沙箱</span>
              ${modelsBadge}
            </div>
            <div class="actions">
              <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>刷新模型</button>
              <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>检测登录</button>
            </div>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>推理强度 (reasoningEffort)</span>
              <select data-bind="ch-effort" data-ch="${esc(id)}">
                ${['low', 'medium', 'high'].map((e) => `<option value="${e}" ${ch.reasoningEffort === e ? 'selected' : ''}>${e}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>Codex 路径（可选，默认自动检测）</span>
              <input type="text" data-bind="ch-codex" data-ch="${esc(id)}" value="${esc(ch.codexPath || '')}" placeholder="留空自动查找 codex / codex.cmd" />
            </label>
          </div>
          ${errHtml}
          ${testHtml}
        </div>
      `;
    })
    .join('');

  const presetsHtml = CHANNEL_PRESETS.map(
    (p) => `<button type="button" class="btn btn-sm" data-preset="${esc(p.id)}">${esc(p.label)}</button>`
  ).join('');

  const stagesHtml = PIPELINE_STAGES.map((stage) => {
    const cardsHtml = stage.roles
      .map((r) => {
        if (stage.kind === 'host') {
          const cur = state.hostRoles[r.key] || { channel: 'antigravity-native', model: r.defaultModel };
          const nativeOptions = [...new Set([cur.model, ...state.nativeModels].filter(Boolean))]
            .map((m) => `<option value="${esc(m)}" ${cur.model === m ? 'selected' : ''}>${esc(m)}</option>`)
            .join('');
          return `
            <div class="role-card role-card-host">
              <div class="role-card-head">
                <div class="head-left">
                  <span class="role-name">${esc(r.name)}</span>
                  <code class="tag">${esc(r.key)}</code>
                </div>
                <span class="badge badge-host">Antigravity 原生</span>
              </div>
              <div class="grid-2">
                <label class="field">
                  <span>渠道</span>
                  <input type="text" value="Antigravity 原生（无需 API Key）" disabled />
                </label>
                <label class="field">
                  <span>推荐模型</span>
                  <select data-bind="host-model" data-role="${esc(r.key)}">${nativeOptions}</select>
                </label>
              </div>
            </div>
          `;
        }

        const cur = state.roles[r.key] || { channel: r.defaultChannel, model: r.defaultModel };
        const isCustom = cur.channel !== r.defaultChannel || cur.model !== r.defaultModel;
        const chOptions = channelIds
          .map(
            (cid) =>
              `<option value="${esc(cid)}" ${cur.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
          )
          .join('');
        const isManual = Boolean(state.customInputMode[r.key]);
        const modelSelectHtml = isManual
          ? `<div class="inline-custom">
               <input type="text" data-bind="role-model-input" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="输入任意模型 ID" />
               <button type="button" class="btn btn-sm" data-action="back-to-select" data-role="${esc(r.key)}">列表</button>
             </div>`
          : `<select data-bind="role-model-select" data-role="${esc(r.key)}">${buildModelOptionsHtml(cur.channel, cur.model)}</select>`;

        return `
          <div class="role-card">
            <div class="role-card-head">
              <div class="head-left">
                <span class="role-name">${esc(r.name)}</span>
                <code class="tag">${esc(r.key)}</code>
              </div>
              ${isCustom ? '<span class="badge badge-info">已自定义</span>' : '<span class="badge badge-muted">默认</span>'}
            </div>
            <div class="grid-2">
              <label class="field">
                <span>渠道</span>
                <select data-bind="role-ch" data-role="${esc(r.key)}">${chOptions}</select>
              </label>
              <label class="field">
                <span>模型（实时待选列表）</span>
                ${modelSelectHtml}
              </label>
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <div class="stage-group">
        <div class="stage-head">
          <span class="stage-pill ${stage.kind === 'host' ? 'stage-pill-host' : ''}">${esc(stage.badge)}</span>
          <span class="stage-title">${esc(stage.title)}</span>
          <span class="stage-desc">${esc(stage.desc)}</span>
        </div>
        <div class="role-cards">${cardsHtml}</div>
      </div>
    `;
  }).join('');

  root.innerHTML = `
    <header class="topbar">
      <div>
        <h1>Gemini Workflow · 四阶段渠道与模型配置</h1>
        <p class="subtitle">本地保存至 <code>${esc(state.settingsFile || 'PLUGIN_DATA/settings.json')}</code>，密钥不进入模型上下文。</p>
      </div>
      <div class="actions">
        <button class="btn" id="btn-reset" ${state.busy ? 'disabled' : ''}>恢复默认</button>
        <button class="btn btn-primary" id="btn-save" ${state.busy ? 'disabled' : ''}>${state.busy ? '保存中...' : '保存配置'}</button>
      </div>
    </header>
    ${bannerHtml}
    <section class="sec">
      <h2>1. 外部渠道与 API Key</h2>
      ${channelsHtml}
      <details class="card add-box">
        <summary>+ 添加自定义 OpenAI 兼容渠道（支持 Claude / Gemini / DeepSeek / OpenRouter 等）</summary>
        <div class="preset-row">
          <span class="preset-label">快速填充：</span>
          ${presetsHtml}
        </div>
        <div class="grid-2" style="margin-top:10px">
          <label class="field"><span>渠道 ID（英文标识）</span><input id="new-ch-id" placeholder="例如 openrouter" /></label>
          <label class="field"><span>显示名称</span><input id="new-ch-label" placeholder="例如 OpenRouter" /></label>
          <label class="field"><span>Base URL</span><input id="new-ch-url" placeholder="https://openrouter.ai/api/v1" /></label>
          <label class="field"><span>API Key</span><input id="new-ch-key" type="password" placeholder="sk-..." /></label>
        </div>
        <div style="margin-top:10px"><button class="btn btn-sm" id="btn-add-ch">添加到列表</button></div>
      </details>
    </section>
    <section class="sec">
      <h2>2. 四阶段模型分配（Claude · DeepSeek/Kimi · Codex · Gemini）</h2>
      ${stagesHtml}
    </section>
  `;

  document.getElementById('btn-save')?.addEventListener('click', () => saveAll(false));
  document.getElementById('btn-reset')?.addEventListener('click', () => saveAll(true));
  document.getElementById('btn-add-ch')?.addEventListener('click', addCustomChannel);

  root.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  });
  root.querySelectorAll('[data-action="fetch-models"]').forEach((btn) => {
    btn.addEventListener('click', () => fetchModelsForChannel(btn.dataset.ch, false));
  });
  root.querySelectorAll('[data-action="test"]').forEach((btn) => {
    btn.addEventListener('click', () => testChannel(btn.dataset.ch));
  });
  root.querySelectorAll('[data-action="remove"]').forEach((btn) => {
    btn.addEventListener('click', () => removeCustomChannel(btn.dataset.ch));
  });
  root.querySelectorAll('[data-action="back-to-select"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.customInputMode[btn.dataset.role] = false;
      render();
    });
  });
  root.querySelectorAll('[data-bind="ch-url"]').forEach((el) => {
    el.addEventListener('input', () => { state.channels[el.dataset.ch].baseUrl = el.value; });
  });
  root.querySelectorAll('[data-bind="ch-key"]').forEach((el) => {
    el.addEventListener('input', () => { state.draftKeys[el.dataset.ch] = el.value; });
  });
  root.querySelectorAll('[data-bind="ch-clear"]').forEach((el) => {
    el.addEventListener('change', () => { state.clearKeys[el.dataset.ch] = el.checked; });
  });
  root.querySelectorAll('[data-bind="ch-effort"]').forEach((el) => {
    el.addEventListener('change', () => { state.channels[el.dataset.ch].reasoningEffort = el.value; });
  });
  root.querySelectorAll('[data-bind="ch-codex"]').forEach((el) => {
    el.addEventListener('input', () => { state.channels[el.dataset.ch].codexPath = el.value; });
  });
  root.querySelectorAll('[data-bind="host-model"]').forEach((el) => {
    el.addEventListener('change', () => {
      state.hostRoles[el.dataset.role] = { channel: 'antigravity-native', model: el.value };
    });
  });
  root.querySelectorAll('[data-bind="role-ch"]').forEach((el) => {
    el.addEventListener('change', () => {
      const nextCh = el.value;
      const rec = RECOMMENDED_MODELS[nextCh] || state.channelModels[nextCh] || [];
      if (!state.roles[el.dataset.role]) {
        state.roles[el.dataset.role] = { channel: nextCh, model: rec[0] || '' };
      } else {
        state.roles[el.dataset.role].channel = nextCh;
        if (rec.length > 0 && !rec.includes(state.roles[el.dataset.role].model)) {
          state.roles[el.dataset.role].model = rec[0];
        }
      }
      state.customInputMode[el.dataset.role] = false;
      render();
      if (!state.channelModels[nextCh] && (state.channels[nextCh]?.hasApiKey || state.channels[nextCh]?.type === 'openai-codex-cli')) {
        fetchModelsForChannel(nextCh, true);
      }
    });
  });
  root.querySelectorAll('[data-bind="role-model-select"]').forEach((el) => {
    el.addEventListener('change', () => {
      if (el.value === CUSTOM_SENTINEL) {
        state.customInputMode[el.dataset.role] = true;
        render();
        return;
      }
      if (!state.roles[el.dataset.role]) state.roles[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
      else state.roles[el.dataset.role].model = el.value;
      render();
    });
  });
  root.querySelectorAll('[data-bind="role-model-input"]').forEach((el) => {
    el.addEventListener('input', () => {
      if (!state.roles[el.dataset.role]) state.roles[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
      else state.roles[el.dataset.role].model = el.value;
    });
  });
}

// Register handlers BEFORE connect() per MCP Apps spec
app.ontoolresult = (result) => {
  const data = parseToolResult(result);
  if (data && data.channels) applyServerData(data);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshFromServer();
}

boot().catch((e) => setBanner('error', `初始化失败：${e.message}`));
