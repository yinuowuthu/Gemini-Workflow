import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  applySearchReplaceEdits, atomicWriteFile, BUDGET_EXHAUSTED, DEFAULT_LIMITS, effectiveBudgetLimits, filePathsConflict, inside,
  normalizeLimits, normalizeTestCommand, requiresSandboxTest, sandboxFilePath, SANDBOX_BATCH_DIR as BATCH_DIR,
  SANDBOX_RESERVED_NAMES as SKIP, SANDBOX_TEST_DIR as TEST_DIR, validateOutput,
} from './core.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_KIT_DIRS = [
  path.join(PLUGIN_ROOT, 'skills', 'cn-academic-docx'),
  path.join(PLUGIN_ROOT, 'skills', 'sci-plot'),
  path.join(PLUGIN_ROOT, 'skills', 'multi-agent-division', 'scripts'),
];

const MAX_ROUNDS = 50;
const COMPACT_TRIGGER_RATIO = 0.85;
const COMPACT_TARGET_RATIO = 0.55;
const MAX_TOOL_TEXT = 12000;
const MAX_BATCH_READ_FILES = 8;
const MAX_BATCH_WRITE_FILES = 8;
const MAX_READ_LINES = 400;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_ENTRIES = 2000;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
const FINAL_OUTPUT_NUDGE_ROUND = 35;
const OUTPUT_NUDGE_ROUNDS = new Set([15, 25, FINAL_OUTPUT_NUDGE_ROUND]);
const OUTPUT_NUDGE_GAP = 12;
const MAX_STALLED_ROUNDS = 24;
const MAX_INACTIVE_ROUNDS = 6;
const REWRITE_THRESHOLD = 5;
const MAX_SCRATCH_FILES_REPORTED = 30;
const COMPACTED_TOOL_OUTPUT = JSON.stringify({
  compacted: true,
  note: 'Earlier tool output omitted to save context. Do NOT re-read files you already read or edited unless a specific test/error line requires it.',
});
const CHECKPOINT_FILE = '.sandbox_checkpoint.json';
const CHECKPOINT_VERSION = 2;
const BATCH_RE = /^\.sandbox-tests\/\.runs\/test-[A-Za-z0-9]+$/;
const INPUTS_FILE = '.sandbox_inputs.json';
const SCRATCH_SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', '.matplotlib', 'fontconfig', '.cache']);
const WIN = process.platform === 'win32';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const schema = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});
const string = { type: 'string' };
const line = { type: 'integer', minimum: 1 };
const requestedRange = { path: string, start_line: line, end_line: line };
const edit = { old_text: string, new_text: string };
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOLS = [
  schema('list_files', 'List entries in a sandbox directory.', { dir: string }),
  schema('search_files', 'Find literal, case-sensitive text or symbols in a sandbox directory.', {
    query: string, dir: string, max_matches: { ...line, maximum: 80 },
  }, ['query']),
  schema('read_file', 'Read bounded UTF-8 text, with an optional inclusive line range.', requestedRange, ['path']),
  schema('read_files', 'Read up to 8 UTF-8 files under a shared text limit. Each item may specify an inclusive line range.', {
    paths: { type: 'array', items: { anyOf: [string, object(requestedRange, ['path'])] }, minItems: 1, maxItems: MAX_BATCH_READ_FILES },
    max_lines_per_file: { ...line, maximum: MAX_READ_LINES },
  }, ['paths']),
  schema('write_file', `Write a declared output or a temporary test file under ${TEST_DIR}/.`, {
    path: string, content: string,
  }, ['path', 'content']),
  schema('edit_file', 'Replace one unique exact match in a declared output or temporary test file.', {
    path: string, old_text: string, new_text: string,
  }, ['path', 'old_text', 'new_text']),
  schema('write_files', 'Batch writes and exact edits. Each path may occur once and uses either content or a list of edits.', {
    files: { type: 'array', minItems: 1, maxItems: MAX_BATCH_WRITE_FILES, items: { anyOf: [
      object({ path: string, content: string }, ['path', 'content']),
      object({ path: string, edits: { type: 'array', minItems: 1, maxItems: 16, items: object(edit, Object.keys(edit)) } }, ['path', 'edits']),
    ] } },
  }, ['files']),
  schema('promote_artifact', `Copy generated UTF-8 text from ordinary ${TEST_DIR}/ scratch to a declared output. Managed test batches use fromScratch and are collected by the host.`, {
    from_path: string, to_path: string,
  }, ['from_path', 'to_path']),
  schema('run_test', 'Run python SCRIPT, python -m MODULE, python -c CODE, or pytest in the sandbox.', {
    command: { type: 'string', enum: ['python', 'pytest'] },
    args: { type: 'array', items: string },
  }, ['command']),
];

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const clipped = (text) => text.length <= MAX_TOOL_TEXT ? text : text.slice(0, MAX_TOOL_TEXT) + '\n...[truncated]';
const TEST_OUTPUT_ENV = 'os.environ["FORMATION_TEST_OUTPUT_DIR"]';
const GENERATED_OUTPUT_HELP = 'Generate files under ' + TEST_OUTPUT_ENV + '. ';

function collectionHelp(requiresTest) {
  return requiresTest
    ? 'The host collects fromScratch outputs from a single passing test batch. Managed batches are unavailable to promote_artifact. For generated deliverables with no mapping, report the plan mismatch.'
    : 'Call promote_artifact to submit generated UTF-8 text directly. Keep large outputs out of stdout.';
}

function describeInput(input, rel, bytes) {
  const prefix = `${input} -> ${rel}`;
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    return `${prefix} (${bytes.length} bytes, non-UTF-8)`;
  }
  const lines = (text.match(/\r\n|[\r\n]/g)?.length ?? 0) + Number(text.length > 0 && !/[\r\n]$/.test(text));
  const size = `${prefix} (${lines} lines, ${bytes.length} bytes)`;
  if (!/\.py$/i.test(rel)) return size;
  const symbols = [];
  const declarations = /^(class|(?:async[ \t]+)?def)[ \t]+([\p{ID_Start}_][\p{ID_Continue}_]*)/gmu;
  for (const [, kind, name] of text.replace(/^\uFEFF/, '').matchAll(declarations)) {
    symbols.push(`${kind === 'class' ? 'class' : 'def'} ${name.length > 24 ? name.slice(0, 24) + '…' : name}`);
    if (symbols.length === 12) break;
  }
  return symbols.length ? `${size}: ${symbols.join(', ')}` : size;
}

function sandboxMessages(planName, task, inputIndex, notes = [], sharedContract) {
  const mapped = task.outputs.some((output) => output.fromScratch !== undefined);
  const requiresTest = requiresSandboxTest(task);
  return [
    { role: 'system', content: [
      `Implement the task using these tools. Use write_file or write_files to prepare disposable test scripts and fixtures under ${TEST_DIR}/. Deliver up to 128 KiB per file and 256 KiB per node of UTF-8 text by default.`,
      'SANDBOX RULES (strict): ' + GENERATED_OUTPUT_HELP + collectionHelp(requiresTest) +
        ' Python writes only to the assigned test output directory. Invoke scripts with run_test; subprocess, os.system, and network calls are disabled.',
      'For cross-task assembly, templates and QA, verify against the real upstream files in COPIED INPUTS. Assert the planned file set, names, counts and interface ownership. Synthetic fixtures may supplement edge-case checks. A subset or fixture-only test does not verify the integration. Report missing upstream inputs explicitly.',
      `BUILTIN READ-ONLY KITS (already on sys.path, do NOT inspect their source):`,
      `- metrics_kit: round_half_up(value, digits=1) -> str, round_float(value, digits=1) -> float, pct_change(baseline, current, digits=1) -> dict, summarize_series(values, digits=2) -> dict, check_threshold(value, limit, op="<=", pass_label="达标", fail_label="未达标") -> dict, save_metrics_json(path, data) -> Path`,
      `- plot_kit: OKABE_ITO, LINE_STYLES, MARKERS, setup_sci_style(base_size=10.5), create_figure(width_cm=15.0, height_cm=6.5, nrows=1, ncols=1, **kwargs), style_axes(ax, xlabel="", ylabel="", panel_label="", grid=True, top_right_off=True), save_figure(fig, out_dir, stem, dpi=600)`,
      `- docx_kit: open_template_doc(template_path), create_report_doc(header_left="", header_right="", margin_cm=2.5, header_cm=1.5, footer_cm=1.75), add_title(doc, text, size_pt=22, color_hex="1F4E79"), add_heading_cn(doc, text, level=1, primary_hex="1F4E79"), add_body(doc, text, first_line_chars=200, line_spacing=1.25, size_pt=12, space_after_pt=4), replace_paragraph_preserve_style(p, new_text), add_equation(doc, expr, eq_num=1, note_symbols=None, total_width_cm=16.0), add_figure(doc, image_path, caption_text, width_cm=15.0, seq_num=1, note=None), add_three_line_table(doc, headers, rows, caption_text, col_widths_cm=None, total_width_cm=16.0, seq_num=1, note=None, col_aligns=None), add_markdown_body(doc, md_text, on_fig=None, on_table=None, fig_trigger="图 1", table_trigger="表 1"), round_half_up(value, digits=1)`,
      `Use the COPIED INPUTS index or search_files to locate relevant code. Prefer read_files for up to 8 independent paths or line ranges. Batch writes and exact edits with write_files. Put all test inputs in their final form before the combined verification test. The host stores presentationOnly Markdown outside the test directory. Stop once all declared outputs and required tests pass.`,
    ].join('\n') },
    { role: 'user', content: [
      `PLAN: ${planName}\nTASK: ${task.id}\n${task.instruction}`,
      sharedContract && `SHARED CONTRACT (applies to all tasks):\n${sharedContract}`,
      `COPIED INPUTS:\n${inputIndex.join('\n')}`,
      `REQUIRED OUTPUTS:\n${JSON.stringify(task.outputs)}`,
      requiresTest && 'Host acceptance requires a passing run_test for the current executable revision.',
      mapped && 'Outputs with fromScratch are collected automatically after a passing run_test. Write each mapped source relative to os.environ["FORMATION_TEST_OUTPUT_DIR"]. Each test starts with an empty output directory. Do not write or promote mapped outputs yourself.',
      task.testCommand && `Run the locked acceptance command exactly: ${JSON.stringify(task.testCommand)}.`,
      ...notes,
    ].filter(Boolean).join('\n\n') },
  ];
}

function sandboxRequest(model, messages, maxTokens) {
  return { model, messages, tools: TOOLS, tool_choice: 'auto', max_tokens: maxTokens };
}

function lineRange({ start_line: start = 1, end_line: end = start + MAX_READ_LINES - 1 }, maxLines = MAX_READ_LINES) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new Error('Invalid inclusive line range');
  }
  return [start, Math.min(end, start + maxLines - 1)];
}

export function estimateSandboxInputBytes(planName, task, parts, limits, model, sharedContract) {
  const index = [];
  for (const { label, bytes, text } of parts) {
    const rel = label.replace(/^(?:workspace:|task:[a-z][a-z0-9-]*:)/, '');
    if (rel.split('/').some((part) => SKIP.has(part.toLowerCase()))) continue;
    const output = task.outputs.find(({ path: name }) => name.toLowerCase() === rel.toLowerCase());
    index.push(describeInput(label, output?.path || rel, bytes ?? Buffer.from(text, 'utf8')));
  }
  return Buffer.byteLength(JSON.stringify(sandboxRequest(model, sandboxMessages(planName, task, index, [], sharedContract), limits.maxOutputTokensPerCall)));
}

export function compactMessages(messages, maxBytes) {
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

const relPath = (raw) => sandboxFilePath(raw, 'sandbox path', true);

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
import os, runpy, site, stat, sys, sysconfig

if os.name == "nt":
    import _winapi, msvcrt
    # Windows subprocess and pytest import these modules during startup.
    # Disable the native entry point as well as the subprocess audit event.
    def deny_process(*args, **kwargs):
        raise PermissionError("child processes are disabled in tests")
    _winapi.CreateProcess = deny_process

root = os.path.normcase(os.path.realpath(os.getcwd()))
scratch = os.path.normcase(os.path.join(root, os.environ["FORMATION_TEST_OUTPUT_DIR"]))
batches = os.path.normcase(os.path.join(root, ".sandbox-tests", ".runs"))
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

devnull_paths = {os.path.normcase(os.devnull), os.path.normcase(os.path.realpath(os.devnull))}
if os.name == "nt":
    devnull_paths.update({os.path.normcase(r"\\.\nul"), "nul"})

def require(item, write=False):
    if isinstance(item, int) and not write:
        return
    name = os.fsdecode(item)
    if name == os.devnull or os.path.normcase(name) in devnull_paths:
        return
    lexical = os.path.normcase(os.path.abspath(name))
    candidate = os.path.normcase(os.path.realpath(name))
    if candidate in devnull_paths:
        return
    if write and within(scratch, lexical) and within(scratch, candidate) and (
        not within(batches, candidate) or within(batches, scratch)
    ):
        try:
            target = os.lstat(candidate)
        except FileNotFoundError:
            return
        if stat.S_ISREG(target.st_mode) and target.st_nlink != 1:
            raise PermissionError("sandbox write denied for linked file: " + candidate)
        return
    if not write and any(within(base, candidate) for base in read_roots) and (
        not within(batches, candidate) or within(scratch, candidate) and within(batches, scratch)
    ):
        return
    raise PermissionError(f"sandbox {'write' if write else 'read'} denied for path outside permitted directories: {candidate}")

# Some audit events omit the directory descriptor used to resolve a relative path.
def reject_dir_fd(*fds):
    if any(fd not in (None, -1) for fd in fds):
        raise PermissionError("operation disabled in tests: dir_fd")

native_open = os.open
def guarded_open(path, flags, mode=0o777, *, dir_fd=None):
    reject_dir_fd(dir_fd)
    return native_open(path, flags, mode)
os.open = guarded_open

mutation_dir_fd = {"os.mkdir": 2, "os.remove": 1, "os.rmdir": 1, "os.chmod": 2, "os.utime": 3, "os.chown": 3}

def audit(event, args):
    if event == "open":
        fd, mode, flags = args
        write = flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
        require(fd, bool(write))
    elif event in {"os.mkdir", "os.remove", "os.rmdir", "os.chmod", "os.utime", "os.truncate",
                   "os.chown", "os.setxattr", "os.removexattr", "os.chflags"}:
        if event in mutation_dir_fd:
            reject_dir_fd(*args[mutation_dir_fd[event]:mutation_dir_fd[event]+1])
        require(args[0], True)
    elif event == "os.rename":
        reject_dir_fd(*args[2:])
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
    sys.argv = ["pytest", "-o", "cache_dir=" + os.path.join(scratch, ".pytest_cache"), *argv]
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

async function runTest(sandboxDir, command, args, signal, scratchRel, python, timeoutMs) {
  if (command === 'python' && !['-c', '-m'].includes(args[0])) await checkedPath(sandboxDir, args[0]);
  const scratch = await checkedPath(sandboxDir, scratchRel, { kind: 'dir', makeDirs: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|systemdrive|pathext|lang|lc_all|appdata|localappdata|userprofile|homedrive|homepath)$/i.test(name)));
  Object.assign(env, {
    PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
    MPLBACKEND: 'Agg', MPLCONFIGDIR: scratch, XDG_CACHE_HOME: scratch, FONTCONFIG_CACHE: scratch,
    TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    FORMATION_KIT_DIRS: BUILTIN_KIT_DIRS.join(path.delimiter),
    FORMATION_TEST_OUTPUT_DIR: scratchRel,
  });
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', TEST_BOOTSTRAP, command, ...args], {
        cwd: sandboxDir, env, shell: false, windowsHide: true, detached: !WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: error.message, environmentError: true });
      return;
    }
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
    let environmentError = false;
    let treeCleanup;
    const kill = (reason) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      if (WIN) {
        treeCleanup = new Promise((done) => {
          let settled = false;
          const finish = () => { if (!settled) { settled = true; clearTimeout(killTimer); done(); } };
          const taskkill = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
          const killer = spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
            shell: false, windowsHide: true, stdio: 'ignore',
          });
          const killTimer = setTimeout(() => {
            try { killer.kill(); } catch {}
            try { child.kill(); } catch {}
            finish();
          }, 5000);
          killer.once('error', () => { try { child.kill(); } catch {} finish(); });
          killer.once('exit', (code) => { if (code !== 0) { try { child.kill(); } catch {} } finish(); });
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const onAbort = () => kill('Test cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => kill(`Test timed out after ${timeoutMs} ms`), timeoutMs);
    child.on('error', (error) => { failure ||= error.message; environmentError = true; });
    child.on('close', async (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await treeCleanup;
      resolve({ exitCode: failure ? null : exitCode, stdout: stdout(), stderr: [stderr(), failure].filter(Boolean).join('\n'),
        ...(environmentError && { environmentError }),
      });
    });
  });
}

async function scanTestArtifacts(sandboxDir, batch) {
  const scratchRoot = await checkedPath(sandboxDir, TEST_DIR, { kind: 'dir' }).catch(() => null);
  if (!scratchRoot) return [];
  const found = [];
  async function walk(absDir, relPrefix, depth) {
    if (depth > 6 || found.length >= 200) return;
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 200) break;
      const lower = entry.name.toLowerCase();
      if (entry.isSymbolicLink() || SKIP.has(lower) || lower === '.runs') continue;
      if (entry.isDirectory()) {
        if (SCRATCH_SKIP_DIRS.has(lower)) continue;
        await walk(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`, depth + 1);
      } else if (entry.isFile() && !/\.py[co]$/i.test(lower)) {
        const absFile = path.join(absDir, entry.name);
        const st = await fs.lstat(absFile).catch(() => null);
        if (!st?.isFile() || st.nlink !== 1) continue;
        found.push({ path: `${relPrefix}/${entry.name}`, bytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  if (typeof batch === 'string' && BATCH_RE.test(batch)) {
    const batchRoot = await checkedPath(sandboxDir, batch, { kind: 'dir' }).catch(() => null);
    if (batchRoot) await walk(batchRoot, batch, 0);
  }
  await walk(scratchRoot, TEST_DIR, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, MAX_SCRATCH_FILES_REPORTED).map(({ path: p, bytes }) => ({ path: p, bytes }));
}

function isSandboxDenialText(text) {
  return /sandbox (?:write|read) denied|operation disabled in tests|Path is not a declared output|native module disabled in tests/i.test(String(text || ''));
}

function buildRuleBasedTriage({
  earlyStopReason, verifiedCount, totalOutputs, scratchFiles, lastTestPassed,
  lastTestError, totalRoundsUsed, recentActions, repeatedFailure, requiresTest, repeatedWrites,
}) {
  const generatedHelp = `Python 将生成文件写入 ${TEST_OUTPUT_ENV}。` + (requiresTest
    ? '必测产物通过 fromScratch 由宿主从同一次通过的测试批次采集。请核对映射和生成路径。'
    : '测试生成的 UTF-8 文本可通过 promote_artifact 提交。');
  if (earlyStopReason === 'repeated_output_writes') {
    return {
      verdict: 'STUCK_PLAN_MISMATCH',
      reason: `累计执行 ${totalRoundsUsed} 轮，仍有 ${totalOutputs - verifiedCount} 项未验收。` +
        repeatedWrites.map(({ path, rewrites }) => `${path} 已改写 ${rewrites} 次`).join('，') + '。',
      suggestedAction: '查看逐产物校验和末次测试，优先处理未验收项。',
      handoff: generatedHelp,
      source: 'rule',
    };
  }
  if (earlyStopReason === 'repeated_failure') {
    return {
      verdict: 'STUCK_TEST_FAILURE',
      reason: '同一版本连续三次遇到相同错误。',
      suggestedAction: '请根据报错修改相关实现、输入或验收命令，再执行验证。',
      handoff: repeatedFailure,
      source: 'rule',
    };
  }
  if (earlyStopReason === 'no_output_progress') {
    return {
      verdict: 'STUCK_PLAN_MISMATCH',
      reason: `末次测试已通过，宿主验证进度停在 ${verifiedCount}/${totalOutputs}。`,
      suggestedAction: '请核对声明输出和生成文件，优先补齐缺失产物。',
      handoff: generatedHelp,
      source: 'rule',
    };
  }
  if (['sandbox_denial', 'test_environment'].includes(earlyStopReason)) {
    return {
      verdict: 'STUCK_ENVIRONMENT',
      reason: earlyStopReason === 'test_environment' ? 'Python 测试环境不可用。' : '测试连续触发沙箱读写或权限限制。',
      suggestedAction: '请查看测试报错。' + generatedHelp + '涉及被禁用的系统调用时，请核对实现方案和计划。',
      handoff: `上次停在沙箱权限报错。 ${String(lastTestError || '').slice(0, 240)}\n` + generatedHelp,
      source: 'rule',
    };
  }
  if (earlyStopReason === 'stalled' && verifiedCount === 0 && scratchFiles.length) {
    return {
      verdict: 'STUCK_PLAN_MISMATCH',
      reason: `累计已跑 ${totalRoundsUsed} 轮，根目录声明产物仍为 0/${totalOutputs}，但 ${TEST_DIR}/ 内已滞留 ${scratchFiles.length} 个文件，可能卡在数据落盘方式或脚本反复试错。`,
      suggestedAction: '检查已有中间文件与声明产物的对应关系。' + generatedHelp,
      handoff: `已有 ${scratchFiles.length} 个文件（${scratchFiles.slice(0, 5).map((f) => f.path).join(', ')}）。` + generatedHelp,
      source: 'rule',
    };
  }
  if (earlyStopReason === 'stalled') {
    return {
      verdict: 'STUCK_PLAN_MISMATCH',
      reason: '连续多轮未增加已验证产物，也未推进测试验收。',
      suggestedAction: '请查看最后一次测试报错，在下方填写补充指导意见后再继续，或结束并解锁后回 Stage 1 拆细/修订计划。',
      handoff: `最近动作：${recentActions.slice(-6).join(', ')}。${lastTestError ? `末次报错：${lastTestError.slice(0, 240)}` : ''}`,
      source: 'rule',
    };
  }
  return {
    verdict: 'PROGRESSING',
    reason: `本段执行额度已用完，已验证 ${verifiedCount}/${totalOutputs} 份声明产物${lastTestPassed ? '，当前测试已通过' : ''}。`,
    suggestedAction: '如确认方向无误，可直接点击「继续执行」收尾，也可补充指导意见加速收敛。',
    handoff: `已保留 ${verifiedCount}/${totalOutputs} 份已验证产物，请接续完成剩余产物和验收。`,
    source: 'rule',
  };
}

export async function runSandboxTask({
  task, planName, rootReal, runDir, parts = [], baseTexts, limits, endpoint, signal, onStep, inputDigest, getBudget, sealOnly,
  sharedContract, seededFrom, seedFiles = [], seedPaths = seedFiles.map((file) => file.path), noteSeed,
  budgetLimits,
  executeTest = runTest,
  repairFeedback, humanGuidance,
  isResume = false, reuseSandbox = isResume, inputsChanged = false, repairId, retryBlocked = false,
}) {
  limits = normalizeLimits(limits);
  const totals = budgetLimits ?? effectiveBudgetLimits(limits, isResume);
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
  const mapped = new Map([...outputs].filter(([, output]) => output.fromScratch !== undefined)
    .map(([key, output]) => [key, relPath(output.fromScratch)]));
  const requiresTest = requiresSandboxTest(task);
  const lockedCommand = task.testCommand && normalizeTestCommand(task.testCommand.command, task.testCommand.args);
  const presentation = new Set([...outputs].filter(([, output]) => output.presentationOnly).map(([key]) => key));
  let presentationDir;
  if (presentation.size) {
    presentationDir = await checkedPath(runReal, `sandbox-presentation/${task.id}`, { kind: 'dir', makeDirs: true });
    if (!reuseSandbox) {
      await fs.rm(presentationDir, { recursive: true });
      await fs.mkdir(presentationDir);
    }
  }
  const outputRoot = (key) => presentation.has(key) ? presentationDir : sandboxDir;
  const batchSource = (key, batch) => BATCH_RE.test(batch) ? `${batch}/${mapped.get(key)}` : null;
  const copied = new Map();
  const inputIndex = [];
  const readMetadata = async (name) => {
    try {
      const file = await checkedPath(sandboxDir, name);
      if ((await fs.stat(file)).size <= 256 * 1024) {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
      }
    } catch {
      /* Missing, malformed or unsafe metadata cannot establish provenance. */
    }
    return null;
  };
  const priorInputs = previous && reuseSandbox ? await readMetadata(INPUTS_FILE) : null;
  const savedCheckpoint = previous && reuseSandbox ? await readMetadata(CHECKPOINT_FILE) : null;
  const clearCheckpoint = () => fs.unlink(path.join(sandboxDir, CHECKPOINT_FILE)).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
  });
  for (const part of parts) {
    signal?.throwIfAborted();
    const match = /^(workspace:|task:[a-z][a-z0-9-]*:)(.+)$/s.exec(part.label);
    if (!match) throw new Error(`Invalid sandbox input label: ${part.label}`);
    if (match[2].split('/').some((seg) => SKIP.has(seg.toLowerCase()))) continue;
    const inputRel = relPath(match[2]);
    if (inputRel.split('/')[0].toLowerCase() === TEST_DIR) throw new Error(`${TEST_DIR} is reserved for test files`);
    const key = inputRel.toLowerCase();
    if (presentation.has(key)) throw new Error('A presentationOnly output cannot be a test input');
    const bytes = part.bytes ?? Buffer.from(part.text, 'utf8');
    const hash = digest(bytes);
    const prior = copied.get(key);
    if (prior && prior.hash !== hash) throw new Error(`Sandbox input collision: ${part.label} and ${prior.label}`);
    const rel = outputs.get(key)?.path || prior?.rel || inputRel;
    if (!prior || match[1].startsWith('task:')) {
      copied.set(key, { hash, bytes: bytes.length, content: bytes, label: part.label, rel });
    }
    inputIndex.push(describeInput(part.label, rel, bytes));
  }
  const refreshed = new Set();
  const python = await findPython(sandboxDir).catch(() => null);
  const pythonStat = python && await fs.stat(python).catch(() => null);
  const testTimeoutMs = limits.testTimeoutMs ?? DEFAULT_LIMITS.testTimeoutMs;
  const contract = [task.id, task.role, task.instruction, task.outputs, requiresTest, repairId, repairFeedback];
  if (sharedContract) contract.push(sharedContract);
  const contractDigest = digest(JSON.stringify(contract));
  const inputs = inputDigest ?? digest(JSON.stringify([
    ...parts.map((p) => [p.label, digest(p.bytes ?? p.text)]),
    ...(sharedContract ? [['sharedContract', sharedContract]] : []),
  ]));
  const generationParts = [contractDigest, inputs, endpoint.baseUrl, endpoint.model, python, pythonStat?.mtimeMs, pythonStat?.size];
  const generation = digest(JSON.stringify([...generationParts, task.testCommand, testTimeoutMs]));
  const currentCheckpoint = savedCheckpoint?.version === CHECKPOINT_VERSION;
  const sameGeneration = currentCheckpoint && savedCheckpoint.generation === generation;
  const oldGeneration = currentCheckpoint && savedCheckpoint.generation === digest(JSON.stringify(generationParts));
  const handoffCheckpoint = currentCheckpoint && savedCheckpoint.handoffInherited === true &&
    savedCheckpoint.contractDigest === contractDigest && savedCheckpoint.inputDigest === inputs;
  const legacyCheckpoint = savedCheckpoint && savedCheckpoint.version === undefined && !inputsChanged && !sharedContract &&
    savedCheckpoint.repairId === repairId && (!repairFeedback || repairId);
  const checkpoint = sameGeneration || oldGeneration || handoffCheckpoint || legacyCheckpoint ? savedCheckpoint : null;
  if (previous && reuseSandbox && !sameGeneration && !oldGeneration && !handoffCheckpoint && (inputsChanged || currentCheckpoint)) {
    const scratch = await checkedPath(sandboxDir, TEST_DIR, { kind: 'dir' }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (scratch) await fs.rm(scratch, { recursive: true });
  }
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

  const seedKeys = new Set(seedPaths.map((rel) => rel.toLowerCase()));
  const drafts = new Map();
  for (const file of seedFiles) {
    signal?.throwIfAborted();
    const key = file.path.toLowerCase();
    const output = outputs.get(key);
    const input = copied.get(key);
    const sameWorkspaceBase = file.previous && input?.label.startsWith('workspace:') &&
      (priorInputs ? priorInputs[key] === input.hash : !inputsChanged);
    if ((!sameWorkspaceBase && [...copied.values()].some((input) => filePathsConflict(input.rel, file.path))) ||
        (!output && [...outputs.keys()].some((rel) => filePathsConflict(rel, file.path)))) continue;
    try {
      const rel = sandboxFilePath(output?.path || file.path, 'sandbox draft path');
      if (!mapped.has(key)) {
        const dest = await checkedPath(outputRoot(key), rel, { makeDirs: true, missing: true });
        const existing = await fs.lstat(dest).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
        if (!existing || (file.previous && !checkpoint)) await atomicWriteFile(dest, file.buf);
      }
      // Mapped drafts are visible to read_file, outside the executable test tree and its fresh batches.
      drafts.set(key, { ...file, path: rel });
    } catch {
      noteSeed?.(`底稿 ${file.path} 无法安全写入新沙箱，已跳过。`);
    }
  }

  const baselineFor = (key) => {
    const text = baseTexts?.get(key);
    const draft = drafts.get(key);
    return copied.get(key) ?? (draft && { hash: draft.hash, bytes: draft.buf.length }) ??
      (text === undefined ? null : { hash: digest(text), bytes: Buffer.byteLength(text) });
  };
  const touched = new Set();
  const touchedHashes = new Map();
  const preserved = [];
  let checkpointNote = '';
  if (previous && reuseSandbox) {
    for (const [key, output] of outputs) {
      signal?.throwIfAborted();
      if (refreshed.has(key)) continue;
      try {
        const candidate = mapped.has(key) ? batchSource(key, checkpoint?.verified?.[key]?.batch) : output.path;
        if (!candidate) continue;
        const abs = await checkedPath(outputRoot(key), candidate);
        if ((await fs.stat(abs)).size > limits.maxArtifactBytes) continue;
        const hash = digest(await fs.readFile(abs));
        const recorded = checkpoint?.outputHashes?.[key];
        if (mapped.has(key)) {
          if (!sameGeneration || savedCheckpoint.testBinding?.batch !== savedCheckpoint.verified?.[key]?.batch ||
              savedCheckpoint.testBinding?.mappedHashes?.[key] !== hash ||
              savedCheckpoint.verified?.[key]?.sha256 !== hash ||
              recorded !== hash) continue;
        } else if (sameGeneration || oldGeneration || handoffCheckpoint) {
          if (recorded !== hash) continue;
        } else {
          if (requiresTest || repairFeedback || seedKeys.has(key)) continue;
          const input = copied.get(key);
          const retainsBaseline = input?.label.startsWith('workspace:') && priorInputs?.[key] === input.hash;
          if ((inputsChanged || currentCheckpoint) && !retainsBaseline) continue;
          if (hash === baselineFor(key)?.hash && recorded !== hash) continue;
        }
        touched.add(key);
        touchedHashes.set(key, hash);
        preserved.push(output.path);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (checkpoint) {
      const cp = checkpoint;
      const priorTotal = Number(cp.totalRoundsUsed) || Number(cp.roundsUsed) || 0;
      const priorPauses = Number(cp.pauseCount) || 1;
      const cpScratch = Array.isArray(cp.scratchFiles) ? cp.scratchFiles : [];
      const cpLines = [
        `累计已推进 ${priorTotal} 轮（第 ${priorPauses} 次续跑），本次保留 ${preserved.length}/${outputs.size} 份声明产物。`,
        typeof cp.triage?.handoff === 'string' && cp.triage.handoff ? `上次交接备忘：${cp.triage.handoff}` : '',
        typeof cp.lastTestSummary === 'string' && cp.lastTestSummary ? `最近一次测试结果：${cp.lastTestSummary}` : '',
        typeof cp.lastTestError === 'string' && cp.lastTestError ? `最近一次测试报错摘要：${cp.lastTestError.slice(0, 400)}` : '',
        cpScratch.length
          ? `已保留 ${cpScratch.length} 个中间/生成文件。 ${cpScratch.slice(0, 12).map((f) => `${f.path} (${f.bytes}B)`).join(', ')}\n` + collectionHelp(requiresTest)
          : '',
        Array.isArray(cp.recentActions) && cp.recentActions.length
          ? `最近步骤：${cp.recentActions.filter((a) => typeof a === 'string').slice(-8).join(', ')}` : '',
        typeof cp.lastFeedback === 'string' && cp.lastFeedback ? `上次校验提示：${cp.lastFeedback}` : '',
      ].filter(Boolean);
      if (cpLines.length) checkpointNote = `RESUMED CHECKPOINT:\n${cpLines.join('\n')}`;
    }
  }
  const messages = sandboxMessages(planName, task, inputIndex, [
      preserved.length && `RESUMED SANDBOX PROGRESS: 以下输出文件已保留上次写入内容，请直接在此基础上继续检查、补全与测试，不要推倒重写。\n${preserved.join('\n')}`,
      checkpointNote,
      humanGuidance && `HUMAN GUIDANCE (user direction for this resume):\n${humanGuidance}`,
      repairFeedback && `REVIEW REPAIR FEEDBACK:\n${repairFeedback}\nUse exact edits on the prior outputs and preserve unaffected content. Re-submit unchanged direct outputs byte-for-byte and rerun required tests against the current real inputs.`,
  ], sharedContract);
  const baseUserContent = messages[1].content;
  const draftSources = [...new Set([...drafts.values()].map((file) => file.previous ? 'previous iteration' : seededFrom))];
  const draftNote = drafts.size && `\n\nPREVIOUS DRAFT (from ${draftSources.join(', ')}, revise in place per new instruction)\n` +
    '以下文件继承自上一轮产出作为初始底稿。请按本轮指令定点修改，优先使用 edit_file，保留无需修改的内容。' +
    '直接输出须由本轮明确提交并验证，fromScratch 输出须由本轮通过的测试重新生成。\n' +
    [...drafts].map(([key, { path: rel }]) => rel + (mapped.has(key) || !outputs.has(key) ? ' (read-only reference)' : '')).join('\n');
  const testLogs = sameGeneration && Array.isArray(checkpoint.testLogs) ? checkpoint.testLogs.slice(-4) : [];
  const calls = [];
  const seenListings = new Set();
  const seenMatches = new Set();
  const seenTestActions = new Set();
  const seenReads = new Map();
  const readRanges = new Map();
  const readIndex = () => [...readRanges].slice(-12).map(([key, intervals]) =>
    `${key.slice(0, key.lastIndexOf('@'))} (${key.slice(-64, -56)}): ${intervals.slice(-4).map(([lo, hi]) => `${lo}-${hi}`).join(', ')}`);
  const readText = async (rawPath, start, end, maxChars = MAX_TOOL_TEXT) => {
    const rel = relPath(rawPath);
    const key = rel.toLowerCase();
    const batch = verified.get(key)?.batch;
    let buf;
    if (mapped.has(key) && !batch) {
      buf = drafts.get(key)?.buf;
      if (!buf) throw new Error('Mapped output has not been verified');
    } else {
      const abs = await checkedPath(outputRoot(key), batch ? batchSource(key, batch) : outputs.get(key)?.path || rel);
      if ((await fs.stat(abs)).size > Math.max(limits.maxArtifactBytes, limits.maxInputBytesPerCall)) {
        throw new Error('File is too large to read using sandbox tools');
      }
      buf = await fs.readFile(abs);
    }
    const lines = utf8.decode(buf).split(/\r?\n/);
    const last = Math.min(end, start + MAX_READ_LINES - 1, lines.length);
    const fullText = lines.slice(start - 1, last).join('\n');
    const text = fullText.length <= maxChars ? fullText : fullText.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '');
    const truncated = text.length < fullText.length;
    // A character cap can omit part of a line. Credit only complete lines to the shared range tracker.
    const lastComplete = truncated
      ? start - 1 + (text.match(/\n/g)?.length ?? 0) + Number(fullText[text.length] === '\n')
      : last;
    const fileKey = (WIN ? rel.toLowerCase() : rel) + '@' + digest(buf);
    const intervals = readRanges.get(fileKey) || [];
    let cursor = start;
    for (const [from, to] of intervals) {
      if (to < cursor) continue;
      if (from > cursor || cursor > lastComplete) break;
      cursor = to + 1;
    }
    const newLines = cursor <= lastComplete;
    if (newLines) {
      intervals.push([start, lastComplete]);
      intervals.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const iv of intervals) {
        if (!merged.length || iv[0] > merged[merged.length - 1][1] + 1) merged.push([...iv]);
        else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
      }
      readRanges.set(fileKey, merged);
    }
    const readKey = `read:${fileKey}:${lastComplete + 1}`;
    const partialLength = truncated && fullText[text.length] !== '\n' ? text.length - (text.lastIndexOf('\n') + 1) : 0;
    const newPartial = cursor <= lastComplete + 1 && partialLength > (seenReads.get(readKey) || 0);
    if (newPartial) seenReads.set(readKey, partialLength);
    const result = { path: rel, start_line: start, end_line: last, total_lines: lines.length, text };
    if (truncated) result.truncated = true;
    if (!newLines && !newPartial && last >= start) {
      result.note = truncated
        ? 'The visible portion of this range was already read earlier. Choose a narrower range or proceed.'
        : 'All lines in this range were already read earlier. Do not re-read; proceed to edit, test, or finish.';
    }
    return { result, newRead: newLines || newPartial };
  };
  const recentActions = [];
  const toolCounts = Object.fromEntries(TOOLS.map(({ function: { name } }) => [name, 0]));
  let totalToolCalls = 0;
  let toolCallRounds = 0;
  const fetchImpl = endpoint.fetchImpl ?? globalThis.fetch;
  const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let maxTokens = limits.maxOutputTokensPerCall;
  let inputTotal = 0;
  let outputTotal = 0;
  const priorTotal = Number(savedCheckpoint?.totalRoundsUsed) || Number(savedCheckpoint?.roundsUsed) || 0;
  const priorInputBytes = Number(savedCheckpoint?.cumulativeInputBytes) || 0;
  const priorOutputTokens = savedCheckpoint?.cumulativeOutputTokens ?? priorTotal * limits.maxOutputTokensPerCall;
  const priorPauses = Number(savedCheckpoint?.pauseCount) || 0;
  let idleRounds = sameGeneration ? Number(checkpoint.idleRounds) || 0 : 0;
  let inactiveRounds = sameGeneration && !retryBlocked ? Number(checkpoint.inactiveRounds) || 0 : 0;
  let idleLimit = sameGeneration ? Number(checkpoint.idleLimit) || MAX_STALLED_ROUNDS : MAX_STALLED_ROUNDS;
  if (retryBlocked) idleLimit = idleRounds + MAX_STALLED_ROUNDS;
  let earlyStopReason = '';
  let testBinding = sameGeneration && checkpoint.testBinding || null;
  let lastTestPassed = Boolean(testBinding && checkpoint.lastTestPassed);
  let everPassed = sameGeneration && checkpoint.everPassed === true;
  let lastOutputProgressRound = 0;
  let lastStallNudgeRound = -1;
  let lastFeedback;
  let scratchFiles = [];
  let triage;
  let pauseCount = priorPauses;
  const failures = new Map(sameGeneration ? Object.entries(checkpoint.failureFingerprints || {}).slice(-32) : []);
  let consecutiveFailure = null;
  let failureHint = '';
  const seenOutputVersions = new Set();
  const outputRewrites = new Map(sameGeneration ? Object.entries(checkpoint.outputRewrites || {}) : []);
  const lastOutputHashes = new Map(sameGeneration ? Object.entries(checkpoint.lastOutputHashes || checkpoint.outputHashes || {}) : []);
  const scratchActivity = new Set(sameGeneration ? checkpoint.scratchActivity || [] : []);
  function repeatedWrites() {
    return [...outputs].flatMap(([key, output]) =>
      (outputRewrites.get(key) || 0) >= REWRITE_THRESHOLD ? [{ path: output.path, rewrites: outputRewrites.get(key) }] : []);
  }
  function creditOutput(key, hash) {
    const previousHash = lastOutputHashes.get(key);
    if (previousHash && previousHash !== hash) outputRewrites.set(key, (outputRewrites.get(key) || 0) + 1);
    lastOutputHashes.set(key, hash);
    return verified.size === outputs.size || (outputRewrites.get(key) || 0) < REWRITE_THRESHOLD;
  }
  const workHashes = new Map(sameGeneration || oldGeneration ? Object.entries(checkpoint.workHashes || {}) : []);
  const verified = new Map();
  const validationErrors = new Map();
  async function readCandidate(rel, root = sandboxDir) {
    const abs = await checkedPath(root, rel);
    if ((await fs.stat(abs)).size > limits.maxArtifactBytes) throw new Error('output exceeds maxArtifactBytes');
    const buf = await fs.readFile(abs);
    if (buf.length > limits.maxArtifactBytes) throw new Error('output exceeds maxArtifactBytes');
    return buf;
  }

  async function validateCandidate(output, buf) {
    const entry = await validateOutput(output, utf8.decode(buf), task.role, limits, true);
    if (!entry.content.trim()) throw new Error('output is empty');
    return entry;
  }

  async function verifyOutput(key, batch) {
    const output = outputs.get(key);
    try {
      const buf = await readCandidate(batch ? batchSource(key, batch) : output.path, outputRoot(key));
      const sha256 = digest(buf);
      if (sha256 !== touchedHashes.get(key)) throw new Error('output differs from the registered candidate');
      if (verified.get(key)?.sha256 === sha256 && verified.get(key)?.batch === batch) return false;
      const entry = await validateCandidate(output, buf);
      validationErrors.delete(key);
      verified.set(key, { entry, sha256, ...(batch && { batch }) });
      return rememberOutputVersion(key, sha256);
    } catch (error) {
      verified.delete(key);
      validationErrors.set(key, error.code === 'ENOENT' ? 'missing output' : error.message);
      return false;
    }
  }

  function rememberOutputVersion(key, hash) {
    const version = key + ':' + hash;
    if (seenOutputVersions.has(version)) return false;
    seenOutputVersions.add(version);
    return true;
  }

  async function fileVersion(paths) {
    const hashes = [];
    for (const rel of [...paths].sort()) {
      try {
        const abs = await checkedPath(sandboxDir, rel);
        const st = await fs.stat(abs);
        if (st.size > Math.max(limits.maxArtifactBytes, limits.maxInputBytesPerCall)) throw new Error(`Test input is too large: ${rel}`);
        hashes.push([rel, digest(await fs.readFile(abs))]);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        hashes.push([rel, null]);
      }
    }
    return digest(JSON.stringify(hashes));
  }

  const declaredTestInputs = new Set([
    ...[...copied.values()].map(({ rel }) => rel),
    ...[...outputs].filter(([key]) => !mapped.has(key) && !presentation.has(key)).map(([, output]) => output.path),
  ]);
  async function testRevision() {
    const versioned = new Set([...declaredTestInputs, ...workHashes.keys()]);
    const dirs = [''];
    let entries = 0;
    for (const dir of dirs) {
      signal?.throwIfAborted();
      const abs = await checkedPath(sandboxDir, dir, { kind: 'dir' });
      for await (const entry of await fs.opendir(abs)) {
        if (++entries > MAX_SEARCH_ENTRIES) throw new Error('Too many sandbox entries to verify test inputs');
        const rel = dir ? dir + '/' + entry.name : entry.name;
        try { relPath(rel); } catch { continue; } // Host metadata and prior batches are unavailable to tests.
        if (entry.isDirectory()) dirs.push(rel);
        else versioned.add(rel);
      }
    }
    return fileVersion(versioned);
  }

  function invalidateTest() {
    lastTestPassed = false;
    testBinding = null;
    for (const key of mapped.keys()) {
      touched.delete(key);
      touchedHashes.delete(key);
      verified.delete(key);
      validationErrors.delete(key);
    }
  }

  async function searchText({ query, dir, max_matches: maxMatches = 30 }) {
    if (typeof query !== 'string' || !query.trim() || query.length > 200 || /[\r\n]/.test(query) ||
        !Number.isSafeInteger(maxMatches) || maxMatches < 1 || maxMatches > 80) {
      throw new Error('Expected a nonempty single-line query and max_matches from 1 to 80');
    }
    const prefix = dir ? relPath(dir) : '';
    const root = await checkedPath(sandboxDir, prefix, { kind: 'dir' });
    const dirs = [{ abs: root, rel: prefix }];
    const matches = [];
    let examined = 0;
    let scanned = 0;
    let bytes = 0;
    let resultBytes = 0;
    let truncated = false;
    let newMatch = false;
    const scan = async (abs, rel) => {
      if (++scanned > MAX_SEARCH_FILES) return false;
      const stat = await fs.lstat(abs);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limits.maxInputBytesPerCall) return true;
      bytes += stat.size;
      if (bytes > MAX_SEARCH_BYTES) return false;
      const buf = await fs.readFile(abs);
      if (buf.includes(0)) return true;
      let lines;
      try { lines = utf8.decode(buf).split(/\r?\n/); } catch { return true; }
      let hash;
      for (const [i, lineText] of lines.entries()) {
        const col = lineText.indexOf(query);
        if (col < 0) continue;
        hash ??= digest(buf);
        const start = Math.max(0, col - 60);
        const match = { path: rel, line: i + 1, excerpt: lineText.slice(start, col + query.length + 60).replace(/[\uD800-\uDBFF]$/, '') };
        resultBytes += Buffer.byteLength(JSON.stringify(match)) + 1;
        if (resultBytes > MAX_TOOL_TEXT) return false;
        matches.push(match);
        const identity = `${rel}:${hash}:${i}`;
        if (!seenMatches.has(identity)) {
          seenMatches.add(identity);
          newMatch = true;
        }
        if (matches.length >= maxMatches) return false;
      }
      return true;
    };
    for (const { abs, rel } of dirs) {
      signal?.throwIfAborted();
      const directory = await fs.opendir(abs);
      for await (const entry of directory) {
        if (++examined > MAX_SEARCH_ENTRIES) { truncated = true; break; }
        const next = rel ? rel + '/' + entry.name : entry.name;
        try { relPath(next); } catch { continue; }
        if (SCRATCH_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
        if (entry.isDirectory()) dirs.push({ abs: await checkedPath(sandboxDir, next, { kind: 'dir' }), rel: next });
        if (entry.isFile()) {
          const file = await checkedPath(sandboxDir, next).catch(() => null);
          if (file && !await scan(file, next)) { truncated = true; break; }
        }
      }
      if (truncated) break;
    }
    for (const [key, candidate] of verified) {
      if (truncated || (!candidate.batch && !presentation.has(key))) continue;
      const { path: rel } = outputs.get(key);
      if (prefix && !rel.startsWith(prefix + '/')) continue;
      const abs = await checkedPath(outputRoot(key), candidate.batch ? batchSource(key, candidate.batch) : rel);
      if (!await scan(abs, rel)) truncated = true;
    }
    return { result: { matches, truncated }, newMatch };
  }

  async function writeCandidates(items, round) {
    const staged = [];
    const keys = new Set();
    for (const item of items) {
      const requested = relPath(item.path);
      const key = requested.toLowerCase();
      const output = outputs.get(key);
      const editing = Object.hasOwn(item, 'edits');
      if (keys.has(key)) throw new Error(`Duplicate write target: ${requested}`);
      keys.add(key);
      if (mapped.has(key)) throw new Error('Mapped outputs are collected by the host from a passing test batch');
      if (!output && !requested.startsWith(TEST_DIR + '/')) {
        throw new Error('Path is not a declared output or a permitted temporary test file');
      }
      const rel = output?.path || requested;
      const root = outputRoot(key);
      // Pre-validate without creating directories so a rejected batch leaves no empty directories behind.
      let abs;
      let stat = null;
      if (editing) {
        abs = await checkedPath(root, rel, { makeDirs: false, missing: false });
        stat = await fs.lstat(abs);
      } else {
        const segments = rel.split('/');
        const resolved = path.resolve(root, rel);
        if (resolved === root || !inside(root, resolved)) throw new Error('Path escapes sandbox');
        let cur = root;
        for (const [i, seg] of segments.entries()) {
          cur = path.join(cur, seg);
          const expectedDir = i < segments.length - 1;
          const st = await fs.lstat(cur).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
          if (!st) break;
          if (st.isSymbolicLink() || (expectedDir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) {
            throw new Error(`Expected an ordinary ${expectedDir ? 'directory' : 'file'} at ${rel}`);
          }
          if (!inside(root, await fs.realpath(cur))) throw new Error('Path escapes sandbox');
          if (!expectedDir) stat = st;
        }
        abs = resolved;
      }
      if (stat?.size > limits.maxArtifactBytes) throw new Error('Existing file exceeds maxArtifactBytes');
      const before = stat ? await fs.readFile(abs) : null;
      if (editing && (Object.hasOwn(item, 'content') || !Array.isArray(item.edits) || item.edits.length < 1 || item.edits.length > 16)) {
        throw new Error('Expected 1 to 16 exact edits and no content field');
      }
      const content = editing ? applySearchReplaceEdits(rel, utf8.decode(before), item.edits) : item.content;
      if (typeof content !== 'string' || Buffer.byteLength(content) > limits.maxArtifactBytes) {
        throw new Error('Expected text content within the artifact byte limit');
      }
      const updated = Buffer.from(content, 'utf8');
      if (utf8.decode(updated) !== content) throw new Error('Expected well-formed UTF-8 text');
      staged.push({ root, abs, before, updated, rel, key, output, editing, changed: !before?.equals(updated) });
    }
    if (items.length > 1) {
      const keepsBatch = staged.every(({ key, changed }) => !changed || presentation.has(key));
      const unchangedBytes = [...verified].reduce((sum, [key, candidate]) =>
        sum + (!keys.has(key) && (keepsBatch || !candidate.batch) ? candidate.entry.bytes : 0), 0);
      const stagedBytes = staged.reduce((sum, item) => sum + (item.output ? item.updated.length : 0), 0);
      if (unchangedBytes + stagedBytes > limits.maxTaskArtifactBytes) throw new Error('Write batch exceeds maxTaskArtifactBytes');
    }
    const written = [];
    try {
      for (const item of staged) {
        signal?.throwIfAborted();
        if (!item.changed) continue;
        item.abs = await checkedPath(item.root, item.rel, { makeDirs: !item.editing, missing: !item.editing });
        await atomicWriteFile(item.abs, item.updated);
        written.push(item);
      }
    } catch (error) {
      for (const { abs, before } of written.reverse()) {
        if (before) await atomicWriteFile(abs, before);
        else await fs.unlink(abs);
      }
      throw error;
    }
    let progress = false;
    let activity = false;
    if (written.some(({ key }) => !presentation.has(key))) invalidateTest();
    const files = [];
    for (const { updated, rel, key, output, changed } of staged) {
      const hash = digest(updated);
      if (!presentation.has(key)) workHashes.set(rel, hash);
      const file = { path: rel, bytes: updated.length, changed };
      if (output) {
        touched.add(key);
        touchedHashes.set(key, hash);
        const newVersion = await verifyOutput(key);
        file.verified = verified.has(key);
        if (!file.verified) file.validationError = validationErrors.get(key);
        const countsAsProgress = creditOutput(key, hash);
        if (newVersion && countsAsProgress) {
          progress = true;
          lastOutputProgressRound = round;
        }
        const changedVersion = changed && rememberOutputVersion(key, hash);
        activity ||= countsAsProgress && (newVersion || changedVersion);
      } else if (changed && !scratchActivity.has(key)) {
        scratchActivity.add(key);
        activity = true;
      }
      files.push(file);
    }
    return { files, progress, activity };
  }

  const verification = () => ({
    verifiedCount: verified.size, touchedCount: touched.size, totalOutputs: outputs.size, testPassed: lastTestPassed,
  });

  const lastTest = () => testLogs.at(-1);
  let lastFailedTest = checkpoint?.lastFailedTest || testLogs.findLast(
    (log) => log.exitCode !== 0 || log.acceptanceError || log.collectionErrors?.length || log.error,
  );
  const lastTestSummary = () => {
    const test = lastTest();
    return test ? test.command + ' ' + test.args.join(' ') + ' -> exitCode=' + test.exitCode : null;
  };
  const lastTestError = () => {
    if (!lastFailedTest) return null;
    const { acceptanceError, collectionErrors, error, stderr, stdout } = lastFailedTest;
    return [acceptanceError, ...(collectionErrors || []).map(({ path, error }) => `${path}: ${error}`),
      error || stderr || stdout].filter(Boolean).join('\n') || null;
  };
  const avgToolsPerRound = () => toolCallRounds ? Number((totalToolCalls / toolCallRounds).toFixed(2)) : 0;
  const saveCheckpoint = () => atomicWriteFile(path.join(sandboxDir, CHECKPOINT_FILE), JSON.stringify({
    version: CHECKPOINT_VERSION, savedAt: new Date().toISOString(), generation, inputDigest: inputs, contractDigest, repairId,
    roundsUsed: calls.length, totalRoundsUsed: priorTotal + calls.length, cumulativeInputBytes: priorInputBytes + inputTotal,
    cumulativeOutputTokens: priorOutputTokens + outputTotal,
    budget: getBudget?.(), pauseCount, idleRounds, inactiveRounds, idleLimit, earlyStopReason: earlyStopReason || null,
    outputHashes: Object.fromEntries(touchedHashes),
    verified: Object.fromEntries([...verified].map(([key, { sha256, batch }]) => [key, { sha256, batch }])),
    workHashes: Object.fromEntries(workHashes), failureFingerprints: Object.fromEntries(failures),
    outputRewrites: Object.fromEntries(outputRewrites), lastOutputHashes: Object.fromEntries(lastOutputHashes),
    scratchActivity: [...scratchActivity], lastFailedTest,
    ...verification(), testBinding, lastTestPassed, everPassed, lastTestSummary: lastTestSummary(), lastTestError: lastTestError(),
    testLogs: testLogs.slice(-4).map((log) => ({ ...log, stdout: String(log.stdout || '').slice(-2000), stderr: String(log.stderr || '').slice(-2000) })),
    scratchFiles, toolCounts, avgToolsPerRound: avgToolsPerRound(), triage,
    recentActions: recentActions.slice(-30), lastFeedback: lastFeedback?.slice(0, 2000) || null,
  }));

  let reportedVerification;
  const reportVerification = async () => {
    const snapshot = verification();
    const serialized = JSON.stringify(snapshot);
    if (serialized === reportedVerification) return;
    reportedVerification = serialized;
    await onStep?.({ type: 'verification', verification: snapshot });
  };

  function acceptanceProblems() {
    const problems = [...outputs].flatMap(([key, output]) => {
      if (verified.has(key)) return [];
      const missing = mapped.has(key) ? 'missing output from the current test batch' : 'output was not written or edited';
      return [`${output.path}: ${validationErrors.get(key) || missing}`];
    });
    const bytes = [...verified.values()].reduce((sum, { entry }) => sum + entry.bytes, 0);
    if (bytes > limits.maxTaskArtifactBytes) problems.push('Output total ' + bytes + ' exceeds maxTaskArtifactBytes');
    if (requiresTest && !lastTestPassed) problems.push('A passing run_test for the current revision is required');
    return problems;
  }

  async function finish(summary) {
    signal?.throwIfAborted();
    if (requiresTest && testBinding?.revision !== await testRevision()) invalidateTest();
    for (const [key, candidate] of verified) await verifyOutput(key, candidate.batch);
    if ([...mapped.keys()].some((key) => !verified.has(key))) invalidateTest();
    const problems = acceptanceProblems();
    if (problems.length) throw Object.assign(new Error(problems.join('\n')), { code: 'EACCEPT' });
    await saveCheckpoint();
    const files = new Map();
    const diffSummary = [];
    for (const key of outputs.keys()) {
      const { entry, sha256, batch } = verified.get(key);
      const baseline = baselineFor(key);
      files.set(key, entry);
      diffSummary.push({
        path: entry.path, change: !baseline ? 'added' : baseline.hash === sha256 ? 'unchanged' : 'modified',
        beforeBytes: baseline?.bytes ?? 0, afterBytes: entry.bytes, beforeSha256: baseline?.hash ?? null, sha256,
        ...(batch && { batch }),
      });
    }
    const stats = { toolCounts, avgToolsPerRound: avgToolsPerRound(), totalRoundsUsed: priorTotal + calls.length, pauseCount };
    return { summary, files, testLogs, calls, diffSummary, stats, generation, testBinding,
      verification: verification(), releaseCheckpoint: clearCheckpoint };
  }

  async function collectBatch(batch, result) {
    let progress = false;
    const candidates = [];
    const failures = [];
    for (const [key, source] of mapped) {
      try {
        const buf = await readCandidate(batch + '/' + source);
        const entry = await validateCandidate(outputs.get(key), buf);
        candidates.push({ key, entry, sha256: digest(buf) });
      } catch (error) {
        failures.push({ key, path: outputs.get(key).path, error: error.code === 'ENOENT' ? 'missing output from the current test batch' : error.message });
      }
    }
    for (const { key, entry, sha256 } of candidates) {
      touched.add(key);
      touchedHashes.set(key, sha256);
      verified.set(key, { entry, sha256, batch });
      validationErrors.delete(key);
      const countsAsProgress = creditOutput(key, sha256);
      const newVersion = rememberOutputVersion(key, sha256);
      progress ||= countsAsProgress && newVersion;
    }
    result.collected = candidates.map(({ entry }) => entry.path);
    if (failures.length) {
      result.collectionErrors = failures.map(({ key, path: outputPath, error }) => {
        validationErrors.set(key, error);
        return { path: outputPath, error };
      });
    }
    return { progress, complete: candidates.length === mapped.size };
  }

  function recordFailure(command, result, revision, args = []) {
    // Exclude stdout and volatile timing/batch identifiers from the failure identity.
    const detail = String(result.stderr || result.error || result.stdout || '').trim().split(/\r?\n/).slice(-4).join('\n')
      .replace(/\.sandbox-tests[\\/]\.runs[\\/]test-[\w-]+/g, '<batch>')
      .replace(/\b\d+(?:\.\d+)?\s*(?:seconds?|ms|s)\b/gi, '<time>');
    const fingerprint = digest(JSON.stringify([command, args, revision, result.exitCode, detail]));
    if (!failures.has(fingerprint) && failures.size >= 32) failures.delete(failures.keys().next().value);
    failures.set(fingerprint, (failures.get(fingerprint) || 0) + 1);
    const count = consecutiveFailure?.fingerprint === fingerprint ? consecutiveFailure.count + 1 : 1;
    consecutiveFailure = { fingerprint, count };
    if (count < 3 || command === 'model') return;
    failureHint = detail.slice(-400) || `${command} returned ${result.exitCode}`;
    earlyStopReason = isSandboxDenialText(detail) ? 'sandbox_denial' : 'repeated_failure';
  }

  try {
    for (const [key, hash] of workHashes) {
      try {
        if (digest(await readCandidate(key)) === hash) continue;
      } catch { /* Workspace changes invalidate the recorded test. */ }
      invalidateTest();
      workHashes.delete(key);
    }
    for (const key of touched) {
      const batch = mapped.has(key) ? checkpoint?.verified?.[key]?.batch : undefined;
      await verifyOutput(key, batch);
    }
    if (requiresTest && (!testBinding || testBinding.revision !== await testRevision() ||
        [...mapped.keys()].some((key) => verified.get(key)?.batch !== testBinding.batch))) invalidateTest();
    await reportVerification();
    if (!acceptanceProblems().length) {
      return await finish('Host sealed the verified checkpoint.');
    }
    if (sealOnly) throw Object.assign(new Error('Total run budget is exhausted and checkpoint still requires model work'), { code: sealOnly });
    const outputNudge = async (round) => {
      if (verified.size === outputs.size) return null;
      const stalled = lastStallNudgeRound < lastOutputProgressRound && round - lastOutputProgressRound >= OUTPUT_NUDGE_GAP;
      if (!OUTPUT_NUDGE_ROUNDS.has(round) && !stalled) return null;
      if (stalled) lastStallNudgeRound = round;
      const missing = [...outputs].filter(([key]) => !verified.has(key)).map(([, output]) => output.path);
      return {
        host_hint: `Missing verified outputs: ${missing.join(', ')}. Use write_file for direct outputs. ` +
          GENERATED_OUTPUT_HELP + collectionHelp(requiresTest),
        scratch_files: await scanTestArtifacts(sandboxDir),
      };
    };

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      let choice;
      for (let retry = 0; ; retry++) {
        signal?.throwIfAborted();
        const budget = getBudget?.() || {
          calls: priorTotal + calls.length, inputBytes: priorInputBytes + inputTotal,
          outputTokensReserved: priorOutputTokens + outputTotal,
        };
        const inputLeft = totals.maxTotalInputBytes - budget.inputBytes;
        const outputLeft = totals.maxTotalReservedOutputTokens - budget.outputTokensReserved;
        const terminal = budget.calls >= totals.maxCalls ? 'EMAXCALLS' : inputLeft <= 0 ? 'EINPUTTOTAL' :
          outputLeft <= 0 ? 'EOUTPUTTOTAL' : null;
        if (terminal) throw Object.assign(new Error('Sandbox total request budget exhausted'), { code: terminal, blockReason: BUDGET_EXHAUSTED });
        const inputCap = Math.min(limits.maxInputBytesPerCall, inputLeft);
        const compactThreshold = Math.floor(inputCap * COMPACT_TRIGGER_RATIO);
        const compactTarget = Math.floor(inputCap * COMPACT_TARGET_RATIO);
        const requestTokens = Math.min(maxTokens, outputLeft);
        messages[1].content = baseUserContent + (draftNote || '');
        const request = sandboxRequest(endpoint.model, messages, requestTokens);
        let body = JSON.stringify(request);
        if (Buffer.byteLength(body) > compactThreshold) {
          const overhead = Buffer.byteLength(JSON.stringify({ ...request, messages: [] })) - 2;
          compactMessages(messages, Math.max(4096, compactTarget - overhead));
          body = JSON.stringify(request);
          if (readRanges.size && Buffer.byteLength(body) <= compactThreshold) {
            const indexedMessages = [...messages];
            indexedMessages[1] = { ...messages[1], content: messages[1].content + '\n\nREAD RANGES (path, hash, lines):\n' + readIndex().join('\n') };
            const withIndex = JSON.stringify({ ...request, messages: indexedMessages });
            if (Buffer.byteLength(withIndex) <= compactThreshold) body = withIndex;
          }
        }
        if (Buffer.byteLength(body) > inputCap && draftNote) {
          messages[1].content = baseUserContent;
          body = JSON.stringify(request);
          noteSeed?.('底稿文件列表超出沙箱调用的可用输入预算，已省略列表。');
        }
        if (Buffer.byteLength(body) > inputCap && messages.length > 2) {
          const feedback = ['Host compacted an oversized exchange. Continue with small tool calls.',
            ...acceptanceProblems().slice(0, 8), ...recentActions.slice(-5), ...readIndex()];
          messages.splice(2, messages.length - 2, { role: 'user', content: clipped(feedback.join('\n')) });
          body = JSON.stringify(request);
          if (Buffer.byteLength(body) > inputCap) {
            messages.splice(2);
            body = JSON.stringify(request);
          }
        }
        const inputBytes = Buffer.byteLength(body);
        if (inputBytes > inputCap) {
          const code = inputBytes > limits.maxInputBytesPerCall ? 'EINPUTPERCALL' : 'EINPUTREMAINING';
          throw Object.assign(new Error(`Sandbox request needs ${inputBytes} input bytes after compaction; available ${inputCap}`), { code });
        }
        await onStep?.({ type: 'call-start', round, inputBytes, maxTokens: requestTokens });
        inputTotal += inputBytes;
        outputTotal += requestTokens;
        const call = { round, inputBytes, maxTokens: requestTokens };
        calls.push(call);
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(limits.callTimeoutMs);
        const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let res, raw;
        let onAbort;
        try {
          const aborted = new Promise((_, reject) => {
            onAbort = () => reject(callSignal.reason);
            callSignal.addEventListener('abort', onAbort, { once: true });
            if (callSignal.aborted) onAbort();
          });
          const request = async () => {
            callSignal.throwIfAborted();
            const response = await fetchImpl(url, {
              method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.apiKey}` },
              body, signal: callSignal, redirect: 'error',
            });
            return [response, await response.text()];
          };
          [res, raw] = await Promise.race([request(), aborted]);
        } catch (e) {
          signal?.throwIfAborted();
          if (timeout.aborted) {
            const error = new Error(`Sandbox model call exceeded callTimeoutMs (${limits.callTimeoutMs})`);
            error.code = 'ETIMEOUT_CALL';
            throw error;
          }
          throw e;
        } finally {
          callSignal.removeEventListener('abort', onAbort);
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
        if (res.status === 400 && /max[ _-]?tokens/i.test(raw) && requestTokens > 1024 && retry < 8) {
          maxTokens = Math.max(1024, Math.floor(requestTokens / 2));
          continue;
        }
        const permanentQuota = res.status === 429 && /insufficient_quota|quota[_ ]?exceeded|billing|out of credits/i.test(raw);
        if (!permanentQuota && (res.status === 429 || [502, 503, 504].includes(res.status)) && retry < 2) {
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
      let activity = false;
      for (const call of toolCalls) {
        signal?.throwIfAborted();
        let result;
        let testCommand;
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
            const identity = WIN ? dir.toLowerCase() : dir;
            activity ||= Boolean(dir || listing.length) && !seenListings.has(identity);
            seenListings.add(identity);
          } else if (name === 'search_files') {
            const search = await searchText(args);
            result = search.result;
            activity ||= search.newMatch;
          } else if (name === 'read_file') {
            const read = await readText(args.path, ...lineRange(args));
            result = read.result;
            if (result.truncated) result.text += '\n...[truncated]';
            activity ||= read.newRead;
          } else if (name === 'read_files') {
            if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > MAX_BATCH_READ_FILES) {
              throw new Error(`paths must contain 1 to ${MAX_BATCH_READ_FILES} sandbox paths`);
            }
            const maxLines = args.max_lines_per_file ?? MAX_READ_LINES;
            if (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > MAX_READ_LINES) {
              throw new Error(`max_lines_per_file must be an integer from 1 to ${MAX_READ_LINES}`);
            }
            const files = [];
            let charsLeft = MAX_TOOL_TEXT;
            for (const [i, item] of args.paths.entries()) {
              try {
                const range = typeof item === 'string' ? { path: item } : item;
                const read = await readText(range.path, ...lineRange(range, maxLines), Math.floor(charsLeft / (args.paths.length - i)));
                charsLeft -= read.result.text.length;
                files.push(read.result);
                activity ||= read.newRead;
              } catch (e) {
                files.push({ index: i, error: e.message });
              }
            }
            result = { files };
          } else if (['write_file', 'edit_file', 'write_files', 'promote_artifact'].includes(name)) {
            let items;
            let from;
            if (name === 'write_files') {
              items = args.files;
              if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_WRITE_FILES) {
                throw new Error(`files must contain 1 to ${MAX_BATCH_WRITE_FILES} writes or edits`);
              }
            } else if (name === 'promote_artifact') {
              from = relPath(args.from_path);
              if (!from.startsWith(TEST_DIR + '/')) throw new Error(`Source path must be inside ${TEST_DIR}/`);
              const key = relPath(args.to_path).toLowerCase();
              if (!outputs.has(key)) throw new Error('Target path is not a declared output');
              if (mapped.has(key)) throw new Error('Mapped outputs are collected by the host from a passing test batch');
              items = [{ path: args.to_path, content: utf8.decode(await readCandidate(from)) }];
            } else {
              items = name === 'write_file' ? [{ path: args.path, content: args.content }] : [{ path: args.path, edits: [args] }];
            }
            const written = await writeCandidates(items, round);
            progress ||= written.progress;
            activity ||= written.activity;
            result = name === 'write_files' ? { files: written.files } : { ...(from && { from }), ...written.files[0] };
          } else if (name === 'run_test') {
            testCommand = { command: args.command, args: args.args ?? [] };
            testCommand = normalizeTestCommand(testCommand.command, testCommand.args);
            const { command, args: argsList } = testCommand;
            invalidateTest();
            if (requiresTest) await saveCheckpoint();
            const commandKey = JSON.stringify([command, argsList]);
            const referenced = [...workHashes.keys()].filter((rel) => declaredTestInputs.has(rel) ||
              commandKey.includes(rel) || /\.(?:py|ini|toml|cfg)$/i.test(rel));
            const failureRevision = await fileVersion(new Set([...declaredTestInputs, ...referenced]));
            const revision = requiresTest ? await testRevision() : failureRevision;
            const action = commandKey + ':' + failureRevision;
            activity ||= !seenTestActions.has(action);
            seenTestActions.add(action);
            let batch = TEST_DIR;
            if (requiresTest) {
              const parent = await checkedPath(sandboxDir, BATCH_DIR, { kind: 'dir', makeDirs: true });
              const dir = await fs.mkdtemp(path.join(parent, 'test-'));
              batch = BATCH_DIR + '/' + path.basename(dir);
            }
            if (!python && executeTest === runTest) {
              result = { exitCode: null, stdout: '', stderr: 'Python executable not found on PATH', environmentError: true };
            } else {
              result = await executeTest(sandboxDir, command, argsList, signal, batch, python, testTimeoutMs);
            }
            signal?.throwIfAborted();
            const binding = { batch, revision, ...testCommand };
            const matchesContract = !lockedCommand || JSON.stringify(testCommand) === JSON.stringify(lockedCommand);
            if (result.exitCode === 0 && !result.environmentError) {
              if (!matchesContract) {
                consecutiveFailure = null;
                result.acceptanceError = 'Run the locked acceptance command to verify this revision';
              } else if (requiresTest && revision !== await testRevision()) {
                result.acceptanceError = 'Test inputs changed during execution; rerun verification';
              } else {
                const collection = mapped.size ? await collectBatch(batch, result) : { complete: true };
                if (collection.progress) {
                  progress = true;
                  lastOutputProgressRound = round;
                }
                if (collection.complete) {
                  consecutiveFailure = null;
                  lastTestPassed = true;
                  testBinding = {
                    ...binding, mappedHashes: Object.fromEntries([...mapped.keys()].map((key) => [key, verified.get(key).sha256])),
                  };
                  progress ||= !everPassed;
                  everPassed = true;
                } else {
                  result.acceptanceError = 'A single passing batch must generate every mapped output';
                  const errors = result.collectionErrors.map(({ path: file, error }) => `${file}: ${error}`);
                  recordFailure(command, { exitCode: result.exitCode, error: errors.join('\n') }, failureRevision, argsList);
                }
              }
            } else {
              recordFailure(command, result, failureRevision, argsList);
              if (/No module named (?:pytest|['"]pytest['"])/i.test(result.stderr)) {
                result.host_hint = task.testCommand
                  ? 'The locked command requires pytest. Check the test environment.'
                  : 'pytest is unavailable. Use python with equivalent assertions on the same inputs and outputs.';
                if (earlyStopReason) earlyStopReason = 'test_environment';
              } else if (result.environmentError) {
                earlyStopReason = 'test_environment';
              }
            }
            const log = { ...testCommand, ...result, ...(requiresTest && { batch }) };
            testLogs.push(log);
            if (log.exitCode !== 0 || log.acceptanceError) lastFailedTest = log;
          } else {
            throw new Error(`Unknown sandbox tool: ${name}`);
          }
        } catch (e) {
          signal?.throwIfAborted();
          result = { error: e.message };
          const argSig = typeof call.function?.arguments === 'string' ? [digest(call.function.arguments)] : [];
          recordFailure(call.function?.name, result, await fileVersion(declaredTestInputs).catch(() => null), argSig);
          if (call.function?.name === 'run_test') {
            invalidateTest();
            lastFailedTest = { ...testCommand, exitCode: null, ...result };
          }
        }
        const toolLabel = call.function?.name || 'unknown';
        if (!result.error && ((result.changed && result.verified) || (Array.isArray(result.files) && result.files.some((f) => f.changed && f.verified)))) {
          consecutiveFailure = null;
          if (earlyStopReason === 'repeated_failure') { earlyStopReason = ''; failureHint = ''; }
        }
        if (Object.hasOwn(toolCounts, toolLabel)) toolCounts[toolLabel] += 1;
        totalToolCalls += 1;
        const detail = result.error ? 'err' : result.exitCode !== undefined ? `exit=${result.exitCode}` : (result.path || '');
        recentActions.push(`r${round}:${toolLabel}${detail ? `(${detail})` : ''}`);
        if (recentActions.length > 50) recentActions.shift();
        await onStep?.({
          type: 'tool-end', round, tool: call.function?.name, ok: !result.error,
          ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
        });
        if (call === toolCalls[toolCalls.length - 1]) Object.assign(result, await outputNudge(round));
        if (call.function?.name === 'run_test') result.verification = verification();
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
      if (toolCalls.length) toolCallRounds += 1;
      const problems = acceptanceProblems();
      if (!problems.length) {
        await reportVerification();
        return await finish(String(msg.content ?? '').trim().slice(0, 400) ||
          (lastTestPassed ? 'Host verified all declared outputs and the passing test.' : 'Host verified all declared outputs.'));
      }
      if (!toolCalls.length) {
        lastFeedback = choice.finish_reason === 'stop' ? problems.join('\n') :
          'Model stopped with finish_reason=' + choice.finish_reason + '; continue with smaller tool calls.';
        const nudge = await outputNudge(round);
        messages.push({ role: 'user', content: 'Host validation requires another iteration:\n' +
          lastFeedback + (nudge ? '\n' + JSON.stringify(nudge) : '') });
      }
      // New reads keep exploration active. Only a new verified output version
      // or the first passing test resets the longer stall allowance.
      idleRounds = progress ? 0 : idleRounds + 1;
      if (progress) idleLimit = MAX_STALLED_ROUNDS;
      inactiveRounds = progress || activity ? 0 : inactiveRounds + 1;
      await saveCheckpoint();
      await reportVerification();
      if (!earlyStopReason && (idleRounds >= idleLimit || inactiveRounds >= MAX_INACTIVE_ROUNDS)) {
        earlyStopReason = verified.size < outputs.size && repeatedWrites().length ? 'repeated_output_writes'
          : lastTestPassed && verified.size < outputs.size ? 'no_output_progress' : 'stalled';
      }
      if (earlyStopReason) break;
    }

    signal?.throwIfAborted();
    scratchFiles = await scanTestArtifacts(sandboxDir, lastTest()?.batch);
    pauseCount += 1;
    const totalRoundsUsed = priorTotal + calls.length;
    triage = buildRuleBasedTriage({
      earlyStopReason, verifiedCount: verified.size, totalOutputs: outputs.size,
      scratchFiles, lastTestPassed, lastTestError: lastTestError(), totalRoundsUsed, recentActions, repeatedFailure: failureHint,
      requiresTest, repeatedWrites: repeatedWrites(),
    });
    Object.assign(triage, { totalRoundsUsed, repeatedWrites: repeatedWrites() });
    const blockReason = ['sandbox_denial', 'test_environment'].includes(earlyStopReason) ? 'BLOCKED_ENVIRONMENT'
      : earlyStopReason ? 'BLOCKED_STALLED' : 'PAUSED_BUDGET';
    const diag = `rounds=${calls.length}/${MAX_ROUNDS}, total=${totalRoundsUsed}, pause=${pauseCount}, idleRounds=${idleRounds}, verified=${verified.size}/${outputs.size}, scratch=${scratchFiles.length}, verdict=${triage.verdict}, recent=[${recentActions.slice(-5).join(', ')}]`;
    if (failureHint) lastFeedback = `Repeated failure on the same revision: ${failureHint}. Change the failing implementation, inputs or test before retrying.`;
    const error = new Error(`Sandbox task ${task.id} stopped (${diag}): ${triage.reason}${lastFeedback ? ' | ' + lastFeedback : ''}`);
    error.code = blockReason === 'PAUSED_BUDGET' ? 'EPAUSED' : 'EACCEPT';
    error.blockReason = blockReason;
    throw error;
  } catch (error) {
    // This includes HTTP errors, request budgets, timeout and cancellation.
    // Never use the cancelled signal while saving the latest host observations.
    if (calls.length && !earlyStopReason && !signal?.aborted && error?.code !== 'EPAUSED') {
      recordFailure('model', { error: error?.message ?? String(error) });
    }
    scratchFiles = await scanTestArtifacts(sandboxDir, lastTest()?.batch).catch(() => scratchFiles);
    const totalRoundsUsed = priorTotal + calls.length;
    if (!triage && repeatedWrites().length) {
      triage = {
        totalRoundsUsed, repeatedWrites: repeatedWrites(),
        reason: `累计执行 ${totalRoundsUsed} 轮。反复改写 ` +
          repeatedWrites().map(({ path, rewrites }) => `${path}（${rewrites} 次）`).join('、') + '。',
      };
    }
    await saveCheckpoint();
    const failure = error instanceof Error ? error : Object.assign(new Error(error?.message ?? String(error)), { code: error?.code });
    const stagePath = path.relative(rootReal, sandboxDir).split(path.sep).join('/');
    const outputChecks = await Promise.all([...outputs].map(async ([key, output]) => {
      const batch = verified.get(key)?.batch || lastTest()?.batch;
      const candidate = mapped.has(key) ? batchSource(key, batch) : output.path;
      const root = outputRoot(key);
      const present = candidate ? await checkedPath(root, candidate).then(() => true, () => false) : false;
      return {
        path: output.path, fromScratch: output.fromScratch,
        stagingPath: candidate ? path.relative(rootReal, path.join(root, candidate)).split(path.sep).join('/') : null,
        present, verified: verified.has(key),
        error: verified.has(key) ? null : validationErrors.get(key) ||
          (mapped.has(key) ? 'missing output from the current test batch' : 'output was not written or edited'),
      };
    }));
    failure.diagnostics = {
      ...(earlyStopReason && { earlyStopReason }), ...verification(), roundsUsed: calls.length,
      totalRoundsUsed, pauseCount, scratchFileCount: scratchFiles.length, stagingPath: stagePath,
      scratchFiles, outputChecks, acceptanceProblems: acceptanceProblems(),
      lastTestSummary: lastTestSummary(), lastTestError: lastTestError(), lastFailedTest,
      toolCounts, avgToolsPerRound: avgToolsPerRound(), repeatedWrites: repeatedWrites(), triage,
    };
    throw failure;
  }
}
