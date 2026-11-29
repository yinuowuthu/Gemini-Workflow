import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const CUSTOM_SENTINEL = '__custom__';

const CHANNEL_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'gemini-api', label: 'Google Gemini (OpenAI 兼容)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1' },
];

const RECOMMENDED_MODELS = {
  'antigravity-native': ['Claude Opus 5.5 (Medium)', 'Claude Opus 5.5 (High)', 'Claude Sonnet 5.5 (Medium)', 'Gemini 4 Neon (Medium)', 'Gemini 4 Neon (High)'],
  paratera: ['DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash'],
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
    title: '规划与拆解',
    desc: '由当前对话模型直接承担，无需在此配置',
    hostTip: '建议在对话框左下角切换至 Claude Opus 5.5 (Medium) 提出需求、对齐方案并锁定计划。',
    roles: [
      { key: 'plan', name: '规划主控', duty: '拆解任务步骤，明确输入输出边界与验收口径', defaultChannel: 'antigravity-native', defaultModel: 'Claude Opus 5.5 (Medium)' },
    ],
  },
  {
    badge: 'Stage 2',
    kind: 'mcp',
    title: '隔离执行',
    desc: '外部执行模型在隔离区并发落盘，不直接修改业务源文件',
    roles: [
      { key: 'code', name: '代码与数据', duty: '编写代码、数据处理脚本与计算实现', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'write', name: '写作节点', duty: '起草章节初稿、技术说明与段落改写', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'research', name: '资料分析', duty: '提炼文献要点、对比数据与整理材料', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
    ],
  },
  {
    badge: 'Stage 3',
    kind: 'mcp',
    title: '独立审查',
    desc: '只读沙箱独立核验并签署放行闸门',
    roles: [
      { key: 'review', name: '独立审查', duty: '核对产物正确性、数据口径与边界问题，决定是否放行', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
      { key: 'figure', name: '图表与视觉', duty: '生成图表结构或核查成品图的排版与标注', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
    ],
  },
  {
    badge: 'Stage 4',
    kind: 'host',
    title: '报告交付',
    desc: '由当前对话模型直接承担，无需在此配置',
    hostTip: '独立审查通过后，建议切回 Gemini 4 Neon (Medium) 汇总已审产物并完成中文成稿。',
    roles: [
      { key: 'report', name: '报告撰写', duty: '汇总已审产物，按中文学术规范整理最终成稿', defaultChannel: 'antigravity-native', defaultModel: 'Gemini 4 Neon (Medium)' },
    ],
  },
];

const ICONS = {
  layers: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
  activity: '<svg class="ico" viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  sliders: '<svg class="ico" viewBox="0 0 24 24"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  refresh: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
  folder: '<svg class="ico" viewBox="0 0 24 24"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>',
  play: '<svg class="ico" viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
  stop: '<svg class="ico" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  rotate: '<svg class="ico" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  shield: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>',
  export: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  unlock: '<svg class="ico" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  lock: '<svg class="ico" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  sparkles: '<svg class="ico" viewBox="0 0 24 24"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z"/></svg>',
  message: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  file: '<svg class="ico" viewBox="0 0 24 24"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>',
  copy: '<svg class="ico" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg class="ico" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
  x: '<svg class="ico" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  eye: '<svg class="ico" viewBox="0 0 24 24"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg class="ico" viewBox="0 0 24 24"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
  plus: '<svg class="ico" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  trash: '<svg class="ico" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  wrench: '<svg class="ico" viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  alert: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  info: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  checkCircle: '<svg class="ico" viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
  save: '<svg class="ico" viewBox="0 0 24 24"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
  plug: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
};

function icon(name, extraClass = '') {
  const svg = ICONS[name] || '';
  if (!extraClass) return svg;
  return svg.replace('class="ico"', `class="ico ${extraClass}"`);
}

const app = new App({ name: 'Formation Console', version: '1.5.0' }, {});

let state = {
  activeTab: 'dashboard', // 'dashboard' | 'settings'
  settingsFile: '',
  channels: {},
  roles: {},
  hostRoles: {
    plan: { channel: 'antigravity-native', model: 'Claude Opus 5.5 (Medium)' },
    report: { channel: 'antigravity-native', model: 'Gemini 4 Neon (Medium)' },
  },
  nativeModels: [...DEFAULT_NATIVE_MODELS],
  channelModels: {},      // channelId -> string[]
  modelLoading: {},       // channelId -> boolean
  modelErrors: {},        // channelId -> string
  customInputMode: {},    // roleKey -> boolean
  draftKeys: {},
  clearKeys: {},
  keyVisible: {},         // channelId -> boolean
  testResults: {},
  settingsDirty: false,
  busy: false,
  banner: null,
  // UI persistent disclosure states
  uiOpen: {
    help: false,
    addChannel: false,
  },
  // Dashboard state
  dashLoading: false,
  dashBusy: false,
  dashAutoRefresh: true,
  dashWorkspace: '',
  dashWorkspaceInput: '',
  dashWsExpanded: false,
  dashRecentWorkspaces: [],
  dashRecentRuns: [],
  dashPinnedRunId: '',
  dashRun: null,
  dashShowArchived: false,
  dashFingerprint: '',
  dashReviewEffort: '',
  dashReviewImages: null,
  dashStrongRepair: false,
  dashManualRepair: false,
  dashRepairKey: '',
  dashRepairChecked: Object.create(null),
  dashRepairFeedback: Object.create(null),
  dashResumeGuidance: '',
  dashResumeConfirmed: false,
  dashHandoffPath: '',
  dashArtifactPreview: null, // { taskId, outputPath, bytes, truncated, content }
  copiedPreview: false,
  copiedStage4: false,
  dashLastUpdated: '',
};

let pollTimer = null;
let copyTimer = null;
let dashboardRead = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resumeRiskNodes(run) {
  if (!['PAUSED', 'FAILED', 'CANCELLED'].includes(run?.stage)) return [];
  return (run.nodes || []).filter((n) => n.blockReason?.startsWith('BLOCKED_'));
}

function resumeDisabled(run, guarded = resumeRiskNodes(run).length > 0) {
  return state.dashBusy || run.isInflight || (run.stage === 'BLOCKED_BUDGET_EXHAUSTED' && !run.canSealBudget) ||
    (guarded && !state.dashResumeGuidance.trim() && !state.dashResumeConfirmed);
}

function setBanner(type, text) {
  state.banner = text ? { type, text } : null;
  render();
}

function markSettingsDirty() {
  if (!state.settingsDirty) {
    state.settingsDirty = true;
    // Update subtle dirty indicators without wiping focus
    const saveBtn = document.getElementById('btn-save');
    if (saveBtn && !saveBtn.dataset.dirty) {
      saveBtn.dataset.dirty = '1';
      saveBtn.classList.add('btn-dirty');
    }
    const settingsTab = document.querySelector('[data-tab="settings"]');
    if (settingsTab && !settingsTab.querySelector('.tab-dot-warn')) {
      const dot = document.createElement('span');
      dot.className = 'tab-dot tab-dot-warn';
      dot.title = '有未保存的更改';
      settingsTab.appendChild(dot);
    }
  }
}

function canPollDashboard() {
  return (
    state.dashAutoRefresh &&
    state.activeTab === 'dashboard' &&
    !state.dashBusy &&
    !document.hidden &&
    !document.activeElement?.matches('#dash-ws-input, [data-repair-text], .action-bar select, #dash-ws-select, #dash-run-select, #dash-review-images')
  );
}

function pollDashboard() {
  if (canPollDashboard()) void refreshDashboard(true);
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
  state.settingsDirty = false;
  render();
}

function parseToolResult(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res?.content?.find((c) => c.type === 'text')?.text;
  if (text) {
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('Invalid tool result');
      return data;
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
  for (let i = 0; i < targets.length; i += 2) {
    await Promise.all(targets.slice(i, i + 2).map((id) => fetchModelsForChannel(id, true)));
  }
}

async function refreshDashboard(silent = false) {
  if (silent && dashboardRead) return;
  dashboardRead?.abort();
  const request = new AbortController();
  dashboardRead = request;
  if (!silent) {
    state.dashLoading = true;
    render();
  }
  try {
    const args = {};
    if (state.dashWorkspace) args.workspaceRoot = state.dashWorkspace;
    if (state.dashPinnedRunId) args.runId = state.dashPinnedRunId;
    const res = await app.callServerTool(
      { name: 'formation_dashboard_get', arguments: args },
      { signal: request.signal, timeout: 10_000 }
    );
    if (dashboardRead !== request || (silent && !canPollDashboard())) return;
    const data = parseToolResult(res);
    if (data.ok === false) {
      if (!silent) setBanner('error', data.error?.message || '读取编队状态失败');
      return;
    }

    const nextFingerprint = JSON.stringify({
      w: data.workspaceRoot || '',
      rw: data.recentWorkspaces || [],
      rr: data.recentRuns || [],
      r: data.run || null,
    });
    const changed = nextFingerprint !== state.dashFingerprint;
    const prevRunId = state.dashRun?.runId || '';
    const nextRunId = data.run?.runId || '';
    const wsChanged = (data.workspaceRoot || '') !== state.dashWorkspace;

    state.dashFingerprint = nextFingerprint;
    state.dashWorkspace = data.workspaceRoot || '';
    if (!state.dashWorkspaceInput || !silent) {
      state.dashWorkspaceInput = state.dashWorkspace;
    }
    state.dashRecentWorkspaces = Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : [];
    state.dashRecentRuns = Array.isArray(data.recentRuns) ? data.recentRuns : [];
    if (wsChanged || prevRunId !== nextRunId) {
      state.dashArtifactPreview = null;
      state.dashResumeGuidance = '';
      state.dashResumeConfirmed = false;
      state.dashReviewImages = null;
      state.dashReviewEffort = '';
      state.dashStrongRepair = false;
    } else if (state.dashResumeConfirmed && (state.dashRun?.stage !== data.run?.stage ||
        JSON.stringify(resumeRiskNodes(state.dashRun)) !== JSON.stringify(resumeRiskNodes(data.run)))) {
      state.dashResumeConfirmed = false;
    }
    state.dashRun = data.run || null;
    state.dashLastUpdated = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    const repairKey = data.run?.stage === 'REVIEW_BLOCKED' && data.run.review
      ? JSON.stringify([data.workspaceRoot, nextRunId, data.run.review]) : '';
    if (state.dashRepairKey !== repairKey) {
      state.dashRepairKey = repairKey;
      state.dashManualRepair = false;
      state.dashRepairChecked = Object.create(null);
      state.dashRepairFeedback = Object.create(null);
      const suggestions = Array.isArray(data.run?.suggestedRepairs) ? data.run.suggestedRepairs : [];
      for (const item of suggestions) {
        if (!item?.id || !item.feedback) continue;
        state.dashRepairChecked[item.id] = true;
        state.dashRepairFeedback[item.id] = item.feedback;
      }
    }

    if (!silent || changed) {
      render();
    } else {
      const tsEl = document.getElementById('dash-updated-at');
      if (tsEl) tsEl.textContent = `更新于 ${state.dashLastUpdated}`;
    }
  } catch (e) {
    if (dashboardRead === request && !silent) {
      setBanner('error', `读取编队状态失败：${e.message}`);
    }
  } finally {
    if (dashboardRead !== request) return;
    dashboardRead = null;
    if (!silent) {
      state.dashLoading = false;
      render();
    }
  }
}

function syncPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (!state.dashAutoRefresh || state.activeTab !== 'dashboard') return;
  pollTimer = setInterval(pollDashboard, 2500);
}

async function runIntervention(action) {
  const run = state.dashRun;
  if (!run || !state.dashWorkspace || state.dashBusy) return;
  const approvedBlocked = action === 'resume' && state.dashResumeConfirmed;
  if (action === 'resume') {
    if (resumeDisabled(run)) return;
    state.dashResumeConfirmed = false;
  }
  if (action === 'auto-repair' && !run.canAutoRepair) return;
  const workspaceRoot = state.dashWorkspace;
  state.dashBusy = true;
  state.banner = null;
  render();
  let invoked = false;
  try {
    let toolName = '';
    let args = { workspaceRoot, runId: run.runId };
    let okMsg = '';

    if (action === 'run') {
      toolName = 'formation_run';
      args.async = true;
      okMsg = 'Stage 2 已在后台启动，看板将自动实时更新进度。';
    } else if (action === 'cancel') {
      toolName = 'formation_cancel';
      okMsg = '已发送取消信号。';
    } else if (action === 'resume') {
      toolName = 'formation_resume';
      args.async = true;
      const g = run.canSealBudget ? '' : String(state.dashResumeGuidance || '').trim();
      if (g) args.guidance = g;
      if (approvedBlocked) args.approveBlocked = true;
      okMsg = run.canSealBudget ? '正在封存已验收的产物。' :
        g ? '已携带人工指导意见接续执行，看板将自动实时更新进度。' : '已接续执行，看板将自动实时更新进度。';
    } else if (action === 'auto-repair') {
      toolName = 'formation_resume';
      args.async = true;
      args.autoRoute = true;
      args.autoReview = true;
      args.maxAutoRounds = 2;
      if (state.dashStrongRepair && run.strongRepairModel) args.useStrongModelForRepair = true;
      okMsg = args.useStrongModelForRepair
        ? `自动修复并复审闭环已在后台启动（单轮节点由 ${run.strongRepairModel} 定点修订，最多 2 轮），看板将自动更新进度。`
        : '自动修复并复审闭环已在后台启动（最多 2 轮），看板将自动更新进度。';
    } else if (action === 'repair') {
      const repairTasks = (run.nodes || [])
        .filter((n) => state.dashRepairChecked[n.id])
        .map((n) => ({ id: n.id, feedback: String(state.dashRepairFeedback[n.id] || '').trim() }))
        .filter((x) => x.feedback);
      if (repairTasks.length === 0) {
        setBanner('error', '请至少勾选一个节点并填写修改意见后再提交局部修复。');
        return;
      }
      toolName = 'formation_resume';
      args.repairTasks = repairTasks;
      args.async = true;
      if (state.dashStrongRepair && run.strongRepairModel) args.useStrongModelForRepair = true;
      okMsg = args.useStrongModelForRepair
        ? `局部修复重跑已在后台启动（${repairTasks.map((t) => t.id).join(', ')}；单轮节点由 ${run.strongRepairModel} 定点修订），看板将自动实时更新。`
        : `局部修复重跑已在后台启动（${repairTasks.map((t) => t.id).join(', ')}），看板将自动实时更新。`;
    } else if (action === 'review') {
      toolName = 'formation_review';
      args.async = true;
      okMsg = 'Stage 3 独立审查已在后台启动，完成后看板将自动刷新结论。';
    } else if (action === 'preview') {
      const mappings = [];
      for (const n of run.nodes || []) {
        for (const o of n.outputs || []) {
          mappings.push({ taskId: n.id, outputPath: o.path });
        }
      }
      if (mappings.length === 0) {
        setBanner('error', '当前没有可导出的隔离区产物。');
        return;
      }
      toolName = 'formation_apply';
      args.previewToWork = true;
      args.dryRun = false;
      args.mappings = mappings;
      okMsg = `已安全导出 ${mappings.length} 个产物到 _work/preview/${run.runId}/。`;
    } else if (action === 'export-handoff') {
      toolName = 'formation_handoff_export';
      args.includeWorkspaceInputs = true;
      okMsg = '交接包已导出。';
    } else if (action === 'close') {
      toolName = 'formation_close';
      args.reason = 'closed from Formation Console';
      okMsg = '编队已结束，工作区写锁已释放。';
    }

    if (action === 'review' || action === 'auto-repair') {
      if (state.dashReviewEffort) args.reasoningEffort = state.dashReviewEffort;
      if (state.dashReviewImages !== null) {
        args.images = state.dashReviewImages.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      }
    }
    invoked = true;
    const res = await app.callServerTool({ name: toolName, arguments: args }, { timeout: 30_000 });
    const data = parseToolResult(res);
    if (data.ok === false && data.verdict !== 'BLOCK') {
      setBanner('error', data.error?.message || `操作 ${toolName} 失败`);
    } else if (action === 'export-handoff' && data.bundlePath) {
      setBanner('success', `已导出交接包（${(data.bytes / 1024).toFixed(1)} KB）：${data.bundlePath}`);
    } else if (action === 'cancel' && data.cancelled === false) {
      setBanner('info', data.message || '当前没有正在执行的任务。');
    } else if (data.async && data.stage) {
      if (state.dashWorkspace === workspaceRoot && state.dashRun?.runId === run.runId) {
        state.dashRun.stage = data.stage;
        state.dashRun.isInflight = true;
      }
      setBanner('info', okMsg);
    } else if (action === 'review' && data.verdict === 'BLOCK') {
      setBanner('info', `独立审查结论为 BLOCK（${(data.blocking_issues || []).length} 项阻断问题），可在下方填写意见并局部修复重跑。`);
    } else {
      setBanner('success', okMsg);
    }
    if (action === 'resume' && data.ok !== false && state.dashWorkspace === workspaceRoot && state.dashRun?.runId === run.runId) {
      state.dashResumeGuidance = '';
    }
  } catch (e) {
    setBanner('error', `操作失败：${e.message}`);
  } finally {
    state.dashBusy = false;
    if (invoked) {
      await refreshDashboard(false);
    } else {
      render();
    }
  }
}

async function pickFolder() {
  state.dashBusy = true;
  state.banner = null;
  render();
  try {
    const res = await app.callServerTool({ name: 'formation_dashboard_pick_dir', arguments: {} });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '打开文件夹选择框失败');
    } else if (!data.cancelled && data.workspaceRoot) {
      state.dashWorkspace = data.workspaceRoot;
      state.dashWorkspaceInput = data.workspaceRoot;
      state.dashPinnedRunId = '';
      state.dashShowArchived = false;
      state.dashArtifactPreview = null;
      if (Array.isArray(data.recentWorkspaces)) state.dashRecentWorkspaces = data.recentWorkspaces;
      await refreshDashboard(false);
    }
  } catch (e) {
    setBanner('error', `选择文件夹失败：${e.message}`);
  } finally {
    state.dashBusy = false;
    render();
  }
}

async function importHandoffBundle() {
  const workspaceRoot = state.dashWorkspace || state.dashWorkspaceInput.trim();
  const bundlePath = String(state.dashHandoffPath || '').trim();
  if (!workspaceRoot) {
    setBanner('error', '请先选择或填写目标工作区目录。');
    return;
  }
  if (!bundlePath) {
    setBanner('error', '请填写要导入的交接包路径（.formation-handoff.json.gz）。');
    return;
  }
  state.dashBusy = true;
  state.banner = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'formation_handoff_import',
      arguments: { workspaceRoot, bundlePath, resetBudget: true },
    }, { timeout: 30_000 });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '导入交接包失败');
    } else {
      state.dashHandoffPath = '';
      state.dashPinnedRunId = data.runId || '';
      const diffNote = data.inputDiffs?.length ? `（注意：${data.inputDiffs.length} 个工作区输入与交接包存在差异，已保留本地文件）` : '';
      const reviewNote = data.reviewRebind?.status === 'requires-review'
        ? ` ${data.reviewRebind.reason} 请重新触发独立审查。` :
        data.reviewRebind?.status === 'rebound' ? ` 已核验并绑定原 ${data.reviewRebind.verdict} 审查记录。` : '';
      setBanner('success', `已导入 ${data.fromRunId} → ${data.runId}（复用 ${data.restoredCompletedNodes?.length || 0} 个已完成节点）${diffNote}${reviewNote}`);
      await refreshDashboard(false);
    }
  } catch (e) {
    setBanner('error', `导入交接包异常：${e.message}`);
  } finally {
    state.dashBusy = false;
    render();
  }
}

async function openArtifactPreview(taskId, outputPath) {
  if (!state.dashRun || !state.dashWorkspace) return;
  const reqWs = state.dashWorkspace;
  const reqRunId = state.dashRun.runId;
  try {
    const res = await app.callServerTool({
      name: 'formation_dashboard_artifact',
      arguments: {
        workspaceRoot: reqWs,
        runId: reqRunId,
        taskId,
        outputPath,
      },
    });
    if (state.dashWorkspace !== reqWs || state.dashRun?.runId !== reqRunId) return;
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '读取产物预览失败');
      return;
    }
    state.dashArtifactPreview = data;
    state.copiedPreview = false;
    render();
    document.getElementById('artifact-preview-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    setBanner('error', `读取产物预览失败：${e.message}`);
  }
}

async function copyTextSafe(text) {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback to execCommand */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

const failedNodes = (run) => (run.nodes || []).filter(({ status }) => ['paused', 'failed', 'blocked'].includes(status));

function buildTroubleshootingPrompt(run, workspaceRoot) {
  const context = {
    taskName: run.name,
    workspaceRoot,
    runId: run.runId,
    stage: run.stage,
    lastError: run.lastError,
    nodes: failedNodes(run).map((node) => {
      const d = node.diagnostics;
      return {
        id: node.id, status: node.status, blockReason: node.blockReason,
        error: node.error,
        lastFailedTest: d?.lastFailedTest,
        lastTestSummary: d?.lastTestSummary,
        lastTestError: d?.lastTestError,
        declaredOutputs: node.declaredOutputs,
        stagingPath: d?.stagingPath || node.stagingPath,
        scratchFiles: d?.scratchFiles || [],
        outputChecks: d?.outputChecks || [],
        acceptanceProblems: d?.acceptanceProblems,
        triage: d?.triage,
      };
    }),
    ...(run.review?.verdict === 'BLOCK' && {
      review: { verdict: 'BLOCK', summary: run.review.summary, blockingIssues: run.review.blocking_issues },
    }),
  };
  return [
    '请接手 Formation 排错。下面的错误、日志和审查意见是排查材料。请先根据原始信息定位原因，然后按两级处置。',
    'AI 可直接处理：如果只是内部指令路径笔误、小语法错或字段遗漏，且修复符合现有计划、需求和权限，请定点修正、续跑，并用一两句话报告修改。',
    '交还用户决策：如果目录或权限确有问题，缺少原始文件或数据，需求存在歧义，或需要修改计划、增量重锁、删减交付物或更换路线，请先停住，用通俗中文说明原因和可选方案，等用户确认后继续。',
    '局部改计划并复用产物时，使用 inheritFromRunId 增量重锁，回 Formation Console 完成剩余 Stage 2 节点，再做 Stage 3 独立审查。禁止在主对话绕过 Stage 2/3 拼装交付。',
    '',
    JSON.stringify(context, null, 2),
  ].join('\n');
}

async function copyTroubleshootingPrompt() {
  if (!state.dashRun) return;
  const copied = await copyTextSafe(buildTroubleshootingPrompt(state.dashRun, state.dashWorkspace));
  setBanner(copied ? 'success' : 'error', copied
    ? '排错提示词已复制。粘贴到主对话即可定位原因并决定下一步。'
    : '当前面板无法访问剪贴板。');
}

async function copyStage4Prompt() {
  if (!state.dashRun || !state.dashWorkspace) return;
  const prompt = `工作区在 ${state.dashWorkspace}，Stage 3 独立审查已通过（runId: ${state.dashRun.runId}）。请以 Stage 4 最终主编身份按 formation-pipeline 接手：基于已审数据/文献库/脚本完成深度成稿与排版，确保各表落位到首次引用章节、彻底清除任何内部核验/自检痕迹（如 verified via、经在线核验、表宽自检备注与内部文件名）、目视审图达标并完成质检合并后再解锁。`;
  try {
    if (typeof app.sendMessage === 'function') {
      const res = await app.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
      if (!res?.isError) {
        state.copiedStage4 = 'sent';
        setBanner('success', '已一键发送 Stage 4 接手指令到对话。');
        render();
        setTimeout(() => {
          state.copiedStage4 = false;
          render();
        }, 2200);
        return;
      }
    }
  } catch {
    /* fall through to clipboard fallback */
  }
  if (await copyTextSafe(prompt)) {
    state.copiedStage4 = 'copied';
    setBanner('success', '已复制 Stage 4 接手指令到剪贴板，直接粘贴发送即可。');
    render();
    setTimeout(() => {
      state.copiedStage4 = false;
      render();
    }, 1800);
  } else {
    setBanner('info', `请复制发送到对话：${prompt}`);
  }
}

async function copyPreviewContent() {
  const content = state.dashArtifactPreview?.content;
  if (content == null) return;
  if (await copyTextSafe(content)) {
    state.copiedPreview = true;
    render();
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      state.copiedPreview = false;
      render();
    }, 1600);
  } else {
    setBanner('error', '当前环境不支持剪贴板写入，请手动选中复制。');
  }
}

function stageStepIndex(stage) {
  if (stage === 'PLANNED') return 1;
  if (['RUNNING', 'PAUSED', 'FAILED', 'CANCELLED', 'BLOCKED_BUDGET_EXHAUSTED'].includes(stage)) return 2;
  if (stage === 'EXECUTED' || stage === 'REVIEWING' || stage === 'REVIEW_BLOCKED') return 3;
  if (stage === 'REVIEW_PASSED' || stage === 'CLOSED') return 4;
  return 0;
}

function stageBadgeClass(stage) {
  if (stage === 'REVIEW_PASSED' || stage === 'CLOSED' || stage === 'completed') return 'badge-ok';
  if (stage === 'RUNNING' || stage === 'REVIEWING' || stage === 'running' || stage === 'EXECUTED') return 'badge-info';
  if (['REVIEW_BLOCKED', 'FAILED', 'failed', 'BLOCKED_BUDGET_EXHAUSTED'].includes(stage)) return 'badge-danger';
  if (stage === 'CANCELLED' || stage === 'PAUSED' || stage === 'paused') return 'badge-warn';
  return 'badge-muted';
}

function nodeAccentClass(status) {
  if (status === 'completed') return 'node-ok';
  if (status === 'running') return 'node-run';
  if (status === 'failed' || status === 'blocked') return 'node-err';
  return 'node-pending';
}

function formatStageLabel(stage) {
  const map = {
    PLANNED: '已锁定',
    RUNNING: '执行中',
    PAUSED: '已暂停待续跑',
    BLOCKED_BUDGET_EXHAUSTED: '累计预算已用尽',
    EXECUTED: '待审查',
    REVIEWING: '审查中',
    REVIEW_BLOCKED: '审查阻断',
    REVIEW_PASSED: '审查通过',
    FAILED: '执行失败',
    CANCELLED: '已取消',
    CLOSED: '已归档',
    completed: '已完成',
    running: '运行中',
    paused: '已暂停',
    failed: '失败',
    blocked: '已阻断',
    pending: '待执行',
  };
  return map[stage] ? `${map[stage]} · ${stage}` : stage;
}

function formatElapsed(isoStart) {
  const startedAt = Date.parse(isoStart);
  if (!Number.isFinite(startedAt)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function updateReviewElapsed() {
  const elapsed = document.getElementById('dash-review-elapsed');
  if (elapsed) elapsed.textContent = formatElapsed(state.dashRun?.reviewProgress?.startedAt);
}

function renderMetricBar(label, valueText, used, max) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  const tone = pct >= 90 ? 'bar-danger' : pct >= 75 ? 'bar-warn' : 'bar-ok';
  return `
    <div class="metric-item">
      <div class="metric-top">
        <span class="metric-label">${esc(label)}</span>
        <span class="metric-val">${esc(valueText)}</span>
      </div>
      <div class="metric-track"><div class="metric-fill ${tone}" style="width:${pct}%"></div></div>
    </div>
  `;
}

function renderDashboardHtml() {
  const run = state.dashRun;
  const wsOptions = state.dashRecentWorkspaces
    .map((p) => `<option value="${esc(p)}" ${p === state.dashWorkspace ? 'selected' : ''}>${esc(p)}</option>`)
    .join('');
  const runOptions = state.dashRecentRuns
    .map(
      (r) =>
        `<option value="${esc(r.runId)}" ${r.runId === state.dashPinnedRunId ? 'selected' : ''}>${esc(r.name)} (${esc(r.stage)}${r.active ? ' · 活跃' : ''})</option>`
    )
    .join('');

  const selectorCard = (state.dashWorkspace && !state.dashWsExpanded) ? `
    <div class="card card-compact ws-bar">
      <div class="ws-bar-path">${icon('folder')}<span class="mono" title="${esc(state.dashWorkspace)}">${esc(state.dashWorkspace)}</span></div>
      <div class="actions">
        ${runOptions ? `<select id="dash-run-select" class="select-sm"><option value="" ${!state.dashPinnedRunId ? 'selected' : ''}>跟随当前运行</option>${runOptions}</select>` : ''}
        <button type="button" class="btn btn-sm btn-ghost" id="btn-ws-expand" title="更换工作区">${icon('refresh')}<span>更换</span></button>
      </div>
    </div>
  ` : `
    <div class="card card-compact ws-card">
      <div class="ws-grid">
        <div class="field">
          <span class="field-label">工作区目录</span>
          <div class="input-group">
            <input id="dash-ws-input" type="text" value="${esc(state.dashWorkspaceInput)}" placeholder="选择文件夹或粘贴工作区路径，回车加载" />
            <button type="button" class="btn btn-sm" id="btn-dash-pick" title="选择本地文件夹" ${state.dashBusy ? 'disabled' : ''}>${icon('folder')}<span>浏览</span></button>
            <button type="button" class="btn btn-sm" id="btn-dash-load" ${state.dashLoading ? 'disabled' : ''}>加载</button>
          </div>
        </div>
        <div class="field">
          <span class="field-label">快速切换</span>
          <div class="input-group">
            <select id="dash-ws-select" style="flex:1.15">
              <option value="">${wsOptions ? '最近工作区...' : '暂无已保存工作区'}</option>
              ${wsOptions}
            </select>
            ${runOptions ? `<select id="dash-run-select" style="flex:1"><option value="" ${!state.dashPinnedRunId ? 'selected' : ''}>跟随当前运行</option>${runOptions}</select>` : ''}
          </div>
        </div>
      </div>
    </div>
  `;

  const planModelLabel = state.hostRoles?.plan?.model || 'Claude Opus 5.5 (Medium)';
  const reportModelLabel = state.hostRoles?.report?.model || 'Gemini 4 Neon (Medium)';

  const guideCard = `
    <div class="card guide-card">
      <div class="guide-head">
        <span class="section-icon">${icon('layers')}</span>
        <div>
          <div class="guide-title">${state.dashWorkspace ? '当前工作区暂无活跃编队' : '如何开始使用 Formation Console'}</div>
          <div class="guide-sub">在左侧对话中发起任务，锁定计划后本看板会自动同步进度与产物</div>
        </div>
      </div>
      <div class="guide-steps">
        <div class="guide-step">
          <span class="guide-num">1</span>
          <div>
            <strong>规划并锁定即停（只花 Claude）</strong>
            <p>左侧对话切至 <code class="tag">${esc(planModelLabel)}</code> 对齐方案并锁定计划，锁完即停不耗规划额度。</p>
          </div>
        </div>
        <div class="guide-step">
          <span class="guide-num">2</span>
          <div>
            <strong>面板跑执行与审查（0 对话消耗）</strong>
            <p>在此看板直接点按钮启动 Stage 2、预览产物、触发独立 Review 或局部修复，不经过对话模型。</p>
          </div>
        </div>
        <div class="guide-step">
          <span class="guide-num">3</span>
          <div>
            <strong>切回或新开 Gemini 轻装成稿</strong>
            <p>审查通过后切回或新开 <code class="tag">${esc(reportModelLabel)}</code> 对话，一键复制接手指令完成 Stage 4 交付。</p>
          </div>
        </div>
      </div>
    </div>
  `;

  const importHandoffCard = `
    <div class="card card-compact" style="margin-top:10px">
      <div class="sec-head" style="margin-bottom:6px">
        <strong style="font-size:13px">跨机 / 跨额度无缝接棒</strong>
        <span class="meta-text">导入对方导出的 .formation-handoff.json.gz，保留已完成节点与检查点并切换为你的模型与新预算</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <input id="dash-handoff-path" type="text" style="flex:1" value="${esc(state.dashHandoffPath || '')}" placeholder="粘贴交接包路径（如 _work/handoff/run-xxx.formation-handoff.json.gz）" />
        <button type="button" class="btn btn-sm btn-primary" id="btn-import-handoff" ${state.dashBusy ? 'disabled' : ''}>${icon('rotate')}<span>导入接棒</span></button>
      </div>
    </div>
  `;

  if (!run) {
    return `
      ${selectorCard}
      ${importHandoffCard}
      ${guideCard}
    `;
  }

  const isArchivedRun = !run.isActive || run.stage === 'CLOSED';
  if (isArchivedRun && !state.dashShowArchived) {
    const totalRuns = state.dashRecentRuns.length || 1;
    return `
      ${selectorCard}
      ${importHandoffCard}
      ${guideCard}
      <div class="card card-compact archive-bar">
        <div class="head-left">
          <span class="badge badge-muted">已归档</span>
          <strong>${esc(run.name)}</strong>
          <code class="tag">${esc(run.runId)}</code>
          <span class="meta-text">共 ${totalRuns} 条历史记录</span>
        </div>
        <button type="button" class="btn btn-sm" id="btn-expand-archived">展开查看详情</button>
      </div>
    `;
  }

  const stepIdx = stageStepIndex(run.stage);
  const steps = [
    { idx: 1, label: 'Stage 1', title: '规划锁定' },
    { idx: 2, label: 'Stage 2', title: '隔离执行' },
    { idx: 3, label: 'Stage 3', title: '独立审查' },
    { idx: 4, label: 'Stage 4', title: '报告落盘' },
  ];
  const stepperHtml = steps
    .map((s) => {
      const isDone = stepIdx > s.idx || (run.stage === 'CLOSED' && s.idx === 4);
      const isCurrent = !isDone && stepIdx === s.idx;
      const isErr = isCurrent && ['REVIEW_BLOCKED', 'FAILED', 'BLOCKED_BUDGET_EXHAUSTED'].includes(run.stage);
      let cls = 'step-item';
      if (isDone) cls += ' step-done';
      else if (isErr) cls += ' step-err';
      else if (isCurrent) cls += ' step-active';

      const marker = isDone ? icon('check') : isErr ? icon('x') : `<span>${s.idx}</span>`;
      return `
        <div class="${cls}">
          <span class="step-num">${marker}</span>
          <div class="step-text">
            <span class="step-kicker">${esc(s.label)}</span>
            <span class="step-title">${esc(s.title)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const b = run.budget || {};
  const lim = run.limits || {};
  const kbUsed = Number(((b.inputBytes || 0) / 1024).toFixed(1));
  const kbMax = Math.round((lim.maxTotalInputBytes || 655360) / 1024);
  const outUsed = b.outputTokensReserved || 0;
  const outMax = lim.maxTotalReservedOutputTokens || 0;
  const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const outMaxLabel = outMax > 0 ? fmtTok(outMax) : '—';

  const maxRepairs = Number(run.maxReviewRepairs || 3);
  const suggestedRepairs = Array.isArray(run.suggestedRepairs) ? run.suggestedRepairs : [];
  const canManualRepair = run.stage === 'REVIEW_BLOCKED' && run.review?.verdict === 'BLOCK' &&
    !run.budgetExhausted && (run.reviewRepairs || 0) < maxRepairs;
  const canRepair = run.stage === 'REVIEW_BLOCKED' && run.canAutoRepair;
  const selectedRepairCount = (run.nodes || []).filter(
    (n) => state.dashRepairChecked[n.id] && String(state.dashRepairFeedback[n.id] || '').trim()
  ).length;

  const leftCtrls = [];
  const rightCtrls = [];
  let reviewAttachmentsHtml = '';
  const resumable = run.stage === 'PAUSED' || run.stage === 'FAILED' || run.stage === 'CANCELLED';
  const severe = resumeRiskNodes(run)[0];
  const guardedResume = Boolean(severe);
  const resumeButtonHtml = resumable
    ? `<button type="button" class="btn btn-sm${guardedResume ? '' : ' btn-primary'}" data-dash-act="resume" ${resumeDisabled(run, guardedResume) ? 'disabled' : ''}>${icon('rotate')}<span>${run.stage === 'PAUSED' ? '继续执行' : '断点续跑'}</span></button>`
    : '';

  if (run.stage === 'PLANNED') {
    leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="run" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('play')}<span>启动 Stage 2 执行</span></button>`);
  }
  if (run.stage === 'BLOCKED_BUDGET_EXHAUSTED' && run.canSealBudget) {
    leftCtrls.push(`<button type="button" class="btn btn-sm btn-primary" data-dash-act="resume" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('checkCircle')}<span>封存已验齐产物（0 调用）</span></button>`);
  }
  if (resumable && !guardedResume) leftCtrls.push(resumeButtonHtml);
  if (run.stage === 'EXECUTED' || run.stage === 'REVIEW_BLOCKED') {
    leftCtrls.push(`
      <select id="dash-effort-select" class="select-sm" title="独立审查推理深度">
        <option value="" ${state.dashReviewEffort ? '' : 'selected'}>${run.reviewReasoningEffortOverride
          ? `沿用审查深度（${esc(run.reviewReasoningEffortOverride)}）` : '审查深度随渠道'}</option>
        ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${state.dashReviewEffort === e ? 'selected' : ''}>审查深度: ${e}</option>`).join('')}
      </select>
    `);
    const strongRepairToggleHtml = (canRepair || canManualRepair) && run.strongRepairModel
      ? `<label class="check-row" style="margin:8px 0 0"><input type="checkbox" id="dash-strong-repair" ${state.dashStrongRepair ? 'checked' : ''} /><span>用强模型（<code>${esc(run.strongRepairModel)}</code>）定点修订单轮节点（<code>write</code>/<code>research</code>/<code>figure</code>），沙箱代码节点保持原渠道</span></label>`
      : '';
    reviewAttachmentsHtml = `${strongRepairToggleHtml}<label class="field" style="margin-top:12px">
      <span class="field-label">审查附图（Codex CLI，每行一个工作区相对路径）</span>
      <textarea id="dash-review-images" rows="2" placeholder="_work/preview/figure.png">${esc(state.dashReviewImages ?? (run.reviewImages || []).join('\n'))}</textarea>
    </label>`;
    if (canRepair) {
      leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="auto-repair" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('wrench')}<span>自动修复并复审</span></button>`);
    }
    if (canManualRepair) {
      leftCtrls.push(`<button class="btn btn-sm" id="btn-toggle-manual-repair" type="button">${state.dashManualRepair ? '收起手动调整' : '手动调整'}</button>`);
      if (state.dashManualRepair) {
        leftCtrls.push(`<button class="btn btn-sm btn-accent" data-dash-act="repair" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('wrench')}<span id="dash-submit-repair-label">提交手动修复${selectedRepairCount > 0 ? ` (${selectedRepairCount})` : ''}</span></button>`);
      }
      leftCtrls.push(`<button class="btn btn-sm" data-dash-act="review" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('shield')}<span>仅重新审查</span></button>`);
    } else {
      leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="review" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('shield')}<span>${run.stage === 'REVIEW_BLOCKED' ? '仅重新审查' : '触发独立 Review'}</span></button>`);
    }
    leftCtrls.push(`<button class="btn btn-sm" data-dash-act="preview" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('export')}<span>导出到 _work/preview</span></button>`);
  }
  if (run.stage === 'REVIEW_PASSED') {
    leftCtrls.push(`<button class="btn btn-sm" data-dash-act="preview" ${(state.dashBusy || run.isInflight) ? 'disabled' : ''}>${icon('export')}<span>导出到 _work/preview</span></button>`);
  }
  if (!run.isInflight && run.stage !== 'CLOSED') {
    rightCtrls.push(`<button type="button" class="btn btn-sm" data-dash-act="export-handoff" ${state.dashBusy ? 'disabled' : ''}>${icon('export')}<span>导出交接包</span></button>`);
  }
  if (run.canCancel ?? run.isInflight) {
    rightCtrls.push(`<button class="btn btn-sm" data-dash-act="cancel" ${state.dashBusy ? 'disabled' : ''}>${icon('stop')}<span>暂停（保留进度）</span></button>`);
  }
  if (run.isActive && run.stage !== 'CLOSED') {
    const armed = state.dashConfirmClose === run.runId;
    rightCtrls.push(
      armed
        ? `<button class="btn btn-sm btn-danger" data-dash-act="close" ${state.dashBusy ? 'disabled' : ''}>${icon('unlock')}<span>确认永久结束并解锁</span></button>`
        : `<button class="btn btn-sm btn-danger-subtle" id="btn-arm-close" type="button" ${state.dashBusy ? 'disabled' : ''}>${icon('unlock')}<span>结束并解锁</span></button>`
    );
  }

  const allNodes = run.nodes || [];
  const diagNodes = failedNodes(run).filter((n) => n.diagnostics);
  const troubleshootHtml = failedNodes(run).length || run.review?.verdict === 'BLOCK' || run.stage === 'REVIEW_BLOCKED'
    ? `<div class="callout callout-warn" style="margin-top:10px;flex-wrap:wrap;justify-content:space-between">
      <span>将排错提示词粘贴到主对话，由 AI 定位原因和判断是否需要你决定。</span>
      <button type="button" class="btn btn-sm btn-accent" id="btn-copy-troubleshooting">${icon('copy')}<span>复制排错提示词</span></button>
    </div>` : '';
  const diagToneOf = (diag) => {
    if (diag?.triage?.verdict === 'STUCK_PLAN_MISMATCH') return 'callout-warn';
    return 'callout-info';
  };
  let nextStepText = '';
  let nextStepTone = 'callout-info';
  let elapsedHtml = '';
  if (run.stage === 'PLANNED') {
    nextStepText = '下一步：确认节点与声明产物后，点击「启动 Stage 2 执行」。';
  } else if (run.stage === 'RUNNING') {
    if (run.autoRepair?.active) {
      const targets = (Array.isArray(run.autoRepair.targetTasks) ? run.autoRepair.targetTasks.join('、') : '') || '受影响节点';
      nextStepText = `自动返修第 ${run.autoRepair.round}/${run.autoRepair.maxRounds} 轮 · 正在修复 ${targets}`;
    } else {
      nextStepText = 'Stage 2 正在并行执行中，完成后即可提交独立审查。';
    }
  } else if (run.stage === 'BLOCKED_BUDGET_EXHAUSTED') {
    nextStepTone = 'callout-err';
    nextStepText = run.canSealBudget ? '累计预算已用尽。当前检查点可直接封存，再进入独立审查。' :
      '本次运行的累计预算已用尽。可用增量重锁复用已完成节点，继续执行剩余节点。';
  } else if (severe) {
    nextStepTone = 'callout-err';
    nextStepText = `节点 ${severe.id} 已阻断（${severe.blockReason}）。请查看下方诊断，填写补充指导意见或勾选确认后继续。`;
  } else if (run.stage === 'PAUSED') {
    const warn = diagNodes.find((n) => diagToneOf(n.diagnostics) === 'callout-warn');
    if (warn) {
      nextStepTone = 'callout-warn';
      nextStepText = `节点 ${warn.id} 触发暂停分诊 [${warn.diagnostics.triage?.verdict || 'STUCK_PLAN_MISMATCH'}]，请核查下方测试结果与滞留文件，可在下方补充指导意见后再点「继续执行」。`;
    } else {
      nextStepText = '节点已达到单段轮次上限并保存检查点与交接摘要；核对下方进度无误后可点击「继续执行」，或补充指导意见加速收尾。';
    }
  } else if (run.stage === 'EXECUTED') {
    nextStepText = 'Stage 2 产物已全部就绪。下一步：点击「触发独立 Review」交由独立模型只读复核。';
    nextStepTone = 'callout-ok';
  } else if (run.stage === 'REVIEWING') {
    const elapsed = formatElapsed(run.reviewProgress?.startedAt);
    const act = run.reviewProgress?.lastAction || '正在读取审查包并核验产物…';
    const prefix = run.autoRepair?.active ? `自动修复闭环第 ${run.autoRepair.round}/${run.autoRepair.maxRounds} 轮 · ` : '';
    nextStepText = `${prefix}正在独立审查：${act}`;
    if (elapsed) elapsedHtml = `（已用时 <span id="dash-review-elapsed">${esc(elapsed)}</span>）`;
  } else if (run.stage === 'REVIEW_BLOCKED') {
    const cnt = (run.review?.blocking_issues || []).length;
    const targets = suggestedRepairs.map((r) => r.id).join('、');
    if (run.lastError) {
      nextStepTone = 'callout-warn';
      nextStepText = run.lastError;
    } else if (run.review?.truncated?.length) {
      nextStepTone = 'callout-err';
      nextStepText = '本次 API 审查材料超出容量。请切换到 Codex CLI 渠道，再点击「仅重新审查」。';
    } else if (canRepair) {
      nextStepText = `已定位 ${cnt} 项阻断问题${targets ? `（涉及 ${targets}）` : ''}。推荐直接点「自动修复并复审」，系统将接续沙箱成果增量修改并自动复审。`;
    } else if (run.autoRepairDisabledReason) {
      nextStepTone = 'callout-warn';
      nextStepText = run.autoRepairDisabledReason;
    } else if ((run.reviewRepairs || 0) >= maxRepairs) {
      nextStepText = `已用完本轮 ${maxRepairs} 次审查修复机会，请查看下方阻断项并决定是否重新规划。`;
      nextStepTone = 'callout-err';
    } else if (canManualRepair) {
      nextStepText = '请查看阻断项并手动指定负责节点。';
    } else {
      nextStepText = '当前阻断意见不可用，请重新审查后再发起修复。';
    }
  } else if (run.stage === 'REVIEW_PASSED') {
    nextStepText = '独立审查已通过！下一步：切回或新开 Gemini 会话完成 Stage 4 质检、成稿与落盘。';
    nextStepTone = 'callout-ok';
  } else if (run.stage === 'FAILED' || run.stage === 'CANCELLED') {
    nextStepTone = run.stage === 'FAILED' ? 'callout-err' : 'callout-warn';
    nextStepText = '执行已中断，已完成的节点与沙箱成果已保留；请查看下方诊断信息，必要时填写补充指导意见后再点「断点续跑」。';
  }
  const resumeGuidanceHtml = resumable
    ? `<div style="margin:6px 0 8px"><textarea id="dash-resume-guidance" aria-label="补充指导意见" rows="2" style="width:100%;box-sizing:border-box" placeholder="补充指导意见，例如说明应提交哪个已有产物，或指定下一步修改方向。">${esc(state.dashResumeGuidance)}</textarea></div>`
    : '';
  const running = run.stage === 'RUNNING' || run.stage === 'REVIEWING';
  const events = running ? [...(run.execProgress?.events || []), ...(run.reviewProgress?.events || [])] : [];
  const actionsHtml = events.filter((ev) => typeof ev?.action === 'string' && ev.action).slice(-5)
    .map((ev) => `<div>· ${esc(ev.action)}</div>`).join('');
  const previousReviewHtml = running && run.lastReviewSummary
    ? `<div style="margin-top:4px">上轮审查：${esc(run.lastReviewSummary)}${(run.lastBlockingIssues || [])
        .map((issue) => `<div>· ${esc(issue)}</div>`).join('')}</div>`
    : '';
  const reviewEventsHtml = actionsHtml || previousReviewHtml
    ? `<div class="meta-text" style="margin-top:6px;line-height:1.5">${actionsHtml}${previousReviewHtml}</div>`
    : '';
  const nextStepBarHtml = nextStepText
    ? `<div class="callout ${nextStepTone}" style="margin:10px 0 8px;flex-direction:column;align-items:flex-start;gap:2px"><div><strong>${esc(nextStepText)}${elapsedHtml}</strong></div>${reviewEventsHtml}</div>`
    : '';

  const completedCount = allNodes.filter((n) => n.status === 'completed').length;

  const nodesHtml = allNodes
    .map((n) => {
      const routeStr = n.route ? `${n.route.provider} / ${n.route.model}` : '未配置';
      const depStr = (n.dependsOn || []).length ? `依赖: ${n.dependsOn.join(', ')}` : '无前置依赖';
      const filesHtml = (n.outputs || []).length
        ? n.outputs
            .map((o) => {
              const isOpen =
                state.dashArtifactPreview &&
                state.dashArtifactPreview.taskId === n.id &&
                state.dashArtifactPreview.outputPath === o.path;
              return `<button type="button" class="chip-btn ${isOpen ? 'chip-active' : ''}" data-preview-task="${esc(n.id)}" data-preview-path="${esc(o.path)}">${icon('file')}<span>${esc(o.path)}</span><span class="chip-meta">${(o.bytes / 1024).toFixed(1)} KB</span></button>`;
            })
            .join('')
        : `<span class="tag">声明输出: ${(n.declaredOutputs || []).map((p) => esc(p)).join(', ')}</span>`;

      const isPausedErr = n.status === 'paused' || n.error?.code === 'EPAUSED';
      const diag = n.diagnostics;
      const errHtml = n.error
        ? `<div class="callout ${isPausedErr ? 'callout-info' : 'callout-err'}">${icon('alert')}<span>[${esc(n.error.code)}] ${esc(n.error.message)}</span></div>`
        : '';
      const diagHtml = diag ? (() => {
            const tone = isPausedErr ? diagToneOf(diag) : 'callout-err';
            const verdict = diag.triage?.verdict;
            const summaryLine = `累计 ${diag.totalRoundsUsed ?? '?'} 轮 · 已写 ${diag.touchedCount ?? 0}/${diag.totalOutputs ?? '?'} · 暂存文件 ${diag.scratchFileCount ?? 0} 份`;
            const triageLine = diag.triage?.reason
              ? `<div>${verdict ? `<strong>[${esc(verdict)}]</strong> ` : ''}${esc(diag.triage.reason)}${diag.triage.suggestedAction ? `（建议：${esc(diag.triage.suggestedAction)}）` : ''}</div>`
              : '';
            const testLine = diag.lastTestSummary
              ? `<div class="meta-text">末次测试：${esc(diag.lastTestSummary)}</div>`
              : '';
            const testErrLine = diag.lastTestError
              ? `<pre class="meta-text" style="margin:4px 0 0;white-space:pre-wrap;max-height:110px;overflow:auto">${esc(diag.lastTestError)}</pre>`
              : '';
            const stagingPath = diag.stagingPath || n.stagingPath;
            const outputChecks = (diag.outputChecks || []).map((o) =>
              `<li><code>${esc(o.path)}</code> · ${o.verified ? '已验收' : esc(o.error || '待验收')}
                ${o.present === true && !o.verified ? '<span class="meta-text"> · 已写入暂存区</span>' : ''}
                ${o.stagingPath ? `<span class="meta-text"> · ${esc(o.stagingPath)}</span>` : ''}</li>`).join('');
            const scratch = (diag.scratchFiles || []).map((o) => esc(o.path)).join('、');
            return `<div class="callout ${tone}" style="flex-direction:column;align-items:flex-start;gap:4px">
              <div>${icon(tone === 'callout-info' ? 'rotate' : 'alert')} <strong>${esc(summaryLine)}</strong></div>
              ${triageLine}${testLine}${testErrLine}
              ${stagingPath ? `<div class="meta-text">暂存目录 <code>${esc(stagingPath)}</code></div>` : ''}
              ${scratch ? `<div class="meta-text">暂存文件 ${scratch}</div>` : ''}
              ${outputChecks ? `<ul class="meta-text" style="margin:4px 0;padding-left:20px">${outputChecks}</ul>` : ''}
            </div>`;
          })() : '';
      const sumHtml = n.summary ? `<div class="role-duty" style="margin:6px 0 4px">${esc(n.summary)}</div>` : '';
      const repairBox = canManualRepair && state.dashManualRepair
        ? `
          <div class="repair-box">
            <label class="check-row" style="margin-top:0">
              <input type="checkbox" data-repair-check="${esc(n.id)}" ${state.dashRepairChecked[n.id] ? 'checked' : ''} />
              <span>勾选局部重跑 <code>${esc(n.id)}</code>（未勾选节点直接复用缓存）</span>
            </label>
            <textarea rows="2" data-repair-text="${esc(n.id)}" placeholder="填写针对该节点的修改意见（已自动从 Review 阻断项预填）">${esc(state.dashRepairFeedback[n.id] || '')}</textarea>
          </div>
        `
        : '';

      return `
        <div class="node-card ${nodeAccentClass(n.status)}">
          <div class="role-card-head">
            <div class="head-left">
              <strong class="role-name mono">${esc(n.id)}</strong>
              <code class="tag">${esc(n.role)}</code>
              <span class="badge ${stageBadgeClass(n.status)}">${n.status === 'running' ? '<span class="pulse-dot"></span>' : ''}${esc(n.status)}</span>
              ${n.inheritedFrom ? `<span class="badge badge-ok" title="继承自 ${esc(n.inheritedFrom)}">已继承</span>` : ''}
              ${n.seededFrom && n.status !== 'completed' ? `<span class="badge badge-info" title="底稿来自 ${esc(n.seededFrom)}">带底稿修订</span>` : ''}
              ${n.blockReason ? `<code class="tag">${esc(n.blockReason)}</code>` : ''}
              ${n.verification ? `<span class="tag">已验证 ${esc(n.verification.verifiedCount)}/${esc(n.verification.totalOutputs)}</span>` : ''}
              <span class="tag tag-subtle">${esc(routeStr)}</span>
            </div>
            <span class="meta-text">${esc(depStr)} · ${esc(n.attempts)} 次</span>
          </div>
          ${sumHtml}
          <div class="chip-row">${filesHtml}</div>
          ${errHtml}${diagHtml}
          ${repairBox}
        </div>
      `;
    })
    .join('');

  let reviewHtml = '';
  if (run.review) {
    const rev = run.review;
    const blockingIssues = Array.isArray(rev.blocking_issues) ? rev.blocking_issues.filter(Boolean) : [];
    const blockingHtml = blockingIssues.length
      ? `<div class="issue-list">${blockingIssues
          .map(
            (x) => `
              <div class="issue-item">
                <div class="issue-head">
                  <code class="tag">${esc(x.location)}</code>
                  ${x.kind ? `<code class="tag">${esc(x.kind)}</code>` : ''}
                  ${x.taskIds?.length ? `<code class="tag">${x.taskIds.map(esc).join('、')}</code>` : ''}
                  <span class="issue-title">${esc(x.issue)}</span>
                </div>
                <div class="issue-meta"><strong>影响：</strong>${esc(x.impact)}</div>
                <div class="issue-meta"><strong>建议：</strong>${esc(x.fix)}</div>
              </div>
            `
          )
          .join('')}</div>`
      : rev.verdict === 'PASS' ? `<div class="callout callout-ok">${icon('checkCircle')}<span>无阻断问题，所有核验项已通过。</span></div>` : '';
    const truncHtml = Array.isArray(rev.truncated) && rev.truncated.length
      ? `<div class="callout callout-err">${icon('alert')}<span>审查截断告警：${esc(rev.truncated.join('；'))}</span></div>`
      : '';
    const minorPatchesHtml = Array.isArray(rev.applied_minor_patches) && rev.applied_minor_patches.length
      ? `<div class="callout callout-ok" style="flex-direction:column;align-items:flex-start;gap:4px">
          <div>${icon('checkCircle')}<strong>审查小补丁已由宿主自动应用并复检通过（${rev.applied_minor_patches.length} 份文件）</strong></div>
          <ul class="meta-text" style="margin:2px 0;padding-left:20px">${rev.applied_minor_patches.map((p) =>
            `<li><code>${esc(p.taskId)}/${esc(p.path)}</code> · ${esc(p.editCount || 1)} 处替换${p.reason ? ` · ${esc(p.reason)}` : ''}</li>`
          ).join('')}</ul>
        </div>`
      : '';
    reviewHtml = `
      <section class="sec">
        <div class="sec-head">
          <h2>独立审查结果 (Stage 3)</h2>
        </div>
        <div class="card">
          <div class="card-head">
            <div class="head-left">
              <span class="badge ${rev.verdict === 'PASS' ? 'badge-ok' : 'badge-danger'}">${esc(rev.verdict)}</span>
              <code class="tag">${esc(rev.reviewer || '')}</code>
            </div>
            <span class="meta-text">${esc(rev.reviewedAt || '')}</span>
          </div>
          <div class="review-summary">${esc(rev.summary || '')}</div>
          ${truncHtml}
          ${minorPatchesHtml}
          ${blockingHtml}
        </div>
      </section>
    `;
  }

  let previewHtml = '';
  if (state.dashArtifactPreview) {
    const p = state.dashArtifactPreview;
    const lineCount = String(p.content || '').split(/\r?\n/).length;
    previewHtml = `
      <section class="sec" id="artifact-preview-card">
        <div class="card preview-card">
          <div class="card-head">
            <div class="head-left">
              ${icon('file')}
              <strong class="mono">${esc(p.taskId)}/${esc(p.outputPath)}</strong>
              <span class="tag">${(p.bytes / 1024).toFixed(1)} KB · ${lineCount} 行${p.truncated ? '（已截断前 24 KB）' : ''}</span>
            </div>
            <div class="actions">
              <button type="button" class="btn btn-sm" id="btn-copy-preview">${state.copiedPreview ? `${icon('check')}<span>已复制</span>` : `${icon('copy')}<span>复制</span>`}</button>
              <button type="button" class="btn btn-sm btn-ghost" id="btn-close-preview">${icon('x')}<span>关闭</span></button>
            </div>
          </div>
          <pre class="code-preview">${esc(p.content)}</pre>
        </div>
      </section>
    `;
  }

  const stage4Hint =
    run.stage === 'REVIEW_PASSED' && run.isActive
      ? `<div class="callout callout-ok" style="margin-bottom:12px;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
           <div class="head-left" style="flex:1;min-width:220px">${icon('checkCircle')}<span>独立审查已通过，闸门已解锁。可原地切回或<strong>新开一条</strong> <code class="tag">${esc(reportModelLabel)}</code> 对话轻装完成 Stage 4 成稿与落盘。</span></div>
           <button type="button" class="btn btn-sm btn-primary" id="btn-copy-stage4">${state.copiedStage4 === 'sent' ? `${icon('check')}<span>已发送到对话</span>` : state.copiedStage4 ? `${icon('check')}<span>已复制接手指令</span>` : `${icon('play')}<span>一键交给对话完成 Stage 4</span>`}</button>
         </div>`
      : '';

  return `
    ${selectorCard}
    <div class="card run-hero">
      <div class="card-head">
        <div class="head-left">
          <strong class="run-title">${esc(run.name)}</strong>
          <code class="tag">${esc(run.runId)}</code>
          <span class="badge ${stageBadgeClass(run.stage)}">${run.stage === 'RUNNING' ? '<span class="pulse-dot"></span>' : ''}${esc(formatStageLabel(run.stage))}</span>
        </div>
        <div class="actions">
          <span class="meta-text" id="dash-updated-at">${state.dashLastUpdated ? `更新于 ${esc(state.dashLastUpdated)}` : ''}</span>
          ${isArchivedRun ? `<button type="button" class="btn btn-sm btn-ghost" id="btn-collapse-archived">收起历史记录</button>` : ''}
        </div>
      </div>
      <div class="stepper">${stepperHtml}</div>
      <div class="metrics-grid">
        ${renderMetricBar('节点调用', `${b.calls || 0} / ${lim.maxCalls || 12}`, b.calls || 0, lim.maxCalls || 12)}
        ${renderMetricBar('累计输入', `${kbUsed} / ${kbMax} KB`, kbUsed, kbMax)}
        ${renderMetricBar('输出预留', `${fmtTok(outUsed)} / ${outMaxLabel}`, outUsed, outMax || 1)}
        ${renderMetricBar('审查修复', `${run.reviewRepairs || 0} / ${maxRepairs}`, run.reviewRepairs || 0, maxRepairs)}
      </div>
      ${nextStepBarHtml}
      ${troubleshootHtml}
      ${guardedResume ? '' : resumeGuidanceHtml}
      ${run.lastError && run.stage !== 'REVIEW_BLOCKED' && !allNodes.some((n) => n.error) ? `<div class="callout callout-err">${esc(run.lastError)}</div>` : ''}
      ${
        leftCtrls.length || rightCtrls.length
          ? `<div class="action-bar">
              <div class="actions">${leftCtrls.join('')}</div>
              <div class="actions">${rightCtrls.join('')}</div>
            </div>`
          : ''
      }
      ${reviewAttachmentsHtml}
    </div>
    ${stage4Hint}
    <section class="sec">
      <div class="sec-head">
        <h2>DAG 节点与产物</h2>
        <span class="meta-text">${completedCount} / ${allNodes.length} 已完成</span>
      </div>
      <div class="node-list">${nodesHtml}</div>
      ${guardedResume ? `
        ${resumeGuidanceHtml}
        <div class="actions">
          <label><input type="checkbox" id="dash-resume-confirm" ${state.dashResumeConfirmed ? 'checked' : ''}> 我已核查上方卡点诊断，确认继续</label>
          ${resumeButtonHtml}
        </div>` : ''}
    </section>
    ${previewHtml}
    ${reviewHtml}
  `;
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
            reasoningEffort: ch.reasoningEffort || 'high',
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
      setBanner('success', reset ? '已恢复默认渠道与模型配置。' : '配置已保存到本地（密钥仅存于插件数据目录，不进入模型上下文）。');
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
  state.settingsDirty = true;
  if (idEl) idEl.value = '';
  if (labelEl) labelEl.value = '';
  if (urlEl) urlEl.value = '';
  if (keyEl) keyEl.value = '';
  setBanner('info', `已添加渠道 "${id}"，请点击右上角「保存配置」并拉取模型列表。`);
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
  state.settingsDirty = true;
  setBanner('info', `已移除渠道 "${id}"，请点击「保存配置」生效。`);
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
  html += `<option value="${CUSTOM_SENTINEL}">手动输入自定义模型...</option>`;
  return html;
}

function renderSettingsHtml() {
  const callableChannelIds = Object.keys(state.channels).filter(
    (id) => state.channels[id]?.type !== 'antigravity-native'
  );

  const channelsHtml = callableChannelIds
    .map((id) => {
      const ch = state.channels[id];
      const testRes = state.testResults[id];
      const isBuiltin = id === 'antigravity-native' || id === 'paratera' || id === 'openai-codex-cli';
      const fetchedCount = (state.channelModels[id] || []).length;
      const isLoadingModels = Boolean(state.modelLoading[id]);
      const modelErr = state.modelErrors[id];
      const showKey = Boolean(state.keyVisible[id]);

      const modelsBadge = isLoadingModels
        ? `<span class="badge badge-muted">拉取模型中...</span>`
        : fetchedCount > 0
          ? `<span class="badge badge-info">${fetchedCount} 个模型</span>`
          : '';

      const testHtml = testRes
        ? testRes.loading
          ? `<div class="callout callout-muted">正在测试连通性...</div>`
          : `<div class="callout ${testRes.ok ? 'callout-ok' : 'callout-err'}">${icon(testRes.ok ? 'checkCircle' : 'alert')}<span>${esc(testRes.text)}</span></div>`
        : '';
      const errHtml = modelErr ? `<div class="callout callout-err">${icon('alert')}<span>${esc(modelErr)}</span></div>` : '';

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
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>拉取模型</span></button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>测试连通</span></button>
                ${!isBuiltin ? `<button class="btn btn-sm btn-danger-subtle" data-action="remove" data-ch="${esc(id)}">${icon('trash')}<span>删除</span></button>` : ''}
              </div>
            </div>
            <div class="grid-2">
              <label class="field">
                <span class="field-label">Base URL</span>
                <input type="text" data-bind="ch-url" data-ch="${esc(id)}" value="${esc(ch.baseUrl || '')}" placeholder="https://llmapi.paratera.com/v1" />
              </label>
              <label class="field">
                <span class="field-label">API Key</span>
                <div class="input-group">
                  <input type="${showKey ? 'text' : 'password'}" data-bind="ch-key" data-ch="${esc(id)}" value="${esc(state.draftKeys[id] || '')}" placeholder="${ch.hasApiKey ? '已保存，输入新密钥可覆盖' : '填入 API Key'}" />
                  <button type="button" class="btn btn-sm btn-icon" data-action="toggle-key" data-ch="${esc(id)}" title="${showKey ? '隐藏密钥' : '显示密钥'}">${icon(showKey ? 'eyeOff' : 'eye')}</button>
                </div>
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
          <div class="card card-compact">
            <div class="card-head" style="margin-bottom:${errHtml || testHtml ? '8px' : '0'}">
              <div class="head-left">
                <strong>${esc(ch.label || id)}</strong>
                <code class="tag">${esc(id)}</code>
                <span class="badge badge-host">宿主原生</span>
                ${modelsBadge}
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>刷新模型</span></button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>检测状态</span></button>
              </div>
            </div>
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
              <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>刷新模型</span></button>
              <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>检测登录</span></button>
            </div>
          </div>
          <div class="grid-2">
            <label class="field">
              <span class="field-label">默认推理深度 (reasoningEffort)</span>
              <select data-bind="ch-effort" data-ch="${esc(id)}">
                ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${ch.reasoningEffort === e ? 'selected' : ''}>${e}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span class="field-label">Codex 路径（可选，留空自动检测）</span>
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
    (p) => `<button type="button" class="chip-btn" data-preset="${esc(p.id)}">${esc(p.label)}</button>`
  ).join('');

  const stagesHtml = PIPELINE_STAGES.map((stage) => {
    if (stage.kind === 'host') {
      const r = stage.roles[0];
      return `
        <div class="stage-group">
          <div class="stage-head">
            <span class="stage-pill stage-pill-host">${esc(stage.badge)}</span>
            <span class="stage-title">${esc(stage.title)}</span>
            <span class="stage-desc">${esc(stage.desc)}</span>
          </div>
          <div class="role-card role-card-host">
            <div class="role-card-head" style="margin-bottom:4px">
              <div class="head-left">
                <span class="role-name">${esc(r.name)}</span>
                <code class="tag">${esc(r.key)}</code>
              </div>
              <span class="badge badge-muted">跟随当前对话模型</span>
            </div>
            <div class="role-duty" style="margin-bottom:0">${esc(stage.hostTip || r.duty)}</div>
          </div>
        </div>
      `;
    }

    const cardsHtml = stage.roles
      .map((r) => {
        const cur = state.roles[r.key] || { channel: r.defaultChannel, model: r.defaultModel };
        const isCustom = cur.channel !== r.defaultChannel || cur.model !== r.defaultModel;
        const chOptions = callableChannelIds
          .map(
            (cid) =>
              `<option value="${esc(cid)}" ${cur.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
          )
          .join('');
        const isManual = Boolean(state.customInputMode[r.key]);
        const modelSelectHtml = isManual
          ? `<div class="input-group">
               <input type="text" data-bind="role-model-input" data-scope="mcp" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="输入任意模型 ID" />
               <button type="button" class="btn btn-sm" data-action="back-to-select" data-role="${esc(r.key)}">列表</button>
             </div>`
          : `<select data-bind="role-model-select" data-scope="mcp" data-role="${esc(r.key)}">${buildModelOptionsHtml(cur.channel, cur.model)}</select>`;

        return `
          <div class="role-card">
            <div class="role-card-head">
              <div class="head-left">
                <span class="role-name">${esc(r.name)}</span>
                <code class="tag">${esc(r.key)}</code>
              </div>
              ${isCustom ? '<span class="badge badge-info">已自定义</span>' : '<span class="badge badge-muted">默认</span>'}
            </div>
            <div class="role-duty">${esc(r.duty)}</div>
            <div class="grid-2">
              <label class="field">
                <span class="field-label">渠道</span>
                <select data-bind="role-ch" data-scope="mcp" data-role="${esc(r.key)}">${chOptions}</select>
              </label>
              <label class="field">
                <span class="field-label">模型</span>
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
          <span class="stage-pill">${esc(stage.badge)}</span>
          <span class="stage-title">${esc(stage.title)}</span>
          <span class="stage-desc">${esc(stage.desc)}</span>
        </div>
        <div class="role-grid">${cardsHtml}</div>
      </div>
    `;
  }).join('');

  return `
    <details class="card card-compact help-box" id="details-help" ${state.uiOpen.help ? 'open' : ''}>
      <summary>${icon('info')}<span>快速上手说明</span></summary>
      <ol class="help-list">
        <li>在下方填入外部执行渠道的 API Key（默认 Paratera），点击右上角「保存配置」并测试连通。</li>
        <li>在左侧对话中切好模型直接提需求，计划锁定后「运行看板」会自动同步进度与产物。</li>
      </ol>
    </details>
    <section class="sec">
      <div class="sec-head">
        <h2>1. 外部执行与审查渠道</h2>
        <span class="meta-text">${callableChannelIds.length} 个渠道</span>
      </div>
      ${channelsHtml}
      <details class="card add-box" id="details-add-ch" ${state.uiOpen.addChannel ? 'open' : ''}>
        <summary>${icon('plus')}<span>添加自定义 OpenAI 兼容渠道</span></summary>
        <div class="preset-row">
          <span class="preset-label">快捷预设：</span>
          ${presetsHtml}
        </div>
        <div class="grid-2" style="margin-top:10px">
          <label class="field"><span class="field-label">渠道 ID</span><input id="new-ch-id" placeholder="例如 openrouter" /></label>
          <label class="field"><span class="field-label">显示名称</span><input id="new-ch-label" placeholder="例如 OpenRouter" /></label>
          <label class="field"><span class="field-label">Base URL</span><input id="new-ch-url" placeholder="https://openrouter.ai/api/v1" /></label>
          <label class="field"><span class="field-label">API Key</span><input id="new-ch-key" type="password" placeholder="sk-..." /></label>
        </div>
        <div style="margin-top:10px"><button class="btn btn-sm btn-primary" id="btn-add-ch">${icon('plus')}<span>添加到渠道列表</span></button></div>
      </details>
    </section>
    <section class="sec">
      <div class="sec-head">
        <h2>2. 各环节模型分配</h2>
        <span class="meta-text">Stage 1 / 4 跟随对话模型，Stage 2 / 3 在此配置</span>
      </div>
      ${stagesHtml}
    </section>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const channelIds = Object.keys(state.channels);
  const hasActiveRun = Boolean(state.dashRun && state.dashRun.isActive && state.dashRun.stage !== 'CLOSED');

  const bannerIcon = state.banner?.type === 'success' ? 'checkCircle' : state.banner?.type === 'error' ? 'alert' : 'info';
  const bannerHtml = state.banner
    ? `
      <div class="banner banner-${esc(state.banner.type)}" role="status">
        <div class="banner-body">${icon(bannerIcon)}<span>${esc(state.banner.text)}</span></div>
        <button type="button" class="banner-close" id="btn-dismiss-banner" title="关闭提示">${icon('x')}</button>
      </div>
    `
    : '';

  const headerActionsHtml =
    state.activeTab === 'dashboard'
      ? `
        <label class="toggle-chip" title="每 3.5 秒静默同步状态（输入时不打断）">
          <input type="checkbox" id="chk-auto-refresh" ${state.dashAutoRefresh ? 'checked' : ''} />
          <span>自动同步</span>
        </label>
        <button class="btn btn-sm" id="btn-dash-refresh" ${state.dashLoading ? 'disabled' : ''}>${icon('refresh', state.dashLoading ? 'spin' : '')}<span>${state.dashLoading ? '刷新中' : '刷新'}</span></button>
      `
      : `
        <button class="btn btn-sm" id="btn-reset" ${state.busy ? 'disabled' : ''}>${icon('rotate')}<span>恢复默认</span></button>
        <button class="btn btn-sm btn-primary ${state.settingsDirty ? 'btn-dirty' : ''}" id="btn-save" ${state.busy ? 'disabled' : ''}>${icon('save')}<span>${state.busy ? '保存中...' : state.settingsDirty ? '保存配置 *' : '保存配置'}</span></button>
      `;

  const bodyHtml = state.activeTab === 'dashboard' ? renderDashboardHtml() : renderSettingsHtml();

  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <div class="head-left">
          <div class="brand">
            <span class="brand-mark">${icon('layers')}</span>
            <h1>Formation Console</h1>
          </div>
          <div class="tab-bar" role="tablist">
            <button type="button" role="tab" class="tab-btn ${state.activeTab === 'dashboard' ? 'tab-active' : ''}" data-tab="dashboard">
              ${icon('activity')}
              <span>运行看板</span>
              ${hasActiveRun ? '<span class="tab-dot tab-dot-live" title="存在活跃编队"></span>' : ''}
            </button>
            <button type="button" role="tab" class="tab-btn ${state.activeTab === 'settings' ? 'tab-active' : ''}" data-tab="settings">
              ${icon('sliders')}
              <span>渠道与模型</span>
              ${state.settingsDirty ? '<span class="tab-dot tab-dot-warn" title="有未保存更改"></span>' : ''}
            </button>
          </div>
        </div>
        <div class="actions">${headerActionsHtml}</div>
      </div>
    </header>
    <main class="shell">
      ${bannerHtml}
      ${bodyHtml}
    </main>
  `;

  // Bind common listeners
  document.getElementById('btn-dismiss-banner')?.addEventListener('click', () => {
    state.banner = null;
    render();
  });

  root.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      syncPolling();
      render();
      if (state.activeTab === 'dashboard') refreshDashboard(false);
    });
  });

  // Persistent details open states
  document.getElementById('details-help')?.addEventListener('toggle', (e) => {
    state.uiOpen.help = e.target.open;
  });
  document.getElementById('details-add-ch')?.addEventListener('toggle', (e) => {
    state.uiOpen.addChannel = e.target.open;
  });

  // Dashboard listeners
  document.getElementById('chk-auto-refresh')?.addEventListener('change', (e) => {
    state.dashAutoRefresh = e.target.checked;
    syncPolling();
    if (state.dashAutoRefresh) pollDashboard();
  });
  document.getElementById('btn-dash-refresh')?.addEventListener('click', () => refreshDashboard(false));
  document.getElementById('btn-dash-pick')?.addEventListener('click', pickFolder);
  document.getElementById('btn-ws-expand')?.addEventListener('click', () => {
    state.dashWsExpanded = true;
    render();
    document.getElementById('dash-ws-input')?.focus();
  });

  const loadWorkspaceFromInput = () => {
    const val = document.getElementById('dash-ws-input')?.value?.trim() || '';
    state.dashWorkspace = val;
    state.dashWorkspaceInput = val;
    state.dashWsExpanded = false;
    state.dashPinnedRunId = '';
    state.dashRun = null;
    state.dashShowArchived = false;
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  };
  document.getElementById('btn-dash-load')?.addEventListener('click', loadWorkspaceFromInput);
  const wsInput = document.getElementById('dash-ws-input');
  wsInput?.addEventListener('input', (e) => {
    state.dashWorkspaceInput = e.target.value;
  });
  wsInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadWorkspaceFromInput();
    }
  });

  document.getElementById('dash-ws-select')?.addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.dashWorkspace = e.target.value;
    state.dashWorkspaceInput = e.target.value;
    state.dashPinnedRunId = '';
    state.dashRun = null;
    state.dashShowArchived = false;
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  });
  document.getElementById('dash-run-select')?.addEventListener('change', (e) => {
    state.dashPinnedRunId = e.target.value;
    state.dashShowArchived = Boolean(e.target.value);
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  });
  document.getElementById('btn-expand-archived')?.addEventListener('click', () => {
    state.dashShowArchived = true;
    render();
  });
  document.getElementById('btn-collapse-archived')?.addEventListener('click', () => {
    state.dashShowArchived = false;
    state.dashArtifactPreview = null;
    render();
  });
  document.getElementById('dash-effort-select')?.addEventListener('change', (e) => {
    state.dashReviewEffort = e.target.value;
  });
  document.getElementById('dash-review-images')?.addEventListener('input', (e) => {
    state.dashReviewImages = e.target.value;
  });
  document.getElementById('btn-toggle-manual-repair')?.addEventListener('click', () => {
    state.dashManualRepair = !state.dashManualRepair;
    render();
  });
  document.getElementById('btn-arm-close')?.addEventListener('click', () => {
    state.dashConfirmClose = state.dashRun?.runId || null;
    render();
  });
  document.getElementById('btn-copy-preview')?.addEventListener('click', copyPreviewContent);
  document.getElementById('btn-copy-stage4')?.addEventListener('click', copyStage4Prompt);
  document.getElementById('btn-copy-troubleshooting')?.addEventListener('click', copyTroubleshootingPrompt);
  document.getElementById('btn-close-preview')?.addEventListener('click', () => {
    state.dashArtifactPreview = null;
    render();
  });
  const resumeButton = root.querySelector('[data-dash-act="resume"]');
  const syncResumeButton = () => {
    if (resumeButton && state.dashRun) resumeButton.disabled = resumeDisabled(state.dashRun);
  };
  document.getElementById('dash-handoff-path')?.addEventListener('input', (e) => {
    state.dashHandoffPath = e.target.value;
  });
  document.getElementById('btn-import-handoff')?.addEventListener('click', importHandoffBundle);
  document.getElementById('dash-resume-guidance')?.addEventListener('input', (e) => {
    state.dashResumeGuidance = e.target.value;
    syncResumeButton();
  });
  document.getElementById('dash-resume-confirm')?.addEventListener('change', (e) => {
    state.dashResumeConfirmed = e.target.checked;
    syncResumeButton();
  });
  document.getElementById('dash-strong-repair')?.addEventListener('change', (e) => {
    state.dashStrongRepair = e.target.checked;
  });
  root.querySelectorAll('[data-dash-act]').forEach((btn) => {
    btn.addEventListener('click', () => runIntervention(btn.dataset.dashAct));
  });
  root.querySelectorAll('[data-preview-task]').forEach((btn) => {
    btn.addEventListener('click', () => openArtifactPreview(btn.dataset.previewTask, btn.dataset.previewPath));
  });
  root.querySelectorAll('[data-repair-check]').forEach((el) => {
    el.addEventListener('change', () => {
      state.dashRepairChecked[el.dataset.repairCheck] = el.checked;
      render();
    });
  });
  root.querySelectorAll('[data-repair-text]').forEach((el) => {
    el.addEventListener('input', () => {
      state.dashRepairFeedback[el.dataset.repairText] = el.value;
      const count = Object.keys(state.dashRepairChecked).filter(
        (id) => state.dashRepairChecked[id] && state.dashRepairFeedback[id]?.trim()
      ).length;
      const label = document.getElementById('dash-submit-repair-label');
      if (label) label.textContent = count ? `提交手动修复 (${count})` : '提交手动修复';
    });
  });

  // Settings listeners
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
  root.querySelectorAll('[data-action="toggle-key"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.ch;
      state.keyVisible[id] = !state.keyVisible[id];
      render();
    });
  });
  root.querySelectorAll('[data-action="back-to-select"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.customInputMode[btn.dataset.role] = false;
      render();
    });
  });
  root.querySelectorAll('[data-bind="ch-url"]').forEach((el) => {
    el.addEventListener('input', () => {
      state.channels[el.dataset.ch].baseUrl = el.value;
      markSettingsDirty();
    });
  });
  root.querySelectorAll('[data-bind="ch-key"]').forEach((el) => {
    el.addEventListener('input', () => {
      state.draftKeys[el.dataset.ch] = el.value;
      markSettingsDirty();
    });
  });
  root.querySelectorAll('[data-bind="ch-clear"]').forEach((el) => {
    el.addEventListener('change', () => {
      state.clearKeys[el.dataset.ch] = el.checked;
      markSettingsDirty();
    });
  });
  root.querySelectorAll('[data-bind="ch-effort"]').forEach((el) => {
    el.addEventListener('change', () => {
      state.channels[el.dataset.ch].reasoningEffort = el.value;
      markSettingsDirty();
    });
  });
  root.querySelectorAll('[data-bind="ch-codex"]').forEach((el) => {
    el.addEventListener('input', () => {
      state.channels[el.dataset.ch].codexPath = el.value;
      markSettingsDirty();
    });
  });
  root.querySelectorAll('[data-bind="role-ch"]').forEach((el) => {
    el.addEventListener('change', () => {
      const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
      const nextCh = el.value;
      const rec = RECOMMENDED_MODELS[nextCh] || state.channelModels[nextCh] || [];
      if (!store[el.dataset.role]) {
        store[el.dataset.role] = { channel: nextCh, model: rec[0] || '' };
      } else {
        store[el.dataset.role].channel = nextCh;
        const known = new Set([...(RECOMMENDED_MODELS[nextCh] || []), ...(state.channelModels[nextCh] || [])]);
        if (rec.length > 0 && !known.has(store[el.dataset.role].model)) {
          store[el.dataset.role].model = rec[0];
        }
      }
      state.customInputMode[el.dataset.role] = false;
      state.settingsDirty = true;
      render();
      if (
        !state.channelModels[nextCh] &&
        (state.channels[nextCh]?.hasApiKey ||
          state.channels[nextCh]?.type === 'openai-codex-cli' ||
          state.channels[nextCh]?.type === 'antigravity-native')
      ) {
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
      const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
      if (!store[el.dataset.role]) store[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
      else store[el.dataset.role].model = el.value;
      state.settingsDirty = true;
      render();
    });
  });
  root.querySelectorAll('[data-bind="role-model-input"]').forEach((el) => {
    el.addEventListener('input', () => {
      const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
      if (!store[el.dataset.role]) store[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
      else store[el.dataset.role].model = el.value;
      markSettingsDirty();
    });
  });
}

// Escape key closes artifact preview
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.dashArtifactPreview) {
    state.dashArtifactPreview = null;
    render();
  }
});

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
  document.addEventListener('visibilitychange', pollDashboard);
  syncPolling();
  setInterval(updateReviewElapsed, 1000);
  await Promise.all([refreshDashboard(false), refreshFromServer()]);
}

boot().catch((e) => setBanner('error', `初始化失败：${e.message}`));
