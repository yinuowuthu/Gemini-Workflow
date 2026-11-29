// Generic low-token DAG executor core. Node stdlib only, no dependencies.
// Exports: validatePlan(plan, limits, roles), runPlan(plan, options).
//
// Scope of the first version (stated honestly, also in README):
// - model submits JSON plans only; no JS, routes, budgets or permissions in the plan
// - code tasks can use an injected tool runner; other tasks use generate()
// - the SVG check rejects the listed dangerous constructs but is NOT a full sanitizer
// - input budget is enforced in UTF-8 bytes, not exact provider tokens
// - output budget is a per-call reservation, not a provider billing hard cap
// - cancellation is cooperative: a request already accepted by the provider may still be billed

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkTexFile } from './tex_precheck.mjs';

const ROLES = ['code', 'write', 'research', 'figure', 'review'];
const FORMATS = ['text', 'json', 'python', 'svg'];

const MAX_CALLS = 1000;
const MAX_OUTPUT_TOKENS_PER_CALL = 65536;
const AUTO_SPLIT_CODE_THRESHOLD = 2;

export const DEFAULT_LIMITS = Object.freeze({
  maxNodes: 12,
  concurrency: 4,
  maxCalls: MAX_CALLS,
  maxInputBytesPerCall: 393216,
  maxTotalInputBytes: 256 * 1024 * 1024,
  maxOutputTokensPerCall: MAX_OUTPUT_TOKENS_PER_CALL,
  maxTotalReservedOutputTokens: MAX_CALLS * MAX_OUTPUT_TOKENS_PER_CALL,
  maxArtifactBytes: 131072,
  maxTaskArtifactBytes: 262144,
  callTimeoutMs: 300000,
  testTimeoutMs: 60000,
  runTimeoutMs: 3600000,
  maxRepairs: 3,
  maxSummaryChars: 2000,
});
const LIMIT_KEYS = Object.keys(DEFAULT_LIMITS);

const ROLE_SYSTEM = Object.freeze({
  code: 'You are the code worker of a DAG run. Produce the requested file contents exactly. Reply with one JSON object only.',
  write: 'You are the writing worker of a DAG run. Produce the requested text. Reply with one JSON object only.',
  research: 'You are the analysis worker of a DAG run. You have no network access and no tools; use the given inputs only. Reply with one JSON object only.',
  figure: 'You are the figure worker of a DAG run. Produce SVG file contents as requested. Reply with one JSON object only.',
  review: 'You are the review worker of a DAG run. Judge the given inputs and produce the requested text. Reply with one JSON object only.',
});

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const CONTROL_RE = /[\u0000-\u001f]/;
const MAX_INSTRUCTION_CHARS = 20000;
export const MAX_SHARED_CONTRACT_CHARS = 4000;
const MAX_SEED_FILES = 32;
const seedDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BINARY_OUTPUT_RE = /\.(?:pdf|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|psd|doc[xm]?|xls[xmb]?|ppt[xm]?|od[stp]|zip|tar|gz|tgz|bz2|xz|7z|rar|bin|exe|dll|so|dylib|pyd|whl|mp3|wav|flac|m4a|mp4|mov|avi|mkv|webm|ttf|otf|woff2?|pyc|class|jar|parquet|npy|npz|pkl|sqlite3?)$/i;
export const TEXT_OUTPUT_RULE = 'Stage 2 沙箱仅支持 UTF-8 文本产物，禁止直接声明二进制输出。请改为交付生成脚本（如 .py）并在 Stage 4 本机渲染。';
export const SANDBOX_TEST_DIR = '.sandbox-tests';
export const SANDBOX_BATCH_DIR = SANDBOX_TEST_DIR + '/.runs';
export const SANDBOX_RESERVED_NAMES = new Set([
  '.git', '.formation', 'node_modules', '__pycache__',
  '.sandbox_evidence.json', '.sandbox_checkpoint.json', '.sandbox_inputs.json',
]);

// ---------------------------------------------------------------- errors

function err(code, message, scope) {
  const e = new Error(message);
  e.code = code;
  if (scope) e.scope = scope;
  return e;
}
const invalidPlan = (m) => err('EINVALIDPLAN', m);
const accept = (m) => err('EACCEPT', m);

// ---------------------------------------------------------------- helpers

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function assertObject(v, label) {
  if (!isPlainObject(v)) throw invalidPlan(`${label} must be an object`);
}

function assertNoExtra(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      throw invalidPlan(`${label} has unsupported field "${k}" (allowed fields: ${allowed.join(', ')})`);
    }
  }
}

export function normalizeRelPath(p, label) {
  if (typeof p !== 'string' || p.length === 0) throw invalidPlan(`${label} must be a non-empty string`);
  if (p.length > 400) throw invalidPlan(`${label} is too long`);
  if (CONTROL_RE.test(p)) throw invalidPlan(`${label} contains control characters`);
  if (p.includes('\\')) throw invalidPlan(`${label} must use forward slashes only`);
  if (p.startsWith('/')) throw invalidPlan(`${label} must be relative, got "${p}"`);
  if (/^[A-Za-z]:/.test(p)) throw invalidPlan(`${label} must not contain a drive letter`);
  if (p.includes(':')) throw invalidPlan(`${label} must not contain ":" (alternate data stream)`);
  const segs = p.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') throw invalidPlan(`${label} must not contain empty, "." or ".." segments`);
    if (s !== s.trim() || s.endsWith('.')) throw invalidPlan(`${label} has a segment with leading/trailing space or trailing dot`);
    const stem = s.split('.')[0];
    if (RESERVED_RE.test(stem)) throw invalidPlan(`${label} uses the reserved Windows device name "${stem}"`);
  }
  return segs.join('/');
}

// CON, NUL, COM1... stay device names on Windows even with an extension
const RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i;

export function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function filePathsConflict(first, second) {
  const a = first.toLowerCase();
  const b = second.toLowerCase();
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function sandboxFilePath(raw, label, allowScratch = false) {
  const rel = normalizeRelPath(raw, label);
  const lower = rel.toLowerCase();
  if (lower === SANDBOX_BATCH_DIR || lower.startsWith(SANDBOX_BATCH_DIR + '/')) {
    throw invalidPlan(`${label}: test batch paths are managed by the host`);
  }
  const reserved = rel.split('/').some((part) => SANDBOX_RESERVED_NAMES.has(part.toLowerCase()) ||
    (!allowScratch && part.toLowerCase() === SANDBOX_TEST_DIR));
  if (reserved || /[<>|"*?\x7f]/u.test(rel)) throw invalidPlan(`${label}: unavailable sandbox path "${rel}"`);
  return rel;
}

export function normalizeTestCommand(command, args, label = 'testCommand') {
  if (!['python', 'pytest'].includes(command) || !Array.isArray(args) || args.length > 32 ||
      args.some((arg) => typeof arg !== 'string' || arg.length > 1024 || arg.includes('\0'))) {
    throw invalidPlan(`${label} requires python or pytest with a bounded string argument array`);
  }
  const normalized = [...args];
  if (command === 'python') {
    if (args[0] === '-m' || args[0] === '-c') {
      if (args[0] === '-m' ? !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(args[1] || '') : !args[1]) {
        throw invalidPlan(`${label} expects python -m MODULE or -c CODE`);
      }
    } else {
      if (!/\.py$/i.test(args[0] || '') || args[0].startsWith('-')) {
        throw invalidPlan(`${label} expects python SCRIPT.py, -m MODULE or -c CODE`);
      }
      const script = args[0].replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      normalized[0] = sandboxFilePath(script, `${label} script`, true);
    }
  }
  return { command, args: normalized };
}

export const requiresSandboxTest = (task) =>
  task.requireTest === true || Boolean(task.testCommand) || task.outputs.some((output) => output.fromScratch !== undefined);

export function validateSandboxLayout(plan) {
  for (const task of plan.tasks) {
    if (task.role !== 'code') continue;
    const files = new Map();
    const add = (rel, source, input) => {
      const key = sandboxFilePath(rel, `task "${task.id}" ${source}`).toLowerCase();
      for (const [existing, prior] of files) {
        if (key.startsWith(existing + '/') || existing.startsWith(key + '/')) {
          throw invalidPlan(`task "${task.id}" has a sandbox file/directory conflict between ${source} and ${prior.source}`);
        }
      }
      const prior = files.get(key);
      if (prior?.input && input && prior.source !== source) {
        throw invalidPlan(`task "${task.id}" has a sandbox input collision between ${source} and ${prior.source}`);
      }
      if (input && task.outputs.some((o) => o.path.toLowerCase() === key && (o.presentationOnly || o.fromScratch))) {
        throw invalidPlan(`task "${task.id}" cannot use "${rel}" as an input and a presentationOnly or fromScratch output`);
      }
      files.set(key, { source, input });
    };
    for (const output of task.outputs) {
      sandboxFilePath(output.path, `task "${task.id}" output "${output.path}"`);
      // Presentation and batch outputs are stored separately from the input tree.
      if (!output.presentationOnly && !output.fromScratch) add(output.path, `output "${output.path}"`, false);
    }
    for (const input of task.inputs) {
      add(input.path, `${input.from} input "${input.task ? input.task + '/' : ''}${input.path}"`, true);
    }
  }
}

export async function readRegularFile(root, rel, code = 'EHASH', maxBytes = Infinity) {
  const safeRel = normalizeRelPath(rel, 'file path');
  const segments = safeRel.split('/');
  let file = root;
  let expected;
  for (const [index, segment] of segments.entries()) {
    file = path.join(file, segment);
    expected = await fs.lstat(file);
    const last = index === segments.length - 1;
    if (expected.isSymbolicLink() || (last ? !expected.isFile() || expected.nlink !== 1 : !expected.isDirectory())) {
      throw err(code, `Expected an ordinary ${last ? 'file' : 'directory'} at "${safeRel}"`);
    }
  }
  if (expected.size > maxBytes || !inside(root, await fs.realpath(file))) {
    throw err(code, `File exceeds its size or path boundary: "${safeRel}"`);
  }
  const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.size > maxBytes) throw err(code, `File changed while opening "${safeRel}"`);
    if (!Number.isFinite(maxBytes)) return await handle.readFile();
    const bytes = Buffer.allocUnsafe(actual.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== actual.size) throw err(code, `File changed size while reading "${safeRel}"`);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

const WIN_TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    await fs.writeFile(tmp, content);
    let lastErr = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await fs.rename(tmp, filePath);
        return;
      } catch (e) {
        if (!WIN_TRANSIENT_FS_CODES.has(e?.code)) throw e;
        lastErr = e;
        const delayMs = Math.min(350, 20 * (attempt + 1) + Math.floor(Math.random() * 25));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw lastErr;
  } finally {
    await fs.unlink(tmp).catch(() => undefined);
  }
}

async function acquireExecutionLock(lockPath, runId) {
  const isAlive = (pid) => {
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  };
  const token = `${process.pid}-${randomUUID()}`;
  const pending = await fs.mkdtemp(lockPath + '-pending-');
  const removeToken = async (dir, owner) => {
    await fs.unlink(path.join(dir, owner)).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await fs.rmdir(dir).catch((e) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
    });
  };
  try {
    await fs.writeFile(path.join(pending, token), JSON.stringify({ pid: process.pid, startedAt: nowIso(), runId }), { flag: 'wx' });
    for (let attempt = 0; attempt < 4; attempt++) {
      const stat = await fs.lstat(lockPath).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (stat?.isDirectory()) {
        const owners = await fs.readdir(lockPath).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
        if (owners.length) {
          const pid = /^([1-9]\d*)-[\da-f-]{36}$/.exec(owners[0])?.[1];
          if (owners.length !== 1 || !pid || isAlive(Number(pid))) break;
          await removeToken(lockPath, owners[0]);
        } else {
          await fs.rmdir(lockPath).catch((e) => {
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
          });
        }
        continue;
      }
      if (stat) {
        // On Windows rename can replace a regular file with a directory.
        // Inspect legacy file locks before attempting directory publication.
        if (!stat.isFile() || stat.size > 4096) break;
        // One-time migration from the old file lock. Give an in-progress legacy
        // writer time to populate it. unlink cannot remove a new directory lock.
        if (stat.size === 0 ? Date.now() - stat.mtimeMs < 5000 :
          await fs.readFile(lockPath, 'utf8').then((raw) => {
            try {
              const pid = JSON.parse(raw)?.pid;
              return !Number.isSafeInteger(pid) || isAlive(pid);
            } catch { return true; }
          }, (e) => e.code !== 'ENOENT')) break;
        await fs.unlink(lockPath).catch((e) => {
          if (!['ENOENT', 'EISDIR', 'EPERM', 'EACCES'].includes(e.code)) throw e;
        });
        continue;
      }
      try {
        // A populated directory cannot replace a populated lock. Stale
        // contenders remove only the specific previous owner's token.
        await fs.rename(pending, lockPath);
        return () => removeToken(lockPath, token);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      }
    }
    throw err('ELOCKED', `runDir is locked by another writer (${lockPath})`);
  } finally {
    await removeToken(pending, token);
  }
}

// Directory confinement, one level at a time: an existing symlinked component
// (.formation, runs/<x>, tasks/<id>, an artifact subdirectory) is resolved and rejected
// before anything is created below it, so no write can be redirected outside the root.
async function ensureDirChain(abs, rootReal, code) {
  if (!inside(rootReal, abs)) throw err(code, `path escapes its container: ${abs}`);
  const rel = path.relative(rootReal, abs);
  if (rel === '') return rootReal;
  let cur = rootReal;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      if (e.code !== 'ENOENT') throw err(code, `cannot inspect ${cur}: ${e.code || e.message}`);
      try {
        await fs.mkdir(cur);
      } catch (mkErr) {
        if (mkErr.code !== 'EEXIST') throw mkErr;
      }
      st = await fs.lstat(cur);
    }
    if (st.isSymbolicLink()) {
      let real;
      try {
        real = await fs.realpath(cur);
      } catch {
        throw err(code, `${cur} is a dangling symlink`);
      }
      if (!inside(rootReal, real)) throw err(code, `${cur} resolves outside the root (symlink escape)`);
      cur = real;
    } else if (!st.isDirectory()) {
      throw err(code, `${cur} exists and is not a directory`);
    }
  }
  const finalReal = await fs.realpath(abs);
  if (!inside(rootReal, finalReal)) throw err(code, `${abs} resolves outside the root (symlink escape)`);
  return finalReal;
}

// Reads: resolve the real target first and check the container before opening.
async function realFileInside(abs, rootReal, code, label) {
  let real;
  try {
    real = await fs.realpath(abs);
  } catch {
    throw err(code, `${label} is missing`);
  }
  if (!inside(rootReal, real)) throw err(code, `${label} resolves outside its container (symlink escape)`);
  return real;
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

const NODE_STATUSES = ['pending', 'running', 'completed', 'paused', 'failed', 'blocked', 'cancelled'];

export const BUDGET_EXHAUSTED = 'BLOCKED_BUDGET_EXHAUSTED';
export const isTotalBudgetError = (code) => ['EMAXCALLS', 'EINPUTTOTAL', 'EOUTPUTTOTAL'].includes(code);
const BLOCK_REASONS = new Set(['PAUSED_BUDGET', 'BLOCKED_PLAN', 'BLOCKED_ENVIRONMENT', 'BLOCKED_STALLED', BUDGET_EXHAUSTED]);

export function effectiveBudgetLimits(limits, sandbox) {
  return sandbox && limits.maxCalls === 32 && limits.maxTotalInputBytes === 2 * 1024 * 1024 &&
    limits.maxTotalReservedOutputTokens === 32 * MAX_OUTPUT_TOKENS_PER_CALL ? DEFAULT_LIMITS : limits;
}

export function exhaustedRunBudget(state, limits, sandbox) {
  const budget = state?.budget;
  if (!budget) return null;
  const effective = effectiveBudgetLimits(limits, sandbox);
  const isLegacyUnexpanded = effective !== limits && !state.expandedBudget && state.limits?.testTimeoutMs === undefined;
  const nodeBudgetCode = Object.values(state.nodes || {}).find((node) =>
    node.status !== 'completed' && isTotalBudgetError(node.error?.code))?.error.code;
  let recorded =
    (isTotalBudgetError(state.budgetExhaustion) ? state.budgetExhaustion : null) ||
    nodeBudgetCode ||
    (state.status === BUDGET_EXHAUSTED ? 'EMAXCALLS' : null);
  // Older ledgers sometimes marked an oversized request as terminal. The actual counters are authoritative.
  if (recorded === 'EINPUTTOTAL' && budget.inputBytes < effective.maxTotalInputBytes ||
      recorded === 'EOUTPUTTOTAL' && budget.outputTokensReserved < effective.maxTotalReservedOutputTokens) recorded = null;
  if (!isLegacyUnexpanded && recorded && (state.status === BUDGET_EXHAUSTED || isTotalBudgetError(state.budgetExhaustion) ||
      Object.values(state.nodes || {}).some((node) => node.status !== 'completed' && node.blockReason === BUDGET_EXHAUSTED))) {
    return recorded;
  }
  if (budget.calls >= effective.maxCalls) return 'EMAXCALLS';
  if (budget.inputBytes >= effective.maxTotalInputBytes) return 'EINPUTTOTAL';
  if (budget.outputTokensReserved >= effective.maxTotalReservedOutputTokens) return 'EOUTPUTTOTAL';
  if (isLegacyUnexpanded) return null; // Legacy budget expansion.
  return recorded;
}

export function blockReasonFor(node) {
  if (isTotalBudgetError(node?.error?.code)) return BUDGET_EXHAUSTED;
  if (BLOCK_REASONS.has(node?.blockReason)) return node.blockReason;
  if (!node) return null;
  if (node.status !== 'paused' && node.status !== 'failed') return null;
  const code = node.error?.code;
  if (['EAPIKEY', 'EROUTEVIOLATION', 'ESANDBOXENV'].includes(code) ||
      node.diagnostics?.triage?.verdict === 'STUCK_ENVIRONMENT') return 'BLOCKED_ENVIRONMENT';
  if (['EINVALIDPLAN', 'EINPUTMISSING', 'EINPUTPATH', 'EINPUTTOOBIG', 'EINPUTPERCALL'].includes(code)) return 'BLOCKED_PLAN';
  if (code === 'EACCEPT' && node.diagnostics) return 'BLOCKED_STALLED';
  if (code === 'EPAUSED' && node.diagnostics?.triage?.verdict === 'STUCK_PLAN_MISMATCH' &&
      (node.diagnostics.pauseCount >= 2 || node.diagnostics.totalRoundsUsed >= 100)) return 'BLOCKED_PLAN';
  if (['EPAUSED', 'EINPUTREMAINING', 'EOUTPUTREMAINING'].includes(code)) return 'PAUSED_BUDGET';
  return null;
}

export function assertResumeAllowed(state, guidance, approveBlocked) {
  if (approveBlocked === true) return;
  const hasGuidance = (value) => typeof value === 'string' && value.trim().length > 0;
  if (hasGuidance(guidance)) return;
  const blockers = Object.entries(state?.nodes || {}).flatMap(([id, node]) => {
    const blockReason = blockReasonFor(node);
    if (!blockReason?.startsWith('BLOCKED_') || blockReason === BUDGET_EXHAUSTED ||
        (guidance && Object.hasOwn(guidance, id) && hasGuidance(guidance[id]))) return [];
    return [{ id, blockReason, error: node.error, diagnostics: node.diagnostics, verification: node.verification }];
  });
  if (blockers.length) {
    const error = err('ERESUMEBLOCKED', `Human guidance or approveBlocked is required for: ${blockers.map((b) => `${b.id} (${b.blockReason})`).join(', ')}`);
    error.blockers = blockers;
    throw error;
  }
}

// A resumed state is never repaired, only refused: a wrong budget or attempt count
// would silently change what the run is allowed to spend.
function assertStateShape(state) {
  const bad = (m) => err('ESTATE', `state.json is malformed (${m}); refusing to continue instead of resetting counters`);
  const isFileRecord = (rec) => isPlainObject(rec) && typeof rec.path === 'string' &&
    typeof rec.sha256 === 'string' && nonNegInt(rec.bytes);
  if (!isPlainObject(state)) throw bad('not an object');
  if (state.version !== 1) throw bad('version must be 1');
  if (!isPlainObject(state.budget)) throw bad('budget must be an object');
  for (const k of ['calls', 'inputBytes', 'outputTokensReserved']) {
    if (!nonNegInt(state.budget[k])) throw bad(`budget.${k} must be a non-negative integer`);
  }
  if (!isPlainObject(state.nodes)) throw bad('nodes must be an object');
  for (const [id, n] of Object.entries(state.nodes)) {
    if (!isPlainObject(n)) throw bad(`nodes.${id} must be an object`);
    if (!nonNegInt(n.attempts) || !nonNegInt(n.repairs)) throw bad(`nodes.${id}.attempts/repairs must be non-negative integers`);
    if (!NODE_STATUSES.includes(n.status)) throw bad(`nodes.${id}.status is not a known status`);
    if (!Array.isArray(n.outputs)) throw bad(`nodes.${id}.outputs must be an array`);
    if (!n.outputs.every(isFileRecord)) throw bad(`nodes.${id}.outputs entries must be {path, bytes, sha256}`);
    for (const field of ['previousOutputs', 'partialOutputs']) {
      if (n[field] !== undefined && (!Array.isArray(n[field]) ||
          n[field].length > MAX_SEED_FILES || !n[field].every(isFileRecord))) {
        throw bad('invalid ' + field + ' ledger for ' + id);
      }
    }
    if (n.awaitingInputs !== undefined && n.awaitingInputs !== true) throw bad('invalid input recheck for ' + id);
    if (n.seededFrom !== undefined && (typeof n.seededFrom !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(n.seededFrom) ||
        !Array.isArray(n.seedFiles) || n.seedFiles.length > MAX_SEED_FILES || !n.seedFiles.every(isFileRecord))) {
      throw bad(`nodes.${id} has an invalid draft ledger`);
    }
    if (n.calls !== undefined && !Array.isArray(n.calls)) throw bad(`nodes.${id}.calls must be an array`);
    if (n.inputDigest !== undefined && typeof n.inputDigest !== 'string') throw bad(`nodes.${id}.inputDigest must be a string`);
  }
}

// Adapter-supplied per-role system prompts. They are trusted input from outside the plan,
// they are counted in the input budget, and they are part of the resume fingerprint.
function normalizeSystemPrompts(v) {
  if (v === undefined || v === null) return null;
  if (!isPlainObject(v)) throw err('EINVALIDOPTIONS', 'options.systemPrompts must be an object');
  for (const k of Object.keys(v)) {
    if (!ROLES.includes(k)) throw err('EINVALIDOPTIONS', `options.systemPrompts has unsupported role "${k}"`);
  }
  const out = {};
  for (const r of ROLES) {
    if (!Object.prototype.hasOwnProperty.call(v, r)) continue;
    const s = v[r];
    if (typeof s !== 'string' || s.trim() === '') throw err('EINVALIDOPTIONS', `options.systemPrompts.${r} must be a non-empty string`);
    if (s.length > 8000) throw err('EINVALIDOPTIONS', `options.systemPrompts.${r} is too long`);
    out[r] = s;
  }
  return out;
}

// Keep provider usage metadata for later token accounting; the parent summary stays short.
function persistableUsage(usage) {
  if (usage === undefined || usage === null) return null;
  let copy;
  try {
    copy = JSON.parse(JSON.stringify(usage));
  } catch {
    return { note: 'usage was not JSON-serializable' };
  }
  const text = JSON.stringify(copy);
  if (text.length <= 4000) return copy;
  return { note: 'usage too large to persist', keys: Object.keys(usage).slice(0, 32), chars: text.length };
}

function truncate(s, n) {
  const str = String(s ?? '');
  if (n <= 0) return '';
  return str.length <= n ? str : str.slice(0, n - 1) + '\u2026';
}

function nowIso() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------- limits / roles

export function normalizeLimits(limits) {
  const src = limits === undefined || limits === null ? {} : limits;
  if (!isPlainObject(src)) throw err('EINVALIDLIMITS', 'limits must be an object');
  for (const k of Object.keys(src)) {
    if (!LIMIT_KEYS.includes(k)) throw err('EINVALIDLIMITS', `limits has unsupported field "${k}"`);
  }
  const out = {};
  for (const k of LIMIT_KEYS) {
    const v = Object.prototype.hasOwnProperty.call(src, k) ? src[k] : DEFAULT_LIMITS[k];
    const min = k === 'maxRepairs' ? 0 : 1;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) {
      throw err('EINVALIDLIMITS', `limits.${k} must be an integer >= ${min}`);
    }
    out[k] = v;
  }
  if (out.maxRepairs > 5) throw err('EINVALIDLIMITS', 'limits.maxRepairs must be between 0 and 5');
  if (out.testTimeoutMs > 2147483647) throw err('EINVALIDLIMITS', 'limits.testTimeoutMs exceeds the timer range');
  return out;
}

function normalizeRoles(roles) {
  if (roles === undefined || roles === null) return null;
  if (!isPlainObject(roles)) throw err('EINVALIDROLES', 'roles must be an object');
  for (const k of Object.keys(roles)) {
    if (!ROLES.includes(k)) throw err('EINVALIDROLES', `roles has unsupported field "${k}"`);
  }
  const out = {};
  for (const r of ROLES) {
    const v = roles[r];
    if (!isPlainObject(v)) throw err('EINVALIDROLES', `roles.${r} must be an object with provider and model`);
    for (const k of Object.keys(v)) {
      if (k !== 'provider' && k !== 'model') throw err('EINVALIDROLES', `roles.${r} has unsupported field "${k}"`);
    }
    if (typeof v.provider !== 'string' || v.provider.trim() === '') throw err('EINVALIDROLES', `roles.${r}.provider must be a non-empty string`);
    if (typeof v.model !== 'string' || v.model.trim() === '') throw err('EINVALIDROLES', `roles.${r}.model must be a non-empty string`);
    out[r] = { provider: v.provider, model: v.model };
  }
  return out;
}

// ---------------------------------------------------------------- plan validation

function normalizePlan(plan, limits, { legacy = false } = {}) {
  assertObject(plan, 'plan');
  assertNoExtra(plan, ['version', 'name', 'sharedContract', 'tasks'], 'plan');
  if (plan.version !== 1) throw invalidPlan('plan.version must be 1');
  if (typeof plan.name !== 'string' || plan.name.trim() === '') throw invalidPlan('plan.name must be a non-empty string');
  if (plan.name.length > 200) throw invalidPlan('plan.name is too long');
  const contract = plan.sharedContract;
  if (contract !== undefined && (typeof contract !== 'string' || !contract.isWellFormed() || contract.includes('\0') ||
      (contract.length > MAX_SHARED_CONTRACT_CHARS && [...contract].length > MAX_SHARED_CONTRACT_CHARS))) {
    throw invalidPlan(`plan.sharedContract must be UTF-8 text of at most ${MAX_SHARED_CONTRACT_CHARS} characters`);
  }
  const sharedContract = contract?.trim();
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) throw invalidPlan('plan.tasks must be a non-empty array');
  if (plan.tasks.length > limits.maxNodes) {
    throw invalidPlan(`plan has ${plan.tasks.length} tasks, maxNodes is ${limits.maxNodes}`);
  }

  const ids = new Set();
  const tasks = [];
  plan.tasks.forEach((raw, i) => {
    const where = `tasks[${i}]`;
    assertObject(raw, where);
    assertNoExtra(raw, ['id', 'role', 'instruction', 'dependsOn', 'inputs', 'outputs', 'requireTest', 'testCommand'], where);
    if (raw.requireTest !== undefined && (typeof raw.requireTest !== 'boolean' || raw.role !== 'code')) {
      throw invalidPlan(`${where}.requireTest must be a boolean on a code task`);
    }
    let testCommand;
    if (raw.testCommand !== undefined) {
      const label = `${where}.testCommand`;
      assertObject(raw.testCommand, label);
      assertNoExtra(raw.testCommand, ['command', 'args'], label);
      const { command, args } = raw.testCommand;
      if (raw.role !== 'code' || !['python', 'pytest'].includes(command) || !Array.isArray(args) ||
          args.length > 32 || args.some((arg) => typeof arg !== 'string' || arg.length > 1024 || arg.includes('\0'))) {
        throw invalidPlan(`${label} requires a code task and python or pytest with a bounded string argument array`);
      }
      // Preserve the serialized command in historic fingerprints. Execution uses the normalized command.
      testCommand = legacy ? { command, args: [...args] } : normalizeTestCommand(command, args, label);
    }
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id) || (!legacy && RESERVED_RE.test(raw.id))) {
      throw invalidPlan(`${where}.id must start with a lowercase letter and contain only a-z, 0-9 and "-", max 32 chars`);
    }
    const key = raw.id.toLowerCase();
    if (ids.has(key)) throw invalidPlan(`duplicate task id "${raw.id}"`);
    ids.add(key);
    if (!ROLES.includes(raw.role)) throw invalidPlan(`${where}.role "${String(raw.role)}" is not one of ${ROLES.join(', ')}`);
    if (typeof raw.instruction !== 'string' || raw.instruction.trim() === '') {
      throw invalidPlan(`${where}.instruction must be a non-empty string`);
    }
    if (raw.instruction.length > MAX_INSTRUCTION_CHARS) throw invalidPlan(`${where}.instruction is too long`);

    const dependsOn = raw.dependsOn === undefined ? [] : raw.dependsOn;
    if (!Array.isArray(dependsOn)) throw invalidPlan(`${where}.dependsOn must be an array`);
    if (dependsOn.length > limits.maxNodes) throw invalidPlan(`${where}.dependsOn is too long`);
    const depSeen = new Set();
    for (const d of dependsOn) {
      if (typeof d !== 'string' || !ID_RE.test(d)) throw invalidPlan(`${where}.dependsOn has an invalid task id`);
      if (d === raw.id) throw invalidPlan(`${where} must not depend on itself`);
      if (depSeen.has(d)) throw invalidPlan(`${where}.dependsOn contains "${d}" twice`);
      depSeen.add(d);
    }

    if (!Array.isArray(raw.outputs) || raw.outputs.length === 0) throw invalidPlan(`${where}.outputs must be a non-empty array`);
    if (raw.outputs.length > 16) throw invalidPlan(`${where}.outputs has too many entries`);
    const outSeen = new Set();
    const outputs = raw.outputs.map((o, j) => {
      const ow = `${where}.outputs[${j}]`;
      assertObject(o, ow);
      assertNoExtra(o, ['path', 'format', 'mustContain', 'fromScratch', 'presentationOnly'], ow);
      const p = normalizeRelPath(o.path, `${ow}.path`);
      const pk = p.toLowerCase();
      if (!legacy && BINARY_OUTPUT_RE.test(p)) throw invalidPlan(`${ow}.path "${p}"。 ${TEXT_OUTPUT_RULE}`);
      if (!legacy && (/[<>|"*?\x7f]/u.test(p) || pk.split('/').includes('.formation') ||
          pk.split('/')[0] === '.sandbox_evidence.json')) {
        throw invalidPlan(`${ow}.path is reserved or has unsupported characters: "${p}"`);
      }
      for (const prior of outSeen) {
        if (pk === prior) throw invalidPlan(`${where} declares output "${p}" twice (paths are compared case-insensitively)`);
        if (pk.startsWith(prior + '/') || prior.startsWith(pk + '/')) {
          throw invalidPlan(`${where} has a file/directory output conflict between "${prior}" and "${p}"`);
        }
      }
      outSeen.add(pk);
      const format = o.format === undefined ? 'text' : o.format;
      if (!FORMATS.includes(format)) throw invalidPlan(`${ow}.format must be one of ${FORMATS.join(', ')}`);
      let mustContain = [];
      if (o.mustContain !== undefined) {
        if (!Array.isArray(o.mustContain)) throw invalidPlan(`${ow}.mustContain must be an array of strings`);
        if (o.mustContain.length > 20) throw invalidPlan(`${ow}.mustContain has too many entries`);
        mustContain = o.mustContain.map((m, k) => {
          if (typeof m !== 'string' || m.length === 0) throw invalidPlan(`${ow}.mustContain[${k}] must be a non-empty string`);
          if (m.length > 200) throw invalidPlan(`${ow}.mustContain[${k}] is too long`);
          return m;
        });
      }
      if (o.presentationOnly !== undefined &&
          (o.presentationOnly !== true || raw.role !== 'code' || format !== 'text' || !/\.md$/i.test(p) || o.fromScratch !== undefined)) {
        throw invalidPlan(`${ow}.presentationOnly is supported for direct Markdown outputs of code tasks`);
      }
      if (o.fromScratch === undefined) return { path: p, format, mustContain, ...(o.presentationOnly && { presentationOnly: true }) };
      if (raw.role !== 'code') throw invalidPlan(`${ow}.fromScratch requires a code task`);
      const fromScratch = normalizeRelPath(o.fromScratch, `${ow}.fromScratch`);
      if (/[<>|"*?\x7f]/u.test(fromScratch) || fromScratch.split('/').some((s) => s.toLowerCase() === '.sandbox-tests')) {
        throw invalidPlan(`${ow}.fromScratch must be a file path relative to the test batch`);
      }
      if (!legacy) sandboxFilePath(fromScratch, `${ow}.fromScratch`);
      return { path: p, format, mustContain, fromScratch };
    });
    if (raw.role === 'code' && outputs.some((o) => o.fromScratch !== undefined)) {
      const sources = outputs.flatMap((o) => o.fromScratch === undefined ? [] : [o.fromScratch.toLowerCase()]);
      if (sources.some((p) => sources.some((other) => other.startsWith(p + '/')))) {
        throw invalidPlan(`${where} has a file/directory conflict among fromScratch paths`);
      }
    }

    const inputsIn = raw.inputs === undefined ? [] : raw.inputs;
    if (!Array.isArray(inputsIn)) throw invalidPlan(`${where}.inputs must be an array`);
    if (inputsIn.length > 32) throw invalidPlan(`${where}.inputs has too many entries`);
    const inputs = inputsIn.map((inp, j) => {
      const iw = `${where}.inputs[${j}]`;
      assertObject(inp, iw);
      if (inp.from === 'workspace') {
        assertNoExtra(inp, ['from', 'path'], iw);
        const rel = normalizeRelPath(inp.path, `${iw}.path`);
        if (!legacy && rel.toLowerCase().split('/').includes('.formation')) {
          throw invalidPlan(`${iw}.path cannot read internal .formation files`);
        }
        return { from: 'workspace', path: rel };
      }
      if (inp.from === 'task') {
        assertNoExtra(inp, ['from', 'path', 'task'], iw);
        if (typeof inp.task !== 'string' || !ID_RE.test(inp.task)) throw invalidPlan(`${iw}.task must be a task id`);
        const p = normalizeRelPath(inp.path, `${iw}.path`);
        return { from: 'task', path: p, task: inp.task };
      }
      throw invalidPlan(`${iw}.from must be "workspace" or "task"`);
    });
    const presentation = outputs.filter((output) => output.presentationOnly).map((output) => output.path.toLowerCase());
    if (inputs.some(({ path: inputPath }) => presentation.includes(inputPath.toLowerCase()))) {
      throw invalidPlan(`${where} cannot declare a presentationOnly output as an input of the same task`);
    }

    tasks.push({ id: raw.id, role: raw.role, instruction: raw.instruction, dependsOn: [...dependsOn], inputs, outputs,
      ...(raw.requireTest !== undefined && { requireTest: raw.requireTest }),
      ...(testCommand && { testCommand }),
    });
  });

  // ids must exist, task inputs must come from direct dependencies and declared outputs
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      const dep = byId.get(d);
      if (!dep) throw invalidPlan(`task "${t.id}" depends on unknown task "${d}"`);
    }
    for (const inp of t.inputs) {
      if (inp.from !== 'task') continue;
      if (!t.dependsOn.includes(inp.task)) throw invalidPlan(`task "${t.id}" input from "${inp.task}" which is not a direct dependency`);
      const dep = byId.get(inp.task);
      if (!dep.outputs.some((o) => o.path.toLowerCase() === inp.path.toLowerCase())) {
        throw invalidPlan(`task "${t.id}" input "${inp.path}" is not a declared output of "${inp.task}"`);
      }
    }
  }

  // cycle check (DFS)
  const color = new Map();
  const visit = (id, stack) => {
    const c = color.get(id);
    if (c === 1) throw invalidPlan(`dependency cycle: ${[...stack, id].join(' -> ')}`);
    if (c === 2) return;
    color.set(id, 1);
    for (const d of byId.get(id).dependsOn) visit(d, [...stack, id]);
    color.set(id, 2);
  };
  for (const t of tasks) visit(t.id, []);

  return { version: 1, name: plan.name, ...(sharedContract && { sharedContract }), tasks };
}

export function buildTaskPrompt(planName, task, parts, repairFeedback = '', humanGuidance = '', sharedContract = '') {
  const lines = [
    `PLAN: ${planName}`,
    `TASK: ${task.id}`,
    `ROLE: ${task.role}`,
    'INSTRUCTION:',
    task.instruction,
  ];
  if (sharedContract) lines.push('', 'SHARED CONTRACT (applies to all tasks):', sharedContract);
  lines.push('', `INPUTS: ${parts.length}`);
  for (const p of parts) {
    lines.push(`<<<${p.label}>>>`, p.text, '<<<END>>>');
  }
  if (repairFeedback) {
    lines.push('');
    lines.push('REVIEW_REPAIR_FEEDBACK (apply the listed fixes to this task; preserve unaffected content):');
    lines.push(repairFeedback);
  }
  if (humanGuidance) lines.push('', 'HUMAN GUIDANCE (user direction for this resume):', humanGuidance);
  lines.push('');
  lines.push(
    'OUTPUTS_JSON: ' +
      JSON.stringify(task.outputs.map((o) => ({ path: o.path, format: o.format, mustContain: o.mustContain }))),
  );
  lines.push(
    'Reply with exactly one JSON object: {"summary":string,"files":[{"path":string,"content":string} | {"path":string,"edits":[{"old_text":string,"new_text":string}]} | {"path":string,"unchanged":true}]}.'
  );
  lines.push(
    'Use "edits" for exact unique replacements against a supplied draft or workspace input. Use "unchanged":true to retain a supplied draft or workspace input byte-for-byte. Use "content" for new files or full rewrites.'
  );
  lines.push('files must contain exactly these paths, once each: ' + task.outputs.map((o) => o.path).join(', '));
  return lines.join('\n');
}

export async function preflightPlanInputs(validatedPlan, { root, limits, systemPrompts, sandboxModel, inheritedNodes = {} } = {}) {
  const lim = normalizeLimits(limits);
  const sysPrompts = { ...ROLE_SYSTEM, ...(systemPrompts || {}) };
  const rootReal = await fs.realpath(path.resolve(root));
  let totalKnownInputBytes = 0;
  for (const task of validatedPlan.tasks) {
    if (inheritedNodes[task.id]) continue; // A verified inherited task makes no model request.
    const parts = [];
    const fileSizes = [];
    const sandbox = sandboxModel && task.role === 'code';
    const upstream = new Map();
    let inlineBytes = 0;
    for (const inp of task.inputs || []) {
      if (inp.from === 'task') {
        const record = inheritedNodes[inp.task]?.outputs.find((o) => o.path.toLowerCase() === inp.path.toLowerCase());
        parts.push({ label: `task:${inp.task}:${inp.path}`, text: '' });
        if (!sandbox) {
          if (record) inlineBytes += record.bytes;
          else {
            const files = upstream.get(inp.task) || new Map();
            const key = inp.path.toLowerCase();
            files.set(key, (files.get(key) || 0) + 1);
            upstream.set(inp.task, files);
          }
        }
        continue;
      }
      const target = path.resolve(rootReal, inp.path);
      if (!inside(rootReal, target)) {
        throw err('EINPUTPATH', `task "${task.id}": workspace input "${inp.path}" escapes root`);
      }
      let real;
      try {
        real = await fs.realpath(target);
      } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
          throw err('EINPUTMISSING', `task "${task.id}": workspace input not found: ${inp.path}`);
        }
        throw err('EINPUTREAD', `task "${task.id}": cannot access workspace input "${inp.path}": ${e.message}`);
      }
      if (!inside(rootReal, real)) {
        throw err('EINPUTPATH', `task "${task.id}": workspace input "${inp.path}" resolves outside root`);
      }
      let st;
      try {
        st = await fs.stat(real);
      } catch (e) {
        throw err('EINPUTREAD', `task "${task.id}": cannot stat workspace input "${inp.path}": ${e.message}`);
      }
      if (!st.isFile()) {
        throw err('EINPUTPATH', `task "${task.id}": workspace input is not a file: ${inp.path}`);
      }
      if (st.size > lim.maxInputBytesPerCall) {
        throw err(
          'EINPUTTOOBIG',
          `task "${task.id}": workspace input "${inp.path}" is ${st.size} bytes (exceeds maxInputBytesPerCall=${lim.maxInputBytesPerCall}); slice/trim it into _work/ before locking`
        );
      }
      let buf;
      try {
        buf = await fs.readFile(real);
      } catch (e) {
        throw err('EINPUTREAD', `task "${task.id}": cannot read workspace input "${inp.path}": ${e.message}`);
      }
      fileSizes.push(`${inp.path}=${st.size}B`);
      parts.push({ label: `workspace:${inp.path}`, text: buf.toString('utf8'), bytes: buf });
    }
    for (const files of upstream.values()) {
      // Prompts can reference the same output more than once. Budget its bytes for each reference.
      let remaining = lim.maxTaskArtifactBytes;
      for (const repeats of [...files.values()].sort((a, b) => b - a)) {
        const reserved = Math.min(remaining, lim.maxArtifactBytes);
        inlineBytes += reserved * repeats;
        remaining -= reserved;
      }
    }
    const system = sysPrompts[task.role] || ROLE_SYSTEM[task.role];
    const { name, sharedContract } = validatedPlan;
    const callBytes = sandbox
      ? (await import('./sandbox_agent.mjs')).estimateSandboxInputBytes(name, task, parts, lim, sandboxModel, sharedContract)
      : Buffer.byteLength(system + buildTaskPrompt(name, task, parts, '', '', sharedContract), 'utf8') + inlineBytes;
    if (callBytes > lim.maxInputBytesPerCall) {
      throw err(
        'EINPUTPERCALL',
        `task "${task.id}": first-call input ${inlineBytes ? 'estimate (including up to ' + inlineBytes + ' bytes of inline upstream artifacts)' : 'size'} is ${callBytes} bytes (maxInputBytesPerCall=${lim.maxInputBytesPerCall}; workspace files: ${fileSizes.join(', ') || 'none'}). Reduce inputs or split the task.`
      );
    }
    totalKnownInputBytes += callBytes;
  }
  if (totalKnownInputBytes > lim.maxTotalInputBytes) {
    throw err(
      'EINPUTTOTAL',
      `plan total known first-call inputs = ${totalKnownInputBytes} bytes (exceeds maxTotalInputBytes=${lim.maxTotalInputBytes})`
    );
  }
  return { totalKnownInputBytes };
}

export function validatePlan(plan, limits, roles, options) {
  const lim = normalizeLimits(limits);
  if (roles !== undefined) normalizeRoles(roles);
  return normalizePlan(plan, lim, options);
}

export function getPlanWarnings(plan) {
  const warnings = [];
  const topDir = (file) => (file.includes('/') ? file.split('/')[0].toLowerCase() : '.');
  for (const task of plan.tasks) {
    if (task.role !== 'code') continue;
    if (task.outputs.length > 5) {
      warnings.push(`节点 ${task.id} 声明了 ${task.outputs.length} 项输出，建议拆成串联节点，将代码修改与单测、实验运行与数据提交分开。`);
    }
    const directData = task.outputs.filter((o) => !o.fromScratch && /\.(?:csv|tsv|jsonl?|txt|md|svg)$/i.test(o.path) && !o.presentationOnly);
    if (requiresSandboxTest(task) && directData.length) {
      warnings.push(`必测节点 ${task.id} 的 ${directData.map((o) => o.path).join('、')} 当前声明为直接写入。如果这些文件由脚本生成，请为每项声明 fromScratch，脚本写入 os.environ["FORMATION_TEST_OUTPUT_DIR"]，通过测试后由宿主采集。`);
    }
    const inputDirs = new Set(task.inputs.filter((input) => input.from === 'workspace').map((input) => topDir(input.path)));
    const outputDirs = new Set(task.outputs.map((output) => topDir(output.path)));
    if (inputDirs.size && outputDirs.size && ![...outputDirs].some((dir) => inputDirs.has(dir))) {
      warnings.push(`节点 ${task.id} 的工作区输入顶层目录（${[...inputDirs].join('、')}）与声明输出顶层目录（${[...outputDirs].join('、')}）无交集，可能存在路径映射错位。请核对目录布局，并在任务说明中写明对应关系。`);
    }
  }
  if (plan.tasks.length < 2) return warnings;
  if (!plan.sharedContract) {
    warnings.push('多节点计划缺少 plan.sharedContract。请统一约定共享文件名、图表标签归属、统计口径、表格列头以及格式和分辨率门槛。');
  }
  const assemblyId = /(?:^|-)(?:assemble|assembly|merge|aggregate|integrate|compile|template|summary|consolidate|qa|quality|validate|verify)(?:-|$)/;
  const assemblyInstruction = /装配|组装|拼装|汇总|整合|合并|主模板|总模板|主稿|主文件|编译整篇|质检|验收脚本|跨节点验收|\b(?:assemble|merge|aggregate|consolidate|(?:main|master|latex|ieee|report|document|paper) template|compile the (?:full|final) (?:report|document)|qa|quality (?:assurance|checks?)|cross[- ]task validation|validate upstream)\b/i;
  const verification = '请在 dependsOn 和 inputs 中接入对应的真实上游文件，按锁定计划覆盖所需文件、文件名、标签归属和数量；合成夹具仅用来补充边界测试。';
  for (const task of plan.tasks) {
    if (!assemblyId.test(task.id) && !assemblyInstruction.test(task.instruction)) continue;
    const text = task.instruction.toLowerCase();
    const missing = plan.tasks.filter((upstream) => upstream.id !== task.id).flatMap((upstream) => upstream.outputs
      .filter((out) => text.includes(out.path.toLowerCase()) && !task.inputs.some((input) =>
        input.from === 'task' && input.task === upstream.id && input.path.toLowerCase() === out.path.toLowerCase()))
      .map((out) => `${upstream.id}/${out.path}`));
    if (missing.length) {
      warnings.push(`节点 ${task.id} 提及未接入的上游产物 ${missing.join('、')}。${verification}`);
    } else if (!task.inputs.some((input) => input.from === 'task')) {
      warnings.push(`节点 ${task.id} 涉及装配、模板、汇总或质检，但未接入其他节点的产物。${verification}`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------- state io

async function readJsonIfExists(file) {
  try {
    return { exists: true, data: JSON.parse(await fs.readFile(file, 'utf8')) };
  } catch (e) {
    if (e.code === 'ENOENT') return { exists: false, data: null };
    throw e;
  }
}

// ---------------------------------------------------------------- response validation

function checkSvg(content) {
  const malformed = () => accept('SVG rejected: expected well-formed XML with a single <svg> root');
  const reasons = [];
  const xmlText = /^[^&]*(?:&(?:amp|lt|gt|apos|quot|#\d+|#x[\da-fA-F]+);[^&]*)*$/;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(content)) throw malformed();
  // Allow the standard SVG 1.1 declaration emitted by matplotlib. Custom DTDs are unavailable.
  const prefix = /^\uFEFF?(?:<\?xml\s+version\s*=\s*(?:"1\.[01]"|'1\.[01]')(?:\s+encoding\s*=\s*(?:"UTF-8"|'UTF-8'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>)?/i;
  const doctype = /<!DOCTYPE\s+svg\s+PUBLIC\s+"-\/\/W3C\/\/DTD SVG 1\.1\/\/EN"\s+"http:\/\/www\.w3\.org\/Graphics\/SVG\/1\.1\/DTD\/svg11\.dtd"\s*>/y;
  const token = /<!--([\s\S]*?)-->|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\p{L}_][\p{L}\p{N}_.:-]*)|([^<]+)/uy;
  const attr = /[ \t\r\n]+([\p{L}_][\p{L}\p{N}_.:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/uy;
  const tail = /[ \t\r\n]*(\/?>)/y;
  const open = [];
  let root = false;
  let hasDoctype = false;
  let index = content.match(prefix)[0].length;
  while (index < content.length) {
    token.lastIndex = index;
    const match = token.exec(content);
    if (!match) {
      doctype.lastIndex = index;
      if (root || hasDoctype || !doctype.test(content)) throw malformed();
      index = doctype.lastIndex;
      hasDoctype = true;
      continue;
    }
    const [, comment, cdata, close, name, plain] = match;
    index = token.lastIndex;
    if (comment !== undefined) {
      if (comment.includes('--') || comment.endsWith('-')) throw malformed();
    } else if (cdata !== undefined) {
      if (!open.length) throw malformed();
    } else if (plain !== undefined) {
      if (open.length ? !xmlText.test(plain) || plain.includes(']]>') : /[^ \t\r\n]/.test(plain)) throw malformed();
    } else {
      if (!close && !open.length) {
        if (root || name !== 'svg') throw malformed();
        root = true;
      }
      const attrs = new Set();
      if (!close) {
        if (/(?:^|:)(?:script|foreignObject)$/i.test(name)) reasons.push(name + ' element');
        attr.lastIndex = index;
        let next;
        while ((next = attr.exec(content))) {
          const [, key, double, single] = next;
          const value = double ?? single;
          if (attrs.has(key) || !xmlText.test(value)) throw malformed();
          attrs.add(key);
          if (/(?:^|:)on[a-z]+$/i.test(key)) reasons.push('inline event handler attribute');
          if (/(?:^|:)href$/i.test(key)) {
            const decoded = value.replace(/&#(x[\da-f]+|\d+);/gi, (_, entity) => {
              const code = entity[0].toLowerCase() === 'x' ? Number.parseInt(entity.slice(1), 16) : Number(entity);
              if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw malformed();
              return String.fromCodePoint(code);
            });
            if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(decoded.replace(/[\t\r\n]/g, '').trim())) reasons.push('external href');
          }
          index = attr.lastIndex;
        }
      }
      tail.lastIndex = index;
      const end = tail.exec(content)?.[1];
      if (!end || (close && (end !== '>' || open.pop() !== name))) throw malformed();
      index = tail.lastIndex;
      if (!close && end === '>') open.push(name);
    }
  }
  if (!root || open.length) throw malformed();
  if (reasons.length) throw accept(`SVG rejected: ${[...new Set(reasons)].join(', ')}`);
}

const WRITE_DASH_RE = /——|--(?![a-zA-Z0-9-])/;
const WRITE_DEFENSIVE_RE =
  /不能证明|不足以说明|不代表|不等于|不意味着|不能确认|不保证|不能承诺|尚不能|无法证明|更准确地说|需要注意的是|尚待|仍需|暂定|仅作为|仅用于|只能说明|在一定程度上/;
const WRITE_UNNUMBERED_RE = /见下图|见上图|如下图所示|如图所示|见下表|如表所示|见下式|见上式|如下式所示/;

function checkWriteChineseRedlines(filePath, content) {
  if (!/\.(md|txt|tex|rst)$/i.test(filePath) || !/[\u4e00-\u9fff]/.test(content)) return;
  const hits = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length && hits.length < 6; i++) {
    const raw = lines[i];
    if (raw.trim().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const cleaned = raw.replace(/`[^`]*`/g, '');
    const m1 = cleaned.match(WRITE_DASH_RE);
    if (m1) hits.push(`L${i + 1} 破折号 "${m1[0]}"`);
    const m2 = cleaned.match(WRITE_DEFENSIVE_RE);
    if (m2) hits.push(`L${i + 1} 防御性表达 "${m2[0]}"`);
    const m3 = cleaned.match(WRITE_UNNUMBERED_RE);
    if (m3) hits.push(`L${i + 1} 无编号引用 "${m3[0]}"`);
  }
  if (hits.length > 0) {
    throw accept(`中文写作硬红线违规（${filePath}）：${hits.join('；')}。请删除破折号、防御性表达并补全图表/公式编号后重输出。`);
  }
}

function checkPythonSyntax(filePath, content, strict = false) {
  return new Promise((resolve, reject) => {
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(pyBin, ['-I', '-S', '-c', 'import sys, ast; ast.parse(sys.stdin.buffer.read().decode("utf-8-sig"))'], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      if (strict) reject(accept(`Python syntax check timed out for "${filePath}"`));
      else resolve();
    }, 3000);
    child.stderr.on('data', (d) => {
      if (stderr.length < 1000) stderr += d.toString('utf8');
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      clearTimeout(timer);
      if (strict) reject(accept(`Python syntax check unavailable for "${filePath}": ${e.message}`));
      else resolve();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = stderr.trim().split(/\r?\n/).slice(-3).join(' | ') || `exit ${code}`;
        reject(accept(`Python syntax error in "${filePath}": ${msg}`));
        return;
      }
      resolve();
    });
    try {
      child.stdin.write(content, 'utf8');
      child.stdin.end();
    } catch {
      /* handled by close/error */
    }
  });
}

function parseJsonObjectLoose(text) {
  const s = text.trim();
  try {
    return JSON.parse(s);
  } catch {
    /* try fenced block */
  }
  const fenced = s.match(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      /* try outer braces */
    }
  }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(s.slice(start, end + 1));
  }
  throw new Error('not valid JSON');
}

export function applySearchReplaceEdits(filePath, baseText, edits) {
  if (typeof baseText !== 'string') {
    throw accept(`reply file "${filePath}" uses "edits" without a workspace input or previous draft as a baseline; use "content" for new files`);
  }
  if (!Array.isArray(edits) || edits.length === 0) {
    throw accept(`reply file "${filePath}" edits must be a non-empty array`);
  }
  // Match LF and CRLF equivalently, then splice the original bytes outside the matched range.
  let cur = baseText;
  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i];
    if (!isPlainObject(ed) || typeof ed.old_text !== 'string' || typeof ed.new_text !== 'string') {
      throw accept(`reply file "${filePath}" edits[${i}] must have string old_text and new_text`);
    }
    const oldNorm = ed.old_text.replace(/\r\n/g, '\n');
    const newNorm = ed.new_text.replace(/\r\n/g, '\n');
    if (oldNorm.length === 0) {
      throw accept(`reply file "${filePath}" edits[${i}].old_text must be non-empty`);
    }
    const normalized = cur.replace(/\r\n/g, '\n');
    const first = normalized.indexOf(oldNorm);
    if (first === -1) {
      throw accept(`reply file "${filePath}" edits[${i}].old_text not found in baseline file`);
    }
    if (normalized.indexOf(oldNorm, first + 1) !== -1) {
      throw accept(`reply file "${filePath}" edits[${i}].old_text matched multiple places; include more surrounding context`);
    }
    const end = first + oldNorm.length;
    let removed = 0;
    let beforeStart = 0;
    for (const match of cur.matchAll(/\r\n/g)) {
      const offset = match.index - removed;
      if (offset >= end) break;
      removed++;
      if (offset < first) beforeStart++;
    }
    const startInFile = first + beforeStart;
    const endInFile = end + removed;
    const lineEnding = /\r?\n/.exec(cur.slice(startInFile, endInFile))?.[0] ?? /\r?\n/.exec(cur)?.[0] ?? '\n';
    cur = cur.slice(0, startInFile) + newNorm.replace(/\n/g, lineEnding) + cur.slice(endInFile);
  }
  return cur;
}

export async function validateOutput(o, content, role, limits, strictPython = false) {
  if (!content.length) throw accept(`reply file "${o.path}" is empty`);
  if (!content.isWellFormed() || content.includes('\0')) throw accept(`output "${o.path}" must be well-formed UTF-8 text`);
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > limits.maxArtifactBytes) throw accept(`reply file "${o.path}" is ${bytes} bytes, maxArtifactBytes is ${limits.maxArtifactBytes}`);
  if (o.format === 'json') {
    try {
      JSON.parse(content);
    } catch {
      throw accept(`output "${o.path}" declares format json but content is not valid JSON`);
    }
  } else if (o.format === 'svg') {
    checkSvg(content);
  } else if (o.format === 'python' || (strictPython && /\.py$/i.test(o.path))) {
    await checkPythonSyntax(o.path, content, strictPython);
  }
  if (role === 'write') checkWriteChineseRedlines(o.path, content);
  if (/\.tex$/i.test(o.path)) {
    const issues = checkTexFile(content);
    if (issues.length) throw accept('LaTeX ' + o.path + ': ' +
      issues.slice(0, 5).map(({ line, message }) => 'L' + line + ' ' + message).join(' '));
  }
  for (const needle of o.mustContain || []) {
    if (!content.includes(needle)) throw accept(`output "${o.path}" is missing required text ${JSON.stringify(needle)}`);
  }
  return { path: o.path, content, bytes };
}

async function validateResponse(text, task, limits, baseTexts, unchangedTexts, onDrafts) {
  if (typeof text !== 'string' || text.trim() === '') throw accept('model returned no text');
  let obj;
  try {
    obj = parseJsonObjectLoose(text);
  } catch {
    throw accept('model reply is not valid JSON');
  }
  if (!isPlainObject(obj)) throw accept('model reply must be a JSON object');
  for (const k of Object.keys(obj)) if (k !== 'summary' && k !== 'files') throw accept(`model reply has unsupported field "${k}"`);
  if (typeof obj.summary !== 'string') throw accept('reply.summary must be a string');
  if (!Array.isArray(obj.files)) throw accept('reply.files must be an array');
  if (obj.files.length !== task.outputs.length) {
    throw accept(`reply has ${obj.files.length} files, task declares ${task.outputs.length}`);
  }
  const declared = new Map(task.outputs.map((o) => [o.path.toLowerCase(), o]));
  const files = new Map();
  let total = 0;
  for (const f of obj.files) {
    if (!isPlainObject(f)) throw accept('each reply file must be an object');
    for (const k of Object.keys(f)) if (!['path', 'content', 'edits', 'unchanged'].includes(k)) {
      throw accept(`reply file has unsupported field "${k}"`);
    }
    if (typeof f.path !== 'string') throw accept('reply file.path must be a string');
    const key = f.path.toLowerCase();
    const o = declared.get(key);
    if (!o) throw accept(`reply file path "${f.path}" is not a declared output of task "${task.id}"`);
    if (files.has(key)) throw accept(`reply file path "${f.path}" appears more than once`);
    const hasContent = f.content !== undefined;
    const hasEdits = f.edits !== undefined;
    const hasUnchanged = f.unchanged !== undefined;
    if (Number(hasContent) + Number(hasEdits) + Number(hasUnchanged) !== 1) {
      throw accept(`reply file "${o.path}" must specify exactly one of "content", "edits" or "unchanged"`);
    }
    let finalContent;
    if (hasUnchanged) {
      finalContent = unchangedTexts.get(key);
      if (f.unchanged !== true || finalContent === undefined) {
        throw accept('reply file "' + o.path + '" requires a supplied baseline for unchanged:true');
      }
    } else if (hasEdits) {
      const baseText = baseTexts ? baseTexts.get(key) : undefined;
      finalContent = applySearchReplaceEdits(o.path, baseText, f.edits);
    } else {
      if (typeof f.content !== 'string') throw accept(`reply file "${o.path}" content must be a string`);
      finalContent = f.content;
    }
    const bytes = Buffer.byteLength(finalContent);
    total += bytes;
    if (total > limits.maxTaskArtifactBytes) throw accept(`task artifacts total ${total} bytes, maxTaskArtifactBytes is ${limits.maxTaskArtifactBytes}`);
    if (bytes > limits.maxArtifactBytes || !finalContent.isWellFormed() || finalContent.includes('\0')) {
      await validateOutput(o, finalContent, task.role, limits);
    }
    files.set(key, { path: o.path, content: finalContent, bytes });
  }
  if (files.size !== task.outputs.length) throw accept('reply is missing declared outputs');
  onDrafts([...files.values()].filter(({ content }) => content.trim())
    .map(({ path, content: text }) => ({ path, text })));
  const problems = [];
  for (const [key, { content }] of files) {
    try {
      await validateOutput(declared.get(key), content, task.role, limits);
    } catch (error) {
      if (error.code !== 'EACCEPT') throw error;
      problems.push(error.message);
    }
  }
  if (problems.length) throw accept(truncate(problems.join('\n'), 4000));
  return { summary: truncate(obj.summary.trim(), 400), files };
}

// ---------------------------------------------------------------- runPlan

export function computeStateFingerprint({ plan, roles, limits, system }) {
  const normLimits = normalizeLimits(limits);
  const normRoles = normalizeRoles(roles);
  if (!normRoles) throw err('EINVALIDROLES', 'roles must define all five fixed roles');
  const normPlan = normalizePlan(plan, normLimits, { legacy: true });
  const normSystem = normalizeSystemPrompts(system) || {};
  return sha256(JSON.stringify({ plan: normPlan, roles: normRoles, limits: normLimits, system: normSystem }));
}

function pendingNode() {
  return { status: 'pending', attempts: 0, repairs: 0, summary: '', outputs: [], calls: [], startedAt: null, endedAt: null };
}

function newRunState(signature, fingerprint, runId = randomUUID()) {
  const createdAt = nowIso();
  return {
    version: 1, runId, fingerprint, ...signature, createdAt, updatedAt: createdAt, status: 'running',
    nodes: Object.fromEntries(signature.plan.tasks.map((task) => [task.id, pendingNode()])),
    budget: { calls: 0, inputBytes: 0, outputTokensReserved: 0 },
  };
}

function stateFingerprint(state, signature, fingerprint) {
  if (state.fingerprint === fingerprint) return fingerprint;
  const { testTimeoutMs, ...legacyLimits } = signature.limits;
  if (testTimeoutMs === DEFAULT_LIMITS.testTimeoutMs &&
      state.fingerprint === sha256(JSON.stringify({ ...signature, limits: legacyLimits }))) return state.fingerprint;
  throw err('EFINGERPRINT', 'state.json fingerprint does not match this plan/roles/limits/systemPrompts');
}

const inputHashEntry = (input, hash) => ({ from: input.from, task: input.task || '', path: input.path, sha256: hash });
const hashInputs = (entries, sharedContract) => sha256(JSON.stringify(
  sharedContract ? [...entries, { sharedContract }] : entries,
));

async function readWorkspaceInput(root, input, maxBytes) {
  const real = await fs.realpath(path.resolve(root, input.path)).catch((e) => {
    if (['ENOENT', 'ENOTDIR'].includes(e.code)) throw err('EINPUTMISSING', `workspace input not found: ${input.path}`);
    throw e;
  });
  if (!inside(root, real)) throw err('EINPUTPATH', `workspace input resolves outside root: ${input.path}`);
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw err('EINPUTPATH', `workspace input is not a file: ${input.path}`);
  if (stat.size > maxBytes) throw err('EINPUTTOOBIG', `workspace input exceeds the size limit: ${input.path}`);
  const bytes = await fs.readFile(real);
  if (bytes.length > maxBytes) throw err('EINPUTTOOBIG', `workspace input exceeds the size limit: ${input.path}`);
  return bytes;
}

function outputRecord(node, rel) {
  return node?.outputs?.find((o) => o.path.toLowerCase() === rel.toLowerCase());
}

export async function computeInputDigest(task, root, upstreamHash, maxBytes, sharedContract) {
  const entries = [];
  for (const input of task.inputs) {
    const hash = input.from === 'workspace' ? sha256(await readWorkspaceInput(root, input, maxBytes)) : await upstreamHash(input);
    if (!hash) throw err('EDEP', `dependency output "${input.task}/${input.path}" is unavailable`);
    entries.push(inputHashEntry(input, hash));
  }
  return hashInputs(entries, sharedContract);
}

export async function verifyTaskArtifacts(runDir, task, node, limits = DEFAULT_LIMITS) {
  if (node?.status !== 'completed' || !Array.isArray(node.outputs) || node.outputs.length !== task.outputs.length) {
    throw err('EUNFINISHED', `task "${task.id}" has no complete output ledger`);
  }
  const files = [];
  let total = 0;
  for (const output of task.outputs) {
    const record = outputRecord(node, output.path);
    if (!record || record.path !== output.path) throw err('EUNFINISHED', `missing output record "${task.id}/${output.path}"`);
    const buf = await readRegularFile(runDir, `tasks/${task.id}/${record.path}`, 'EHASH', limits.maxArtifactBytes);
    if (buf.length !== record.bytes || sha256(buf) !== record.sha256) {
      throw err('EHASH', `output hash or size changed: ${task.id}/${record.path}`);
    }
    total += buf.length;
    files.push({ record, buf });
  }
  if (total > limits.maxTaskArtifactBytes) throw err('EACCEPT', `task "${task.id}" exceeds maxTaskArtifactBytes`);
  return files;
}

export async function readTaskEvidence(runDir, taskId, hash) {
  if (!ID_RE.test(taskId)) throw err('EHASH', `invalid evidence task id: ${taskId}`);
  const evidence = await readRegularFile(runDir, `tasks/${taskId}/.sandbox_evidence.json`);
  if (sha256(evidence) !== hash) throw err('EHASH', `sandbox evidence hash mismatch: tasks/${taskId}/.sandbox_evidence.json`);
  return evidence;
}

function inheritanceContract(task) {
  return JSON.stringify({
    role: task.role, instruction: task.instruction, outputs: task.outputs, inputs: task.inputs,
    dependsOn: [...task.dependsOn].sort(),
    requireTest: Boolean(task.requireTest),
    testCommand: task.testCommand && normalizeTestCommand(task.testCommand.command, task.testCommand.args),
  });
}

async function readDraft(runDir, rel, maxBytes, expected) {
  try {
    const buf = await readRegularFile(runDir, rel, 'EHASH', maxBytes);
    const hash = sha256(buf);
    if (expected && (hash !== expected.sha256 || (expected.bytes !== undefined && buf.length !== expected.bytes))) return null;
    const text = seedDecoder.decode(buf);
    return text.trim() && !text.includes('\0') ? { buf, text, hash } : null;
  } catch {
    return null;
  }
}

async function sandboxDraft(runDir, task, output, checkpoint, maxBytes) {
  const key = output.path.toLowerCase();
  if (output.fromScratch !== undefined) {
    const verified = checkpoint?.verified?.[key];
    if (!/^\.sandbox-tests\/\.runs\/test-[A-Za-z0-9]+$/.test(verified?.batch ?? '') || !verified.sha256) return null;
    return readDraft(runDir, `sandbox/${task.id}/${verified.batch}/${output.fromScratch}`, maxBytes, verified);
  }
  const hash = checkpoint?.outputHashes?.[key];
  // An output path can also be a copied input. Require evidence of a write in that case.
  if (!hash && task.inputs.some((input) => filePathsConflict(input.path, output.path))) return null;
  const folder = output.presentationOnly ? 'sandbox-presentation' : 'sandbox';
  return readDraft(runDir, `${folder}/${task.id}/${output.path}`, maxBytes, hash && { sha256: hash });
}

async function collectTaskDrafts({ sourceRunDir, oldTask, oldNode, task, limits, sandbox }) {
  const unfinished = ['paused', 'failed', 'blocked'].includes(oldNode.status);
  const hasProducts = unfinished || oldNode.status === 'completed';
  const priorDrafts = new Map((oldNode.seededFrom ? oldNode.seedFiles : []).map((file) => [file.path.toLowerCase(), file]));
  if (!hasProducts && !priorDrafts.size) return [];
  const oldOutputs = new Map(oldTask.outputs.map((output) => [output.path.toLowerCase(), output]));
  const matches = task.outputs.map(({ path: rel }) => rel);
  const matchKeys = new Set(matches.map((rel) => rel.toLowerCase()));
  if (sandbox) {
    for (const [key, file] of new Map([...priorDrafts, ...oldOutputs])) {
      if (!matchKeys.has(key)) matches.push(file.path);
    }
  }
  const checkpoint = unfinished && oldTask.role === 'code'
    ? await readRegularFile(sourceRunDir, `sandbox/${task.id}/.sandbox_checkpoint.json`, 'EHASH', 256 * 1024)
      .then((buf) => JSON.parse(buf)).catch(() => null)
    : null;
  const records = [...oldNode.outputs, ...(Array.isArray(oldNode.partialOutputs) ? oldNode.partialOutputs : []),
    ...(oldNode.previousOutputs || [])];
  const files = [];
  let remaining = limits.maxTaskArtifactBytes;
  for (const rel of matches) {
    if (files.length >= MAX_SEED_FILES || remaining <= 0) break;
    const key = rel.toLowerCase();
    const output = hasProducts && oldOutputs.get(key);
    const prior = priorDrafts.get(key);
    if ((!output && !prior) || BINARY_OUTPUT_RE.test(rel) || task.inputs.some((input) => filePathsConflict(input.path, rel))) continue;
    if (!matchKeys.has(key) && task.outputs.some((out) => filePathsConflict(out.path, rel))) continue;
    if (files.some(({ record }) => filePathsConflict(record.path, rel))) continue;
    try {
      sandboxFilePath(rel, 'draft path');
      if (output) {
        sandboxFilePath(output.path, 'source draft path');
        if (output.fromScratch !== undefined) sandboxFilePath(output.fromScratch, 'source generated draft path');
      }
      if (prior) sandboxFilePath(prior.path, 'saved draft path');
    } catch {
      continue;
    }
    const maxBytes = Math.min(remaining, limits.maxArtifactBytes);
    let draft = unfinished && oldTask.role === 'code' && output
      ? await sandboxDraft(sourceRunDir, oldTask, output, checkpoint, maxBytes) : null;
    if (!draft && output) {
      const record = records.find((file) => file?.path === output.path);
      if (record || unfinished) draft = await readDraft(sourceRunDir, `tasks/${task.id}/${output.path}`, maxBytes, record);
    }
    if (!draft && prior) draft = await readDraft(sourceRunDir, `seeds/${task.id}/${prior.path}`, maxBytes, prior);
    if (!draft) continue;
    files.push({ record: { path: rel, bytes: draft.buf.length, sha256: draft.hash }, buf: draft.buf });
    remaining -= draft.buf.length;
  }
  return files;
}

export async function prepareInheritedState({
  root, sourceRunDir, sourceRunId, sourcePlan, sourceState, plan, roles, limits, system, runId, codeSandbox,
}) {
  const signature = { plan, roles: normalizeRoles(roles), limits, system: normalizeSystemPrompts(system) || {} };
  const state = newRunState(signature, sha256(JSON.stringify(signature)), runId);
  state.status = 'pending';
  const snapshots = new Map();
  const drafts = new Map();
  if (!sourceState) return { state, snapshots, drafts };
  assertStateShape(sourceState);
  const oldTasks = new Map(sourcePlan.tasks.map((task) => [task.id, task]));
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  const visited = new Set();
  const visit = async (task) => {
    if (visited.has(task.id)) return;
    visited.add(task.id);
    for (const id of task.dependsOn) await visit(tasks.get(id));
    if (task.dependsOn.some((id) => !snapshots.has(id))) return;
    const oldTask = oldTasks.get(task.id);
    const oldNode = sourceState.nodes[task.id];
    if (!oldTask || oldNode?.status !== 'completed') return;
    try {
      if (inheritanceContract(oldTask) !== inheritanceContract(task)) return;
      const inputDigest = await computeInputDigest(task, root, (input) =>
        snapshots.get(input.task).files.find(({ record }) => record.path.toLowerCase() === input.path.toLowerCase())?.record.sha256,
        limits.maxInputBytesPerCall, plan.sharedContract);
      if (inputDigest !== oldNode.inputDigest) return;
      const files = await verifyTaskArtifacts(sourceRunDir, task, oldNode, limits);
      const evidence = oldNode.sandboxEvidenceHash && await readTaskEvidence(sourceRunDir, task.id, oldNode.sandboxEvidenceHash);
      if (!evidence && (requiresSandboxTest(task) || oldNode.verification || oldNode.sandboxStats ||
          await fs.lstat(path.join(sourceRunDir, 'tasks', task.id, '.sandbox_evidence.json')).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
            return null;
          }))) return;
      snapshots.set(task.id, { files, evidence });
      Object.assign(state.nodes[task.id], {
        status: 'completed', inheritedFrom: sourceRunId, inputDigest, outputs: files.map(({ record }) => record),
        summary: oldNode.summary || '', endedAt: nowIso(),
        ...(evidence && { sandboxEvidenceHash: oldNode.sandboxEvidenceHash, verification: oldNode.verification }),
      });
    } catch {
      // Unverifiable old nodes and their dependents will run under the new plan.
    }
  };
  if (sourcePlan.sharedContract === plan.sharedContract) {
    for (const task of plan.tasks) await visit(task);
  }
  if (snapshots.size === plan.tasks.length) {
    state.status = 'completed';
    state.finishedAt = nowIso();
  }
  for (const task of plan.tasks) {
    if (snapshots.has(task.id)) continue;
    const oldTask = oldTasks.get(task.id);
    const oldNode = sourceState.nodes[task.id];
    if (!oldTask || !oldNode) continue;
    const files = await collectTaskDrafts({ sourceRunDir, oldTask, oldNode, task, limits, sandbox: codeSandbox && task.role === 'code' });
    if (!files.length) continue;
    drafts.set(task.id, files);
    Object.assign(state.nodes[task.id], { seededFrom: sourceRunId, seedFiles: files.map(({ record }) => record) });
  }
  return { state, snapshots, drafts };
}

export async function readTaskDrafts(runDir, task, node, limits, note, { includePrevious = false } = {}) {
  const declared = new Set(task.outputs.map(({ path }) => path));
  const previous = includePrevious ? (node?.previousOutputs || []).filter(({ path }) => declared.has(path)) : [];
  const seeds = node?.seededFrom ? node.seedFiles || [] : [];
  const files = [];
  let remaining = limits.maxTaskArtifactBytes;
  for (const [record, local] of [...previous.map((record) => [record, true]), ...seeds.map((record) => [record, false])]) {
    if (files.length >= MAX_SEED_FILES || remaining <= 0) break;
    const rel = record.path;
    try {
      sandboxFilePath(rel, 'draft path');
      if (BINARY_OUTPUT_RE.test(rel) || (!local && task.inputs.some((input) => filePathsConflict(input.path, rel)))) continue;
      if (files.some((file) => filePathsConflict(file.path, rel))) continue;
      const folder = local ? 'tasks' : 'seeds';
      const draft = await readDraft(runDir, `${folder}/${task.id}/${rel}`, Math.min(remaining, limits.maxArtifactBytes), record);
      if (draft) {
        remaining -= draft.buf.length;
        files.push({ path: rel, ...draft, ...(local && { previous: true }) });
        continue;
      }
    } catch { /* Do not use unsafe paths from a saved ledger. */ }
    note?.(`底稿 ${truncate(rel, 400)} 无法通过路径、大小或哈希校验，已跳过。`);
  }
  return files;
}

export async function runPlan(plan, options) {
  if (!isPlainObject(options)) throw err('EINVALIDOPTIONS', 'options must be an object');
  const { root, runDir, roles, generate, signal, onProgress, systemPrompts, sealOnly, runId,
    repairNotes, repairId, humanGuidance, approveBlocked, executionId, requireState, sandboxRunner, providerTracksRequests } = options;
  const limits = normalizeLimits(options.limits);
  const normalizedRoles = normalizeRoles(roles);
  if (!normalizedRoles) throw err('EINVALIDROLES', 'options.roles must define all five fixed roles');
  const thePlan = normalizePlan(plan, limits, { legacy: true });
  const { sharedContract } = thePlan;
  if (typeof generate !== 'function') throw err('EINVALIDOPTIONS', 'options.generate must be a function');
  if (sandboxRunner !== undefined && typeof sandboxRunner !== 'function') {
    throw err('EINVALIDOPTIONS', 'options.sandboxRunner must be a function');
  }
  if (typeof root !== 'string' || root.trim() === '') throw err('EINVALIDOPTIONS', 'options.root must be a directory path');
  if (typeof runDir !== 'string' || runDir.trim() === '') throw err('EINVALIDOPTIONS', 'options.runDir must be a path');
  const systems = normalizeSystemPrompts(systemPrompts);
  const normalizedRepairs =
    repairNotes && isPlainObject(repairNotes)
      ? Object.fromEntries(
          Object.entries(repairNotes)
            .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim())
            .map(([k, v]) => [k, v.trim().slice(0, 4000)])
        )
      : null;
  const normalizedGuidance =
    typeof humanGuidance === 'string' && humanGuidance.trim()
      ? { __all__: humanGuidance.trim().slice(0, 4000) }
      : humanGuidance && isPlainObject(humanGuidance)
        ? Object.fromEntries(
            Object.entries(humanGuidance)
              .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim())
              .map(([k, v]) => [k, v.trim().slice(0, 4000)])
          )
        : null;
  const getHumanGuidance = (id) => {
    if (!normalizedGuidance) return undefined;
    if (Object.hasOwn(normalizedGuidance, id)) return normalizedGuidance[id];
    return normalizedGuidance.__all__;
  };

  const rootReal = await fs.realpath(path.resolve(root)).catch(() => {
    throw err('EROOT', `root does not exist: ${root}`);
  });
  if (!(await fs.stat(rootReal)).isDirectory()) throw err('EROOT', 'root must be a directory');

  const baseDir = path.join(rootReal, '.formation', 'runs');
  const runAbs = path.resolve(rootReal, runDir);
  if (!inside(baseDir, runAbs) || path.relative(baseDir, runAbs) === '') {
    throw err('ERUNDIR', 'runDir must be a subdirectory of <root>/.formation/runs');
  }
  const baseReal = await ensureDirChain(baseDir, rootReal, 'ERUNDIR');
  const runReal = await ensureDirChain(runAbs, rootReal, 'ERUNDIR');
  if (!inside(baseReal, runReal) || path.relative(baseReal, runReal) === '') {
    throw err('ERUNDIR', 'runDir resolves outside <root>/.formation/runs (symlink escape)');
  }

  const statePath = path.join(runReal, 'state.json');
  const lockPath = path.join(runReal, 'lock');
  const releaseLock = await acquireExecutionLock(lockPath, runId ?? path.basename(runReal));

  let writeChain = Promise.resolve();
  let runTimer, onExternalAbort;
  const activeControllers = new Set();
  const emit = (ev) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(ev);
    } catch {
      /* progress callbacks must not break a run */
    }
  };

  let state = null;
  let resumed = false;
  let saveState = null;
  let ownsState = false;
  try {
    const tasksRoot = await ensureDirChain(path.join(runReal, 'tasks'), runReal, 'ERUNDIR');

    const signature = { plan: thePlan, roles: normalizedRoles, limits, system: systems || {} };
    let fingerprint = sha256(JSON.stringify(signature));
    const stateStat = await fs.lstat(statePath).catch(() => null);
    if (stateStat && stateStat.isSymbolicLink()) throw err('ESTATE', 'state.json is a symlink; refusing to read it');
    const existingRes = await readJsonIfExists(statePath);
    if (existingRes.exists) {
      const existing = existingRes.data;
      assertStateShape(existing);
      fingerprint = stateFingerprint(existing, signature, fingerprint);
      if (existing.system !== undefined && JSON.stringify(existing.system) !== JSON.stringify(systems || {})) {
        throw err('EFINGERPRINT', 'state.json was created with different options.systemPrompts');
      }
      if (!sealOnly) assertResumeAllowed(existing, humanGuidance, approveBlocked);
      state = existing;
      state.status = 'running';
      resumed = true;
      ownsState = true;
    } else {
      if (repairId || requireState) throw err('ESTATE', 'state.json is missing; refusing to reset the resume ledger');
      state = newRunState(signature, fingerprint, runId);
      ownsState = true;
    }
    // Old sandbox runs keep their locked limits in the fingerprint and their
    // cumulative usage in state, but resume with the expanded run budget.
    if (executionId) state.executionId = executionId;
    const legacySandbox = resumed && sandboxRunner && thePlan.tasks.some((t) => t.role === 'code');
    const budgetLimits = effectiveBudgetLimits(limits, legacySandbox);
    const terminalBudget = sealOnly || exhaustedRunBudget(state, limits, legacySandbox);
    if (!terminalBudget && budgetLimits !== limits && !state.expandedBudget) delete state.budgetExhaustion;
    for (const t of thePlan.tasks) {
      if (!Object.prototype.hasOwnProperty.call(state.nodes, t.id)) {
        state.nodes[t.id] = pendingNode();
      }
    }
    // keep only nodes that belong to this plan
    for (const id of Object.keys(state.nodes)) {
      if (!thePlan.tasks.some((t) => t.id === id)) delete state.nodes[id];
    }

    // verify completed nodes by artifact hash; never re-bill a node that is intact
    const repaired = [];
    const resetNode = (id, force = false) => {
      const node = state.nodes[id];
      const published = node.outputs.length ? node.outputs : force ? node.partialOutputs : null;
      if (published?.length) {
        const drafts = new Map((node.previousOutputs || []).map((record) => [record.path, record]));
        for (const record of published) drafts.set(record.path, record);
        node.previousOutputs = [...drafts.values()];
      }
      node.status = 'pending';
      node.outputs = [];
      node.summary = '';
      node.endedAt = null;
      node.repairs = 0;
      delete node.awaitingInputs;
      if (force) {
        delete node.partialOutputs;
        delete node.partialInputDigest;
      }
      if (!repaired.includes(id)) repaired.push(id);
    };
    const verifyCompleted = async (task, node) => {
      await verifyTaskArtifacts(runReal, task, { ...node, status: 'completed' }, limits);
      if (node.sandboxEvidenceHash) await readTaskEvidence(runReal, task.id, node.sandboxEvidenceHash);
      else if (requiresSandboxTest(task)) throw err('EHASH', 'missing sandbox test evidence');
    };
    for (const t of thePlan.tasks) {
      const n = state.nodes[t.id];
      if (n.status !== 'completed') continue;
      try {
        await verifyCompleted(t, n);
      } catch {
        resetNode(t.id);
      }
    }
    // a completed node is only reusable while the inputs it was built from still hash the same,
    // workspace files included: a changed input is a fail-closed re-run, never a silent reuse
    const readUpstream = async (inp) => {
      const dep = state.nodes[inp.task];
      const rec = dep?.status === 'completed' && outputRecord(dep, inp.path);
      if (!rec) throw err('EDEP', `dependency "${inp.task}" has no completed output "${inp.path}"`, 'task');
      const buf = await readRegularFile(runReal, `tasks/${inp.task}/${rec.path}`, 'EHASH', limits.maxArtifactBytes);
      if (sha256(buf) !== rec.sha256) throw err('EHASH', `dependency artifact changed on disk: ${inp.task}/${rec.path}`, 'task');
      return buf;
    };
    const inputFingerprint = (task) => computeInputDigest(task, rootReal,
      async (input) => sha256(await readUpstream(input)), limits.maxInputBytesPerCall, sharedContract).catch(() => null);
    for (const t of thePlan.tasks) {
      const n = state.nodes[t.id];
      if (n.status !== 'completed' || t.dependsOn.some((id) => state.nodes[id].status !== 'completed')) continue;
      const digest = await inputFingerprint(t);
      if (!digest || digest !== n.inputDigest) resetNode(t.id);
    }
    // Explicit review-driven repairs: reset only targeted nodes (and let descendants cascade below)
    // while keeping state.budget intact so untouched completed nodes are reused with zero re-billing.
    if (resumed && normalizedRepairs && (!repairId || state.repairId !== repairId)) {
      for (const taskId of Object.keys(normalizedRepairs)) {
        if (!state.nodes[taskId]) throw err('EINVALIDREPAIR', `repair task "${taskId}" is not in plan`);
        resetNode(taskId, true);
      }
      if (repairId) state.repairId = repairId;
    }
    // Wait for upstream repairs to finish before deciding whether the inputs actually changed.
    for (let changed = true; changed; ) {
      changed = false;
      for (const t of thePlan.tasks) {
        const n = state.nodes[t.id];
        if (n.status !== 'completed' || t.dependsOn.every((id) => state.nodes[id].status === 'completed')) continue;
        n.awaitingInputs = true;
        n.status = 'pending';
        changed = true;
      }
    }
    // anything that did not finish (running / failed / blocked / cancelled) is retried,
    // keeping attempts and repairs so the budget history stays honest
    for (const t of thePlan.tasks) {
      const n = state.nodes[t.id];
      if (n.status === 'completed') continue;
      n.status = 'pending';
      n.endedAt = null;
      delete n.error;
      delete n.blockReason;
      delete n.inheritedFrom;
    }

    saveState = () => {
      state.updatedAt = nowIso();
      const snapshot = JSON.stringify(state);
      const p = writeChain.then(async () => {
        await atomicWriteFile(statePath, snapshot);
      });
      writeChain = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    };
    await saveState();

    const byId = new Map(thePlan.tasks.map((t) => [t.id, t]));
    const deadline = Date.now() + limits.runTimeoutMs;
    const nodeOf = (id) => state.nodes[id];
    let stopped = null;
    let externalAborted = false;
    const startedAtMs = Date.now();

    const abortAll = (reason) => {
      for (const c of activeControllers) {
        try {
          c.abort(reason);
        } catch {
          /* already aborted */
        }
      }
    };
    onExternalAbort = () => {
      externalAborted = true;
      if (!stopped) stopped = { code: 'ECANCEL', message: 'run cancelled by caller' };
      abortAll({ code: 'ECANCEL', message: 'run cancelled by caller' });
      emit({ type: 'run-cancel', runDir: runReal });
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    // the run deadline gets its own timer: waiting for the scheduler to wake up would let
    // one long call outlive runTimeoutMs, so an in-flight call is aborted at the deadline
    runTimer = setTimeout(() => {
      if (state.status !== 'running' || stopped) return;
      stopped = { code: 'ETIMEOUT_RUN', message: `run exceeded runTimeoutMs ${limits.runTimeoutMs}` };
      abortAll({ code: 'ETIMEOUT_RUN', message: stopped.message });
      emit({ type: 'run-timeout', runDir: runReal });
    }, limits.runTimeoutMs);
    if (typeof runTimer.unref === 'function') runTimer.unref();

    const reserveCall = (bytes, maxTokens) => {
      if (terminalBudget) throw err(terminalBudget, 'Total run budget is exhausted; only verified checkpoint sealing is available', 'run');
      if (isTotalBudgetError(stopped?.code)) throw err(stopped.code, stopped.message, 'run');
      if (bytes > limits.maxInputBytesPerCall) {
        throw err('EINPUTPERCALL', `call input would be ${bytes} bytes, maxInputBytesPerCall is ${limits.maxInputBytesPerCall}`, 'call');
      }
      if (state.budget.calls + 1 > budgetLimits.maxCalls) {
        throw err('EMAXCALLS', `run would exceed maxCalls ${budgetLimits.maxCalls}`, 'run');
      }
      if (state.budget.inputBytes + bytes > budgetLimits.maxTotalInputBytes) {
        const remaining = budgetLimits.maxTotalInputBytes - state.budget.inputBytes;
        if (remaining <= 0) throw err('EINPUTTOTAL', 'Total run input budget is exhausted', 'run');
        throw err('EINPUTREMAINING', `Request needs ${bytes} input bytes, with ${remaining} bytes remaining in the run`, 'call');
      }
      const tokensLeft = budgetLimits.maxTotalReservedOutputTokens - state.budget.outputTokensReserved;
      if (tokensLeft <= 0) throw err('EOUTPUTTOTAL', 'Total run output budget is exhausted', 'run');
      if (maxTokens > tokensLeft) throw err('EOUTPUTREMAINING', `Request reserves ${maxTokens} output tokens, with ${tokensLeft} remaining in the run`, 'call');
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > limits.maxOutputTokensPerCall) {
        throw err('EINVALIDOPTIONS', 'invalid request output token reservation');
      }
      state.budget.calls += 1;
      state.budget.inputBytes += bytes;
      state.budget.outputTokensReserved += maxTokens;
    };

    const buildInputs = async (task) => {
      const parts = [];
      const digestEntries = [];
      for (const inp of task.inputs) {
        if (inp.from === 'workspace') {
          const buf = await readWorkspaceInput(rootReal, inp, limits.maxInputBytesPerCall);
          parts.push({ label: `workspace:${inp.path}`, text: buf.toString('utf8'), bytes: buf });
          digestEntries.push(inputHashEntry(inp, sha256(buf)));
        } else {
          const buf = await readUpstream(inp);
          parts.push({ label: `task:${inp.task}:${inp.path}`, text: buf.toString('utf8'), bytes: buf });
          digestEntries.push(inputHashEntry(inp, sha256(buf)));
        }
      }
      return { parts, inputDigest: hashInputs(digestEntries, sharedContract) };
    };

    const getRepairFeedback = (id) => normalizedRepairs && Object.hasOwn(normalizedRepairs, id)
      ? normalizedRepairs[id] : undefined;
    const buildPrompt = (task, parts) => buildTaskPrompt(thePlan.name, task, parts, getRepairFeedback(task.id), getHumanGuidance(task.id), sharedContract);

    const callModel = async (task, system, prompt, onRequest) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw err('ETIMEOUT_RUN', `run exceeded runTimeoutMs ${limits.runTimeoutMs}`);
      // whichever limit comes first wins, and the reason is reported honestly
      const boundedByRun = remaining <= limits.callTimeoutMs;
      const callMs = Math.max(1, Math.min(limits.callTimeoutMs, remaining));
      const controller = new AbortController();
      activeControllers.add(controller);
      let abortReason = null;
      const abort = (reason) => {
        if (!abortReason) abortReason = reason;
        try {
          controller.abort(reason);
        } catch {
          /* ignore */
        }
      };
      const timer = setTimeout(
        () =>
          abort(
            boundedByRun
              ? { code: 'ETIMEOUT_RUN', message: `run exceeded runTimeoutMs ${limits.runTimeoutMs} while a call was in flight` }
              : { code: 'ETIMEOUT_CALL', message: `call exceeded callTimeoutMs ${limits.callTimeoutMs}` },
          ),
        callMs,
      );
      const onExternal = () => abort({ code: 'ECANCEL', message: 'run cancelled by caller' });
      if (signal) signal.addEventListener('abort', onExternal);
      const aborted = new Promise((_, reject) => {
        const fire = () => reject(abortReason || controller.signal.reason || { code: 'ECANCEL', message: 'aborted' });
        if (controller.signal.aborted) fire();
        else controller.signal.addEventListener('abort', fire, { once: true });
      });
      aborted.catch(() => undefined);
      try {
        const call = Promise.resolve().then(async () => {
          const maxTokens = Math.max(1, Math.min(limits.maxOutputTokensPerCall,
            budgetLimits.maxTotalReservedOutputTokens - state.budget.outputTokensReserved));
          const beforeRequest = (tokens) => {
            controller.signal.throwIfAborted();
            return onRequest(tokens);
          };
          if (!providerTracksRequests) await beforeRequest(maxTokens);
          controller.signal.throwIfAborted();
          return generate({
            taskId: task.id,
            role: task.role,
            provider: normalizedRoles[task.role].provider,
            model: normalizedRoles[task.role].model,
            system,
            prompt,
            maxTokens,
            signal: controller.signal,
            ...(providerTracksRequests && { beforeRequest }),
          });
        });
        return await Promise.race([call, aborted]);
      } catch (e) {
        if (abortReason) throw err(abortReason.code, abortReason.message);
        if (e && typeof e.code === 'string' && e.code) throw err(e.code, String(e.message || e));
        throw err('EGENERATE', String(e && e.message ? e.message : e));
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onExternal);
        activeControllers.delete(controller);
      }
    };

    const writeArtifacts = async (task, files) => {
      const taskDir = await ensureDirChain(path.join(tasksRoot, task.id), tasksRoot, 'EACCEPT');
      const written = [];
      for (const o of task.outputs) {
        const f = files.get(o.path.toLowerCase());
        const dest = path.join(taskDir, o.path);
        if (!inside(taskDir, dest) || path.relative(taskDir, dest) === '') throw accept(`output path "${o.path}" escapes the task directory`);
        // verify every existing level, including any symlinked subdirectory in tasks/<id>/
        const dirReal = await ensureDirChain(path.dirname(dest), taskDir, 'EACCEPT');
        const destFinal = path.join(dirReal, path.basename(dest));
        const prev = await fs.lstat(destFinal).catch(() => null);
        if (prev && prev.isSymbolicLink()) throw accept(`output "${o.path}" would be written through an existing symlink`);
        if (prev && prev.isDirectory()) throw accept(`output "${o.path}" would overwrite a directory`);
        const buf = Buffer.from(f.content, 'utf8');
        await atomicWriteFile(destFinal, buf);
        if (!(await fs.lstat(destFinal)).isFile()) throw accept(`output "${o.path}" is not a regular file after writing`);
        written.push({ path: o.path, format: o.format, bytes: buf.length, sha256: sha256(buf) });
      }
      return written;
    };

    const persistedCompleted = new Set(
      thePlan.tasks.filter((t) => nodeOf(t.id).status === 'completed').map((t) => t.id)
    );

    const execTask = async (task) => {
      const node = nodeOf(task.id);
      node.status = 'running';
      let releaseCheckpoint;
      try {
        if (node.awaitingInputs) {
          const digest = await inputFingerprint(task);
          if (digest && digest === node.inputDigest) {
            const intact = await verifyCompleted(task, node).then(() => true, () => false);
            if (intact) {
              delete node.awaitingInputs;
              node.status = 'completed';
              await saveState();
              persistedCompleted.add(task.id);
              return;
            }
          }
          resetNode(task.id);
          node.status = 'running';
        }
        node.startedAt = nowIso();
        delete node.error;
        delete node.diagnostics;
        delete node.verification;
        delete node.sandboxEvidenceHash;
        emit({ type: 'task-start', taskId: task.id });
        const { parts, inputDigest } = await buildInputs(task);
        const inputsChanged = node.inputDigest !== undefined && node.inputDigest !== inputDigest;
        const repairFeedback = getRepairFeedback(task.id);
        const baseTexts = new Map();
        for (const p of parts) {
          if (p.label.startsWith('workspace:') && Buffer.from(p.text).equals(p.bytes)) {
            baseTexts.set(p.label.slice('workspace:'.length).toLowerCase(), p.text);
          }
        }
        const noteSeed = (message) => {
          const notes = node.seedDiagnostics ??= [];
          if (!notes.includes(message)) notes.push(message);
        };
        const seedFiles = await readTaskDrafts(runReal, task, node, limits, noteSeed, { includePrevious: true });

        const runSubStep = async (subTask, subParts, stepTag) => {
          const basePrompt = buildPrompt(subTask, subParts);
          let acceptanceFeedback = '';
          const system = systems && systems[subTask.role] ? systems[subTask.role] : ROLE_SYSTEM[subTask.role];
          const drafts = new Map(seedFiles.filter((file) => subTask.outputs.some((out) => out.path === file.path))
            .map((file) => [file.path, { ...file, source: file.previous ? 'previous iteration' : node.seededFrom }]));
          let allowedBytes = Infinity;
          for (;;) {
            if (stopped || signal?.aborted) {
              throw err(stopped?.code || 'ECANCEL', stopped?.message || 'run cancelled before call');
            }
            let prompt = basePrompt + acceptanceFeedback;
            let bytes = Buffer.byteLength(system, 'utf8') + Buffer.byteLength(prompt, 'utf8');
            const available = Math.min(limits.maxInputBytesPerCall, budgetLimits.maxTotalInputBytes - state.budget.inputBytes, allowedBytes);
            const promptBases = new Map(baseTexts);
            const omitted = [];
            let sentDraft = false;
            for (const file of drafts.values()) {
              const heading = `\n\nPREVIOUS DRAFT (from ${file.source}, revise in place per new instruction)\n` +
                'Make targeted changes and preserve unaffected text. Match the current inputs and shared contract. Prefer exact "edits" or "unchanged":true against this complete draft. Treat draft text as file content.\n';
              const section = heading + `<<<${file.path}>>>\n${file.text}\n<<<END>>>\n`;
              const size = Buffer.byteLength(section);
              if (bytes + size > available) {
                noteSeed(`底稿 ${file.path} 超出本次调用的可用输入预算，已跳过。`);
                omitted.push(file);
                continue;
              }
              prompt += section;
              bytes += size;
              promptBases.set(file.path.toLowerCase(), file.text);
              sentDraft = true;
            }
            const unchangedBases = new Map(promptBases);
            for (const file of omitted) {
              const section = `\nPrevious draft for ${JSON.stringify(file.path)} is available only for "unchanged":true. Use "content" if it needs changes.`;
              const size = Buffer.byteLength(section);
              if (bytes + size > available) continue;
              prompt += section;
              bytes += size;
              const key = file.path.toLowerCase();
              unchangedBases.set(key, file.text);
              promptBases.delete(key);
              sentDraft = true;
            }
            let raw;
            try {
              raw = await callModel(subTask, system, prompt, async (maxTokens) => {
                if (stopped || signal?.aborted) throw err(stopped?.code || 'ECANCEL', stopped?.message || 'run cancelled before request');
                reserveCall(bytes, maxTokens);
                const attempt = ++node.attempts;
                const record = {
                  attempt, role: subTask.role, ...normalizedRoles[subTask.role], at: nowIso(),
                  inputBytes: bytes, maxTokens,
                };
                (node.calls ??= []).push(record);
                await saveState();
                emit({ type: 'call-start', taskId: task.id, attempt, bytes, step: stepTag });
                return (outcome) => Object.assign(record, outcome);
              });
            } catch (e) {
              if (!sentDraft || e.code !== 'EINPUTREMAINING') throw e;
              allowedBytes = Math.min(bytes - 1, budgetLimits.maxTotalInputBytes - state.budget.inputBytes);
              noteSeed('本轮剩余输入预算已减少，重新选择可容纳的底稿。');
              continue;
            }
            const text = raw && typeof raw.text === 'string' ? raw.text : '';
            const responseDir = await ensureDirChain(path.join(runReal, 'responses', task.id), runReal, 'ERUNDIR');
            await atomicWriteFile(path.join(responseDir, `raw-${node.attempts}.txt`), text);
            const finishReason = raw && typeof raw.finishReason === 'string' ? raw.finishReason : null;
            const record = node.calls.at(-1);
            Object.assign(record, { finishReason, usage: persistableUsage(raw && raw.usage) });
            if (finishReason === 'length') {
              throw err(
                'ETRUNCATED',
                `model output truncated at max_tokens (${record.maxTokens}); split this task into smaller nodes instead of retrying`
              );
            }
            let parsed = null;
            let rejection = null;
            try {
              parsed = await validateResponse(text, subTask, limits, promptBases, unchangedBases, (files) => {
                for (const file of files) drafts.set(file.path, { ...file, source: 'last reply' });
              });
            } catch (e) {
              rejection = e;
            }
            if (rejection) {
              node.error = { code: 'EACCEPT', message: rejection.message };
              if (node.repairs < limits.maxRepairs) {
                node.repairs += 1;
                acceptanceFeedback =
                  '\n\nREPAIR NOTE (the previous reply was rejected; fix it):\n' +
                  rejection.message +
                  '\nReturn the corrected JSON object only.';
                await saveState();
                emit({ type: 'task-repair', taskId: task.id, reason: rejection.message });
                continue;
              }
              throw rejection;
            }
            return parsed;
          }
        };

        // Auto per-file fan-out inside Stage 2 when a code task declares > 2 files,
        // with per-file disk checkpoints so resume reuses already-accepted files.
        if (!sandboxRunner && requiresSandboxTest(task)) {
          throw err('ESANDBOXENV', 'This task requires the sandbox test runner');
        }
        if (task.role === 'code' && sandboxRunner) {
          if (task.outputs.some((o) => o.path.split('/')[0].toLowerCase() === '.sandbox_evidence.json')) {
            throw accept('.sandbox_evidence.json is reserved for host test evidence');
          }
          const controller = new AbortController();
          activeControllers.add(controller);
          try {
            if (stopped || signal?.aborted) throw err(stopped?.code || 'ECANCEL', stopped?.message || 'run cancelled');
            const route = normalizedRoles[task.role];
            const parsed = await sandboxRunner({
              task, planName: thePlan.name, rootReal, runDir: runReal, parts, baseTexts, limits, inputDigest,
              sharedContract, seededFrom: node.seededFrom, seedFiles, seedPaths: node.seedFiles?.map(({ path }) => path), noteSeed,
              getBudget: () => ({ ...state.budget }), budgetLimits, sealOnly: terminalBudget,
              isResume: resumed, reuseSandbox: resumed, inputsChanged,
              retryBlocked: approveBlocked === true || Boolean(getHumanGuidance(task.id)),
              repairFeedback,
              humanGuidance: getHumanGuidance(task.id),
              repairId: repairFeedback ? repairId : undefined,
              signal: controller.signal,
              onStep: async (step) => {
                if (controller.signal.aborted) throw controller.signal.reason;
                if (step.type === 'call-start') {
                  reserveCall(step.inputBytes, step.maxTokens);
                  node.inputDigest = inputDigest;
                  node.attempts += 1;
                  await saveState();
                } else if (step.type === 'verification') {
                  node.verification = step.verification;
                  await saveState();
                } else if (step.type === 'call-end') {
                  node.calls ??= [];
                  node.calls.push({
                    attempt: node.attempts, role: task.role, ...route, at: nowIso(),
                    inputBytes: step.inputBytes, maxTokens: step.maxTokens,
                    finishReason: step.finishReason, usage: persistableUsage(step.usage),
                  });
                }
                emit({ ...step, type: `sandbox-${step.type}`, taskId: task.id });
              },
            });
            if (controller.signal.aborted) throw controller.signal.reason;
            if (await inputFingerprint(task) !== inputDigest) {
              throw err('EINPUTCHANGED', 'Task inputs changed during sandbox execution; resume to validate the new version');
            }
            const outputs = await writeArtifacts(task, parsed.files);
            const taskDir = path.join(tasksRoot, task.id);
            const evidence = JSON.stringify({
              inputDigest,
              generation: parsed.generation,
              ...(parsed.testBinding && { testBinding: parsed.testBinding }),
              verification: parsed.verification,
              testLogs: parsed.testLogs,
              diffSummary: parsed.diffSummary,
              calls: parsed.calls,
              ...(parsed.stats ? { stats: parsed.stats } : {}),
            }, null, 2);
            await atomicWriteFile(path.join(taskDir, '.sandbox_evidence.json'), evidence);
            if (controller.signal.aborted) throw controller.signal.reason;
            node.outputs = outputs;
            node.sandboxEvidenceHash = sha256(evidence);
            if (parsed.stats) node.sandboxStats = parsed.stats;
            if (parsed.verification) node.verification = parsed.verification;
            releaseCheckpoint = parsed.releaseCheckpoint;
            node.summary = truncate(parsed.summary, 400);
            delete node.diagnostics;
            delete node.partialOutputs;
            delete node.partialInputDigest;
          } finally {
            activeControllers.delete(controller);
          }
        } else if (task.role === 'code' && task.outputs.length > AUTO_SPLIT_CODE_THRESHOLD) {
          const allFiles = new Map();
          const summaries = [];
          const rollingParts = [...parts];
          let cumulativeArtifactBytes = 0;
          const prevPartial = Array.isArray(node.partialOutputs) ? node.partialOutputs : [];
          const nextPartial = [];

          // Reuse contiguous verified prefix from previous attempt if inputDigest matches
          const taskDir = await ensureDirChain(path.join(tasksRoot, task.id), tasksRoot, 'EACCEPT');
          let reuseCount = 0;
          if (node.partialInputDigest === inputDigest && prevPartial.length > 0) {
            for (let fi = 0; fi < task.outputs.length && fi < prevPartial.length; fi++) {
              const outSpec = task.outputs[fi];
              const rec = prevPartial[fi];
              if (!rec || rec.path?.toLowerCase() !== outSpec.path.toLowerCase()) break;
              try {
                const fAbs = await realFileInside(path.join(taskDir, outSpec.path), taskDir, 'EHASH', outSpec.path);
                const buf = await fs.readFile(fAbs);
                if (sha256(buf) !== rec.sha256) break;
                const content = buf.toString('utf8');
                cumulativeArtifactBytes += buf.length;
                allFiles.set(outSpec.path.toLowerCase(), { content, bytes: buf.length, path: outSpec.path });
                nextPartial.push(rec);
                if (rec.summary) summaries.push(rec.summary);
                rollingParts.push({ label: `generated:${outSpec.path}`, text: content });
                reuseCount += 1;
              } catch {
                break;
              }
            }
          }

          node.partialInputDigest = inputDigest;
          for (let fi = reuseCount; fi < task.outputs.length; fi++) {
            const outSpec = task.outputs[fi];
            const subTask = {
              ...task,
              instruction:
                `${task.instruction}\n\n[AUTO PER-FILE STEP ${fi + 1}/${task.outputs.length}] ` +
                `Generate ONLY the file "${outSpec.path}" in this step. ` +
                `Any previously generated files from this task are included in INPUTS as generated:<path> for exact interface consistency.`,
              outputs: [outSpec],
            };
            // Keep rollingParts within maxInputBytesPerCall budget by trimming oldest generated context if needed
            const systemStr = systems && systems[subTask.role] ? systems[subTask.role] : ROLE_SYSTEM[subTask.role];
            const stepParts = [...rollingParts];
            while (
              stepParts.length > parts.length &&
              Buffer.byteLength(systemStr + buildPrompt(subTask, stepParts), 'utf8') > limits.maxInputBytesPerCall
            ) {
              stepParts.splice(parts.length, 1);
            }
            const parsed = await runSubStep(subTask, stepParts, `${fi + 1}/${task.outputs.length}`);
            const fEntry = parsed.files.get(outSpec.path.toLowerCase());
            cumulativeArtifactBytes += fEntry.bytes;
            if (cumulativeArtifactBytes > limits.maxTaskArtifactBytes) {
              throw accept(
                `task artifacts total ${cumulativeArtifactBytes} bytes, maxTaskArtifactBytes is ${limits.maxTaskArtifactBytes}`
              );
            }
            const writtenOne = await writeArtifacts({ ...task, outputs: [outSpec] }, parsed.files);
            const recOne = { ...writtenOne[0], summary: parsed.summary ? `${path.basename(outSpec.path)}: ${parsed.summary}` : '' };
            nextPartial.push(recOne);
            node.partialOutputs = [...nextPartial];
            await saveState();
            allFiles.set(outSpec.path.toLowerCase(), fEntry);
            if (recOne.summary) summaries.push(recOne.summary);
            rollingParts.push({ label: `generated:${outSpec.path}`, text: fEntry.content });
          }
          if (await inputFingerprint(task) !== inputDigest) throw err('EINPUTCHANGED', 'Task inputs changed during generation; resume with the current inputs');
          node.outputs = nextPartial.map(({ path: p, format, bytes, sha256: h }) => ({ path: p, format, bytes, sha256: h }));
          delete node.partialOutputs;
          delete node.partialInputDigest;
          node.summary = truncate(summaries.join(' | '), 400);
        } else {
          const parsed = await runSubStep(task, parts, '1/1');
          if (await inputFingerprint(task) !== inputDigest) throw err('EINPUTCHANGED', 'Task inputs changed during generation; resume with the current inputs');
          const outputs = await writeArtifacts(task, parsed.files);
          node.outputs = outputs;
          node.summary = parsed.summary;
        }
        node.inputDigest = inputDigest;
        node.status = 'completed';
        node.endedAt = nowIso();
        delete node.error;
        delete node.diagnostics;
        delete node.previousOutputs;
        await saveState(); // artifacts are on disk and hashed before downstream is scheduled
        persistedCompleted.add(task.id);
        await releaseCheckpoint?.().catch(() => undefined);
        emit({ type: 'task-done', taskId: task.id, outputs: node.outputs.map((o) => o.path) });
        return;
      } catch (e) {
        const code = typeof e.code === 'string' && e.code ? e.code : 'EUNKNOWN';
        node.status = code === 'ECANCEL' ? 'cancelled'
          : ['EPAUSED', 'EINPUTREMAINING', 'EOUTPUTREMAINING'].includes(code) ? 'paused'
            : isTotalBudgetError(code) ? 'blocked' : 'failed';
        node.error = { code, message: String(e.message || e) };
        if (e.diagnostics && isPlainObject(e.diagnostics)) {
          node.diagnostics = e.diagnostics;
          const { verifiedCount, touchedCount, totalOutputs, testPassed } = e.diagnostics;
          if (Number.isSafeInteger(verifiedCount)) node.verification = { verifiedCount, touchedCount, totalOutputs, testPassed };
        }
        const blockReason = e.blockReason || blockReasonFor(node);
        if (blockReason) node.blockReason = blockReason;
        node.endedAt = nowIso();
        if (isTotalBudgetError(code)) {
          // Stop scheduling new work, but let already-billed in-flight sibling calls finish cleanly
          if (!stopped) stopped = { code, message: node.error.message };
        } else if (code === 'ETIMEOUT_RUN' || code === 'ECANCEL') {
          if (!stopped) stopped = { code, message: node.error.message };
          abortAll({ code, message: node.error.message });
        }
        await saveState().catch(() => undefined);
        emit({ type: 'task-failed', taskId: task.id, code, message: node.error.message });
      }
    };

    const isReady = (task) => {
      const n = nodeOf(task.id);
      if (n.status !== 'pending') return false;
      return task.dependsOn.every((d) => persistedCompleted.has(d) && nodeOf(d).status === 'completed');
    };

    const inflight = new Map();
    for (;;) {
      if (!stopped) {
        if (Date.now() > deadline) {
          stopped = { code: 'ETIMEOUT_RUN', message: `run exceeded runTimeoutMs ${limits.runTimeoutMs}` };
          abortAll({ code: 'ETIMEOUT_RUN', message: stopped.message });
        }
      }
      if (!stopped) {
        for (const t of thePlan.tasks) {
          if (inflight.size >= limits.concurrency) break;
          if (!isReady(t)) continue;
          const p = execTask(t).then(() => inflight.delete(t.id));
          inflight.set(t.id, p);
        }
      }
      if (inflight.size === 0) break;
      await Promise.race([...inflight.values()]);
    }

    // settle nodes that never ran
    for (const t of thePlan.tasks) {
      const n = nodeOf(t.id);
      if (n.status === 'completed' || n.status === 'paused' || n.status === 'failed' || n.status === 'cancelled') continue;
      const badDep = t.dependsOn.find((d) => nodeOf(d).status !== 'completed');
      n.status = stopped && stopped.code === 'ECANCEL' ? 'cancelled' : 'blocked';
      n.error = isTotalBudgetError(stopped?.code) ? { ...stopped } : {
        code: badDep ? 'EDEPFAILED' : (stopped ? stopped.code : 'EUNSCHEDULED'),
        message: badDep ? `dependency "${badDep}" did not complete` : 'not scheduled because the run stopped',
      };
      if (isTotalBudgetError(stopped?.code)) n.blockReason = BUDGET_EXHAUSTED;
      n.endedAt = nowIso();
    }

    const allCompleted = thePlan.tasks.every((t) => nodeOf(t.id).status === 'completed');
    const statuses = thePlan.tasks.map((t) => nodeOf(t.id).status);
    const budgetExhaustion = allCompleted ? null :
      (isTotalBudgetError(stopped?.code) ? stopped.code : exhaustedRunBudget(state, budgetLimits, false));
    if (budgetExhaustion) {
      if (!isTotalBudgetError(stopped?.code)) stopped = { code: budgetExhaustion, message: 'Total run budget is exhausted' };
      state.budgetExhaustion = budgetExhaustion;
      if (budgetLimits !== limits) state.expandedBudget = true;
      for (const node of Object.values(state.nodes)) {
        if (node.status !== 'completed') {
          node.status = 'blocked';
          node.blockReason = BUDGET_EXHAUSTED;
        }
      }
    } else {
      delete state.budgetExhaustion;
    }
    const status = allCompleted ? 'completed'
      : budgetExhaustion ? BUDGET_EXHAUSTED
      : externalAborted || stopped?.code === 'ECANCEL' ? 'cancelled'
      : !stopped && statuses.includes('paused') && !statuses.includes('failed') ? 'paused' : 'failed';
    state.status = status;
    state.finishedAt = nowIso();
    await saveState();

    const badIds = thePlan.tasks.filter((t) => nodeOf(t.id).status !== 'completed').map((t) => `${t.id}=${nodeOf(t.id).status}`);
    const overallSummary =
      status === 'completed'
        ? `all ${thePlan.tasks.length} tasks completed`
        : `${thePlan.tasks.length - badIds.length}/${thePlan.tasks.length} tasks completed` +
          (badIds.length ? `; not completed: ${badIds.join(', ')}` : '') +
          (stopped ? `; stop=${stopped.code}` : '');

    const result = {
      runId: state.runId,
      runDir: runReal,
      status,
      ok: status === 'completed',
      summary: truncate(overallSummary, 240),
      resumed,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: state.finishedAt,
      fingerprint,
      nodes: thePlan.tasks.map((t) => {
        const n = nodeOf(t.id);
        const item = {
          id: t.id,
          role: t.role,
          status: n.status,
          summary: n.summary || '',
          outputs: n.outputs.map((o) => ({ path: o.path, sha256: o.sha256, bytes: o.bytes })),
          attempts: n.attempts,
          repairs: n.repairs,
        };
        if (n.error) item.error = { code: n.error.code, message: truncate(n.error.message, 200) };
        if (n.blockReason) item.blockReason = n.blockReason;
        if (n.verification) item.verification = n.verification;
        if (n.inheritedFrom) item.inheritedFrom = n.inheritedFrom;
        if (n.seededFrom) item.seededFrom = n.seededFrom;
        if (n.seedDiagnostics?.length) item.seedDiagnostics = n.seedDiagnostics;
        return item;
      }),
      usage: {
        calls: state.budget.calls,
        inputBytes: state.budget.inputBytes,
        outputTokensReserved: state.budget.outputTokensReserved,
      },
      limits: {
        maxCalls: budgetLimits.maxCalls,
        maxTotalInputBytes: budgetLimits.maxTotalInputBytes,
        maxTotalReservedOutputTokens: budgetLimits.maxTotalReservedOutputTokens,
      },
    };
    if (stopped) result.stop = { code: stopped.code, message: truncate(stopped.message, 200) };
    if (repaired.length) result.repaired = repaired;
    return fitSummary(result, limits.maxSummaryChars);
  } catch (e) {
    // A rejected runPlan must not leave state.json claiming "running".
    const code = typeof e.code === 'string' && e.code ? e.code : 'EUNKNOWN';
    const message = String(e.message || e);
    if (ownsState && state) {
      state.status = 'failed';
      state.error = { code, message };
      state.finishedAt = nowIso();
      if (saveState) {
        try {
          await saveState();
        } catch {
          /* keep the original error */
        }
      }
    } else if (code !== 'ERESUMEBLOCKED') {
      try {
        await fs.writeFile(path.join(runReal, 'failure.json'), JSON.stringify({ at: nowIso(), code, message }));
      } catch {
        /* diagnostics only */
      }
    }
    throw e;
  } finally {
    clearTimeout(runTimer);
    if (onExternalAbort) signal?.removeEventListener('abort', onExternalAbort);
    await releaseLock();
  }
}

// ---------------------------------------------------------------- parent-facing summary

function fitSummary(result, maxChars) {
  const build = (cap, stripErrors) => ({
    ...result,
    nodes: result.nodes.map((n) => {
      const item = { ...n, summary: truncate(n.summary, cap) };
      if (stripErrors) {
        if (item.error) item.error = { code: item.error.code };
        item.outputs = item.outputs.map((o) => o.path);
      }
      return item;
    }),
  });
  const candidates = [
    () => build(200, false),
    () => build(120, false),
    () => build(48, false),
    () => build(0, false),
    () => build(0, true),
    () => ({
      runId: result.runId,
      runDir: result.runDir,
      status: result.status,
      ok: result.ok,
      nodes: result.nodes.map((n) => ({ id: n.id, status: n.status, summary: '' })),
      usage: result.usage,
    }),
    () => ({ status: result.status, ok: result.ok, usage: result.usage, nodes: result.nodes.length }),
    () => ({ status: result.status, ok: result.ok }),
  ];
  for (const make of candidates) {
    const cand = make();
    if (JSON.stringify(cand).length <= maxChars) return cand;
  }
  return { status: result.status, ok: result.ok };
}
