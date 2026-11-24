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
    roles: [
      { key: 'plan', name: '规划主控', duty: '拆解任务步骤，明确输入输出边界与验收口径', defaultChannel: 'antigravity-native', defaultModel: 'Claude Opus 5.5 (Medium)' },
    ],
  },
  {
    badge: 'Stage 2',
    kind: 'mcp',
    title: '执行节点',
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
    roles: [
      { key: 'review', name: '独立审查', duty: '核对产物正确性、数据口径与边界问题，决定是否放行', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
      { key: 'figure', name: '图表与视觉', duty: '生成图表结构或核查成品图的排版与标注', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
    ],
  },
  {
    badge: 'Stage 4',
    kind: 'host',
    title: '报告交付',
    roles: [
      { key: 'report', name: '报告撰写', duty: '汇总已审产物，按中文学术规范整理最终成稿', defaultChannel: 'antigravity-native', defaultModel: 'Gemini 4 Neon (Medium)' },
    ],
  },
];

const app = new App({ name: 'Formation Console', version: '1.3.0' }, {});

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
  testResults: {},
  busy: false,
  banner: null,
  // Dashboard state
  dashLoading: false,
  dashBusy: false,
  dashAutoRefresh: true,
  dashWorkspace: '',
  dashWorkspaceInput: '',
  dashRecentWorkspaces: [],
  dashRecentRuns: [],
  dashSelectedRunId: '',
  dashRun: null,
  dashReviewEffort: 'high',
  dashRepairChecked: {},  // taskId -> boolean
  dashRepairFeedback: {}, // taskId -> string
  dashArtifactPreview: null, // { taskId, outputPath, bytes, truncated, content }
  dashLastUpdated: '',
  // Direct task launcher inside Console (works without opening a chat window)
  hostCanMessage: false,
  launchOpen: false,
  launchGoal: '',
  launchOutputs: '',
  launchBusy: false,
  launchDraft: null, // { draftedBy, plan, allowedReportOutputs, allowedApplyTargets }
  launchDraftJson: '',
  launchDraftReports: '',
  launchDraftApply: '',
};

let pollTimer = null;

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

async function refreshDashboard(silent = false) {
  if (!silent) {
    state.dashLoading = true;
    render();
  }
  try {
    const args = {};
    if (state.dashWorkspace) args.workspaceRoot = state.dashWorkspace;
    if (state.dashSelectedRunId) args.runId = state.dashSelectedRunId;
    const res = await app.callServerTool({ name: 'formation_dashboard_get', arguments: args });
    const data = parseToolResult(res);
    if (data.ok === false) {
      if (!silent) setBanner('error', data.error?.message || '读取编队状态失败');
    } else {
      state.dashWorkspace = data.workspaceRoot || '';
      if (!state.dashWorkspaceInput || !silent) {
        state.dashWorkspaceInput = state.dashWorkspace;
      }
      state.dashRecentWorkspaces = Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : [];
      state.dashRecentRuns = Array.isArray(data.recentRuns) ? data.recentRuns : [];
      state.dashRun = data.run || null;
      state.dashSelectedRunId = data.run?.runId || '';
      state.dashLastUpdated = new Date().toLocaleTimeString();

      // Auto-prefill repair feedback from review.blocking_issues when REVIEW_BLOCKED
      if (state.dashRun?.stage === 'REVIEW_BLOCKED' && Array.isArray(state.dashRun.review?.blocking_issues)) {
        for (const issue of state.dashRun.review.blocking_issues) {
          const loc = String(issue.location || '');
          const matchedNode = (state.dashRun.nodes || []).find((n) => loc.startsWith(`${n.id}/`) || loc === n.id);
          if (matchedNode && !state.dashRepairFeedback[matchedNode.id]) {
            state.dashRepairChecked[matchedNode.id] = true;
            state.dashRepairFeedback[matchedNode.id] = `[${loc}] ${issue.issue || ''} -> ${issue.fix || ''}`.trim();
          }
        }
      }
    }
  } catch (e) {
    if (!silent) setBanner('error', `读取编队状态失败：${e.message}`);
  } finally {
    if (!silent) state.dashLoading = false;
    render();
  }
}

function syncPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (!state.dashAutoRefresh || state.activeTab !== 'dashboard') return;
  pollTimer = setInterval(() => {
    if (state.dashBusy || state.dashLoading) return;
    if (!state.dashWorkspace) return;
    refreshDashboard(true);
  }, 3500);
}

async function runIntervention(action) {
  const run = state.dashRun;
  if (!run || !state.dashWorkspace) return;
  state.dashBusy = true;
  state.banner = null;
  render();
  try {
    let toolName = '';
    let args = { workspaceRoot: state.dashWorkspace, runId: run.runId };
    let okMsg = '';

    if (action === 'run') {
      toolName = 'formation_run';
      okMsg = 'Stage 2 执行已完成。';
    } else if (action === 'cancel') {
      toolName = 'formation_cancel';
      okMsg = '已发送取消信号。';
    } else if (action === 'resume') {
      toolName = 'formation_resume';
      okMsg = '已断点续跑完成。';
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
      okMsg = `已完成局部修复重跑（仅重跑 ${repairTasks.map((t) => t.id).join(', ')}，未改动节点复用缓存）。`;
    } else if (action === 'review') {
      toolName = 'formation_review';
      args.reasoningEffort = state.dashReviewEffort || 'high';
      okMsg = '独立 Review 已完成。';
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
      okMsg = `已安全导出 ${mappings.length} 个产物到 _work/preview/${run.runId}/，可在本地渲染审图。`;
    } else if (action === 'close') {
      toolName = 'formation_close';
      args.reason = 'closed from Formation Console';
      okMsg = '编队已结束，工作区写锁已释放。';
    }

    const res = await app.callServerTool({ name: toolName, arguments: args });
    const data = parseToolResult(res);
    if (data.ok === false && data.verdict !== 'BLOCK') {
      setBanner('error', data.error?.message || `操作 ${toolName} 失败`);
    } else if (action === 'review' && data.verdict === 'BLOCK') {
      setBanner('info', `独立审查结论为 BLOCK（${(data.blocking_issues || []).length} 项阻断问题），可在下方填写意见并局部修复重跑。`);
    } else {
      setBanner('success', okMsg);
    }
    await refreshDashboard(true);
  } catch (e) {
    setBanner('error', `操作失败：${e.message}`);
  } finally {
    state.dashBusy = false;
    render();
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
      state.dashSelectedRunId = '';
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

async function draftNewPlan() {
  const ws = (state.dashWorkspaceInput || state.dashWorkspace || '').trim();
  if (!ws) {
    setBanner('error', '请先点击「选择文件夹」或输入一个工作区目录。');
    return;
  }
  if (!state.launchGoal.trim()) {
    setBanner('error', '请先输入任务需求描述。');
    return;
  }
  state.launchBusy = true;
  state.banner = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'formation_dashboard_draft_plan',
      arguments: {
        workspaceRoot: ws,
        goal: state.launchGoal.trim(),
        desiredOutputs: state.launchOutputs.trim(),
      },
    });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '生成计划草案失败');
    } else {
      state.dashWorkspace = data.workspaceRoot || ws;
      state.dashWorkspaceInput = state.dashWorkspace;
      state.launchDraft = data;
      state.launchDraftJson = JSON.stringify(data.plan, null, 2);
      state.launchDraftReports = (data.allowedReportOutputs || []).join(', ');
      state.launchDraftApply = (data.allowedApplyTargets || []).join(', ');
      setBanner('success', `已由 ${data.draftedBy} 生成计划草案（共 ${data.plan.tasks.length} 个节点）。请核对或微调后点击「确认并锁定计划」。`);
    }
  } catch (e) {
    setBanner('error', `生成计划草案失败：${e.message}`);
  } finally {
    state.launchBusy = false;
    render();
  }
}

async function lockDraftedPlan(autoRun = false) {
  const ws = (state.dashWorkspaceInput || state.dashWorkspace || '').trim();
  if (!ws) {
    setBanner('error', '请先选择工作区目录。');
    return;
  }
  let parsedPlan;
  try {
    parsedPlan = JSON.parse(state.launchDraftJson);
  } catch (e) {
    setBanner('error', `计划 JSON 格式有误：${e.message}`);
    return;
  }
  const splitPaths = (s) =>
    String(s || '')
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);

  state.launchBusy = true;
  state.banner = null;
  render();
  try {
    const lockRes = await app.callServerTool({
      name: 'formation_plan_lock',
      arguments: {
        workspaceRoot: ws,
        userGoal: state.launchGoal.trim(),
        plan: parsedPlan,
        allowedReportOutputs: splitPaths(state.launchDraftReports),
        allowedApplyTargets: splitPaths(state.launchDraftApply),
      },
    });
    const lockData = parseToolResult(lockRes);
    if (lockData.ok === false) {
      setBanner('error', lockData.error?.message || '锁定计划失败');
      return;
    }
    state.launchDraft = null;
    state.launchOpen = false;
    state.dashSelectedRunId = lockData.runId;
    if (autoRun) {
      setBanner('info', `计划已锁定（${lockData.runId}），正在启动 Stage 2 执行...`);
      await refreshDashboard(true);
      const runRes = await app.callServerTool({
        name: 'formation_run',
        arguments: { workspaceRoot: ws, runId: lockData.runId },
      });
      const runData = parseToolResult(runRes);
      if (runData.ok === false) {
        setBanner('error', runData.error?.message || 'Stage 2 执行未全部完成，请在看板查看节点详情');
      } else {
        setBanner('success', `Stage 2 执行已完成（${lockData.runId}），可直接点击「触发独立 Review」。`);
      }
    } else {
      setBanner('success', `计划已锁定（${lockData.runId}），点击「启动 Stage 2 执行」即可开始跑节点。`);
    }
    await refreshDashboard(false);
  } catch (e) {
    setBanner('error', `锁定/启动失败：${e.message}`);
  } finally {
    state.launchBusy = false;
    render();
  }
}

async function sendGoalToChat() {
  if (!state.hostCanMessage) return;
  if (!state.launchGoal.trim()) {
    setBanner('error', '请先输入任务需求描述。');
    return;
  }
  const ws = (state.dashWorkspaceInput || state.dashWorkspace || '').trim();
  const text = [
    '请按四阶段编队（formation-pipeline）帮我推进以下任务（先和我对齐方案，确认后再锁定计划）：',
    ws ? `工作区：${ws}` : '',
    `需求：\n${state.launchGoal.trim()}`,
    state.launchOutputs.trim() ? `期望产出：${state.launchOutputs.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  try {
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
    setBanner('success', '已发送给当前对话的主控模型规划，锁定后看板会自动同步进度。');
  } catch (e) {
    setBanner('error', `发送到对话失败：${e.message}`);
  }
}

async function openArtifactPreview(taskId, outputPath) {
  if (!state.dashRun || !state.dashWorkspace) return;
  try {
    const res = await app.callServerTool({
      name: 'formation_dashboard_artifact',
      arguments: {
        workspaceRoot: state.dashWorkspace,
        runId: state.dashRun.runId,
        taskId,
        outputPath,
      },
    });
    const data = parseToolResult(res);
    if (data.ok === false) {
      setBanner('error', data.error?.message || '读取产物预览失败');
      return;
    }
    state.dashArtifactPreview = data;
    render();
  } catch (e) {
    setBanner('error', `读取产物预览失败：${e.message}`);
  }
}

function stageStepIndex(stage) {
  if (stage === 'PLANNED') return 1;
  if (stage === 'RUNNING' || stage === 'FAILED' || stage === 'CANCELLED') return 2;
  if (stage === 'EXECUTED' || stage === 'REVIEW_BLOCKED') return 3;
  if (stage === 'REVIEW_PASSED' || stage === 'CLOSED') return 4;
  return 0;
}

function stageBadgeClass(stage) {
  if (stage === 'REVIEW_PASSED' || stage === 'CLOSED' || stage === 'completed') return 'badge-ok';
  if (stage === 'RUNNING' || stage === 'running' || stage === 'EXECUTED') return 'badge-info';
  if (stage === 'REVIEW_BLOCKED' || stage === 'FAILED' || stage === 'failed') return 'badge-danger';
  return 'badge-muted';
}

function renderDashboardHtml() {
  const run = state.dashRun;
  const wsOptions = state.dashRecentWorkspaces
    .map((p) => `<option value="${esc(p)}" ${p === state.dashWorkspace ? 'selected' : ''}>${esc(p)}</option>`)
    .join('');
  const runOptions = state.dashRecentRuns
    .map(
      (r) =>
        `<option value="${esc(r.runId)}" ${r.runId === state.dashSelectedRunId ? 'selected' : ''}>${esc(r.name)} (${esc(r.stage)}${r.active ? ' · 活跃' : ''})</option>`
    )
    .join('');

  const selectorCard = `
    <div class="card">
      <div class="grid-2">
        <label class="field">
          <span>当前工作区目录</span>
          <div class="inline-custom">
            <input id="dash-ws-input" type="text" value="${esc(state.dashWorkspaceInput)}" placeholder="点击「选择文件夹」或粘贴路径" />
            <button type="button" class="btn btn-sm" id="btn-dash-pick" ${state.dashBusy ? 'disabled' : ''}>📂 选择文件夹</button>
            <button type="button" class="btn btn-sm" id="btn-dash-load" ${state.dashLoading ? 'disabled' : ''}>加载</button>
          </div>
        </label>
        <label class="field">
          <span>快速切换工作区 / 运行记录</span>
          <div class="inline-custom">
            <select id="dash-ws-select" style="flex:1">
              <option value="">${wsOptions ? '选择最近工作区...' : '暂无已保存工作区（请点左侧选择文件夹）'}</option>
              ${wsOptions}
            </select>
            ${runOptions ? `<select id="dash-run-select" style="flex:1">${runOptions}</select>` : ''}
          </div>
        </label>
      </div>
    </div>
  `;

  const canStartNew = !run || !run.isActive || run.stage === 'CLOSED';
  const showLauncher = state.launchOpen || canStartNew;
  const draftPreviewHtml = state.launchDraft
    ? `
      <div class="repair-box" style="margin-top:10px">
        <div class="card-head" style="margin-bottom:6px">
          <strong>计划草案审核（由 ${esc(state.launchDraft.draftedBy)} 生成 · 共 ${(state.launchDraft.plan?.tasks || []).length} 个节点）</strong>
          <button type="button" class="btn btn-sm" id="btn-draft-clear">丢弃草案</button>
        </div>
        <div class="role-cards" style="margin-bottom:8px">
          ${(state.launchDraft.plan?.tasks || [])
            .map(
              (t) => `
                <div class="role-card" style="padding:8px">
                  <div class="head-left">
                    <strong>${esc(t.id)}</strong>
                    <code class="tag">${esc(t.role)}</code>
                    <span class="subtitle" style="margin:0">输出：${esc((t.outputs || []).map((o) => o.path).join(', '))}</span>
                  </div>
                  <div class="role-duty" style="margin:4px 0 0">${esc(t.instruction)}</div>
                </div>
              `
            )
            .join('')}
        </div>
        <div class="grid-2" style="margin-bottom:8px">
          <label class="field">
            <span>允许报告输出白名单（逗号分隔，可选）</span>
            <input id="draft-reports-input" type="text" value="${esc(state.launchDraftReports)}" placeholder="例如 reports/final.md" />
          </label>
          <label class="field">
            <span>允许代码落盘白名单（逗号分隔，可选）</span>
            <input id="draft-apply-input" type="text" value="${esc(state.launchDraftApply)}" placeholder="例如 src/main.py" />
          </label>
        </div>
        <details style="margin-bottom:8px">
          <summary style="cursor:pointer;font-size:12px;color:var(--color-text-secondary,#57606a)">编辑原始计划 JSON（可选）</summary>
          <textarea id="draft-json-input" rows="8" style="width:100%;margin-top:6px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px">${esc(state.launchDraftJson)}</textarea>
        </details>
        <div class="actions">
          <button type="button" class="btn btn-sm" id="btn-lock-only" ${state.launchBusy ? 'disabled' : ''}>🔒 仅锁定计划 (Stage 1B)</button>
          <button type="button" class="btn btn-sm btn-primary" id="btn-lock-and-run" ${state.launchBusy ? 'disabled' : ''}>🚀 确认锁定并启动 Stage 2</button>
        </div>
      </div>
    `
    : '';

  const launcherCard = `
    <div class="card">
      <div class="card-head" style="margin-bottom:${showLauncher ? '8px' : '0'}">
        <div class="head-left">
          <strong>＋ 直接在此发起编队任务</strong>
          <span class="badge badge-info">无需单独开对话</span>
        </div>
        ${!canStartNew ? `<span class="badge badge-warn">当前有活跃编队，需先结束并解锁才能发起新任务</span>` : ''}
      </div>
      ${
        showLauncher
          ? `
        <label class="field">
          <span>任务需求描述</span>
          <textarea id="launch-goal-input" rows="3" style="width:100%;padding:6px 8px;border-radius:6px;border:1px solid var(--color-border-primary,#d0d7de);background:var(--color-background-primary,#fff);color:var(--color-text-primary,#1f2328);font-family:inherit;font-size:12px" placeholder="直接写要做什么，例如：读取 data.csv 做统计分析并生成绘图脚本和实验报告初稿...">${esc(state.launchGoal)}</textarea>
        </label>
        <label class="field" style="margin-top:8px">
          <span>期望产出路径（可选）</span>
          <input id="launch-outputs-input" type="text" value="${esc(state.launchOutputs)}" placeholder="例如 src/analyze.py, reports/summary.md" />
        </label>
        <div class="actions" style="margin-top:10px">
          ${state.hostCanMessage ? `<button type="button" class="btn btn-sm btn-primary" id="btn-send-chat" ${state.launchBusy ? 'disabled' : ''}>💬 发给 Opus 主控对话规划（推荐）</button>` : ''}
          <button type="button" class="btn btn-sm ${state.hostCanMessage ? '' : 'btn-primary'}" id="btn-draft-plan" ${state.launchBusy || !canStartNew ? 'disabled' : ''}>${state.launchBusy ? '起草中...' : '✨ 面板独立起草计划（优先 gpt-6.2-sol）'}</button>
        </div>
        ${draftPreviewHtml}
      `
          : ''
      }
    </div>
  `;

  if (!run) {
    return `
      ${selectorCard}
      ${launcherCard}
    `;
  }

  const stepIdx = stageStepIndex(run.stage);
  const steps = [
    { idx: 1, title: 'Stage 1 规划锁定' },
    { idx: 2, title: 'Stage 2 隔离执行' },
    { idx: 3, title: 'Stage 3 独立审查' },
    { idx: 4, title: 'Stage 4 报告与落盘' },
  ];
  const stepperHtml = steps
    .map((s) => {
      let cls = 'step-item';
      if (stepIdx > s.idx || (run.stage === 'CLOSED' && s.idx === 4)) cls += ' step-done';
      else if (stepIdx === s.idx) {
        cls += run.stage === 'REVIEW_BLOCKED' || run.stage === 'FAILED' ? ' step-err' : ' step-active';
      }
      return `<div class="${cls}"><span class="step-num">${s.idx}</span><span>${esc(s.title)}</span></div>`;
    })
    .join('');

  const b = run.budget || {};
  const lim = run.limits || {};
  const kbUsed = ((b.inputBytes || 0) / 1024).toFixed(1);
  const kbMax = ((lim.maxTotalInputBytes || 196608) / 1024).toFixed(0);

  // Intervention controls based on stage
  const ctrlButtons = [];
  if (run.stage === 'PLANNED') {
    ctrlButtons.push(`<button class="btn btn-sm btn-primary" data-dash-act="run" ${state.dashBusy ? 'disabled' : ''}>▶ 启动 Stage 2 执行</button>`);
  }
  if (run.stage === 'RUNNING' || run.isInflight) {
    ctrlButtons.push(`<button class="btn btn-sm btn-danger" data-dash-act="cancel" ${state.dashBusy ? 'disabled' : ''}>■ 紧急取消运行</button>`);
  }
  if (run.stage === 'FAILED' || run.stage === 'CANCELLED') {
    ctrlButtons.push(`<button class="btn btn-sm btn-primary" data-dash-act="resume" ${state.dashBusy ? 'disabled' : ''}>↻ 断点续跑</button>`);
  }
  if (run.stage === 'EXECUTED' || run.stage === 'REVIEW_BLOCKED') {
    ctrlButtons.push(`<button class="btn btn-sm" data-dash-act="preview" ${state.dashBusy ? 'disabled' : ''}>📤 导出到 _work/preview</button>`);
    ctrlButtons.push(`
      <select id="dash-effort-select" class="btn btn-sm" style="padding:3px 6px">
        ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${state.dashReviewEffort === e ? 'selected' : ''}>审查深度: ${e}</option>`).join('')}
      </select>
    `);
    ctrlButtons.push(`<button class="btn btn-sm btn-primary" data-dash-act="review" ${state.dashBusy ? 'disabled' : ''}>🔍 触发独立 Review</button>`);
  }
  if (run.stage === 'REVIEW_PASSED') {
    ctrlButtons.push(`<button class="btn btn-sm" data-dash-act="preview" ${state.dashBusy ? 'disabled' : ''}>📤 导出到 _work/preview</button>`);
  }
  if (run.isActive && run.stage !== 'CLOSED') {
    ctrlButtons.push(`<button class="btn btn-sm btn-danger" data-dash-act="close" ${state.dashBusy ? 'disabled' : ''}>🔓 结束并解锁</button>`);
  }

  const canRepair = run.stage === 'REVIEW_BLOCKED' && (run.reviewRepairs || 0) < 1;

  const nodesHtml = (run.nodes || [])
    .map((n) => {
      const routeStr = n.route ? `${n.route.provider} / ${n.route.model}` : '未配置';
      const depStr = (n.dependsOn || []).length ? `依赖: ${n.dependsOn.join(', ')}` : '无前置依赖';
      const filesHtml = (n.outputs || []).length
        ? n.outputs
            .map(
              (o) =>
                `<button type="button" class="btn btn-sm" data-preview-task="${esc(n.id)}" data-preview-path="${esc(o.path)}">📄 ${esc(o.path)} (${(o.bytes / 1024).toFixed(1)} KB)</button>`
            )
            .join(' ')
        : `<span class="tag">声明输出: ${(n.declaredOutputs || []).join(', ')}</span>`;

      const errHtml = n.error ? `<div class="test-msg err">[${esc(n.error.code)}] ${esc(n.error.message)}</div>` : '';
      const sumHtml = n.summary ? `<div class="role-duty" style="margin:6px 0 4px">${esc(n.summary)}</div>` : '';
      const repairBox = canRepair
        ? `
          <div class="repair-box">
            <label class="check-row" style="margin-top:0">
              <input type="checkbox" data-repair-check="${esc(n.id)}" ${state.dashRepairChecked[n.id] ? 'checked' : ''} />
              <span>勾选以局部重跑节点 <code>${esc(n.id)}</code>（未勾选节点直接复用缓存不扣费）</span>
            </label>
            <textarea rows="2" data-repair-text="${esc(n.id)}" placeholder="填写针对该节点的修改意见（已自动从 Review 阻断项预填）">${esc(state.dashRepairFeedback[n.id] || '')}</textarea>
          </div>
        `
        : '';

      return `
        <div class="role-card">
          <div class="role-card-head">
            <div class="head-left">
              <strong class="role-name">${esc(n.id)}</strong>
              <code class="tag">${esc(n.role)}</code>
              <span class="badge ${stageBadgeClass(n.status)}">${esc(n.status)}</span>
              <span class="tag">${esc(routeStr)}</span>
            </div>
            <span class="subtitle" style="margin:0">${esc(depStr)} · 尝试 ${n.attempts} 次</span>
          </div>
          ${sumHtml}
          <div class="actions" style="margin-top:6px">${filesHtml}</div>
          ${errHtml}
          ${repairBox}
        </div>
      `;
    })
    .join('');

  let reviewHtml = '';
  if (run.review) {
    const rev = run.review;
    const blockingHtml = (rev.blocking_issues || []).length
      ? rev.blocking_issues
          .map(
            (x) =>
              `<div class="test-msg err"><strong>${esc(x.location)}</strong>：${esc(x.issue)}<br/>影响：${esc(x.impact)} · 建议：${esc(x.fix)}</div>`
          )
          .join('')
      : '<div class="test-msg ok">无阻断问题。</div>';
    const truncHtml = (rev.truncated || []).length
      ? `<div class="test-msg err">⚠️ 审查截断告警：${esc(rev.truncated.join('；'))}</div>`
      : '';
    reviewHtml = `
      <section class="sec">
        <h2>独立审查结果 (Stage 3)</h2>
        <div class="card">
          <div class="card-head">
            <div class="head-left">
              <span class="badge ${rev.verdict === 'PASS' ? 'badge-ok' : 'badge-danger'}">${esc(rev.verdict)}</span>
              <code class="tag">${esc(rev.reviewer || '')}</code>
            </div>
            <span class="subtitle" style="margin:0">${esc(rev.reviewedAt || '')}</span>
          </div>
          <div style="margin-bottom:6px">${esc(rev.summary || '')}</div>
          ${truncHtml}
          ${blockingHtml}
        </div>
      </section>
    `;
  }

  let previewHtml = '';
  if (state.dashArtifactPreview) {
    const p = state.dashArtifactPreview;
    previewHtml = `
      <section class="sec">
        <div class="card">
          <div class="card-head">
            <div class="head-left">
              <strong>产物预览：${esc(p.taskId)}/${esc(p.outputPath)}</strong>
              <span class="tag">${(p.bytes / 1024).toFixed(1)} KB${p.truncated ? '（已截断前 24 KB）' : ''}</span>
            </div>
            <button type="button" class="btn btn-sm" id="btn-close-preview">关闭预览</button>
          </div>
          <pre class="code-preview">${esc(p.content)}</pre>
        </div>
      </section>
    `;
  }

  const stage4Hint =
    run.stage === 'REVIEW_PASSED'
      ? `<div class="banner banner-success">✅ 独立审查已通过，写报告与代码落盘闸门已解锁。请回到对话让 Stage 4 撰写正式报告（如需由 Gemini 撰稿请切换主会话模型），或调用 formation_apply 落盘后解锁。</div>`
      : '';

  return `
    ${selectorCard}
    ${canStartNew ? launcherCard : ''}
    <div class="card">
      <div class="card-head">
        <div class="head-left">
          <strong>${esc(run.name)}</strong>
          <code class="tag">${esc(run.runId)}</code>
          <span class="badge ${stageBadgeClass(run.stage)}">${esc(run.stage)}</span>
        </div>
        <span class="subtitle" style="margin:0">${state.dashLastUpdated ? `更新于 ${esc(state.dashLastUpdated)}` : ''}</span>
      </div>
      <div class="stepper">${stepperHtml}</div>
      <div class="budget-row">
        <span>调用：<strong>${b.calls || 0} / ${lim.maxCalls || 12}</strong></span>
        <span>输入：<strong>${kbUsed} / ${kbMax} KB</strong></span>
        <span>输出预留：<strong>${b.outputTokensReserved || 0} / ${lim.maxTotalReservedOutputTokens || 98304}</strong></span>
        <span>Review 修复次数：<strong>${run.reviewRepairs || 0} / 1</strong></span>
      </div>
      <div class="actions" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--color-border-primary,#d0d7de)">
        ${ctrlButtons.join('')}
        ${canRepair ? `<button class="btn btn-sm btn-primary" data-dash-act="repair" ${state.dashBusy ? 'disabled' : ''}>🛠 提交局部修复重跑</button>` : ''}
      </div>
    </div>
    ${stage4Hint}
    <section class="sec">
      <h2>DAG 节点与产物</h2>
      <div class="role-cards">${nodesHtml}</div>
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
                <span>Base URL</span>
                <input type="text" data-bind="ch-url" data-ch="${esc(id)}" value="${esc(ch.baseUrl || '')}" placeholder="https://llmapi.paratera.com/v1" />
              </label>
              <label class="field">
                <span>API Key</span>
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
            <div class="card-head" style="margin-bottom:0">
              <div class="head-left">
                <strong>${esc(ch.label || id)}</strong>
                <code class="tag">${esc(id)}</code>
                ${modelsBadge}
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>刷新模型</button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>检测状态</button>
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
              <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>刷新模型</button>
              <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>检测登录</button>
            </div>
          </div>
          <div class="grid-2">
            <label class="field">
              <span>推理强度 (reasoningEffort)</span>
              <select data-bind="ch-effort" data-ch="${esc(id)}">
                ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${ch.reasoningEffort === e ? 'selected' : ''}>${e}</option>`).join('')}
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
        const isHost = stage.kind === 'host';
        const store = isHost ? state.hostRoles : state.roles;
        const cur = store[r.key] || { channel: r.defaultChannel, model: r.defaultModel };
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
               <input type="text" data-bind="role-model-input" data-scope="${isHost ? 'host' : 'mcp'}" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="输入任意模型 ID" />
               <button type="button" class="btn btn-sm" data-action="back-to-select" data-role="${esc(r.key)}">列表</button>
             </div>`
          : `<select data-bind="role-model-select" data-scope="${isHost ? 'host' : 'mcp'}" data-role="${esc(r.key)}">${buildModelOptionsHtml(cur.channel, cur.model)}</select>`;

        return `
          <div class="role-card ${isHost ? 'role-card-host' : ''}">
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
                <span>渠道</span>
                <select data-bind="role-ch" data-scope="${isHost ? 'host' : 'mcp'}" data-role="${esc(r.key)}">${chOptions}</select>
              </label>
              <label class="field">
                <span>模型</span>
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
        </div>
        <div class="role-cards">${cardsHtml}</div>
      </div>
    `;
  }).join('');

  const headerActionsHtml =
    state.activeTab === 'dashboard'
      ? `
        <label class="check-row" style="margin:0">
          <input type="checkbox" id="chk-auto-refresh" ${state.dashAutoRefresh ? 'checked' : ''} />
          <span>自动刷新</span>
        </label>
        <button class="btn" id="btn-dash-refresh" ${state.dashLoading ? 'disabled' : ''}>${state.dashLoading ? '刷新中...' : '立即刷新'}</button>
      `
      : `
        <button class="btn" id="btn-reset" ${state.busy ? 'disabled' : ''}>恢复默认</button>
        <button class="btn btn-primary" id="btn-save" ${state.busy ? 'disabled' : ''}>${state.busy ? '保存中...' : '保存配置'}</button>
      `;

  const bodyHtml =
    state.activeTab === 'dashboard'
      ? renderDashboardHtml()
      : `
        <details class="card help-box">
          <summary>怎么用</summary>
          <ol class="help-list">
            <li>在下方填入 API Key（默认 Paratera），点击“保存配置”并测试连通。</li>
            <li>回到对话直接提需求即可；复杂任务会先和你对齐方案，锁定后可在“运行看板”实时查看四阶段进度并随时人工介入。</li>
          </ol>
        </details>
        <section class="sec">
          <h2>1. 渠道与 API Key</h2>
          ${channelsHtml}
          <details class="card add-box">
            <summary>+ 添加自定义渠道</summary>
            <div class="preset-row">
              <span class="preset-label">预设：</span>
              ${presetsHtml}
            </div>
            <div class="grid-2" style="margin-top:10px">
              <label class="field"><span>渠道 ID</span><input id="new-ch-id" placeholder="例如 openrouter" /></label>
              <label class="field"><span>显示名称</span><input id="new-ch-label" placeholder="例如 OpenRouter" /></label>
              <label class="field"><span>Base URL</span><input id="new-ch-url" placeholder="https://openrouter.ai/api/v1" /></label>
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

  root.innerHTML = `
    <header class="topbar">
      <div class="head-left">
        <h1>Formation Console</h1>
        <div class="tab-bar">
          <button type="button" class="tab-btn ${state.activeTab === 'dashboard' ? 'tab-active' : ''}" data-tab="dashboard">运行看板</button>
          <button type="button" class="tab-btn ${state.activeTab === 'settings' ? 'tab-active' : ''}" data-tab="settings">渠道与模型设置</button>
        </div>
      </div>
      <div class="actions">${headerActionsHtml}</div>
    </header>
    ${bannerHtml}
    ${bodyHtml}
  `;

  root.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      syncPolling();
      render();
      if (state.activeTab === 'dashboard') refreshDashboard(false);
    });
  });

  document.getElementById('chk-auto-refresh')?.addEventListener('change', (e) => {
    state.dashAutoRefresh = e.target.checked;
    syncPolling();
  });
  document.getElementById('btn-dash-refresh')?.addEventListener('click', () => refreshDashboard(false));
  document.getElementById('btn-dash-pick')?.addEventListener('click', pickFolder);
  document.getElementById('btn-draft-plan')?.addEventListener('click', draftNewPlan);
  document.getElementById('btn-send-chat')?.addEventListener('click', sendGoalToChat);
  document.getElementById('btn-draft-clear')?.addEventListener('click', () => {
    state.launchDraft = null;
    render();
  });
  document.getElementById('btn-lock-only')?.addEventListener('click', () => lockDraftedPlan(false));
  document.getElementById('btn-lock-and-run')?.addEventListener('click', () => lockDraftedPlan(true));
  document.getElementById('launch-goal-input')?.addEventListener('input', (e) => {
    state.launchGoal = e.target.value;
  });
  document.getElementById('launch-outputs-input')?.addEventListener('input', (e) => {
    state.launchOutputs = e.target.value;
  });
  document.getElementById('draft-reports-input')?.addEventListener('input', (e) => {
    state.launchDraftReports = e.target.value;
  });
  document.getElementById('draft-apply-input')?.addEventListener('input', (e) => {
    state.launchDraftApply = e.target.value;
  });
  document.getElementById('draft-json-input')?.addEventListener('input', (e) => {
    state.launchDraftJson = e.target.value;
  });
  document.getElementById('btn-dash-load')?.addEventListener('click', () => {
    const val = document.getElementById('dash-ws-input')?.value?.trim() || '';
    state.dashWorkspace = val;
    state.dashWorkspaceInput = val;
    state.dashSelectedRunId = '';
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  });
  document.getElementById('dash-ws-input')?.addEventListener('input', (e) => {
    state.dashWorkspaceInput = e.target.value;
  });
  document.getElementById('dash-ws-select')?.addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.dashWorkspace = e.target.value;
    state.dashWorkspaceInput = e.target.value;
    state.dashSelectedRunId = '';
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  });
  document.getElementById('dash-run-select')?.addEventListener('change', (e) => {
    state.dashSelectedRunId = e.target.value;
    state.dashArtifactPreview = null;
    refreshDashboard(false);
  });
  document.getElementById('dash-effort-select')?.addEventListener('change', (e) => {
    state.dashReviewEffort = e.target.value;
  });
  document.getElementById('btn-close-preview')?.addEventListener('click', () => {
    state.dashArtifactPreview = null;
    render();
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
    });
  });
  root.querySelectorAll('[data-repair-text]').forEach((el) => {
    el.addEventListener('input', () => {
      state.dashRepairFeedback[el.dataset.repairText] = el.value;
    });
  });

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
      render();
      if (!state.channelModels[nextCh] && (state.channels[nextCh]?.hasApiKey || state.channels[nextCh]?.type === 'openai-codex-cli' || state.channels[nextCh]?.type === 'antigravity-native')) {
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
      render();
    });
  });
  root.querySelectorAll('[data-bind="role-model-input"]').forEach((el) => {
    el.addEventListener('input', () => {
      const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
      if (!store[el.dataset.role]) store[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
      else store[el.dataset.role].model = el.value;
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
  const caps = typeof app.getHostCapabilities === 'function' ? app.getHostCapabilities() : null;
  state.hostCanMessage = Boolean(caps?.message);
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await Promise.all([refreshDashboard(false), refreshFromServer()]);
  syncPolling();
}

boot().catch((e) => setBanner('error', `初始化失败：${e.message}`));
