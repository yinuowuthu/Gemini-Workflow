#!/usr/bin/env node
// Antigravity PreToolUse hard permission guard for gemini-workflow (cross-platform Node.js, zero deps).
//
// Reads hook JSON payload from stdin without blocking on EOF and writes
// {"decision": "allow" | "deny", "reason"?: "..."} to stdout.
//
// Behavior:
// .formation is protected at all stages. Restricted planners can write scratch
// files and host artifacts. During a run, direct report writes also require an
// explicitly recognized model, a verified review gate and a whitelisted path.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const FORMATION_CMD_RE = /(?:^|[\s"'/\\=:<>|&(])\.formation(?=$|[\s"'/\\;:,<>|&)])/i;
const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Match the model classification in claude_turn_guard.mjs.
const SAFE_NON_CLAUDE_RE = /^(?:models\/)?(?:gemini|gpt|deepseek|o1|o3|o4|qwen|llama)(?:[-_. /:]|$)/i;
const CLAUDE_MODEL_RE = /claude|opus|sonnet|haiku/i;
const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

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
  for (;;) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT' || path.dirname(cur) === cur) throw e;
      suffix.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  return path.join(fs.realpathSync(cur), ...suffix);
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

function workspaceRoots(payload) {
  const candidates = [];
  for (const wp of Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []) {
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

  return roots.length ? roots : [fs.realpathSync(process.cwd())];
}

function findActiveWorkspace(roots, target) {
  const active = roots.filter((r) => fs.existsSync(path.join(r, '.formation', 'active_run.json')));
  return (target && active.filter((r) => isInside(r, target)).sort((a, b) => b.length - a.length)[0]) || active[0];
}

function hasFormationSegment(target) {
  return target.split(path.sep).some((part) => {
    const name = IS_WIN ? part.split(':')[0].replace(/[ .]+$/g, '') : part;
    return name.toLowerCase() === '.formation';
  });
}

function regularRunFile(root, rel) {
  const parts = rel.split('/');
  let file = root;
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || /[\\:]/.test(part) || /[ .]$/.test(part)) throw new Error('内部路径非法');
    file = path.join(file, part);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || (i === parts.length - 1 ? !st.isFile() || st.nlink !== 1 : !st.isDirectory())) {
      throw new Error('内部路径必须是普通目录或文件');
    }
  }
  return file;
}

function verifyActiveState(root) {
  let active;
  try {
    active = JSON.parse(fs.readFileSync(regularRunFile(root, '.formation/active_run.json'), 'utf8'));
  } catch (e) {
    return { ok: false, err: `active_run.json 损坏或无法读取（fail-closed）：${e.message}` };
  }

  const runId = active?.runId;
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    return { ok: false, err: 'active_run.json 中的 runId 非法（fail-closed）' };
  }

  const runDir = path.join(root, '.formation', 'runs', runId);

  let manifest;
  let planHashActual;
  try {
    manifest = JSON.parse(fs.readFileSync(regularRunFile(root, `.formation/runs/${runId}/manifest.json`), 'utf8'));
    planHashActual = sha256File(regularRunFile(root, `.formation/runs/${runId}/plan.json`));
  } catch (e) {
    return { ok: false, err: `编队 manifest/plan 缺失或损坏（fail-closed）：${e.message}` };
  }

  if (planHashActual !== manifest.planHash || planHashActual !== active.planHash) {
    return { ok: false, err: 'plan.json 哈希校验失败，疑似被篡改，已硬阻断' };
  }
  if (manifest.runId !== runId || manifest.stage !== active.stage) {
    return { ok: false, err: 'active_run.json 与 manifest.json 阶段不一致，疑似被篡改，已硬阻断' };
  }

  return { ok: true, ctx: { active, manifest, runDir } };
}

function verifyReviewGate(runDir, manifest, active) {
  let gateBytes;
  let gate;
  try {
    gateBytes = fs.readFileSync(regularRunFile(runDir, 'review_gate.json'));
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
  if (gate.runId !== active.runId || gate.planHash !== manifest.planHash ||
      (manifest.artifactsHash && gate.artifactsHash !== manifest.artifactsHash)) {
    return { ok: false, err: 'review_gate.json 与当前运行、计划或产物不一致' };
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(regularRunFile(runDir, 'state.json'), 'utf8'));
  } catch (e) {
    return { ok: false, err: `state.json 缺失或损坏：${e.message}` };
  }

  const cmpAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [];
  const evidence = [];
  const tasks = Object.entries(state.nodes || {}).sort(([a], [b]) => cmpAscii(a, b));
  for (const [taskId, node] of tasks) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(taskId) || node.status !== 'completed') {
      return { ok: false, err: `节点 ${taskId} 未完成（status=${node.status}），禁止进入阶段 4` };
    }
    const outputs = [...(node.outputs || [])].sort((a, b) => cmpAscii(a.path || '', b.path || ''));
    for (const out of outputs) {
      const rel = out.path || '';
      let raw;
      try {
        raw = fs.readFileSync(regularRunFile(runDir, `tasks/${taskId}/${rel}`));
      } catch {
        return { ok: false, err: `隔离区产物缺失或异常：${taskId}/${rel}` };
      }
      const actual = sha256Buf(raw);
      if (actual !== out.sha256 || raw.length !== out.bytes) {
        return { ok: false, err: `隔离区产物 ${taskId}/${rel} 在 Review 后被篡改，已硬阻断` };
      }
      entries.push({ taskId, path: rel, sha256: actual, bytes: raw.length });
    }
    if (node.sandboxEvidenceHash) {
      try {
        const sha256 = sha256File(regularRunFile(runDir, `tasks/${taskId}/.sandbox_evidence.json`));
        if (sha256 !== node.sandboxEvidenceHash) throw new Error();
        evidence.push({ taskId, sha256 });
      } catch {
        return { ok: false, err: `节点 ${taskId} 的沙箱测试证据缺失或哈希不匹配` };
      }
    }
  }

  const artifactsHash = sha256Buf(Buffer.from(JSON.stringify(entries), 'utf8'));
  if (artifactsHash !== gate.artifactsHash) {
    return { ok: false, err: '产物集合哈希与 review_gate.json 不匹配，已硬阻断' };
  }
  if (gate.sandboxEvidenceDigest && sha256Buf(JSON.stringify(evidence)) !== gate.sandboxEvidenceDigest) {
    return { ok: false, err: '测试证据集合哈希与 review_gate.json 不匹配，已硬阻断' };
  }

  return { ok: true };
}

function checkWritePath(payload, roots, cwd, rawPath, directory = false) {
  const restricted = isRestrictedModel(payload);
  const lexical = path.resolve(cwd, rawPath);
  if (IS_WIN && lexical.slice(path.parse(lexical).root.length).split(path.sep)
    .some((part) => part.includes(':') || /[ .]$/.test(part))) {
    return ['deny', '目标路径包含 Windows 路径别名或备用数据流。'];
  }
  const target = resolveNonexistentSafe(lexical);
  if (hasFormationSegment(lexical) || hasFormationSegment(target)) {
    return ['deny', '禁止直接写入 .formation 内部文件，请使用 formation_* MCP 工具。'];
  }
  const targetStat = fs.statSync(target, { throwIfNoEntry: false });
  if (targetStat?.isFile() && targetStat.nlink > 1) {
    return ['deny', '禁止直接写入具有多个硬链接的文件。'];
  }

  const artDir = payload.artifactDirectoryPath;
  if (typeof artDir === 'string' && artDir.trim()) {
    const artifactRoot = resolveNonexistentSafe(path.resolve(cwd, artDir));
    if (artifactRoot !== target && isInside(artifactRoot, target)) {
      return ['allow', ''];
    }
  }

  if (roots.some((r) => {
    const scratch = path.join(r, '_work');
    return (directory || path.relative(scratch, target) !== '') && isInside(scratch, target);
  })) return ['allow', ''];
  if (restricted) return ['deny', '当前模型只能直接写入 _work/ 和宿主产物目录。'];

  const root = findActiveWorkspace(roots, target);
  if (!root) return ['allow', ''];

  const stateRes = verifyActiveState(root);
  if (!stateRes.ok) return ['deny', stateRes.err];

  const { active, manifest, runDir } = stateRes.ctx;
  if (!isInside(root, target)) {
    return ['deny', `编队激活期间禁止写入工作区外部路径：${rawPath}`];
  }

  const rel = path.relative(root, target);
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
  if (directory || targetStat?.isDirectory() || !allowed.has(normRel(rel))) {
    return [
      'deny',
      `硬权限拦截：路径 ${rel.split(path.sep).join('/')} 不在已锁定计划的 allowedReportOutputs 白名单内。如需合并已审代码/产物到业务源码，请调用 formation_apply（受 allowedApplyTargets 白名单保护）。`,
    ];
  }
  return ['allow', ''];
}

function isRestrictedModel(payload) {
  const model = typeof payload.modelName === 'string' ? payload.modelName.trim() : '';
  return !SAFE_NON_CLAUDE_RE.test(model) || CLAUDE_MODEL_RE.test(model);
}

function commandTokens(command) {
  return (command.match(/"(?:\\["]|[^"\r\n])*"|'(?:''|[^'\r\n])*'|(?:\d|\*)?(?:>>?|<)&-?\d+|(?:\d|\*)?&?>>?|&&|\|\||[|;&\r\n]|[^\s"'<>|;&]+/g) || [])
    .map((token) => ({ value: /^["']/.test(token) ? token.slice(1, -1) : token, quoted: /^["']/.test(token) }));
}

function commandOption(args, names) {
  return commandOptions(args, names)[0];
}

function commandOptions(args, names) {
  const values = [];
  for (const [i, arg] of args.entries()) {
    const [flag, value] = arg.value.split(/[:=](.*)/s, 2);
    if (!arg.quoted && names.includes(flag.toLowerCase())) values.push(value || args[i + 1]?.value || '');
  }
  return values;
}

const OUTPUT_OPTIONS = [
  '-o', '--out', '--output', '--outfile', '--output-file', '--output-path', '--target', '--dest', '--destination',
  '-out', '-output', '-outputpath', '-outfile', '-destination', '-outvsdx', '-outpng',
];
const OUTPUT_DIR_OPTIONS = ['--out-dir', '--outdir', '--output-dir', '-outdir', '-outputdir'];
const PATH_OPTIONS = ['-literalpath', '-path', '-filepath'];
const SHELL_BREAK = /^(?:&&|\|\||[|;&\r\n])$/;
const OUTPUT_REDIRECT = /^(?:\d|\*)?&?>>?$/;
const SCRIPT_INTERPRETER = /^(?:python(?:3(?:\.\d+)?)?|py|node)$/;
const SCRIPT_WRITER = /\b(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|WriteAll(?:Text|Bytes)|AppendAllText|to_csv|to_json|savefig|save)\s*\(/i;
const WRITE_MODE = /\bopen\s*\(([^,\r\n]+),\s*(?:mode\s*=\s*)?["'][^"']*[wax+][^"']*["']/g;
const STRING_LITERAL = /^\s*[ru]?(["'])(.*?)\1\s*$/is;

function scriptDestinations(source, hasDeclaredDestination) {
  const targets = [];
  let unknown = false;
  const add = (expression) => {
    const value = STRING_LITERAL.exec(expression)?.[2];
    if (value === undefined) unknown = true;
    else targets.push({ value });
  };
  for (const [, target] of source.matchAll(WRITE_MODE)) add(target);
  // Calls with a literal path can use the same path policy as a file tool.
  const inspected = source.replace(/\bPath\(([^()\r\n]*)\)\.(?:write_text|write_bytes|touch|unlink|mkdir)\s*\(|\bPath\(([^()\r\n]*)\)\.open\(\s*["'][^"']*[wax+][^"']*["']/g, (_, direct, opened) => {
    add(direct ?? opened);
    return '(';
  }).replace(/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|WriteAll(?:Text|Bytes)|AppendAllText|to_csv|to_json|savefig|save)\s*\(\s*([ru]?["'][^"'\r\n]*["'])/gi, (_, target) => {
    add(target);
    return '(';
  });
  return { targets, unknown: !hasDeclaredDestination && (unknown || SCRIPT_WRITER.test(inspected)) };
}

function inspectCommand(command, cwd, depth = 0) {
  if (depth > 3 || FORMATION_CMD_RE.test(command)) throw new Error('禁止通过命令行直接访问 .formation，请使用 formation_* 工具。');
  const writes = [];
  const parts = [[]];
  for (const token of commandTokens(command)) {
    if (!token.quoted && SHELL_BREAK.test(token.value)) parts.push([]);
    else parts.at(-1).push(token);
  }
  for (const part of parts) {
    const words = [];
    const target = (value, directory = false, redirect = false) => writes.push({ value, cwd, directory, redirect });
    for (let i = 0; i < part.length; i++) {
      const token = part[i];
      if (!token.quoted && OUTPUT_REDIRECT.test(token.value)) target(part[++i]?.value, false, true);
      else words.push(token);
    }
    if (!words.length) continue;
    const executable = words.shift().value;
    const program = path.posix.basename(executable.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    const positional = words.filter((word) => word.quoted || !word.value.startsWith('-')).map((word) => word.value);
    const param = (...names) => commandOption(words, names);
    if (['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location'].includes(program)) {
      cwd = path.resolve(cwd, literalTarget(param(...PATH_OPTIONS) ?? positional.at(-1)));
      if (hasFormationSegment(cwd) || hasFormationSegment(resolveNonexistentSafe(cwd))) throw new Error('禁止进入 .formation 目录。');
      continue;
    }
    const namedPaths = commandOptions(words, PATH_OPTIONS);
    const namedPath = namedPaths.length > 1 ? '' : namedPaths[0];
    if (['set-content', 'add-content', 'clear-content', 'out-file', 'tee-object', 'sc', 'ac', 'clc'].includes(program)) {
      target(namedPath ?? (words[0]?.quoted || !words[0]?.value.startsWith('-') ? positional[0] : undefined));
    } else if (['new-item', 'ni', 'mkdir', 'md'].includes(program)) {
      const name = param('-name');
      const folder = namedPath ?? (name ? '.' : positional[0]);
      const directory = ['mkdir', 'md'].includes(program) || param('-itemtype', '-type')?.toLowerCase() === 'directory';
      target(name === undefined ? folder : path.join(literalTarget(folder), literalTarget(name)), directory);
    } else if (['copy', 'cp', 'copy-item', 'cpi', 'move', 'mv', 'move-item', 'mi', 'rename-item', 'ren'].includes(program)) {
      const source = namedPath ?? positional[0];
      const rename = ['rename-item', 'ren'].includes(program);
      let destination = param('-destination', '-newname') ?? positional.at(-1);
      if (rename && source && destination && destination !== source && !path.isAbsolute(destination)) {
        destination = path.join(path.dirname(source), destination);
      }
      if (rename || ['move', 'mv', 'move-item', 'mi'].includes(program)) target(source);
      target(destination && destination !== source ? destination : undefined);
    } else if (['rm', 'del', 'erase', 'remove-item', 'ri', 'rd', 'rmdir', 'touch', 'tee', 'truncate'].includes(program)) {
      for (const value of namedPath !== undefined ? [namedPath] : positional.length ? positional : [undefined]) target(value);
    } else if (program === 'sed' && words.some(({ value }) => /^-i|^--in-place/.test(value))) {
      target(positional.at(-1));
    } else if (program === 'dd') {
      const output = words.find(({ value }) => value.startsWith('of='));
      if (output) target(output.value.slice(3));
    } else if (program === 'git' && positional[0] === 'apply') {
      const flags = new Set(words.filter((word) => !word.quoted).map((word) => word.value));
      if (flags.has('--apply') || !['--check', '--stat', '--numstat', '--summary'].some((flag) => flags.has(flag))) {
        // A patch can modify several paths. Apply approved artifacts through formation_apply.
        target(undefined);
      }
    } else {
      const shell = ['powershell', 'pwsh', 'cmd', 'sh', 'bash'].includes(program);
      const shellAt = shell ? words.findIndex(({ value, quoted }) => !quoted && /^(?:-c|-command|\/[ck])$/i.test(value)) : -1;
      if (shellAt >= 0) {
        const tail = words.slice(shellAt + 1);
        const nested = tail.length === 1 && tail[0].quoted ? tail[0].value : tail.map(({ value, quoted }) => quoted ? JSON.stringify(value) : value).join(' ');
        writes.push(...inspectCommand(nested, cwd, depth + 1));
        continue;
      }
      const interpreter = SCRIPT_INTERPRETER.test(program);
      const inline = interpreter ? param('-c', '-e', '--eval') : undefined;
      let source = /^\[(?:system\.)?io\.file\]::/i.test(executable)
        ? part.map(({ value, quoted }) => quoted ? JSON.stringify(value) : value).join(' ') : inline;
      const script = shell ? param('-file', '-f') :
        /\.(?:py|ps1|m?js|cjs)$/i.test(program) ? executable :
          interpreter ? positional.find((arg) => /\.(?:py|ps1|m?js|cjs)$/i.test(arg)) : undefined;
      const externalOutput = ['curl', 'wget', 'soffice', 'pandoc', 'ffmpeg', 'gcc', 'clang'].includes(program);
      const outputs = script || interpreter || externalOutput ? commandOptions(words, OUTPUT_OPTIONS) : [];
      const outputDirs = script || interpreter || externalOutput ? commandOptions(words, OUTPUT_DIR_OPTIONS) : [];
      const declared = outputs.length > 0 || outputDirs.length > 0;
      for (const output of outputs) target(output);
      for (const folder of outputDirs) target(folder, true);
      if (script && !declared && words.some(({ value, quoted }) => !quoted && ['--apply', '--fix', '--in-place'].includes(value))) {
        target(param('--root'), true);
      }
      if (source === undefined && script) {
        const file = resolveNonexistentSafe(path.resolve(cwd, script));
        if (hasFormationSegment(file)) throw new Error('禁止通过命令行直接访问 .formation。');
        const st = fs.statSync(file, { throwIfNoEntry: false });
        if (st?.isFile() && st.size <= 128 * 1024) source = fs.readFileSync(file, 'utf8');
      }
      if (source) {
        const { targets, unknown } = scriptDestinations(source, declared);
        for (const dest of targets) target(dest.value);
        if (unknown) target(undefined);
      }
    }
  }
  return writes;
}

function literalTarget(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /[*?\x60$%<>\x00-\x1f]/.test(raw) || raw.includes(',')) {
    throw new Error('命令包含无法核验的写入目标。请使用明确的路径或在 _work/ 内准备中间文件。');
  }
  return raw;
}

function handleHook(payload) {
  const toolName = String(payload.toolCall?.name || '').toLowerCase();
  const args = payload.toolCall?.args || {};
  if (!WRITE_TOOLS.has(toolName) && toolName !== 'run_command') return ['allow', ''];
  const roots = workspaceRoots(payload);
  for (const root of [...roots]) {
    let parent = path.dirname(root);
    while (parent !== path.dirname(parent)) {
      if (fs.existsSync(path.join(parent, '.formation', 'active_run.json')) && !roots.includes(parent)) roots.push(parent);
      parent = path.dirname(parent);
    }
  }
  const defaultCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : roots[0];
  if (WRITE_TOOLS.has(toolName)) {
    const paths = [...new Set([args.Path, args.path, args.TargetFile, args.targetFile].filter((value) => value != null))];
    if (paths.length !== 1 || typeof paths[0] !== 'string' || !paths[0].trim()) {
      return ['deny', '写改工具必须提供唯一的目标路径。'];
    }
    return checkWritePath(payload, roots, defaultCwd, paths[0]);
  }

  const command = String(args.CommandLine || args.command || '');
  if (FORMATION_CMD_RE.test(command)) return ['deny', '禁止通过命令行访问 .formation 内部文件，请使用 formation_* 工具。'];
  const dirs = [...new Set([args.Cwd, args.cwd, args.WorkingDirectory, args.workingDirectory, args.WorkDir, args.workdir].filter(Boolean))];
  if (dirs.length > 1 || (dirs.length && typeof dirs[0] !== 'string')) return ['deny', '命令需要明确的工作目录。'];
  const cwd = path.resolve(defaultCwd, dirs[0] || '.');
  if (hasFormationSegment(cwd) || hasFormationSegment(resolveNonexistentSafe(cwd))) {
    return ['deny', '禁止在 .formation 内执行命令。'];
  }
  const root = findActiveWorkspace(roots, cwd);
  if (root) {
    const state = verifyActiveState(root);
    if (!state.ok) return ['deny', state.err];
  }
  if (!root && !isRestrictedModel(payload)) return ['allow', ''];
  try {
    for (const write of inspectCommand(command, cwd)) {
      const discard = /^(?:\$null|\/dev\/null)$/i.test(write.value || '') || (IS_WIN && /^nul:?$/i.test(write.value || ''));
      if (write.redirect && discard) continue;
      const verdict = checkWritePath(payload, roots, write.cwd, literalTarget(write.value), write.directory);
      if (verdict[0] === 'deny') return verdict;
    }
  } catch (error) {
    return ['deny', error.message];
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
