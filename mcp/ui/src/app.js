import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const STAGE_GROUPS = [
  {
    badge: 'Stage 2',
    title: '执行阶段节点',
    desc: '负责代码实现、写作起草与资料分析（零工具隔离运行）',
    roles: [
      { key: 'code', name: '代码与数据', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'write', name: '写作节点', defaultChannel: 'paratera', defaultModel: 'Kimi-K3.1-Pro' },
      { key: 'research', name: '资料分析', defaultChannel: 'paratera', defaultModel: 'Kimi-K3.1-Pro' },
    ],
  },
  {
    badge: 'Stage 3',
    title: '独立审查与审图',
    desc: '只读核验产物并签发 REVIEW_PASSED 闸门（支持 Codex CLI 或任意 API 渠道）',
    roles: [
      { key: 'review', name: '独立 Review', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
      { key: 'figure', name: '图表与视觉', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
    ],
  },
];

const MODEL_SUGGESTIONS = {
  paratera: ['DeepSeek-V4.1-Flash-1017', 'Kimi-K3.1-Pro'],
  'openai-codex-cli': ['gpt-6.2-sol', 'gpt-6-astra', 'gpt-5.6-sol'],
};

const app = new App({ name: 'Formation Settings', version: '1.1.0' }, {});

let state = {
  settingsFile: '',
  channels: {},
  roles: {},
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
        } else {
          channelsPayload[id] = {
            type: 'openai-codex-cli',
            label: ch.label || 'OpenAI Codex CLI',
            codexPath: ch.codexPath || '',
            reasoningEffort: ch.reasoningEffort || 'medium',
          };
        }
      }
      args = { channels: channelsPayload, roles: state.roles };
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
        ch?.type === 'openai-codex-cli'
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
  setBanner('info', `已添加渠道 "${id}"，请点击右上角“保存配置”使其生效。`);
}

function removeCustomChannel(id) {
  if (id === 'paratera' || id === 'openai-codex-cli') return;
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
  setBanner('info', `已移除渠道 "${id}"，请点击“保存配置”生效。`);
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
      const isBuiltin = id === 'paratera' || id === 'openai-codex-cli';
      const testHtml = testRes
        ? testRes.loading
          ? `<div class="test-msg muted">正在测试连通性...</div>`
          : `<div class="test-msg ${testRes.ok ? 'ok' : 'err'}">${esc(testRes.text)}</div>`
        : '';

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
              </div>
              <div class="actions">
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
            </div>
            <div class="actions">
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
          ${testHtml}
        </div>
      `;
    })
    .join('');

  const datalistsHtml = Object.entries(MODEL_SUGGESTIONS)
    .map(
      ([cid, list]) =>
        `<datalist id="models-${esc(cid)}">${list.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>`
    )
    .join('');

  const stagesHtml = STAGE_GROUPS.map((group) => {
    const cardsHtml = group.roles
      .map((r) => {
        const cur = state.roles[r.key] || { channel: r.defaultChannel, model: r.defaultModel };
        const isCustom = cur.channel !== r.defaultChannel || cur.model !== r.defaultModel;
        const options = channelIds
          .map(
            (cid) =>
              `<option value="${esc(cid)}" ${cur.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
          )
          .join('');
        const listAttr = MODEL_SUGGESTIONS[cur.channel] ? `list="models-${esc(cur.channel)}"` : '';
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
                <select data-bind="role-ch" data-role="${esc(r.key)}">${options}</select>
              </label>
              <label class="field">
                <span>模型名称</span>
                <input type="text" ${listAttr} data-bind="role-model" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="${esc(r.defaultModel)}" />
              </label>
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <div class="stage-group">
        <div class="stage-head">
          <span class="stage-pill">${esc(group.badge)}</span>
          <span class="stage-title">${esc(group.title)}</span>
          <span class="stage-desc">${esc(group.desc)}</span>
        </div>
        <div class="role-cards">${cardsHtml}</div>
      </div>
    `;
  }).join('');

  root.innerHTML = `
    ${datalistsHtml}
    <header class="topbar">
      <div>
        <h1>Gemini Workflow · 渠道与模型配置</h1>
        <p class="subtitle">本地保存至 <code>${esc(state.settingsFile || 'PLUGIN_DATA/settings.json')}</code>，密钥不进入模型上下文。</p>
      </div>
      <div class="actions">
        <button class="btn" id="btn-reset" ${state.busy ? 'disabled' : ''}>恢复默认</button>
        <button class="btn btn-primary" id="btn-save" ${state.busy ? 'disabled' : ''}>${state.busy ? '保存中...' : '保存配置'}</button>
      </div>
    </header>
    ${bannerHtml}
    <section class="sec">
      <h2>1. 渠道与 API Key</h2>
      ${channelsHtml}
      <details class="card add-box">
        <summary>+ 添加自定义 OpenAI 兼容渠道（DeepSeek 官方 / OpenRouter / 硅基流动 / OneAPI 等）</summary>
        <div class="grid-2" style="margin-top:10px">
          <label class="field"><span>渠道 ID（英文标识）</span><input id="new-ch-id" placeholder="例如 deepseek" /></label>
          <label class="field"><span>显示名称</span><input id="new-ch-label" placeholder="例如 DeepSeek 官方" /></label>
          <label class="field"><span>Base URL</span><input id="new-ch-url" placeholder="https://api.deepseek.com/v1" /></label>
          <label class="field"><span>API Key</span><input id="new-ch-key" type="password" placeholder="sk-..." /></label>
        </div>
        <div style="margin-top:10px"><button class="btn btn-sm" id="btn-add-ch">添加到列表</button></div>
      </details>
    </section>
    <section class="sec">
      <h2>2. 各环节模型分配</h2>
      ${stagesHtml}
    </section>
  `;

  document.getElementById('btn-save')?.addEventListener('click', () => saveAll(false));
  document.getElementById('btn-reset')?.addEventListener('click', () => saveAll(true));
  document.getElementById('btn-add-ch')?.addEventListener('click', addCustomChannel);

  root.querySelectorAll('[data-action="test"]').forEach((btn) => {
    btn.addEventListener('click', () => testChannel(btn.dataset.ch));
  });
  root.querySelectorAll('[data-action="remove"]').forEach((btn) => {
    btn.addEventListener('click', () => removeCustomChannel(btn.dataset.ch));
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
  root.querySelectorAll('[data-bind="role-ch"]').forEach((el) => {
    el.addEventListener('change', () => {
      if (!state.roles[el.dataset.role]) state.roles[el.dataset.role] = { channel: el.value, model: '' };
      else state.roles[el.dataset.role].channel = el.value;
      render();
    });
  });
  root.querySelectorAll('[data-bind="role-model"]').forEach((el) => {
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
