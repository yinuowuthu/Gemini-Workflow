#!/usr/bin/env node
// Hard-permission multi-model formation MCP server (Node 24 stdlib only, zero dependencies).
//
// Enforces the 4-stage pipeline in code (not prompt self-restraint):
//   Stage 1 (Antigravity Opus Lead) -> formation_plan_lock (locks plan + path whitelists + SHA256)
//   Stage 2 (Paratera DeepSeek)     -> formation_run / formation_resume (zero-tool isolated DAG execution)
//   Stage 3 (Official Codex GPT Sol)-> formation_review (OS read-only sandbox, writes signed review_gate.json)
//   Stage 4 (Antigravity Gemini)    -> PreToolUse hook checks review_gate.json; formation_apply merges approved outputs

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildRoleRoutes,
  createDefaultSettings,
  loadSettings,
  resolveChannelApiKey,
  sanitizeSettingsForUi,
  saveSettings,
} from './config.mjs';
import { runPlan, validatePlan } from './core.mjs';
import {
  REVIEW_OUTPUT_SCHEMA,
  WORKER_SYSTEM,
  callCodexCli,
  callOpenAICompatible,
  createGenerate,
  listAntigravityNativeModels,
  listCodexLocalModels,
  listOpenAICompatibleModels,
  probeCodexCli,
} from './providers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_APP_URI = 'ui://gemini-workflow/settings.html';
const SETTINGS_HTML_PATH = path.join(__dirname, 'ui', 'settings.html');

export const DEFAULT_LIMITS = Object.freeze({
  maxNodes: 8,
  concurrency: 2,
  maxCalls: 12,
  maxInputBytesPerCall: 32768,
  maxTotalInputBytes: 131072,
  maxOutputTokensPerCall: 8192,
  maxTotalReservedOutputTokens: 65536,
  maxArtifactBytes: 65536,
  maxTaskArtifactBytes: 131072,
  callTimeoutMs: 120000,
  runTimeoutMs: 600000,
  maxRepairs: 1,
  maxSummaryChars: 2000,
});

const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED_WIN_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i;
const MAX_REVIEW_BYTES = 48000;

function sha256(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function normalizeRelPath(p, label) {
  if (typeof p !== 'string' || !p.trim()) throw fail('EINVALIDPATH', `${label} must be a non-empty string`);
  const clean = p.replace(/\\/g, '/');
  if (clean.length > 400) throw fail('EINVALIDPATH', `${label} is too long`);
  if (/[\u0000-\u001f]/.test(clean)) throw fail('EINVALIDPATH', `${label} contains control characters`);
  if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean) || clean.includes(':')) {
    throw fail('EINVALIDPATH', `${label} must be a relative path without drive letter or ADS: "${p}"`);
  }
  const segs = clean.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..') throw fail('EINVALIDPATH', `${label} contains forbidden segment "${s}"`);
    if (s !== s.trim() || s.endsWith('.')) throw fail('EINVALIDPATH', `${label} has invalid whitespace/dot`);
    if (RESERVED_WIN_RE.test(s.split('.')[0])) throw fail('EINVALIDPATH', `${label} uses reserved Windows name`);
  }
  if (segs[0].toLowerCase() === '.formation') {
    throw fail('EINVALIDPATH', `${label} cannot target internal .formation directory`);
  }
  return segs.join('/');
}

async function resolveWorkspaceRoot(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw fail('EWORKSPACE', 'workspaceRoot is required');
  }
  const real = await fs.realpath(workspaceRoot);
  const st = await fs.stat(real);
  if (!st.isDirectory()) throw fail('EWORKSPACE', `workspaceRoot is not a directory: ${workspaceRoot}`);
  return real;
}

async function ensureSafeDir(abs, rootReal) {
  if (!inside(rootReal, abs)) throw fail('EESCAPE', `path escapes workspace: ${abs}`);
  const rel = path.relative(rootReal, abs);
  if (!rel) return rootReal;
  let cur = rootReal;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      if (e.code === 'ENOENT') {
        await fs.mkdir(cur);
        continue;
      }
      throw e;
    }
    if (st.isSymbolicLink()) throw fail('EESCAPE', `symlink component rejected: ${cur}`);
    if (!st.isDirectory()) throw fail('EPATH', `expected directory, got file: ${cur}`);
  }
  return cur;
}

async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.tmp-${randomUUID()}.json`);
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, filePath);
}

async function readJsonSafe(filePath, missingCode = 'ENOTFOUND') {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return { raw, data: JSON.parse(raw) };
  } catch (e) {
    if (e.code === 'ENOENT') throw fail(missingCode, `missing file: ${filePath}`);
    throw fail('ECORRUPT', `failed to read JSON ${filePath}: ${e.message}`);
  }
}

function getRunPaths(rootReal, runId) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw fail('EINVALIDRUN', `invalid runId: "${runId}"`);
  }
  const formationDir = path.join(rootReal, '.formation');
  const runsDir = path.join(formationDir, 'runs');
  const runDir = path.join(runsDir, runId);
  return {
    formationDir,
    runsDir,
    runDir,
    activeFile: path.join(formationDir, 'active_run.json'),
    planFile: path.join(runDir, 'plan.json'),
    manifestFile: path.join(runDir, 'manifest.json'),
    stateFile: path.join(runDir, 'state.json'),
    reviewGateFile: path.join(runDir, 'review_gate.json'),
  };
}

async function computeArtifactsDigest(runDir, state) {
  const entries = [];
  const tasks = Object.entries(state.nodes || {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [taskId, node] of tasks) {
    if (node.status !== 'completed') {
      throw fail('EUNFINISHED', `task "${taskId}" is not completed (status=${node.status})`);
    }
    const outputs = [...(node.outputs || [])].sort((a, b) => a.path.localeCompare(b.path));
    for (const out of outputs) {
      const abs = path.join(runDir, 'tasks', taskId, ...out.path.split('/'));
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw fail('ETAMPER', `artifact is not a regular file: ${taskId}/${out.path}`);
      }
      const buf = await fs.readFile(abs);
      const actualHash = sha256(buf);
      if (actualHash !== out.sha256) {
        throw fail(
          'ETAMPER',
          `artifact hash mismatch for ${taskId}/${out.path}: expected ${out.sha256}, got ${actualHash}`
        );
      }
      entries.push({ taskId, path: out.path, sha256: actualHash, bytes: buf.length });
    }
  }
  return {
    entries,
    artifactsHash: sha256(JSON.stringify(entries)),
  };
}

function parseJsonObjectLoose(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* try fenced block */
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      /* continue */
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }
  throw fail('EINVALIDREVIEW', 'reviewer did not return valid JSON');
}

function validateReviewResult(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw fail('EINVALIDREVIEW', 'review output must be a JSON object');
  }
  if (obj.verdict !== 'PASS' && obj.verdict !== 'BLOCK') {
    throw fail('EINVALIDREVIEW', `review verdict must be PASS or BLOCK, got "${obj.verdict}"`);
  }
  if (typeof obj.summary !== 'string' || !obj.summary.trim()) {
    throw fail('EINVALIDREVIEW', 'review summary must be a non-empty string');
  }
  if (!Array.isArray(obj.blocking_issues)) {
    throw fail('EINVALIDREVIEW', 'review blocking_issues must be an array');
  }
  if (obj.verdict === 'PASS' && obj.blocking_issues.length > 0) {
    throw fail('EINVALIDREVIEW', 'PASS verdict cannot contain blocking_issues');
  }
  if (obj.verdict === 'BLOCK' && obj.blocking_issues.length === 0) {
    throw fail('EINVALIDREVIEW', 'BLOCK verdict must list at least one blocking_issue');
  }
  if (!Array.isArray(obj.non_blocking) || !Array.isArray(obj.evidence)) {
    throw fail('EINVALIDREVIEW', 'review non_blocking and evidence must be arrays');
  }
  return {
    verdict: obj.verdict,
    summary: obj.summary.trim().slice(0, 800),
    blocking_issues: obj.blocking_issues.slice(0, 20),
    non_blocking: obj.non_blocking.slice(0, 20),
    evidence: obj.evidence.slice(0, 30),
  };
}

// ---------------------------------------------------------------- core operations (testable without stdio)

export function createFormationService({
  env = process.env,
  fetchImpl = globalThis.fetch,
  codexImpl = callCodexCli,
} = {}) {
  const inflight = new Map();

  async function planLock({
    workspaceRoot,
    plan,
    allowedReportOutputs = [],
    allowedApplyTargets = [],
    specPath = null,
    runId: requestedRunId = null,
  }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const activeSettings = await loadSettings(env);
    const activeRoles = buildRoleRoutes(activeSettings);
    const validatedPlan = validatePlan(plan, DEFAULT_LIMITS, activeRoles);

    if (!Array.isArray(allowedReportOutputs) || !Array.isArray(allowedApplyTargets)) {
      throw fail('EINVALIDPLAN', 'allowedReportOutputs and allowedApplyTargets must be string arrays');
    }
    const reportWhitelist = [...new Set(allowedReportOutputs.map((p, i) => normalizeRelPath(p, `allowedReportOutputs[${i}]`)))];
    const applyWhitelist = [...new Set(allowedApplyTargets.map((p, i) => normalizeRelPath(p, `allowedApplyTargets[${i}]`)))];
    const cleanSpec = specPath ? normalizeRelPath(specPath, 'specPath') : null;

    const runId = requestedRunId || `run-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const paths = getRunPaths(rootReal, runId);

    // Refuse starting a new active run while another is still locked
    try {
      const { data: existing } = await readJsonSafe(paths.activeFile);
      if (existing && existing.stage && existing.stage !== 'CLOSED') {
        throw fail(
          'EACTIVERUN',
          `workspace already has an active formation run "${existing.runId}" (stage=${existing.stage}). Close it with formation_close before locking a new plan.`
        );
      }
    } catch (e) {
      if (e.code !== 'ENOTFOUND') throw e;
    }

    await ensureSafeDir(paths.formationDir, rootReal);
    await ensureSafeDir(paths.runsDir, rootReal);
    await ensureSafeDir(paths.runDir, rootReal);

    const planSerialized = JSON.stringify(validatedPlan, null, 2) + '\n';
    const planHash = sha256(planSerialized);
    await fs.writeFile(paths.planFile, planSerialized, 'utf8');

    const manifest = {
      version: 1,
      runId,
      name: validatedPlan.name,
      stage: 'PLANNED',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      planHash,
      specPath: cleanSpec,
      allowedReportOutputs: reportWhitelist,
      allowedApplyTargets: applyWhitelist,
      roles: activeRoles,
      limits: DEFAULT_LIMITS,
      artifactsHash: null,
      reviewGateHash: null,
    };
    await atomicWriteJson(paths.manifestFile, manifest);
    await atomicWriteJson(paths.activeFile, {
      version: 1,
      runId,
      stage: manifest.stage,
      planHash,
      reviewGateHash: null,
      updatedAt: manifest.updatedAt,
    });

    return {
      ok: true,
      runId,
      stage: manifest.stage,
      planHash,
      runDir: paths.runDir,
      tasks: validatedPlan.tasks.map((t) => ({ id: t.id, role: t.role, route: activeRoles[t.role] })),
      allowedReportOutputs: reportWhitelist,
      allowedApplyTargets: applyWhitelist,
    };
  }

  async function executeRun({ workspaceRoot, runId, isResume = false }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const paths = getRunPaths(rootReal, runId);
    const lockKey = `${rootReal}::${runId}`;
    if (inflight.has(lockKey)) {
      throw fail('ECONCURRENT', `run "${runId}" is already executing`);
    }

    const { raw: planRaw, data: plan } = await readJsonSafe(paths.planFile, 'ERUNNOTFOUND');
    const { data: manifest } = await readJsonSafe(paths.manifestFile, 'ERUNNOTFOUND');
    if (sha256(planRaw) !== manifest.planHash) {
      throw fail('ETAMPER', 'plan.json hash does not match locked manifest.planHash');
    }
    if (manifest.stage === 'CLOSED') {
      throw fail('ECLOSED', `run "${runId}" is already closed`);
    }

    const controller = new AbortController();
    inflight.set(lockKey, controller);
    try {
      manifest.stage = 'RUNNING';
      manifest.updatedAt = nowIso();
      await atomicWriteJson(paths.manifestFile, manifest);
      await atomicWriteJson(paths.activeFile, {
        version: 1,
        runId,
        stage: manifest.stage,
        planHash: manifest.planHash,
        reviewGateHash: null,
        updatedAt: manifest.updatedAt,
      });

      const activeSettings = await loadSettings(env);
      const activeRoles = buildRoleRoutes(activeSettings);
      const generate = createGenerate({ cwd: paths.runDir, env, settings: activeSettings, fetchImpl, codexImpl });
      const result = await runPlan(plan, {
        root: rootReal,
        runDir: paths.runDir,
        roles: activeRoles,
        limits: DEFAULT_LIMITS,
        systemPrompts: WORKER_SYSTEM,
        generate,
        signal: controller.signal,
      });

      if (result.ok) {
        const { data: state } = await readJsonSafe(paths.stateFile);
        const { artifactsHash } = await computeArtifactsDigest(paths.runDir, state);
        manifest.stage = 'EXECUTED';
        manifest.artifactsHash = artifactsHash;
        manifest.reviewGateHash = null; // Must pass fresh review after any new execution
      } else {
        manifest.stage = result.status === 'cancelled' ? 'CANCELLED' : 'FAILED';
        manifest.artifactsHash = null;
        manifest.reviewGateHash = null;
      }
      manifest.updatedAt = nowIso();
      await atomicWriteJson(paths.manifestFile, manifest);
      await atomicWriteJson(paths.activeFile, {
        version: 1,
        runId,
        stage: manifest.stage,
        planHash: manifest.planHash,
        reviewGateHash: manifest.reviewGateHash,
        updatedAt: manifest.updatedAt,
      });

      return { ...result, stage: manifest.stage, resumed: isResume || result.resumed };
    } finally {
      inflight.delete(lockKey);
    }
  }

  async function reviewRun({ workspaceRoot, runId, focus = '', images = [], reasoningEffort = 'medium' }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const paths = getRunPaths(rootReal, runId);
    const { raw: planRaw, data: plan } = await readJsonSafe(paths.planFile, 'ERUNNOTFOUND');
    const { data: manifest } = await readJsonSafe(paths.manifestFile, 'ERUNNOTFOUND');
    if (sha256(planRaw) !== manifest.planHash) {
      throw fail('ETAMPER', 'plan.json hash mismatch');
    }
    if (manifest.stage !== 'EXECUTED' && manifest.stage !== 'REVIEW_BLOCKED') {
      throw fail(
        'ESTAGE',
        `formation_review requires stage EXECUTED or REVIEW_BLOCKED, got "${manifest.stage}"`
      );
    }

    const { data: state } = await readJsonSafe(paths.stateFile);
    const { entries, artifactsHash } = await computeArtifactsDigest(paths.runDir, state);
    if (manifest.artifactsHash && manifest.artifactsHash !== artifactsHash) {
      throw fail('ETAMPER', 'artifacts hash changed after execution');
    }

    // Validate optional review images are regular files inside workspaceRoot
    const validatedImages = [];
    for (const img of images || []) {
      const rel = normalizeRelPath(img, 'images[]');
      const abs = await fs.realpath(path.join(rootReal, ...rel.split('/')));
      if (!inside(rootReal, abs)) throw fail('EESCAPE', `image escapes workspace: ${img}`);
      const st = await fs.stat(abs);
      if (!st.isFile()) throw fail('EINVALIDPATH', `image is not a file: ${img}`);
      validatedImages.push(abs);
    }

    // Build bounded read-only review packet
    const chunks = [];
    let usedBytes = 0;
    const appendChunk = (title, content) => {
      const block = `\n=== ${title} ===\n${content}\n`;
      const bLen = Buffer.byteLength(block, 'utf8');
      if (usedBytes + bLen > MAX_REVIEW_BYTES) {
        const remain = Math.max(0, MAX_REVIEW_BYTES - usedBytes - 120);
        if (remain > 0) {
          chunks.push(`\n=== ${title} (truncated) ===\n${block.slice(0, remain)}\n...[TRUNCATED]\n`);
          usedBytes = MAX_REVIEW_BYTES;
        }
        return;
      }
      chunks.push(block);
      usedBytes += bLen;
    };

    appendChunk('PLAN', JSON.stringify(plan, null, 2));
    if (focus && String(focus).trim()) {
      appendChunk('REVIEW_FOCUS', String(focus).trim());
    }
    if (manifest.specPath) {
      try {
        const specAbs = await fs.realpath(path.join(rootReal, ...manifest.specPath.split('/')));
        if (inside(rootReal, specAbs)) {
          appendChunk(`SPEC: ${manifest.specPath}`, await fs.readFile(specAbs, 'utf8'));
        }
      } catch {
        appendChunk(`SPEC: ${manifest.specPath}`, '[SPEC FILE UNREADABLE]');
      }
    }
    for (const item of entries) {
      const abs = path.join(paths.runDir, 'tasks', item.taskId, ...item.path.split('/'));
      const content = await fs.readFile(abs, 'utf8');
      appendChunk(`ARTIFACT ${item.taskId}/${item.path} (sha256=${item.sha256.slice(0, 12)})`, content);
    }

    const reviewPrompt = [
      '请作为独立只读审查者核对以下计划与隔离区产物。',
      '审查原则：',
      '1. 核对产物是否满足计划指令、口径规格与必含项；',
      '2. 若产物包含中文报告、论文或文字段落，必须按 speak-human 逐句核查 11 类问题：杂糅、聊天腔、翻译腔、频繁否定、防御性找补、破折号、引号强调、冒号分号密集、生造名词、替材料下总评、数字丢主体；',
      '3. 仅基于真实证据指出阻断问题（影响正确性、主要结论或出现明显上述写作违规）与非阻断建议，不凑问题数量；',
      '4. 若没有阻断问题，verdict 填 "PASS" 且 blocking_issues 为空数组；若有阻断问题，verdict 填 "BLOCK" 并写清位置、影响与修改建议；',
      '5. 严格返回符合 JSON Schema 的单个 JSON 对象。',
      chunks.join(''),
    ].join('\n');

    const activeSettings = await loadSettings(env);
    const reviewRole = activeSettings.roles.review;
    const reviewChannel = activeSettings.channels[reviewRole.channel];
    if (!reviewChannel) {
      throw fail('EPROVIDER', `review channel "${reviewRole.channel}" not found in settings`);
    }

    let res;
    let sandboxMode = 'read-only';
    if (reviewChannel.type === 'openai-codex-cli') {
      res = await codexImpl({
        model: reviewRole.model,
        system: WORKER_SYSTEM.review,
        prompt: reviewPrompt,
        cwd: paths.runDir,
        images: validatedImages,
        reasoningEffort: reasoningEffort || reviewChannel.reasoningEffort || 'medium',
        outputSchema: REVIEW_OUTPUT_SCHEMA,
        codexBin: reviewChannel.codexPath || env.CODEX_CLI_PATH,
      });
    } else if (reviewChannel.type === 'openai-compatible') {
      sandboxMode = 'zero-tool-api';
      const { key } = await resolveChannelApiKey(reviewRole.channel, reviewChannel, env);
      const schemaHint = `\n\n必须严格输出符合以下 JSON Schema 的单个 JSON 对象，不要附加 markdown 或说明：\n${JSON.stringify(REVIEW_OUTPUT_SCHEMA)}`;
      res = await callOpenAICompatible({
        channelId: reviewRole.channel,
        model: reviewRole.model,
        system: WORKER_SYSTEM.review,
        prompt: reviewPrompt + schemaHint,
        maxTokens: 4096,
        apiKey: key,
        baseUrl: reviewChannel.baseUrl,
        fetchImpl,
      });
    } else if (reviewChannel.type === 'antigravity-native') {
      throw fail(
        'ENATIVEHOST',
        `Review 角色当前路由到 Antigravity 原生模型（${reviewRole.model}），无法由外部 MCP 进程直接调用；请在 Formation Settings 中将 Review 切换为 openai-codex-cli 或任意 OpenAI 兼容 API 渠道。`
      );
    } else {
      throw fail('EPROVIDER', `unsupported review channel type "${reviewChannel.type}"`);
    }

    const parsed = validateReviewResult(parseJsonObjectLoose(res.text));
    const gateRecord = {
      version: 1,
      runId,
      verdict: parsed.verdict,
      status: parsed.verdict === 'PASS' ? 'REVIEW_PASSED' : 'REVIEW_BLOCKED',
      reviewedAt: nowIso(),
      reviewer: `${reviewRole.channel}/${reviewRole.model}`,
      sandbox: sandboxMode,
      planHash: manifest.planHash,
      artifactsHash,
      summary: parsed.summary,
      blocking_issues: parsed.blocking_issues,
      non_blocking: parsed.non_blocking,
      evidence: parsed.evidence,
    };

    const gateSerialized = JSON.stringify(gateRecord, null, 2) + '\n';
    const reviewGateHash = sha256(gateSerialized);
    await atomicWriteJson(paths.reviewGateFile, gateRecord);

    manifest.stage = gateRecord.status;
    manifest.artifactsHash = artifactsHash;
    manifest.reviewGateHash = gateRecord.verdict === 'PASS' ? reviewGateHash : null;
    manifest.updatedAt = nowIso();
    await atomicWriteJson(paths.manifestFile, manifest);
    await atomicWriteJson(paths.activeFile, {
      version: 1,
      runId,
      stage: manifest.stage,
      planHash: manifest.planHash,
      reviewGateHash: manifest.reviewGateHash,
      updatedAt: manifest.updatedAt,
    });

    return {
      ok: gateRecord.verdict === 'PASS',
      runId,
      stage: manifest.stage,
      verdict: gateRecord.verdict,
      reviewer: gateRecord.reviewer,
      summary: gateRecord.summary,
      blocking_issues: gateRecord.blocking_issues,
      non_blocking: gateRecord.non_blocking,
      evidence: gateRecord.evidence,
      gateFile: paths.reviewGateFile,
      allowedReportOutputs: manifest.allowedReportOutputs,
      allowedApplyTargets: manifest.allowedApplyTargets,
    };
  }

  async function applyOutputs({ workspaceRoot, runId, mappings, dryRun = true }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const paths = getRunPaths(rootReal, runId);
    const { raw: planRaw } = await readJsonSafe(paths.planFile, 'ERUNNOTFOUND');
    const { data: manifest } = await readJsonSafe(paths.manifestFile, 'ERUNNOTFOUND');
    if (sha256(planRaw) !== manifest.planHash) throw fail('ETAMPER', 'plan.json hash mismatch');
    if (manifest.stage !== 'REVIEW_PASSED') {
      throw fail('EGATELOCKED', `formation_apply denied: stage is "${manifest.stage}", requires REVIEW_PASSED`);
    }

    const { raw: gateRaw, data: gate } = await readJsonSafe(paths.reviewGateFile, 'EGATELOCKED');
    if (gate.verdict !== 'PASS' || sha256(gateRaw) !== manifest.reviewGateHash) {
      throw fail('ETAMPER', 'review_gate.json verification failed');
    }

    const { data: state } = await readJsonSafe(paths.stateFile);
    const { artifactsHash } = await computeArtifactsDigest(paths.runDir, state);
    if (artifactsHash !== gate.artifactsHash) {
      throw fail('ETAMPER', 'artifacts modified after REVIEW_PASSED');
    }

    if (!Array.isArray(mappings) || mappings.length === 0) {
      throw fail('EINVALIDARGS', 'mappings must be a non-empty array');
    }

    const whitelist = new Set(manifest.allowedApplyTargets || []);
    const ops = [];
    for (const m of mappings) {
      const taskId = String(m?.taskId || '');
      const outputPath = normalizeRelPath(m?.outputPath, 'mapping.outputPath');
      const targetPath = normalizeRelPath(m?.targetPath, 'mapping.targetPath');
      if (!whitelist.has(targetPath)) {
        throw fail('EPERMISSION', `targetPath "${targetPath}" is not in locked allowedApplyTargets`);
      }
      const srcAbs = path.join(paths.runDir, 'tasks', taskId, ...outputPath.split('/'));
      const srcBuf = await fs.readFile(srcAbs);
      const dstAbs = path.join(rootReal, ...targetPath.split('/'));
      ops.push({ taskId, outputPath, targetPath, srcAbs, dstAbs, srcBuf, srcSha: sha256(srcBuf) });
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        runId,
        planned: ops.map((o) => ({
          from: `${o.taskId}/${o.outputPath}`,
          to: o.targetPath,
          bytes: o.srcBuf.length,
          sha256: o.srcSha,
        })),
      };
    }

    const backupDir = path.join(paths.runDir, 'backups', Date.now().toString(36));
    await ensureSafeDir(backupDir, rootReal);
    const applied = [];

    for (const op of ops) {
      await ensureSafeDir(path.dirname(op.dstAbs), rootReal);
      try {
        const st = await fs.lstat(op.dstAbs);
        if (st.isSymbolicLink()) throw fail('EESCAPE', `target is symlink: ${op.targetPath}`);
        if (st.isFile()) {
          const bkAbs = path.join(backupDir, ...op.targetPath.split('/'));
          await ensureSafeDir(path.dirname(bkAbs), rootReal);
          await fs.copyFile(op.dstAbs, bkAbs);
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const tmp = path.join(path.dirname(op.dstAbs), `.tmp-${randomUUID()}`);
      await fs.writeFile(tmp, op.srcBuf);
      await fs.rename(tmp, op.dstAbs);
      applied.push({ to: op.targetPath, sha256: op.srcSha, bytes: op.srcBuf.length });
    }

    return { ok: true, dryRun: false, runId, backupDir, applied };
  }

  async function getStatus({ workspaceRoot, runId = null }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const activePath = path.join(rootReal, '.formation', 'active_run.json');
    let targetRunId = runId;
    let active = null;
    try {
      active = (await readJsonSafe(activePath)).data;
      if (!targetRunId) targetRunId = active.runId;
    } catch (e) {
      if (e.code !== 'ENOTFOUND') throw e;
    }
    if (!targetRunId) {
      return { ok: true, active: false, message: 'no active formation run in workspace' };
    }
    const paths = getRunPaths(rootReal, targetRunId);
    const { data: manifest } = await readJsonSafe(paths.manifestFile, 'ERUNNOTFOUND');
    let state = null;
    try {
      state = (await readJsonSafe(paths.stateFile)).data;
    } catch {
      /* not run yet */
    }
    let review = null;
    try {
      review = (await readJsonSafe(paths.reviewGateFile)).data;
    } catch {
      /* not reviewed yet */
    }
    return {
      ok: true,
      active: active?.runId === targetRunId,
      runId: targetRunId,
      name: manifest.name,
      stage: manifest.stage,
      reviewGateUnlocked: manifest.stage === 'REVIEW_PASSED',
      allowedReportOutputs: manifest.allowedReportOutputs,
      allowedApplyTargets: manifest.allowedApplyTargets,
      budget: state?.budget || null,
      nodes: state
        ? Object.entries(state.nodes || {}).map(([id, n]) => ({
            id,
            role: n.role,
            status: n.status,
            attempts: n.attempts,
            outputs: (n.outputs || []).map((o) => o.path),
          }))
        : [],
      reviewVerdict: review?.verdict || null,
    };
  }

  async function cancelRun({ workspaceRoot, runId }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const lockKey = `${rootReal}::${runId}`;
    const ctrl = inflight.get(lockKey);
    if (ctrl) {
      ctrl.abort();
      return { ok: true, runId, cancelled: true };
    }
    return { ok: true, runId, cancelled: false, message: 'run is not currently executing' };
  }

  async function closeRun({ workspaceRoot, runId, reason = 'completed' }) {
    const rootReal = await resolveWorkspaceRoot(workspaceRoot);
    const paths = getRunPaths(rootReal, runId);
    const { data: manifest } = await readJsonSafe(paths.manifestFile, 'ERUNNOTFOUND');
    manifest.stage = 'CLOSED';
    manifest.closedReason = String(reason || 'completed').slice(0, 200);
    manifest.updatedAt = nowIso();
    await atomicWriteJson(paths.manifestFile, manifest);
    try {
      const { data: active } = await readJsonSafe(paths.activeFile);
      if (active.runId === runId) {
        await fs.unlink(paths.activeFile);
      }
    } catch (e) {
      if (e.code !== 'ENOTFOUND') throw e;
    }
    return { ok: true, runId, stage: 'CLOSED', message: 'active lock released; audit logs retained' };
  }

  async function getSettingsView() {
    const settings = await loadSettings(env);
    const view = await sanitizeSettingsForUi(settings, env);
    view.nativeModels = await listAntigravityNativeModels({
      env,
      fallback: view.nativeModels,
      fetchImpl,
    });
    return {
      ok: true,
      ...view,
    };
  }

  async function saveUserSettings(input) {
    const payload = input?.reset ? createDefaultSettings(env) : input;
    const saved = await saveSettings(payload, env);
    return {
      ok: true,
      ...(await sanitizeSettingsForUi(saved, env)),
    };
  }

  async function testChannel({ channelId, model = '' } = {}) {
    const settings = await loadSettings(env);
    const id = String(channelId || '').trim();
    const ch = settings.channels?.[id];
    if (!ch) {
      throw fail('EINVALIDARGS', `unknown channel "${id}"`);
    }
    const t0 = Date.now();
    if (ch.type === 'antigravity-native') {
      const models = await listAntigravityNativeModels({
        env,
        fallback: (await sanitizeSettingsForUi(settings, env)).nativeModels,
        fetchImpl,
      });
      return {
        ok: true,
        channelId: id,
        type: ch.type,
        latencyMs: Date.now() - t0,
        count: models.length,
        reply: `共 ${models.length} 个 Antigravity 原生模型可用（无需 API Key）`,
      };
    }
    if (ch.type === 'openai-codex-cli') {
      const probe = await probeCodexCli({ codexBin: ch.codexPath || env.CODEX_CLI_PATH, env });
      return {
        ok: probe.ok,
        channelId: id,
        type: ch.type,
        latencyMs: Date.now() - t0,
        ...probe,
      };
    }
    const { key, source } = await resolveChannelApiKey(id, ch, env);
    const targetModel =
      String(model || '').trim() ||
      Object.values(settings.roles).find((r) => r.channel === id)?.model ||
      'DeepSeek-V4.1-Flash-1017';
    const res = await callOpenAICompatible({
      channelId: id,
      model: targetModel,
      system: 'Reply with OK only.',
      prompt: 'Ping',
      maxTokens: 256,
      apiKey: key,
      baseUrl: ch.baseUrl,
      fetchImpl,
    });
    return {
      ok: true,
      channelId: id,
      type: ch.type,
      model: targetModel,
      baseUrl: ch.baseUrl,
      apiKeySource: source,
      latencyMs: Date.now() - t0,
      reply: res.text.trim().slice(0, 60),
    };
  }

  async function listChannelModels({ channelId } = {}) {
    const settings = await loadSettings(env);
    const id = String(channelId || '').trim();
    const ch = settings.channels?.[id];
    if (!ch) {
      throw fail('EINVALIDARGS', `unknown channel "${id}"`);
    }
    if (ch.type === 'antigravity-native') {
      const view = await sanitizeSettingsForUi(settings, env);
      const models = await listAntigravityNativeModels({
        env,
        fallback: view.nativeModels,
        fetchImpl,
      });
      return { ok: true, channelId: id, models, count: models.length, source: 'antigravity-ls' };
    }
    if (ch.type === 'openai-codex-cli') {
      const models = await listCodexLocalModels();
      return { ok: true, channelId: id, models, source: 'codex-local' };
    }
    const { key } = await resolveChannelApiKey(id, ch, env);
    const models = await listOpenAICompatibleModels({
      channelId: id,
      baseUrl: ch.baseUrl,
      apiKey: key,
      fetchImpl,
    });
    return { ok: true, channelId: id, models, count: models.length, source: 'api' };
  }

  return {
    planLock,
    executeRun,
    reviewRun,
    applyOutputs,
    getStatus,
    cancelRun,
    closeRun,
    getSettingsView,
    saveUserSettings,
    testChannel,
    listChannelModels,
  };
}

// ---------------------------------------------------------------- MCP JSON-RPC stdio server

const TOOL_DEFINITIONS = [
  {
    name: 'formation_plan_lock',
    description:
      'Stage 1 (Opus Lead): Validate and lock a JSON DAG plan plus allowedReportOutputs and allowedApplyTargets whitelists. Writes SHA256 fingerprint and activates the PreToolUse hard permission guard.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'plan'],
      properties: {
        workspaceRoot: { type: 'string', description: 'Absolute path to the active workspace root.' },
        plan: { type: 'object', description: 'Strict v1 DAG plan ({version:1, name, tasks:[...]}). No provider/model/limits allowed.' },
        allowedReportOutputs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative paths Gemini is allowed to write AFTER GPT Sol Review passes.',
        },
        allowedApplyTargets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative business source paths allowed for formation_apply AFTER Review passes.',
        },
        specPath: { type: 'string', description: 'Optional relative path to _work/spec_*.md.' },
      },
    },
  },
  {
    name: 'formation_run',
    description:
      'Stage 2 (Paratera DeepSeek): Execute a locked DAG plan in isolated .formation/runs/<runId>/tasks/ with fixed role routes, zero shell/write tools, concurrency <= 2, and strict byte/token/call budgets.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'formation_resume',
    description:
      'Resume an interrupted or failed formation run, verifying hashes to skip unchanged completed nodes without resetting budget.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'formation_review',
    description:
      'Stage 3 (Official OpenAI Codex CLI gpt-6.2-sol): Run an OS-level read-only review (-s read-only) on the completed run artifacts. Writes review_gate.json; only PASS unlocks Stage 4 Gemini report writing and formation_apply.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
        focus: { type: 'string', description: 'Optional specific review checks or acceptance points.' },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative image paths inside workspaceRoot for visual review.',
        },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high'], default: 'medium' },
      },
    },
  },
  {
    name: 'formation_apply',
    description:
      'Stage 4 helper: Copy reviewed artifacts from .formation/runs/<runId>/tasks/ into locked allowedApplyTargets (requires REVIEW_PASSED; default dryRun=true; backs up originals before writing).',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId', 'mappings'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
        mappings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['taskId', 'outputPath', 'targetPath'],
            properties: {
              taskId: { type: 'string' },
              outputPath: { type: 'string' },
              targetPath: { type: 'string' },
            },
          },
        },
        dryRun: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'formation_status',
    description: 'Inspect current active formation run stage, budget usage, node status, and review gate state.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'formation_cancel',
    description: 'Cooperatively cancel an in-flight formation_run.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'formation_close',
    description: 'Close a formation run and release the .formation/active_run.json PreToolUse lock while keeping all audit logs.',
    inputSchema: {
      type: 'object',
      required: ['workspaceRoot', 'runId'],
      properties: {
        workspaceRoot: { type: 'string' },
        runId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'formation_settings',
    title: 'Formation Settings',
    description:
      'Open the Formation Settings panel to configure API keys, custom channels, and per-role models (code/write/research/figure/review). Secrets are saved locally in PLUGIN_DATA and never exposed to the model.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: SETTINGS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Formation Settings' },
          { type: 'global', title: 'Formation Settings' },
        ],
      },
    },
  },
  {
    name: 'formation_settings_get',
    description: 'App-only: read sanitized channel and per-role model settings.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'formation_settings_save',
    description: 'App-only: save channels, API keys, and per-role model assignments to PLUGIN_DATA/settings.json.',
    inputSchema: {
      type: 'object',
      properties: {
        channels: { type: 'object' },
        roles: { type: 'object' },
        hostRoles: { type: 'object' },
        reset: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'formation_settings_test',
    description: 'App-only: test connectivity for a configured channel and model.',
    inputSchema: {
      type: 'object',
      required: ['channelId'],
      properties: {
        channelId: { type: 'string' },
        model: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'formation_settings_models',
    description: 'App-only: fetch available models from a configured channel (/v1/models or local Codex CLI).',
    inputSchema: {
      type: 'object',
      required: ['channelId'],
      properties: {
        channelId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function startStdioServer() {
  const svc = createFormationService();
  let useContentLength = false;
  let buffer = Buffer.alloc(0);

  const send = (msg) => {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(json + '\n');
    }
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        if (!isNotification) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: params?.protocolVersion || '2024-11-05',
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'gemini-workflow-formation', version: '1.1.0' },
            },
          });
        }
        return;
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }
      if (method === 'ping') {
        if (!isNotification) send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'resources/list') {
        if (!isNotification) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              resources: [
                {
                  uri: SETTINGS_APP_URI,
                  name: 'Formation Settings',
                  description: 'Configure API keys, custom OpenAI-compatible channels, and per-role models.',
                  mimeType: 'text/html;profile=mcp-app',
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            },
          });
        }
        return;
      }
      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== SETTINGS_APP_URI) {
          throw fail('ENOTFOUND', `unknown resource "${uri}"`);
        }
        const html = await fs.readFile(SETTINGS_HTML_PATH, 'utf8');
        if (!isNotification) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: SETTINGS_APP_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: html,
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            },
          });
        }
        return;
      }
      if (method === 'tools/list') {
        if (!isNotification) send({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });
        return;
      }
      if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        let out;
        if (name === 'formation_plan_lock') out = await svc.planLock(args);
        else if (name === 'formation_run') out = await svc.executeRun({ ...args, isResume: false });
        else if (name === 'formation_resume') out = await svc.executeRun({ ...args, isResume: true });
        else if (name === 'formation_review') out = await svc.reviewRun(args);
        else if (name === 'formation_apply') out = await svc.applyOutputs(args);
        else if (name === 'formation_status') out = await svc.getStatus(args);
        else if (name === 'formation_cancel') out = await svc.cancelRun(args);
        else if (name === 'formation_close') out = await svc.closeRun(args);
        else if (name === 'formation_settings' || name === 'formation_settings_get') out = await svc.getSettingsView();
        else if (name === 'formation_settings_save') out = await svc.saveUserSettings(args);
        else if (name === 'formation_settings_test') out = await svc.testChannel(args);
        else if (name === 'formation_settings_models') out = await svc.listChannelModels(args);
        else throw fail('EUNKNOWNTOOL', `unknown tool "${name}"`);

        if (!isNotification) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false,
            },
          });
        }
        return;
      }

      if (!isNotification) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (e) {
      if (method === 'tools/call' && !isNotification) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { ok: false, error: { code: e.code || 'EUNKNOWN', message: String(e.message || e) } },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          },
        });
      } else if (!isNotification) {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: String(e.message || e) },
        });
      }
    }
  };

  const drain = () => {
    while (buffer.length > 0) {
      // Check for Content-Length header framing
      const headStr = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (/^Content-Length:/i.test(headStr)) {
        useContentLength = true;
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const total = sepIdx + 4 + len;
        if (buffer.length < total) return;
        const body = buffer.subarray(sepIdx + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        try {
          handleMessage(JSON.parse(body));
        } catch (err) {
          process.stderr.write(`invalid json: ${err.message}\n`);
        }
        continue;
      }

      // Standard MCP stdio NDJSON framing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch (err) {
        process.stderr.write(`invalid json line: ${err.message}\n`);
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
