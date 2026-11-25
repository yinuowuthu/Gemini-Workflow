import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { applySearchReplaceEdits, atomicWriteFile, inside, normalizeRelPath, validateOutput } from './core.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_KIT_DIRS = [
  path.join(PLUGIN_ROOT, 'skills', 'cn-academic-docx'),
  path.join(PLUGIN_ROOT, 'skills', 'sci-plot'),
  path.join(PLUGIN_ROOT, 'skills', 'multi-agent-division', 'scripts'),
];

const MAX_ROUNDS = 50;
const MAX_TOOL_TEXT = 12000;
const COMPACTED_TOOL_OUTPUT = JSON.stringify({
  compacted: true,
  note: 'Earlier tool output omitted to save context. Do NOT re-read files you already read or edited unless a specific test/error line requires it.',
});
const TEST_DIR = '.sandbox-tests';
const CHECKPOINT_FILE = '.sandbox_checkpoint.json';
const INPUTS_FILE = '.sandbox_inputs.json';
const SKIP = new Set(['.git', '.formation', 'node_modules', '__pycache__', '.sandbox_evidence.json', CHECKPOINT_FILE, INPUTS_FILE]);
const WIN = process.platform === 'win32';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const schema = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});
const string = { type: 'string' };
const line = { type: 'integer', minimum: 1 };
const TOOLS = [
  schema('list_files', 'List entries in a sandbox directory.', { dir: string }),
  schema('read_file', 'Read bounded UTF-8 text, with an optional inclusive line range.', {
    path: string, start_line: line, end_line: line,
  }, ['path']),
  schema('write_file', `Write a declared output or a temporary test file under ${TEST_DIR}/.`, {
    path: string, content: string,
  }, ['path', 'content']),
  schema('edit_file', 'Replace one unique exact match in a declared output.', {
    path: string, old_text: string, new_text: string,
  }, ['path', 'old_text', 'new_text']),
  schema('run_test', 'Run python SCRIPT, python -m MODULE, python -c CODE, or pytest in the sandbox.', {
    command: { type: 'string', enum: ['python', 'pytest'] },
    args: { type: 'array', items: string },
  }, ['command']),
];

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const clipped = (text) => text.length <= MAX_TOOL_TEXT ? text : text.slice(0, MAX_TOOL_TEXT) + '\n...[truncated]';

function compactMessages(messages, maxBytes) {
  let protectedStart = Math.max(2, messages.length - 6);
  // A parallel tool batch can span more than six messages. Keep its current reasoning too.
  let last = messages.length - 1;
  while (messages[last]?.role === 'tool') last--;
  protectedStart = Math.min(protectedStart, last);

  const messageBytes = messages.map((msg) => Buffer.byteLength(JSON.stringify(msg)));
  let bytes = 1 + messages.length + messageBytes.reduce((sum, size) => sum + size, 0);
  const resize = (index) => {
    const size = Buffer.byteLength(JSON.stringify(messages[index]));
    bytes += size - messageBytes[index];
    messageBytes[index] = size;
  };
  for (let i = 2; i < protectedStart && bytes > maxBytes; i++) {
    if (messages[i].role !== 'assistant' || messages[i].reasoning_content === undefined) continue;
    delete messages[i].reasoning_content;
    resize(i);
  }
  for (let i = 2; i < protectedStart && bytes > maxBytes; i++) {
    if (messages[i].role !== 'tool') continue;
    if (Buffer.byteLength(JSON.stringify(messages[i].content)) <=
        Buffer.byteLength(JSON.stringify(COMPACTED_TOOL_OUTPUT))) continue;
    messages[i].content = COMPACTED_TOOL_OUTPUT;
    resize(i);
  }
  // Old write/edit arguments can also be large. Drop complete exchanges so
  // that every retained tool response still has its matching tool call.
  let end = 2;
  while (end < protectedStart && bytes > maxBytes) {
    let next = end + 1;
    while (messages[next]?.role === 'tool') next++;
    if (next > protectedStart) break;
    for (; end < next; end++) bytes -= messageBytes[end] + 1;
  }
  messages.splice(2, end - 2);
  // If still over budget (e.g. a large recent batch), strip older reasoning_content inside the protected tail too.
  if (bytes > maxBytes) {
    let tailLast = messages.length - 1;
    while (tailLast > 2 && messages[tailLast]?.role === 'tool') tailLast--;
    for (let i = 2; i < tailLast && bytes > maxBytes; i++) {
      if (messages[i].role === 'assistant' && messages[i].reasoning_content !== undefined) {
        delete messages[i].reasoning_content;
        bytes = Buffer.byteLength(JSON.stringify(messages));
      }
    }
    for (let i = 2; i < tailLast && bytes > maxBytes; i++) {
      if (messages[i].role === 'tool' && typeof messages[i].content === 'string' && messages[i].content.length > 512) {
        messages[i].content = COMPACTED_TOOL_OUTPUT;
        bytes = Buffer.byteLength(JSON.stringify(messages));
      }
    }
    // Last-resort drop of older exchanges inside tail (always preserving system, initial user, and the latest exchange).
    while (bytes > maxBytes) {
      let latestStart = messages.length - 1;
      while (latestStart > 2 && messages[latestStart]?.role === 'tool') latestStart--;
      if (latestStart <= 2) break;
      let next = 3;
      while (next < latestStart && messages[next]?.role === 'tool') next++;
      messages.splice(2, next - 2);
      bytes = Buffer.byteLength(JSON.stringify(messages));
    }
  }
}

function relPath(raw) {
  const rel = normalizeRelPath(raw, 'sandbox path');
  if (rel.split('/').some((part) => SKIP.has(part.toLowerCase()) || /[<>|"*?\x7f]/u.test(part))) {
    throw new Error(`Unavailable sandbox path: ${rel}`);
  }
  return rel;
}

async function checkedPath(root, rel, { makeDirs = false, kind = 'file', missing = false } = {}) {
  if (!rel) return root;
  const segments = rel.split('/');
  const resolved = path.resolve(root, rel);
  if (resolved === root || !inside(root, resolved)) throw new Error('Path escapes sandbox');
  let current = root;
  for (const [i, seg] of segments.entries()) {
    current = path.join(current, seg);
    const expectedDir = i < segments.length - 1 || kind === 'dir';
    const st = await fs.lstat(current).catch(async (e) => {
      if (e.code !== 'ENOENT') throw e;
      if (expectedDir && makeDirs) {
        await fs.mkdir(current).catch((mkdirError) => {
          if (mkdirError.code !== 'EEXIST') throw mkdirError;
        });
        return fs.lstat(current);
      }
      if (missing && i === segments.length - 1) return null;
      throw e;
    });
    if (!st) continue;
    if (st.isSymbolicLink() || (expectedDir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) {
      throw new Error(`Expected an ordinary ${expectedDir ? 'directory' : 'file'} at ${rel}`);
    }
    if (!inside(root, await fs.realpath(current))) throw new Error('Path escapes sandbox');
  }
  return resolved;
}

// Audit normal Python file operations and keep writes in the test scratch area.
// CPython audit hooks are defense in depth, not an OS sandbox for hostile code.
const TEST_BOOTSTRAP = String.raw`
import os, runpy, site, sys, sysconfig

if os.name == "nt":
    import _winapi, msvcrt
    # Windows subprocess and pytest import these modules during startup.
    # Disable the native entry point as well as the subprocess audit event.
    def deny_process(*args, **kwargs):
        raise PermissionError("child processes are disabled in tests")
    _winapi.CreateProcess = deny_process

root = os.path.normcase(os.path.realpath(os.getcwd()))
scratch = os.path.normcase(os.path.join(root, ".sandbox-tests"))
user_site = site.getusersitepackages()
extra_sites = [user_site] if isinstance(user_site, str) and os.path.isdir(user_site) else []
runtime = tuple(set(os.path.realpath(p) for p in sys.path + [
    sys.prefix, sys.base_prefix,
    sysconfig.get_path("stdlib"), sysconfig.get_path("platstdlib"),
    sysconfig.get_path("purelib"), sysconfig.get_path("platlib"), *extra_sites
] if p and os.path.exists(p)))

sys_ro_candidates = []
if os.name == "nt":
    win_dir = os.environ.get("SystemRoot") or os.environ.get("WINDIR") or r"C:\Windows"
    local_app = os.environ.get("LOCALAPPDATA") or ""
    user_prof = os.environ.get("USERPROFILE") or ""
    sys_ro_candidates.extend([
        os.path.join(win_dir, "Fonts"),
        os.path.join(win_dir, "System32"),
        os.path.join(win_dir, "SysWOW64"),
        os.path.join(win_dir, "Globalization"),
        os.path.join(local_app, "Microsoft", "Windows", "Fonts") if local_app else "",
        os.path.join(user_prof, ".matplotlib") if user_prof else "",
    ])
else:
    sys_ro_candidates.extend([
        "/usr/share/fonts", "/usr/local/share/fonts",
        "/Library/Fonts", "/System/Library/Fonts",
        "/usr/share/zoneinfo", "/etc/fonts",
    ])
sys_readonly = tuple(set(os.path.realpath(p) for p in sys_ro_candidates if p and os.path.exists(p)))
kit_dirs = tuple(set(
    os.path.realpath(p) for p in os.environ.get("FORMATION_KIT_DIRS", "").split(os.pathsep)
    if p and os.path.isdir(p)
))
read_roots = (root,) + runtime + sys_readonly + kit_dirs

def within(base, candidate):
    try:
        base = os.path.normcase(base)
        return os.path.normcase(os.path.commonpath([base, candidate])) == base
    except ValueError:
        return False

def require(item, write=False):
    if isinstance(item, int) and not write:
        return
    name = os.fsdecode(item)
    if name == os.devnull:
        return
    candidate = os.path.normcase(os.path.realpath(name))
    if write and within(scratch, candidate):
        return
    if not write and any(within(base, candidate) for base in read_roots):
        return
    raise PermissionError(f"sandbox {'write' if write else 'read'} denied for path outside permitted directories: {candidate}")

def audit(event, args):
    if event == "open":
        fd, mode, flags = args
        write = flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
        require(fd, bool(write))
    elif event in {"os.mkdir", "os.remove", "os.rmdir", "os.chmod", "os.utime", "os.truncate",
                   "os.chown", "os.setxattr", "os.removexattr", "os.chflags"}:
        require(args[0], True)
    elif event == "os.rename":
        require(args[0], True)
        require(args[1], True)
    elif event in {"os.chdir", "os.listdir", "os.scandir"} and args[0] is not None:
        require(args[0])
    elif event.startswith(("socket.", "subprocess.")) or event in {
        "os.system", "os.exec", "os.spawn", "os.posix_spawn", "os.fork", "os.forkpty",
        "os.symlink", "os.link", "os.startfile", "os.startfile/2", "os.kill", "os.killpg",
        "os.fwalk", "os.fchdir"
    }:
        raise PermissionError("operation disabled in tests: " + event)
    elif event == "import":
        name, filename = args[:2]
        if name in {"_winapi", "_overlapped"} or (
            isinstance(filename, str) and filename.lower().endswith((".pyd", ".so", ".dll"))
            and not any(within(base, os.path.realpath(filename)) for base in runtime)
        ):
            raise ImportError("native module disabled in tests: " + name)

sys.addaudithook(audit)
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")
sys.path[:0] = [root, *kit_dirs, *extra_sites, sysconfig.get_path("purelib"), sysconfig.get_path("platlib")]
mode, *argv = sys.argv[1:]
if mode == "pytest":
    sys.argv = ["pytest", "-o", "cache_dir=.sandbox-tests/.pytest_cache", *argv]
    runpy.run_module("pytest", run_name="__main__", alter_sys=True)
elif argv[0] == "-m":
    sys.argv = argv[1:]
    runpy.run_module(argv[1], run_name="__main__", alter_sys=True)
elif argv[0] == "-c":
    sys.argv = ["-c", *argv[2:]]
    exec(compile(argv[1], "<test command>", "exec"), {"__name__": "__main__"})
else:
    require(argv[0])
    sys.argv = argv
    runpy.run_path(argv[0], run_name="__main__")
`;

async function findPython(sandboxDir) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || inside(sandboxDir, dir)) continue;
    for (const name of WIN ? ['python.exe'] : ['python3', 'python']) {
      const candidate = path.join(dir, name);
      const real = await fs.realpath(candidate).catch(() => null);
      if (real && !inside(sandboxDir, real) && (await fs.stat(real)).isFile()) return candidate;
    }
  }
  throw new Error('Python executable not found on PATH');
}

async function runTest(sandboxDir, command, args, signal) {
  if (!['python', 'pytest'].includes(command) || !Array.isArray(args) || args.length > 32 ||
      args.some((arg) => typeof arg !== 'string' || arg.length > 1024 || arg.includes('\0'))) {
    throw new Error('Only python and pytest with a bounded string argument array are allowed');
  }
  if (command === 'python') {
    if (args[0] === '-m') {
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(args[1] || '')) throw new Error('Expected python -m MODULE');
    } else if (args[0] === '-c') {
      if (!args[1]) throw new Error('Expected python -c CODE');
    } else {
      if (!args[0] || !/\.py$/i.test(args[0])) throw new Error('Expected python SCRIPT.py, python -m MODULE, or python -c CODE');
      await checkedPath(sandboxDir, relPath(args[0]));
    }
  }
  const scratch = await checkedPath(sandboxDir, TEST_DIR, { kind: 'dir', makeDirs: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|systemdrive|pathext|lang|lc_all|appdata|localappdata|userprofile|homedrive|homepath)$/i.test(name)));
  Object.assign(env, {
    PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
    MPLBACKEND: 'Agg', MPLCONFIGDIR: scratch, XDG_CACHE_HOME: scratch, FONTCONFIG_CACHE: scratch,
    TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    FORMATION_KIT_DIRS: BUILTIN_KIT_DIRS.join(path.delimiter),
  });
  const python = await findPython(sandboxDir);
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', TEST_BOOTSTRAP, command, ...args], {
      cwd: sandboxDir, env, shell: false, windowsHide: true, detached: !WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (stream) => {
      const chunks = [];
      let size = 0;
      let truncated = false;
      stream.on('data', (chunk) => {
        const part = chunk.subarray(0, Math.max(0, MAX_TOOL_TEXT - size));
        if (part.length) chunks.push(part);
        size += part.length;
        truncated ||= part.length < chunk.length;
      });
      return () => Buffer.concat(chunks, size).toString('utf8') + (truncated ? '\n...[truncated]' : '');
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    let failure = '';
    let treeCleanup;
    const kill = (reason) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      if (WIN) {
        treeCleanup = new Promise((done) => {
          const taskkill = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
          const killer = spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
            shell: false, windowsHide: true, stdio: 'ignore',
          });
          killer.once('error', () => { child.kill(); done(); });
          killer.once('exit', (code) => { if (code !== 0) child.kill(); done(); });
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const onAbort = () => kill('Test cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => kill('Test timed out after 60 seconds'), 60000);
    child.on('error', (error) => { failure ||= error.message; });
    child.on('close', async (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await treeCleanup;
      resolve({ exitCode, stdout: stdout(), stderr: [stderr(), failure].filter(Boolean).join('\n') });
    });
  });
}

export async function runSandboxTask({
  task, planName, rootReal, runDir, parts = [], baseTexts, limits, endpoint, signal, onStep, repairFeedback,
  isResume = false, reuseSandbox = isResume, inputsChanged = false, repairId,
}) {
  const runReal = await fs.realpath(runDir);
  if (runReal === rootReal || !inside(rootReal, runReal) || !/^[a-z][a-z0-9-]{0,31}$/.test(task.id)) {
    throw new Error('Invalid sandbox run directory or task id');
  }
  const parent = await checkedPath(runReal, 'sandbox', { kind: 'dir', makeDirs: true });
  const sandboxDir = path.join(parent, task.id);
  const previous = await fs.lstat(sandboxDir).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (previous) await checkedPath(parent, task.id, { kind: 'dir' });
  if (previous && !reuseSandbox) await fs.rm(sandboxDir, { recursive: true });
  if (!previous || !reuseSandbox) await fs.mkdir(sandboxDir);

  const outputs = new Map(task.outputs.map((o) => {
    const rel = relPath(o.path);
    if (rel.split('/')[0].toLowerCase() === TEST_DIR) throw new Error(`${TEST_DIR} is reserved for test files`);
    return [rel.toLowerCase(), o];
  }));
  const copied = new Map();
  const inputIndex = [];
  const readMetadata = async (name) => {
    try {
      const file = await checkedPath(sandboxDir, name);
      if ((await fs.stat(file)).size <= 64 * 1024) {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
      }
    } catch {
      /* Missing, malformed or unsafe metadata cannot establish provenance. */
    }
    return null;
  };
  const priorInputs = previous && reuseSandbox ? await readMetadata(INPUTS_FILE) : null;
  const savedCheckpoint = previous && reuseSandbox && !inputsChanged ? await readMetadata(CHECKPOINT_FILE) : null;
  const checkpoint = savedCheckpoint?.repairId === repairId && (!repairFeedback || repairId)
    ? savedCheckpoint : null;
  const clearCheckpoint = () => fs.unlink(path.join(sandboxDir, CHECKPOINT_FILE)).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!checkpoint) await clearCheckpoint();
  for (const part of parts) {
    signal?.throwIfAborted();
    const match = /^(workspace:|task:[a-z][a-z0-9-]*:)(.+)$/s.exec(part.label);
    if (!match) throw new Error(`Invalid sandbox input label: ${part.label}`);
    if (match[2].split('/').some((seg) => SKIP.has(seg.toLowerCase()))) continue;
    const inputRel = relPath(match[2]);
    if (inputRel.split('/')[0].toLowerCase() === TEST_DIR) throw new Error(`${TEST_DIR} is reserved for test files`);
    const key = inputRel.toLowerCase();
    const bytes = part.bytes ?? Buffer.from(part.text, 'utf8');
    const hash = digest(bytes);
    const prior = copied.get(key);
    if (prior && prior.hash !== hash) throw new Error(`Sandbox input collision: ${part.label} and ${prior.label}`);
    const rel = outputs.get(key)?.path || prior?.rel || inputRel;
    if (!prior || match[1].startsWith('task:')) {
      copied.set(key, { hash, bytes: bytes.length, content: bytes, label: part.label, rel });
    }
    inputIndex.push(`${part.label} -> ${rel}`);
  }
  const refreshed = new Set();
  for (const [key, input] of copied) {
    const dest = await checkedPath(sandboxDir, input.rel, { makeDirs: true, missing: true });
    const sameBase = priorInputs ? priorInputs[key] === input.hash : !inputsChanged;
    if (reuseSandbox && outputs.has(key) && input.label.startsWith('workspace:') && sameBase) {
      try {
        await fs.writeFile(dest, input.content, { flag: 'wx' });
      } catch (e) {
        if (e.code === 'EEXIST') continue;
        throw e;
      }
    } else {
      await atomicWriteFile(dest, input.content);
    }
    refreshed.add(key);
  }
  await atomicWriteFile(path.join(sandboxDir, INPUTS_FILE), JSON.stringify(Object.fromEntries(
    [...copied].filter(([key]) => outputs.has(key)).map(([key, input]) => [key, input.hash])
  )));

  const baselineFor = (key) => {
    const text = baseTexts?.get(key);
    return copied.get(key) ?? (text === undefined ? null : { hash: digest(text), bytes: Buffer.byteLength(text) });
  };
  const touched = new Set();
  const writtenUnchanged = new Map();
  const preserved = [];
  let checkpointNote = '';
  if (previous && reuseSandbox) {
    for (const [key, output] of outputs) {
      signal?.throwIfAborted();
      if (refreshed.has(key)) continue;
      try {
        const abs = await checkedPath(sandboxDir, output.path);
        const baseline = baselineFor(key);
        if (baseline && (await fs.stat(abs)).size === baseline.bytes && digest(await fs.readFile(abs)) === baseline.hash) {
          if (checkpoint?.outputHashes?.[key] !== baseline.hash) continue;
          writtenUnchanged.set(key, baseline.hash);
        }
        touched.add(key);
        preserved.push(output.path);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (checkpoint) {
      const cp = checkpoint;
      const cpLines = [
        `上次执行已推进 ${cp.roundsUsed ?? '?'} 轮，本次保留 ${preserved.length}/${outputs.size} 份声明产物。`,
        typeof cp.lastTestSummary === 'string' && cp.lastTestSummary ? `最近一次测试结果：${cp.lastTestSummary}` : '',
        Array.isArray(cp.recentActions) && cp.recentActions.length
          ? `最近步骤：${cp.recentActions.filter((a) => typeof a === 'string').slice(-5).join(', ')}` : '',
        typeof cp.lastFeedback === 'string' && cp.lastFeedback ? `上次校验提示：${cp.lastFeedback}` : '',
      ].filter(Boolean);
      if (cpLines.length) checkpointNote = `RESUMED CHECKPOINT:\n${cpLines.join('\n')}`;
    }
  }
  const messages = [
    { role: 'system', content: [
      `Implement the task using these tools. Edit declared outputs ONLY via write_file/edit_file. Put disposable tests under ${TEST_DIR}/.`,
      `SANDBOX RULES (strict): (1) Python executed via run_test may ONLY write files inside ${TEST_DIR}/ (never write declared outputs to "." from Python; use write_file instead). (2) subprocess, os.system, and network calls are disabled in run_test—invoke target scripts directly as run_test(command="python", args=["script.py", "--out-dir", "${TEST_DIR}/out"]).`,
      `BUILTIN READ-ONLY KITS (already on sys.path, do NOT inspect their source):`,
      `- metrics_kit: round_half_up(v, digits=1)->str, round_float(v, digits=1)->float, pct_change(base, curr, digits=1)->dict, summarize_series(vals, digits=2)->dict, check_threshold(v, limit, op="<=", pass_label="达标", fail_label="未达标")->dict, save_metrics_json(path, data)->Path`,
      `- plot_kit: OKABE_ITO, LINE_STYLES, MARKERS, setup_sci_style(base_size=10.5), create_figure(width_cm=15.0, height_cm=6.8, nrows=1, ncols=1), style_axes(ax, xlabel="", ylabel="", panel_label="", grid=True), save_figure(fig, out_dir, stem, dpi=600)->(png, pdf)`,
      `- docx_kit: open_template_doc(path), create_report_doc(header_left="", header_right="", margin_cm=2.5), add_title(doc, text), add_heading_cn(doc, text, level=1), add_body(doc, text), replace_paragraph_preserve_style(p, text), add_equation(doc, expr, eq_num=1, note_symbols=None), add_figure(doc, img_path, caption, width_cm=15.0, seq_num=1, note=None), add_three_line_table(doc, headers, rows, caption, col_widths_cm=None, total_width_cm=16.0, seq_num=1, note=None, col_aligns=None), add_markdown_body(doc, md, on_fig=None, on_table=None), round_half_up(v, digits=1)`,
      `Work efficiently in minimal rounds: batch independent reads/writes in one turn, write complete files in one write_file call, and run one combined verification test. Stop immediately once all declared outputs are written and core verification passes (exitCode=0); reply directly in plain text to submit.`,
    ].join('\n') },
    { role: 'user', content: [
      `PLAN: ${planName}\nTASK: ${task.id}\n${task.instruction}`,
      `COPIED INPUTS:\n${inputIndex.join('\n')}`,
      `REQUIRED OUTPUTS:\n${JSON.stringify(task.outputs)}`,
      preserved.length && `RESUMED SANDBOX PROGRESS: 以下输出文件已保留上次写入内容，请直接在此基础上继续检查、补全与测试，不要推倒重写。\n${preserved.join('\n')}`,
      checkpointNote,
      repairFeedback && `REVIEW REPAIR FEEDBACK:\n${repairFeedback}`,
    ].filter(Boolean).join('\n\n') },
  ];
  const testLogs = [];
  const calls = [];
  const testOutcomes = new Set();
  const seenReads = new Set();
  const readRanges = new Map();
  const recentActions = [];
  const fetchImpl = endpoint.fetchImpl ?? globalThis.fetch;
  const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let maxTokens = limits.maxOutputTokensPerCall;
  const legacyResume = isResume && limits.maxCalls === 32;
  const maxCalls = legacyResume ? Math.max(limits.maxCalls, MAX_ROUNDS) : limits.maxCalls;
  const maxTotalInputBytes = legacyResume ? Math.max(limits.maxTotalInputBytes, 16 * 1024 * 1024) : limits.maxTotalInputBytes;
  const compactThreshold = Math.floor(limits.maxInputBytesPerCall * 0.85);
  let inputTotal = 0;
  let idleRounds = 0;
  let lastTestPassed = false;
  let lastNudgeRound = 0;
  let lastFeedback;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let choice;
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      const request = { model: endpoint.model, messages, tools: TOOLS, tool_choice: 'auto', max_tokens: maxTokens };
      let body = JSON.stringify(request);
      if (Buffer.byteLength(body) > compactThreshold) {
        const overhead = Buffer.byteLength(JSON.stringify({ ...request, messages: [] })) - 2;
        compactMessages(messages, compactThreshold - overhead);
        body = JSON.stringify(request);
      }
      const inputBytes = Buffer.byteLength(body);
      if (inputBytes > limits.maxInputBytesPerCall) throw new Error(`Sandbox request exceeds maxInputBytesPerCall (${inputBytes} bytes)`);
      if (calls.length >= maxCalls || inputTotal + inputBytes > maxTotalInputBytes) {
        throw new Error('Sandbox request budget exhausted');
      }
      await onStep?.({ type: 'call-start', round, inputBytes, maxTokens });
      signal?.throwIfAborted();
      inputTotal += inputBytes;
      const call = { round, inputBytes, maxTokens };
      calls.push(call);
      const timeout = AbortSignal.timeout(limits.callTimeoutMs);
      const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res, raw;
      try {
        res = await fetchImpl(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.apiKey}` },
          body, signal: callSignal, redirect: 'error',
        });
        raw = await res.text();
      } catch (e) {
        signal?.throwIfAborted();
        if (timeout.aborted) {
          const error = new Error(`Sandbox model call exceeded callTimeoutMs (${limits.callTimeoutMs})`);
          error.code = 'ETIMEOUT_CALL';
          throw error;
        }
        throw e;
      }
      call.httpStatus = res.status;
      if (res.ok) {
        const payload = JSON.parse(raw);
        choice = payload.choices?.[0];
        if (!choice?.message) throw new Error('Sandbox model response is missing choices[0].message');
        call.finishReason = choice.finish_reason;
        call.usage = payload.usage;
      }
      await onStep?.({ type: 'call-end', ...call });
      if (res.ok) break;
      if (res.status === 400 && /max[ _-]?tokens/i.test(raw) && maxTokens > 1024 && retry < 8) {
        maxTokens = Math.max(1024, Math.floor(maxTokens / 2));
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && retry < 2) {
        const seconds = Number(res.headers?.get('retry-after'));
        await delay(Math.min(2000, Math.max(250 * 2 ** retry, seconds * 1000 || 0)), undefined, { signal });
        continue;
      }
      throw new Error(`Sandbox model HTTP ${res.status}: ${raw.slice(0, 500)}`);
    }

    const msg = choice.message;
    const toolCalls = msg.tool_calls || [];
    const assistant = { role: 'assistant', content: msg.content ?? null };
    if (typeof msg.reasoning_content === 'string') assistant.reasoning_content = msg.reasoning_content;
    if (toolCalls.length) assistant.tool_calls = toolCalls;
    messages.push(assistant);
    let progress = false;
    let wroteThisRound = false;
    for (const call of toolCalls) {
      signal?.throwIfAborted();
      let result;
      try {
        const name = call.function.name;
        const args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a tool argument object');
        if (name === 'list_files') {
          const dir = args.dir ? relPath(args.dir) : '';
          const abs = await checkedPath(sandboxDir, dir, { kind: 'dir' });
          const listing = (await fs.readdir(abs, { withFileTypes: true }))
            .filter((entry) => !SKIP.has(entry.name.toLowerCase()) && (entry.isFile() || entry.isDirectory()))
            .map((entry) => entry.name + (entry.isDirectory() ? '/' : ''));
          result = { entries: clipped(listing.join('\n')) };
          const readKey = `list:${dir}`;
          if (!seenReads.has(readKey)) {
            seenReads.add(readKey);
            progress = true;
          }
        } else if (name === 'read_file') {
          const relRead = relPath(args.path);
          const abs = await checkedPath(sandboxDir, relRead);
          const start = args.start_line ?? 1;
          const end = args.end_line ?? start + 399;
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
            throw new Error('Invalid inclusive line range');
          }
          if ((await fs.stat(abs)).size > Math.max(limits.maxArtifactBytes, limits.maxInputBytesPerCall)) {
            throw new Error('File is too large to read using read_file');
          }
          const lines = utf8.decode(await fs.readFile(abs)).split(/\r?\n/);
          const last = Math.min(end, start + 399, lines.length);
          result = { start_line: start, end_line: last, total_lines: lines.length, text: clipped(lines.slice(start - 1, last).join('\n')) };
          const fileKey = relRead.toLowerCase();
          const readKey = `read:${fileKey}:${start}-${last}`;
          const intervals = readRanges.get(fileKey) || [];
          let uncovered = false;
          let cursor = start;
          for (const [s, e] of intervals) {
            if (e < cursor) continue;
            if (s > last) break;
            if (s > cursor) { uncovered = true; break; }
            cursor = Math.max(cursor, e + 1);
            if (cursor > last) break;
          }
          if (cursor <= last) uncovered = true;
          if (uncovered) {
            intervals.push([start, last]);
            intervals.sort((a, b) => a[0] - b[0]);
            const merged = [];
            for (const iv of intervals) {
              if (!merged.length || iv[0] > merged[merged.length - 1][1] + 1) merged.push([...iv]);
              else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
            }
            readRanges.set(fileKey, merged);
            seenReads.add(readKey);
            progress = true;
          } else {
            result.note = 'All lines in this range were already read earlier. Do not re-read; proceed to edit, test, or finish.';
          }
        } else if (name === 'write_file' || name === 'edit_file') {
          const requested = relPath(args.path);
          const key = requested.toLowerCase();
          const output = outputs.get(key);
          if (!output && (name !== 'write_file' || !requested.startsWith(TEST_DIR + '/'))) {
            throw new Error('Path is not a declared output or a permitted temporary test file');
          }
          const rel = output?.path || requested;
          const abs = await checkedPath(sandboxDir, rel, { makeDirs: name === 'write_file', missing: name === 'write_file' });
          const before = await fs.readFile(abs).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
            return null;
          });
          const content = name === 'write_file' ? args.content :
            applySearchReplaceEdits(rel, utf8.decode(before), [args]);
          if (typeof content !== 'string' || Buffer.byteLength(content) > limits.maxArtifactBytes) {
            throw new Error('Expected text content within the artifact byte limit');
          }
          const updated = Buffer.from(content, 'utf8');
          const changed = !before || !before.equals(updated);
          if (changed) {
            await atomicWriteFile(abs, updated);
            wroteThisRound = true;
            lastTestPassed = false;
          }
          if (output) {
            touched.add(key);
            const baseline = copied.get(key);
            if (baseline?.bytes === updated.length && baseline.hash === digest(updated)) writtenUnchanged.set(key, baseline.hash);
            else writtenUnchanged.delete(key);
          }
          progress ||= changed;
          result = { path: rel, bytes: updated.length, changed };
        } else if (name === 'run_test') {
          const argsList = args.args ?? [];
          result = await runTest(sandboxDir, args.command, argsList, signal);
          testLogs.push({ command: args.command, args: argsList, ...result });
          lastTestPassed = result.exitCode === 0;
          const key = JSON.stringify([args.command, argsList, result.exitCode, result.stderr, result.stdout]);
          progress ||= !testOutcomes.has(key);
          testOutcomes.add(key);
        } else {
          throw new Error(`Unknown sandbox tool: ${name}`);
        }
      } catch (e) {
        signal?.throwIfAborted();
        result = { error: e.message };
      }
      const toolLabel = call.function?.name || 'unknown';
      const detail = result.error ? 'err' : result.exitCode !== undefined ? `exit=${result.exitCode}` : (result.path || '');
      recentActions.push(`r${round}:${toolLabel}${detail ? `(${detail})` : ''}`);
      if (recentActions.length > 8) recentActions.shift();
      await onStep?.({
        type: 'tool-end', round, tool: call.function?.name, ok: !result.error,
        ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
      });
      if (call === toolCalls[toolCalls.length - 1] && touched.size === outputs.size && !wroteThisRound) {
        const shouldNudge =
          (lastTestPassed && round >= 2) ||
          round >= 12 ||
          round >= MAX_ROUNDS - 5;
        if (shouldNudge && round - lastNudgeRound >= 2) {
          lastNudgeRound = round;
          result.host_hint = lastTestPassed
            ? 'All declared output files are written and your latest test passed (exitCode=0). Stop calling tools and reply now with a brief plain-text summary to finish the task.'
            : 'All declared output files already exist. Stop re-reading files; if needed run one final verification test, otherwise reply now in plain text (with no tool calls) to submit your work.';
        }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    if (!toolCalls.length) {
      if (choice.finish_reason === 'stop') {
        const files = new Map();
        const diffSummary = [];
        const problems = [];
        let total = 0;
        for (const [key, output] of outputs) {
          try {
            const abs = await checkedPath(sandboxDir, output.path);
            if (!touched.has(key)) throw new Error('output was not written or edited');
            if ((await fs.stat(abs)).size > limits.maxArtifactBytes) throw new Error('output exceeds maxArtifactBytes');
            const buf = await fs.readFile(abs);
            const entry = await validateOutput(output, utf8.decode(buf), task.role, limits, true);
            if (!entry.content.trim()) throw new Error('output is empty');
            total += entry.bytes;
            const baseline = baselineFor(key);
            const sha256 = digest(buf);
            diffSummary.push({
              path: output.path, change: !baseline ? 'added' : baseline.hash === sha256 ? 'unchanged' : 'modified',
              beforeBytes: baseline?.bytes ?? 0, afterBytes: entry.bytes, beforeSha256: baseline?.hash ?? null, sha256,
            });
            files.set(key, entry);
          } catch (e) {
            problems.push(`${output.path}: ${e.code === 'ENOENT' ? 'missing output' : e.message}`);
          }
        }
        if (total > limits.maxTaskArtifactBytes) problems.push(`Output total ${total} exceeds maxTaskArtifactBytes`);
        signal?.throwIfAborted();
        if (!problems.length) {
          await clearCheckpoint();
          return { summary: String(msg.content ?? '').trim().slice(0, 400), files, testLogs, calls, diffSummary };
        }
        lastFeedback = problems.join('\n');
      } else {
        lastFeedback = `Model stopped with finish_reason=${choice.finish_reason}; continue with smaller tool calls.`;
      }
      messages.push({ role: 'user', content: `Host validation requires another iteration:\n${lastFeedback}` });
    }
    idleRounds = progress ? 0 : idleRounds + 1;
    if (idleRounds >= 6) break;
  }
  const lastTest = testLogs.length ? testLogs[testLogs.length - 1] : null;
  const lastTestSummary = lastTest
    ? `${lastTest.command} ${(lastTest.args || []).join(' ')} -> exitCode=${lastTest.exitCode}`
    : '';
  signal?.throwIfAborted();
  const outputHashes = Object.fromEntries(writtenUnchanged);
  await atomicWriteFile(
    path.join(sandboxDir, CHECKPOINT_FILE),
    JSON.stringify({
      savedAt: new Date().toISOString(),
      repairId,
      roundsUsed: calls.length,
      idleRounds,
      outputHashes,
      lastTestPassed,
      lastTestSummary,
      recentActions: recentActions.slice(-8),
      lastFeedback: lastFeedback || null,
    }, null, 2) + '\n',
  );

  if (idleRounds < 6 && touched.size > 0) {
    const pauseErr = new Error(
      `这一步工作量稍大，本轮已稳步推进 ${calls.length}/${MAX_ROUNDS} 轮，已写好的 ${touched.size}/${outputs.size} 份文件与进度检查点已完整保存；直接点「继续执行」即可接着收尾，前面完成的节点不会重跑。`
    );
    pauseErr.code = 'EPAUSED';
    throw pauseErr;
  }
  const diag = `rounds=${calls.length}/${MAX_ROUNDS}, idleRounds=${idleRounds}, touched=${touched.size}/${outputs.size}, recent=[${recentActions.slice(-5).join(', ')}]`;
  const error = new Error(`Sandbox task ${task.id} did not finish within its progress budget (${diag})${lastFeedback ? ': ' + lastFeedback : ''}`);
  error.code = 'EACCEPT';
  throw error;
}
