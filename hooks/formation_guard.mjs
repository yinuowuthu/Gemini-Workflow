#!/usr/bin/env node
// Antigravity PreToolUse hard permission guard for gemini-workflow (cross-platform Node.js, zero deps).
//
// Reads hook JSON payload from stdin without blocking on EOF and writes
// {"decision": "allow" | "deny", "reason"?: "..."} to stdout.
//
// Behavior:
// - Inactive (no .formation/active_run.json in workspace): immediately returns allow.
// - Active (.formation/active_run.json exists): fail-closed enforcement:
//   1. Blocks ANY direct write_file/edit_file or run_command targeting `.formation/`.
//   2. Always allows `_work/` scratch files and Antigravity's own `artifactDirectoryPath`.
//   3. Before `REVIEW_PASSED`, denies all workspace writes/edits outside `_work/`.
//   4. After `REVIEW_PASSED`, cryptographically verifies plan.json hash, review_gate.json hash,
//      verdict == "PASS", and every artifact SHA256 in state.json; only allows writes/edits
//      to paths explicitly whitelisted in `manifest.allowedReportOutputs` (plus `_work/`).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const FORMATION_CMD_RE = /(?:^|[\s"'/\\=:])\.formation(?:$|[\s"'/\\;:,])/i;
const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function emit(decision, reason = '') {
  const payload = reason ? { decision, reason } : { decision };
  process.stdout.write(JSON.stringify(payload) + '\n', () => {
    process.exit(0);
  });
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buf(fs.readFileSync(filePath));
}

function resolveNonexistentSafe(p) {
  let cur = path.resolve(p);
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.push(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = fs.realpathSync(cur);
  } catch {
    base = path.resolve(cur);
  }
  for (let i = suffix.length - 1; i >= 0; i--) {
    base = path.join(base, suffix[i]);
  }
  return base;
}

function isInside(parent, child) {
  const p = IS_WIN ? parent.toLowerCase() : parent;
  const c = IS_WIN ? child.toLowerCase() : child;
  const rel = path.relative(p, c);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function normRel(relPath) {
  const posix = relPath.split(path.sep).join('/');
  return IS_WIN ? posix.toLowerCase() : posix;
}

function findActiveWorkspace(payload, targetPath) {
  const candidates = [];
  for (const wp of payload.workspacePaths || []) {
    if (typeof wp === 'string' && wp.trim()) candidates.push(wp);
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    candidates.push(payload.cwd);
  }

  const seen = new Set();
  const roots = [];
  for (const c of candidates) {
    let r;
    try {
      r = fs.realpathSync(c);
    } catch {
      continue;
    }
    const key = IS_WIN ? r.toLowerCase() : r;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(r);
    }
  }

  if (targetPath) {
    for (const r of roots) {
      if (isInside(r, targetPath) && fs.existsSync(path.join(r, '.formation', 'active_run.json'))) {
        return r;
      }
    }
  }
  for (const r of roots) {
    if (fs.existsSync(path.join(r, '.formation', 'active_run.json'))) {
      return r;
    }
  }
  return null;
}

function verifyActiveState(root) {
  const activeFile = path.join(root, '.formation', 'active_run.json');
  let active;
  try {
    active = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  } catch (e) {
    return { ok: false, err: `active_run.json 损坏或无法读取（fail-closed）：${e.message}` };
  }

  const runId = active?.runId;
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    return { ok: false, err: 'active_run.json 中的 runId 非法（fail-closed）' };
  }

  const runDir = path.join(root, '.formation', 'runs', runId);
  const manifestFile = path.join(runDir, 'manifest.json');
  const planFile = path.join(runDir, 'plan.json');

  let manifest;
  let planHashActual;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    planHashActual = sha256File(planFile);
  } catch (e) {
    return { ok: false, err: `编队 manifest/plan 缺失或损坏（fail-closed）：${e.message}` };
  }

  if (planHashActual !== manifest.planHash || planHashActual !== active.planHash) {
    return { ok: false, err: 'plan.json 哈希校验失败，疑似被篡改，已硬阻断' };
  }
  if (manifest.stage !== active.stage) {
    return { ok: false, err: 'active_run.json 与 manifest.json 阶段不一致，疑似被篡改，已硬阻断' };
  }

  return { ok: true, ctx: { active, manifest, runDir } };
}

function verifyReviewGate(runDir, manifest, active) {
  const gateFile = path.join(runDir, 'review_gate.json');
  const stateFile = path.join(runDir, 'state.json');
  if (!fs.existsSync(gateFile)) {
    return { ok: false, err: '缺少 review_gate.json，禁止越过独立 Review' };
  }

  let gateBytes;
  let gate;
  try {
    gateBytes = fs.readFileSync(gateFile);
    gate = JSON.parse(gateBytes.toString('utf8'));
  } catch (e) {
    return { ok: false, err: `review_gate.json 损坏：${e.message}` };
  }

  const gateHash = sha256Buf(gateBytes);
  if (gateHash !== manifest.reviewGateHash || gateHash !== active.reviewGateHash) {
    return { ok: false, err: 'review_gate.json 哈希与锁定记录不一致，禁止绕过审查闸门' };
  }
  if (gate.verdict !== 'PASS' || gate.status !== 'REVIEW_PASSED') {
    return { ok: false, err: `独立 Review 尚未通过（verdict=${gate.verdict}），禁止写最终报告` };
  }
  if (gate.planHash !== manifest.planHash) {
    return { ok: false, err: 'review_gate.json 对应的 planHash 与当前计划不一致' };
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (e) {
    return { ok: false, err: `state.json 缺失或损坏：${e.message}` };
  }

  const cmpAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [];
  const tasks = Object.entries(state.nodes || {}).sort(([a], [b]) => cmpAscii(a, b));
  for (const [taskId, node] of tasks) {
    if (node.status !== 'completed') {
      return { ok: false, err: `节点 ${taskId} 未完成（status=${node.status}），禁止进入阶段 4` };
    }
    const outputs = [...(node.outputs || [])].sort((a, b) => cmpAscii(a.path || '', b.path || ''));
    for (const out of outputs) {
      const rel = out.path || '';
      const art = path.join(runDir, 'tasks', taskId, ...rel.split('/'));
      let st;
      try {
        st = fs.lstatSync(art);
      } catch {
        return { ok: false, err: `隔离区产物缺失或异常：${taskId}/${rel}` };
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, err: `隔离区产物缺失或异常：${taskId}/${rel}` };
      }
      const raw = fs.readFileSync(art);
      const actual = sha256Buf(raw);
      if (actual !== out.sha256) {
        return { ok: false, err: `隔离区产物 ${taskId}/${rel} 在 Review 后被篡改，已硬阻断` };
      }
      entries.push({ taskId, path: rel, sha256: actual, bytes: raw.length });
    }
  }

  const artifactsHash = sha256Buf(Buffer.from(JSON.stringify(entries), 'utf8'));
  if (artifactsHash !== gate.artifactsHash) {
    return { ok: false, err: '产物集合哈希与 review_gate.json 不匹配，已硬阻断' };
  }

  return { ok: true };
}

function handleHook(payload) {
  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  const args = toolCall.args || {};

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const rawPath = args.Path || args.path || '';
    if (!rawPath) return ['allow', ''];
    const target = resolveNonexistentSafe(rawPath);

    const artDir = payload.artifactDirectoryPath;
    if (typeof artDir === 'string' && artDir.trim()) {
      if (isInside(resolveNonexistentSafe(artDir), target)) {
        return ['allow', ''];
      }
    }

    const root = findActiveWorkspace(payload, target);
    if (!root) return ['allow', ''];

    const stateRes = verifyActiveState(root);
    if (!stateRes.ok) return ['deny', stateRes.err];

    const { active, manifest, runDir } = stateRes.ctx;
    if (!isInside(root, target)) {
      return ['deny', `编队激活期间禁止写入工作区外部路径：${rawPath}`];
    }

    const rel = path.relative(root, target);
    const parts = rel ? rel.split(path.sep) : [];
    const top = (parts[0] || '').toLowerCase();

    if (top === '.formation') {
      return ['deny', '硬权限拦截：禁止直接读写 .formation 内部状态与闸门文件，只能通过 formation_* MCP 工具操作。'];
    }
    if (top === '_work') {
      return ['allow', ''];
    }

    const stage = manifest.stage;
    if (stage !== 'REVIEW_PASSED') {
      return [
        'deny',
        `硬权限拦截：当前编队 runId=${manifest.runId} 处于阶段 ${stage}，尚未通过独立 Review（REVIEW_PASSED），禁止写入 ${rel.split(path.sep).join('/')}。请先执行 formation_run 与 formation_review，或仅将过程草稿写入 _work/。`,
      ];
    }

    const gateRes = verifyReviewGate(runDir, manifest, active);
    if (!gateRes.ok) return ['deny', `硬权限拦截：${gateRes.err}`];

    const allowed = new Set(
      (manifest.allowedReportOutputs || []).map((p) => {
        const posix = String(p).replace(/\\/g, '/');
        return IS_WIN ? posix.toLowerCase() : posix;
      })
    );
    if (!allowed.has(normRel(rel))) {
      return [
        'deny',
        `硬权限拦截：路径 ${rel.split(path.sep).join('/')} 不在已锁定计划的 allowedReportOutputs 白名单内。如需合并已审代码/产物到业务源码，请调用 formation_apply（受 allowedApplyTargets 白名单保护）。`,
      ];
    }
    return ['allow', ''];
  }

  if (toolName === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '');
    const root = findActiveWorkspace(payload, null);
    if (!root) return ['allow', ''];

    const stateRes = verifyActiveState(root);
    if (!stateRes.ok) return ['deny', stateRes.err];

    if (FORMATION_CMD_RE.test(cmd)) {
      return ['deny', '硬权限拦截：编队激活期间禁止通过命令行访问、修改或删除 .formation 目录中的状态与闸门文件。'];
    }
    return ['allow', ''];
  }

  return ['allow', ''];
}

function readStdinJson() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      process.stdin.pause();
      if (err) reject(err);
      else resolve(val);
    };

    process.stdin.on('data', (chunk) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return;
      try {
        const parsed = JSON.parse(text);
        finish(null, parsed);
      } catch {
        // Wait for more bytes until complete JSON object arrives
      }
    });
    process.stdin.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish(null, {});
      try {
        finish(null, JSON.parse(text));
      } catch (e) {
        finish(e);
      }
    });
    process.stdin.on('error', (e) => finish(e));
    process.stdin.resume();
  });
}

readStdinJson()
  .then((payload) => {
    const [decision, reason] = handleHook(payload || {});
    emit(decision, reason);
  })
  .catch((e) => {
    emit('deny', `PreToolUse hook 输入解析失败（fail-closed）：${e.message}`);
  });
