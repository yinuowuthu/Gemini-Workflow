// Offline unit + integration tests for gemini-workflow formation MCP server.
// Uses mock Paratera HTTP and mock Codex CLI — zero paid API calls.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { callCodexCli, resolveParateraApiKey } from './providers.mjs';
import { DEFAULT_LIMITS } from './core.mjs';
import { runSandboxTask } from './sandbox_agent.mjs';
import { createFormationService } from './server.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const makeTemp = (prefix) => fs.mkdtemp(path.join(repo, '.' + prefix));
const hashFile = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

async function mkWorkspace() {
  const dir = await makeTemp('agw-test-ws-');
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, '_work'), { recursive: true });
  await fs.mkdir(path.join(dir, '_plugin_data'), { recursive: true });
  await fs.writeFile(path.join(dir, '_work', 'spec.md'), '口径：精度保留 2 位小数。\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'orig.py'), 'def old(): return 0\n', 'utf8');
  return dir;
}

const testEnv = (ws, extra = {}) => ({
  PLUGIN_DATA: path.join(ws, '_plugin_data'),
  PARATERA_API_KEY: 'test-key',
  ...extra,
});

const SAMPLE_PLAN = {
  version: 1,
  name: '离线全链路测试',
  tasks: [
    {
      id: 'impl',
      role: 'code',
      instruction: '生成纯函数 normalize(s)',
      inputs: [{ from: 'workspace', path: '_work/spec.md' }],
      outputs: [{ path: 'norm.py', format: 'python', mustContain: ['def normalize'] }],
    },
  ],
};

async function runGuard(ws, modelName, name, args, extra = {}) {
  const script = fileURLToPath(new URL('../hooks/formation_guard.mjs', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: ws, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [];
    const errors = [];
    child.stdout.on('data', (buf) => output.push(buf));
    child.stderr.on('data', (buf) => errors.push(buf));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, Buffer.concat(errors).toString());
        resolve(JSON.parse(Buffer.concat(output).toString()));
      } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({ cwd: ws, workspacePaths: [ws], modelName, toolCall: { name, args }, ...extra }));
  });
}

test('formation guard subprocess enforces model and path rules without an active run', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const { PreToolUse } = JSON.parse(await fs.readFile(path.join(repo, 'hooks.json'), 'utf8'))['formation-permission-guard'];
  assert.equal(PreToolUse[0].matcher, 'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command');
  const hook = await fs.readFile(path.join(repo, 'hooks', 'formation_guard.mjs'));
  assert.notEqual(hook.subarray(0, 3).toString('hex'), 'efbbbf');
  const cases = [
    ['claude-opus-4', 'write_file', { Path: 'src/orig.py' }, 'deny'],
    ['auto', 'replace_file_content', { TargetFile: 'src/orig.py' }, 'deny'],
    ['unresolved-route', 'multi_replace_file_content', { targetFile: 'reports/final.md' }, 'deny'],
    [undefined, 'edit_file', { path: 'reports/final.md' }, 'deny'],
    ['gemini-4-neon-sonnet', 'edit_file', { path: 'reports/final.md' }, 'deny'],
    ['claude-opus-4', 'write_file', { Path: '_work/draft.py' }, 'allow'],
    ['auto', 'write_to_file', { TargetFile: '_work/draft.md' }, 'allow'],
    ['gemini-4-neon', 'edit_file', { path: 'src/orig.py' }, 'allow'],
    ['gemini-4-neon', 'edit_file', { path: '.formation/active_run.json' }, 'deny', { artifactDirectoryPath: '.formation' }],
    ['claude-opus-4', 'write_file', { path: 'host-artifacts/draft.md' }, 'allow', { artifactDirectoryPath: 'host-artifacts' }],
    ['gemini-4-neon', 'run_command', { command: 'type .formation/active_run.json' }, 'deny'],
  ];
  await Promise.all(cases.map(async ([model, tool, args, decision, extra]) => {
    assert.equal((await runGuard(ws, model, tool, args, extra)).decision, decision, JSON.stringify({ model, tool, args }));
  }));
});

test('Stage 2 repairs a real Python test failure in a copy and seals test evidence', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const source = path.join(ws, 'src', 'orig.py');
  const testPath = path.join(ws, 'test_orig.py');
  const initial = 'def answer():\r\n    return 0\r\n';
  await fs.writeFile(source, initial);
  await fs.writeFile(testPath, [
    'import sys',
    'assert sys.flags.isolated and sys.flags.no_site, "interpreter startup was not isolated"',
    'from pathlib import Path',
    'from src.orig import answer',
    'try:',
    `    Path(${JSON.stringify(source)}).write_text("escape", encoding="utf-8")`,
    'except PermissionError:',
    '    pass',
    'else:',
    '    raise AssertionError("workspace write unexpectedly permitted")',
    'assert answer() == 42, "wrong answer"',
    'print("test passed")',
  ].join('\n'));
  const originalHashes = await Promise.all([source, testPath].map(hashFile));
  const steps = [
    { name: 'read_file', args: { path: 'src/orig.py' } },
    { name: 'run_test', args: { command: 'python', args: ['test_orig.py'] } },
    { name: 'edit_file', args: { path: 'src/orig.py', old_text: 'def answer():\n    return 0', new_text: 'def answer():\n    return 42' } },
    { name: 'run_test', args: { command: 'python', args: ['test_orig.py'] } },
  ];
  const reply = (status, payload) => ({ ok: status === 200, status, text: async () => JSON.stringify(payload) });
  let requests = 0;
  let step = 0;
  const svc = createFormationService({
    env: testEnv(ws),
    enableSandbox: true,
    fetchImpl: async (url, init) => {
      assert.match(url, /\/v1\/chat\/completions$/);
      const body = JSON.parse(init.body);
      assert.equal(body.tool_choice, 'auto');
      assert.equal(body.tools.length, 5);
      if (++requests === 1) return reply(400, { error: 'max_tokens too large' });
      assert.equal(body.max_tokens, 32768);
      if (requests === 2) {
        return reply(200, { choices: [{ message: { content: 'premature submission' }, finish_reason: 'stop' }] });
      }
      if (requests === 3) {
        assert.match(body.messages.at(-1).content, /src\/orig\.py: output was not written or edited/);
      }
      if (step > 0) {
        const last = body.messages.at(-1);
        assert.equal(last.tool_call_id, `call-${step}`);
        assert.equal(body.messages.at(-2).reasoning_content, `reasoning ${step}`);
        const result = JSON.parse(last.content);
        if (step === 1) assert.match(result.text, /return 0/);
        if (step === 2) {
          assert.equal(result.exitCode, 1);
          assert.match(result.stderr, /wrong answer/);
        }
        if (step === 3) assert.equal(result.changed, true);
        if (step === 4) {
          assert.equal(result.exitCode, 0, result.stderr);
          assert.match(result.stdout, /test passed/);
        }
      }
      const action = steps[step++];
      const message = action ? {
        content: null, reasoning_content: `reasoning ${step}`,
        tool_calls: [{ id: `call-${step}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args) } }],
      } : { content: 'Fixed the answer and passed the test.' };
      return reply(200, { choices: [{ message, finish_reason: action ? 'tool_calls' : 'stop' }] });
    },
    codexImpl: async ({ cwd }) => {
      const sealed = JSON.parse(await fs.readFile(path.join(cwd, 'tasks/impl/.sandbox_evidence.json'), 'utf8'));
      assert.deepEqual(sealed.testLogs.map((log) => log.exitCode), [1, 0]);
      return { text: JSON.stringify({ verdict: 'PASS', summary: 'checked', blocking_issues: [], non_blocking: [], evidence: [] }) };
    },
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'Sandbox repair',
    tasks: [{
      id: 'impl', role: 'code', instruction: 'Make answer return 42.',
      inputs: ['src/orig.py', 'test_orig.py'].map((p) => ({ from: 'workspace', path: p })),
      outputs: [{ path: 'src/orig.py', format: 'python', mustContain: ['return 42'] }],
    }],
  } });
  const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(requests, 7);
  const taskDir = path.join(locked.runDir, 'tasks', 'impl');
  assert.equal(await fs.readFile(path.join(taskDir, 'src/orig.py'), 'utf8'), initial.replace('return 0', 'return 42'));
  assert.deepEqual(await Promise.all([source, testPath].map(hashFile)), originalHashes);
  assert.equal((await fs.stat(path.join(locked.runDir, 'sandbox/impl/src/orig.py'))).nlink, 1);
  const evidence = JSON.parse(await fs.readFile(path.join(taskDir, '.sandbox_evidence.json'), 'utf8'));
  assert.deepEqual(evidence.testLogs.map((log) => log.exitCode), [1, 0]);
  assert.equal(evidence.diffSummary[0].beforeSha256, originalHashes[0]);
  assert.equal(evidence.diffSummary[0].change, 'modified');
  assert.equal(evidence.calls.length, requests);
  const state = JSON.parse(await fs.readFile(path.join(locked.runDir, 'state.json'), 'utf8'));
  assert.equal(state.budget.calls, requests);
  const review = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(review.verdict, 'PASS');
});

test('Stage 3 Codex CLI receives complete >256 KiB artifacts in review_bundle', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const large = 'artifact payload\n'.repeat(7000);
  const files = Array.from({ length: 3 }, (_, i) => ({ path: `artifact-${i}.txt`, content: large + i }));
  assert.ok(files.reduce((n, f) => n + Buffer.byteLength(f.content), 0) > 262144);
  let locked;
  let reviews = 0;
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: async (_url, init) => {
      const prompt = JSON.parse(init.body).messages[1].content;
      const match = /TASK: job-(\d+)/.exec(prompt);
      assert.ok(match);
      return makeMockFetch({ summary: 'generated', files: [files[Number(match[1])]] }).fetchImpl(_url, init);
    },
    codexImpl: async ({ cwd, prompt }) => {
      reviews++;
      assert.equal(cwd, path.join(locked.runDir, 'review_bundle'));
      assert.ok(Buffer.byteLength(prompt) < 16000);
      assert.match(prompt, /INDEX\.txt/);
      assert.doesNotMatch(prompt, /artifact payload/);
      assert.equal(await fs.readFile(path.join(cwd, 'USER_GOAL.md'), 'utf8'), 'Review all three artifacts.');
      assert.equal(JSON.parse(await fs.readFile(path.join(cwd, 'PLAN.json'), 'utf8')).tasks.length, 3);
      await fs.access(path.join(cwd, 'PRECHECK.md'));
      for (const [i, file] of files.entries()) {
        const rel = `tasks/job-${i}/${file.path}`;
        assert.ok((await fs.readFile(path.join(cwd, 'INDEX.txt'), 'utf8')).includes(rel));
        assert.equal(await fs.readFile(path.join(cwd, rel), 'utf8'), file.content);
      }
      return { text: JSON.stringify({ verdict: 'PASS', summary: 'checked', blocking_issues: [], non_blocking: [], evidence: [] }) };
    },
  });
  locked = await svc.planLock({ workspaceRoot: ws, userGoal: 'Review all three artifacts.', plan: {
    version: 1, name: 'Large CLI review',
    tasks: files.map((file, i) => ({
      id: `job-${i}`, role: 'research', instruction: 'Generate an artifact.', outputs: [{ path: file.path }],
    })),
  } });
  const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(ran.ok, true, JSON.stringify(ran.nodes));
  const res = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(res.verdict, 'PASS');
  assert.deepEqual(res.truncated, []);
  assert.equal(reviews, 1);
});

test('parallel sandbox tasks get separate copies and repair rejected Python syntax', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const seen = new Map();
  const svc = createFormationService({
    env: testEnv(ws),
    enableSandbox: true,
    fetchImpl: async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      const id = /TASK: (first|second)/.exec(messages[1].content)?.[1];
      assert.ok(id);
      const step = (seen.get(id) || 0) + 1;
      seen.set(id, step);
      if (step === 3) assert.match(messages.at(-1).content, /Python syntax error/);
      const tool = step === 1 || step === 3;
      const message = tool ? {
        content: null,
        tool_calls: [{
          type: 'function', id: `${id}-${step}`,
          function: {
            name: 'write_file',
            arguments: JSON.stringify({ path: 'out.py', content: step === 1 ? 'def value(:\n' : `value = "${id}"\n` }),
          },
        }],
      } : { content: 'Submitted' };
      return { ok: true, status: 200, text: async () => JSON.stringify({
        choices: [{ message, finish_reason: tool ? 'tool_calls' : 'stop' }],
      }) };
    },
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1,
    name: 'parallel syntax repair',
    tasks: ['first', 'second'].map((id) => ({
      id, role: 'code', instruction: 'Return the task id.',
      outputs: [{ path: 'out.py', format: 'python', mustContain: [id] }],
    })),
  } });
  const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  for (const id of ['first', 'second']) {
    assert.equal(seen.get(id), 4);
    assert.equal(await fs.readFile(path.join(locked.runDir, 'sandbox', id, 'out.py'), 'utf8'), `value = "${id}"\n`);
  }
});

const longSandboxInput = Array.from({ length: 29 }, () => '测'.repeat(1550)).join('\n');
const sandboxReasoning = (round) => `Round ${round}\n${'r'.repeat(4500)}`;
const sandboxReadArgs = (start) => ({ path: 'large.txt', start_line: start, end_line: start + 7 });

function sandboxToolReply(round, ...actions) {
  const message = actions.length ? {
    content: null, reasoning_content: sandboxReasoning(round),
    tool_calls: actions.map(([name, args], i) => ({
      id: `call-${round}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })),
  } : { content: 'Submitted.' };
  return Response.json({ choices: [{ message, finish_reason: actions.length ? 'tool_calls' : 'stop' }] });
}

test('sandbox compacts old reasoning and tool output through all 24 rounds', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  await fs.writeFile(path.join(ws, 'large.txt'), longSandboxInput);
  let round = 0;
  let initialMessages;
  let removedReasoning = false;
  let compactedRead = false;
  let removedWriteExchange = false;
  const originalMessages = new Map();
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      assert.ok(Buffer.byteLength(body) <= Math.floor(DEFAULT_LIMITS.maxInputBytesPerCall * 0.85));
      round++;
      initialMessages ??= messages.slice(0, 2);
      assert.deepEqual(messages.slice(0, 2), initialMessages);
      const toolIds = messages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []);
      assert.deepEqual(messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id), toolIds);
      for (const message of messages.slice(2).slice(-6)) {
        const id = message.tool_call_id ?? message.tool_calls[0].id;
        const key = `${message.role}:${id}`;
        if (!originalMessages.has(key)) originalMessages.set(key, message);
        assert.deepEqual(message, originalMessages.get(key));
        if (message.role === 'assistant') {
          assert.equal(message.reasoning_content, sandboxReasoning(Number(id.split('-')[1])));
        } else {
          assert.equal(JSON.parse(message.content).compacted, undefined);
        }
      }
      const early = messages.slice(2, -6);
      removedReasoning ||= early.some((m) => m.role === 'assistant' && !('reasoning_content' in m));
      compactedRead ||= early.some((m) => m.role === 'tool' && JSON.parse(m.content).compacted);
      removedWriteExchange ||= round > 4 && !toolIds.includes('call-1-0');
      if (round <= 2) return sandboxToolReply(round,
        ['write_file', { path: 'out.py', content: `# ${round} ${'x'.repeat(110000)}\n` }]);
      if (round <= 22) return sandboxToolReply(round, ['read_file', sandboxReadArgs(round)]);
      if (round === 23) return sandboxToolReply(round, ['write_file', { path: 'out.py', content: 'value = 42\n' }]);
      return sandboxToolReply(round);
    },
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'Sandbox context compaction',
    tasks: [{ id: 'impl', role: 'code', instruction: 'Read the input and write the answer.',
      inputs: [{ from: 'workspace', path: 'large.txt' }], outputs: [{ path: 'out.py', format: 'python' }] }],
  } });
  const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(round, 24);
  assert.ok(removedReasoning);
  assert.ok(compactedRead);
  assert.ok(removedWriteExchange);
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/impl/out.py'), 'utf8'), 'value = 42\n');
});

test('legacy sandbox resume keeps partial outputs, sealed nodes and the original fingerprint', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const updated = 'def old(): return 42\n';
  const added = 'answer = 42\n';
  await fs.writeFile(path.join(ws, 'large.txt'), longSandboxInput);
  let resuming = false;
  const steps = new Map();
  const fetchImpl = async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    const id = /TASK: (t[1-4])\b/.exec(messages[1].content)[1];
    const round = (steps.get(id) || 0) + 1;
    steps.set(id, round);
    if (id !== 't1') {
      if (resuming) assert.equal(id, 't2', 'Completed nodes must be reused');
      return round < (id === 't2' ? 2 : 15)
        ? sandboxToolReply(round, ['write_file', { path: `${id}.py`, content: `value = ${round}\n` }])
        : sandboxToolReply(round);
    }
    if (!resuming) {
      if (round === 1) return sandboxToolReply(round,
        ['write_file', { path: 'src/orig.py', content: updated }],
        ['write_file', { path: 'new.py', content: added }]);
      throw new Error('Simulated connection loss after writing sandbox outputs');
    }
    if (round === 1) {
      assert.match(messages[1].content, /RESUMED SANDBOX PROGRESS:[^\n]*\nsrc\/orig\.py\nnew\.py/);
      return sandboxToolReply(round, ['read_file', { path: 'src/orig.py' }]);
    }
    const last = JSON.parse(messages.at(-1).content);
    if (round === 2) assert.equal(last.text, updated);
    else assert.ok(last.text.startsWith('测'), 'Missing declared input should be copied again');
    if (round <= 23) return sandboxToolReply(round, ['read_file', sandboxReadArgs(round - 1)]);
    return sandboxToolReply(round);
  };
  const makeService = () => createFormationService({ env: testEnv(ws), enableSandbox: true, fetchImpl });
  const svc = makeService();
  const makeTask = (id, dependsOn = []) => ({
    id, role: 'code', instruction: 'Write the requested file.', dependsOn,
    outputs: [{ path: `${id}.py`, format: 'python' }],
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'Legacy sandbox resume',
    tasks: [makeTask('t3'), makeTask('t4'), {
      id: 't1', role: 'code', instruction: 'Update the source and add a second file.', dependsOn: ['t3', 't4'],
      inputs: ['src/orig.py', 'large.txt'].map((p) => ({ from: 'workspace', path: p })),
      outputs: ['src/orig.py', 'new.py'].map((p) => ({ path: p, format: 'python' })),
    }, makeTask('t2', ['t1'])],
  } });
  const manifestFile = path.join(locked.runDir, 'manifest.json');
  const stateFile = path.join(locked.runDir, 'state.json');
  const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
  const manifest = await readJson(manifestFile);
  const oldLimits = { ...manifest.limits, maxCalls: 32,
    maxTotalInputBytes: 2 * 1024 * 1024, maxTotalReservedOutputTokens: 32 * 65536 };
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, limits: oldLimits }));
  const first = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(first.ok, false);
  assert.match(first.nodes.find((n) => n.id === 't1').error.message, /Simulated connection loss/);
  const before = await readJson(stateFile);
  assert.equal(before.budget.calls, 32);
  const sandbox = path.join(locked.runDir, 'sandbox/t1');
  assert.equal(await fs.readFile(path.join(sandbox, 'src/orig.py'), 'utf8'), updated);
  assert.equal(await fs.readFile(path.join(sandbox, 'new.py'), 'utf8'), added);
  await fs.unlink(path.join(sandbox, 'large.txt'));

  resuming = true;
  steps.delete('t1');
  const result = await makeService().executeRun({ workspaceRoot: ws, runId: locked.runId, isResume: true });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(result.resumed, true);
  assert.deepEqual(Object.fromEntries(steps), { t3: 15, t4: 15, t1: 24, t2: 2 });
  const after = await readJson(stateFile);
  assert.equal(after.fingerprint, before.fingerprint);
  assert.deepEqual(after.limits, oldLimits);
  assert.deepEqual((await readJson(manifestFile)).limits, oldLimits);
  assert.equal(after.budget.calls, 58);
  assert.equal(after.budget.outputTokensReserved, 58 * 65536);
  for (const id of ['t3', 't4']) assert.deepEqual(after.nodes[id], before.nodes[id]);
  const taskDir = path.join(locked.runDir, 'tasks/t1');
  assert.equal(await fs.readFile(path.join(taskDir, 'src/orig.py'), 'utf8'), updated);
  assert.equal(await fs.readFile(path.join(taskDir, 'new.py'), 'utf8'), added);
  const evidence = await readJson(path.join(taskDir, '.sandbox_evidence.json'));
  assert.deepEqual(evidence.diffSummary.map((diff) => diff.change), ['modified', 'added']);
  assert.ok(evidence.calls.reduce((bytes, call) => bytes + call.inputBytes, 0) > oldLimits.maxTotalInputBytes);
});

function makeMockFetch(filesPayload) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model, auth: init.headers.Authorization });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(filesPayload) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
    };
  };
  return { fetchImpl, calls };
}

test('full 4-stage pipeline: planLock -> DeepSeek run -> Codex GPT Sol review PASS -> apply -> close', async () => {
  const ws = await mkWorkspace();
  try {
    const { fetchImpl, calls: parateraCalls } = makeMockFetch({
      summary: '已生成 normalize 函数',
      files: [{ path: 'norm.py', content: 'def normalize(s):\n    return " ".join(s.split()).lower()\n' }],
    });

    const codexCalls = [];
    const codexImpl = async (opts) => {
      codexCalls.push(opts);
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: '实现符合口径与规格，无阻断问题。',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['impl/norm.py 包含 def normalize 且与 spec.md 一致'],
        }),
      };
    };

    const svc = createFormationService({
      env: testEnv(ws, { PARATERA_API_KEY: 'test-paratera-key' }),
      fetchImpl,
      codexImpl,
    });

    // Stage 1: Opus plan lock
    const locked = await svc.planLock({
      workspaceRoot: ws,
      userGoal: '实现字符串空白归一化并保留 2 位小数口径',
      plan: SAMPLE_PLAN,
      allowedReportOutputs: ['reports/final.md'],
      allowedApplyTargets: ['src/orig.py'],
      specPath: '_work/spec.md',
    });
    assert.equal(locked.stage, 'PLANNED');
    assert.equal(locked.tasks[0].route.provider, 'paratera');
    assert.equal(locked.tasks[0].route.model, 'DeepSeek-V4.1-Flash-1017');

    // Apply BEFORE review must fail hard
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          mappings: [{ taskId: 'impl', outputPath: 'norm.py', targetPath: 'src/orig.py' }],
          dryRun: false,
        }),
      (e) => e.code === 'EGATELOCKED'
    );

    // Stage 2: DeepSeek run via Paratera
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    assert.equal(ran.stage, 'EXECUTED');
    assert.equal(parateraCalls.length, 1);
    assert.equal(parateraCalls[0].model, 'DeepSeek-V4.1-Flash-1017');
    assert.match(parateraCalls[0].url, /llmapi\.paratera\.com\/v1\/chat\/completions/);

    // Original source file untouched
    assert.equal(await fs.readFile(path.join(ws, 'src', 'orig.py'), 'utf8'), 'def old(): return 0\n');

    // Stage 3: Official Codex CLI GPT Sol read-only review
    const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId, focus: '检查边界情况' });
    assert.equal(rev.ok, true);
    assert.equal(rev.stage, 'REVIEW_PASSED');
    assert.equal(rev.verdict, 'PASS');
    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].model, 'gpt-6.2-sol');
    assert.match(codexCalls[0].prompt, /USER_GOAL/);
    assert.match(await fs.readFile(path.join(codexCalls[0].cwd, 'USER_GOAL.md'), 'utf8'), /实现字符串空白归一化/);
    assert.equal(await fs.readFile(path.join(codexCalls[0].cwd, 'FOCUS.md'), 'utf8'), '检查边界情况');
    const report = { TargetFile: 'reports/final.md' };
    assert.equal((await runGuard(ws, 'gemini-4-neon', 'write_to_file', report)).decision, 'allow');
    assert.equal((await runGuard(ws, 'auto', 'write_to_file', report)).decision, 'deny');
    assert.equal((await runGuard(ws, 'gemini-4-neon', 'write_to_file', { TargetFile: 'src/orig.py' })).decision, 'deny');
    const artifact = path.join(locked.runDir, 'tasks/impl/norm.py');
    const bytes = await fs.readFile(artifact);
    await fs.appendFile(artifact, '\n# tampered\n');
    assert.equal((await runGuard(ws, 'gemini-4-neon', 'write_to_file', report)).decision, 'deny');
    await fs.writeFile(artifact, bytes);

    // Stage 4: Apply to non-whitelisted target must fail hard
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          mappings: [{ taskId: 'impl', outputPath: 'norm.py', targetPath: 'src/evil.py' }],
          dryRun: false,
        }),
      (e) => e.code === 'EPERMISSION'
    );

    // Stage 4: Apply dryRun + actual apply to whitelisted target creates backup
    const dry = await svc.applyOutputs({
      workspaceRoot: ws,
      runId: locked.runId,
      mappings: [{ taskId: 'impl', outputPath: 'norm.py', targetPath: 'src/orig.py' }],
      dryRun: true,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(await fs.readFile(path.join(ws, 'src', 'orig.py'), 'utf8'), 'def old(): return 0\n');

    const applied = await svc.applyOutputs({
      workspaceRoot: ws,
      runId: locked.runId,
      mappings: [{ taskId: 'impl', outputPath: 'norm.py', targetPath: 'src/orig.py' }],
      dryRun: false,
    });
    assert.equal(applied.ok, true);
    assert.match(await fs.readFile(path.join(ws, 'src', 'orig.py'), 'utf8'), /def normalize/);
    const bk = await fs.readFile(path.join(applied.backupDir, 'src', 'orig.py'), 'utf8');
    assert.equal(bk, 'def old(): return 0\n');

    // Close run releases active_run.json
    const closed = await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(closed.stage, 'CLOSED');
    const st = await svc.getStatus({ workspaceRoot: ws });
    assert.equal(st.active, false);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('hard permission checks: reject plan overrides, BLOCK review keeps gate locked, detect artifact tampering', async () => {
  const ws = await mkWorkspace();
  try {
    const { fetchImpl } = makeMockFetch({
      summary: 'done',
      files: [{ path: 'norm.py', content: 'def normalize(s): return s\n' }],
    });
    const codexBlock = async () => ({
      text: JSON.stringify({
        verdict: 'BLOCK',
        summary: '未处理多空白折叠。',
        blocking_issues: [
          { location: 'impl/norm.py:1', issue: '未折叠空白', impact: '结果错误', fix: '使用 split 和 join' },
        ],
        non_blocking: [],
        evidence: ['impl/norm.py 直接返回 s'],
      }),
    });

    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl,
      codexImpl: codexBlock,
    });

    // Reject provider/model injection in plan
    await assert.rejects(
      () =>
        svc.planLock({
          workspaceRoot: ws,
          plan: {
            ...SAMPLE_PLAN,
            tasks: [{ ...SAMPLE_PLAN.tasks[0], model: 'claude-opus-5-5' }],
          },
        }),
      (e) => e.code === 'EINVALIDPLAN'
    );

    // Reject path escape in allowedReportOutputs
    await assert.rejects(
      () =>
        svc.planLock({
          workspaceRoot: ws,
          plan: SAMPLE_PLAN,
          allowedReportOutputs: ['../outside.md'],
        }),
      (e) => e.code === 'EINVALIDPATH'
    );

    // Reject .formation target in allowedReportOutputs
    await assert.rejects(
      () =>
        svc.planLock({
          workspaceRoot: ws,
          plan: SAMPLE_PLAN,
          allowedReportOutputs: ['.formation/review_gate.json'],
        }),
      (e) => e.code === 'EINVALIDPATH'
    );

    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: SAMPLE_PLAN,
      allowedApplyTargets: ['src/orig.py'],
    });

    // Second active run rejected while first is still open
    await assert.rejects(() => svc.planLock({ workspaceRoot: ws, plan: SAMPLE_PLAN }), (e) => e.code === 'EACTIVERUN');

    await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });

    // BLOCK verdict keeps gate closed
    const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev.ok, false);
    assert.equal(rev.stage, 'REVIEW_BLOCKED');
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          mappings: [{ taskId: 'impl', outputPath: 'norm.py', targetPath: 'src/orig.py' }],
        }),
      (e) => e.code === 'EGATELOCKED'
    );

    // Tampering with DS artifact on disk is caught before review
    await fs.writeFile(path.join(locked.runDir, 'tasks', 'impl', 'norm.py'), 'tampered!\n', 'utf8');
    await assert.rejects(() => svc.reviewRun({ workspaceRoot: ws, runId: locked.runId }), (e) => e.code === 'ETAMPER');
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('MCP stdio JSON-RPC handshake and tools/list over real child process', async () => {
  const ws = await mkWorkspace();
  const serverPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'server.mjs');
  try {
    const child = spawn(process.execPath, [serverPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PLUGIN_DATA: path.join(ws, '_plugin_data') },
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const waitCount = async (n) => {
      const deadline = Date.now() + 5000;
      while (responses.length < n && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(responses.length >= n, true, `expected ${n} MCP responses, got ${responses.length}`);
    };

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }) + '\n');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'formation_status', arguments: { workspaceRoot: ws } },
      }) + '\n'
    );

    await waitCount(4);
    child.kill();

    assert.equal(responses[0].result.serverInfo.name, 'gemini-workflow-formation');
    assert.ok(responses[0].result.capabilities.resources);
    const toolNames = responses[1].result.tools.map((t) => t.name);
    assert.deepEqual(
      toolNames,
      [
        'formation_plan_lock',
        'formation_run',
        'formation_resume',
        'formation_review',
        'formation_apply',
        'formation_status',
        'formation_cancel',
        'formation_close',
        'formation_settings',
        'formation_dashboard_get',
        'formation_dashboard_artifact',
        'formation_dashboard_pick_dir',
        'formation_dashboard_draft_plan',
        'formation_settings_get',
        'formation_settings_save',
        'formation_settings_test',
        'formation_settings_models',
      ]
    );
    const resources = responses[2].result.resources;
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, 'ui://gemini-workflow/settings.html');
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');
    const statusPayload = JSON.parse(responses[3].result.content[0].text);
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.active, false);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('resolveParateraApiKey falls back to local credentials yaml refs block', async () => {
  const dir = await makeTemp('agw-cred-');
  try {
    const yamlPath = path.join(dir, '.credentials.yaml');
    await fs.writeFile(
      yamlPath,
      'version: 1\nrefs:\n  PARATERA_API_KEY: "mock-paratera-secret"\nrecords:\n  other: x\n',
      'utf8'
    );
    const key = await resolveParateraApiKey({
      PLUGIN_DATA: path.join(dir, 'empty-data'),
      PARATERA_CREDENTIALS_FILE: yamlPath,
    });
    assert.equal(key, 'mock-paratera-secret');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('custom channels and per-role models persist masked and drive Stage 2 + API Stage 3 review', async () => {
  const ws = await makeTemp('agw-custom-ws-');
  const pluginData = await makeTemp('agw-custom-data-');
  const seenRequests = [];

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seenRequests.push({ url, auth: init.headers.Authorization, model: body.model });
    const isReview = body.messages[0].content.includes('独立复核');
    const content = isReview
      ? JSON.stringify({
          verdict: 'PASS',
          summary: 'API review passed.',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['checked custom model output'],
        })
      : JSON.stringify({
          files: [{ path: 'out.json', content: '{"ok":true}' }],
          summary: 'generated via custom channel',
        });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };

  const svc = createFormationService({
    env: { PLUGIN_DATA: pluginData },
    fetchImpl: mockFetch,
  });

  try {
    const saved = await svc.saveUserSettings({
      channels: {
        paratera: {
          type: 'openai-compatible',
          label: 'Paratera',
          baseUrl: 'https://llmapi.paratera.com/v1',
          apiKey: 'sk-paratera-secret-1234',
        },
        custom: {
          type: 'openai-compatible',
          label: 'Custom API',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-custom-secret-9876',
        },
        'openai-codex-cli': {
          type: 'openai-codex-cli',
          label: 'Codex CLI',
          codexPath: '',
          reasoningEffort: 'low',
        },
      },
      roles: {
        code: { channel: 'custom', model: 'deepseek-reasoner' },
        write: { channel: 'paratera', model: 'Kimi-K3.1-Pro' },
        research: { channel: 'paratera', model: 'Kimi-K3.1-Pro' },
        figure: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' },
        review: { channel: 'custom', model: 'gpt-5-mini' },
      },
    });

    assert.equal(saved.ok, true);
    assert.equal(saved.channels.custom.hasApiKey, true);
    assert.equal(saved.channels.custom.apiKeyPreview, 'sk-c••••9876');
    assert.equal('apiKey' in saved.channels.custom, false);

    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'custom-route-test',
        tasks: [
          {
            id: 't1',
            role: 'code',
            instruction: 'produce out.json',
            outputs: [{ path: 'out.json', format: 'json', mustContain: ['ok'] }],
          },
        ],
      },
    });
    assert.equal(locked.tasks[0].route.provider, 'custom');
    assert.equal(locked.tasks[0].route.model, 'deepseek-reasoner');

    const runRes = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(runRes.ok, true);
    assert.equal(seenRequests[0].url, 'https://api.example.com/v1/chat/completions');
    assert.equal(seenRequests[0].auth, 'Bearer sk-custom-secret-9876');
    assert.equal(seenRequests[0].model, 'deepseek-reasoner');

    const revRes = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.stage, 'REVIEW_PASSED');
    assert.equal(revRes.reviewer, 'custom/gpt-5-mini');
    assert.equal(seenRequests[1].model, 'gpt-5-mini');
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
    await fs.rm(pluginData, { recursive: true, force: true });
  }
});

test('DEFAULT_LIMITS output budget covers maxCalls without deadlock and API review flags truncation', async () => {
  assert.equal(DEFAULT_LIMITS.maxCalls, 1000);
  assert.equal(DEFAULT_LIMITS.maxTotalInputBytes, 256 * 1024 * 1024);
  assert.equal(DEFAULT_LIMITS.maxOutputTokensPerCall, 65536);
  assert.equal(DEFAULT_LIMITS.maxTotalReservedOutputTokens, 1000 * 65536);

  const ws = await mkWorkspace();
  try {
    const bigContent = 'A'.repeat(65000);
    const { fetchImpl } = makeMockFetch({
      summary: 'big artifact',
      files: [
        { path: 'a.txt', content: bigContent },
        { path: 'b.txt', content: bigContent },
        { path: 'c.txt', content: 'C'.repeat(5000) },
      ],
    });
    let codexCalled = 0;
    const codexImpl = async () => {
      codexCalled += 1;
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'should not be called when packet exceeds MAX_REVIEW_BYTES',
          blocking_issues: [],
          non_blocking: [],
          evidence: [],
        }),
      };
    };

    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl,
      codexImpl,
    });
    await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'review-truncation-test',
        tasks: [
          {
            id: 'impl',
            role: 'write',
            instruction: 'generate two large files',
            outputs: [
              { path: 'a.txt', format: 'text' },
              { path: 'b.txt', format: 'text' },
            ],
          },
          {
            id: 'impl2',
            role: 'write',
            instruction: 'generate extra files',
            outputs: [
              { path: 'c.txt', format: 'text' },
              { path: 'd.txt', format: 'text' },
            ],
          },
          {
            id: 'impl3',
            role: 'write',
            instruction: 'generate overflow file',
            outputs: [{ path: 'e.txt', format: 'text' }],
          },
        ],
      },
    });
    // Use per-task mock fetch
    const perTaskSvc = createFormationService({
      env: testEnv(ws),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.match(body.messages[1].content, /TASK:/, 'oversized API review must fast-fail before the model call');
        const isTask2 = body.messages[1].content.includes('TASK: impl2');
        const isTask3 = body.messages[1].content.includes('TASK: impl3');
        const payload = isTask3
          ? { summary: 'e', files: [{ path: 'e.txt', content: 'E'.repeat(15000) }] }
          : isTask2
          ? { summary: 'cd', files: [{ path: 'c.txt', content: bigContent }, { path: 'd.txt', content: bigContent }] }
          : { summary: 'ab', files: [{ path: 'a.txt', content: bigContent }, { path: 'b.txt', content: bigContent }] };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }),
        };
      },
      codexImpl,
    });
    const ran = await perTaskSvc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    const rev = await perTaskSvc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev.verdict, 'BLOCK');
    assert.ok(Array.isArray(rev.truncated) && rev.truncated.length > 0);
    assert.equal(codexCalled, 0, 'oversized review packet must fast-fail with zero model tokens');
    assert.ok(fetchImpl);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('loose JSON extraction avoids wasted repair and review injects LOCAL_PRECHECK + AbortSignal', async () => {
  const ws = await mkWorkspace();
  try {
    let callCount = 0;
    const fetchImpl = async () => {
      callCount += 1;
      const wrapped =
        '好的，以下是生成结果：\n' +
        JSON.stringify({
          summary: 'ok',
          files: [{ path: 'draft.md', content: '结果——尚待验证，如下图所示。\n' }],
        }) +
        '\n请查收。';
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: wrapped } }] }),
      };
    };

    let seenSignal = null;
    let seenPrompt = '';
    let seenPrecheck = '';
    const codexImpl = async (opts) => {
      seenSignal = opts.signal;
      seenPrompt = opts.prompt;
      seenPrecheck = await fs.readFile(path.join(opts.cwd, 'PRECHECK.md'), 'utf8');
      return {
        text: JSON.stringify({
          verdict: 'BLOCK',
          summary: '命中预检硬红线',
          blocking_issues: [{ location: 'w1/draft.md:1', issue: '破折号与防御词', impact: '违规', fix: '删除' }],
          non_blocking: [],
          evidence: ['LOCAL_PRECHECK'],
        }),
      };
    };

    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl,
      codexImpl,
    });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'loose-json-and-precheck',
        tasks: [
          {
            id: 'w1',
            role: 'research',
            instruction: '写一段测试文字',
            outputs: [{ path: 'draft.md', format: 'text' }],
          },
        ],
      },
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    assert.equal(callCount, 1);

    const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev.verdict, 'BLOCK');
    assert.ok(seenSignal instanceof AbortSignal);
    assert.match(seenPrompt, /LOCAL_PRECHECK/);
    assert.match(seenPrecheck, /破折号/);
    assert.match(seenPrecheck, /防御性表达/);
    assert.match(seenPrecheck, /无编号引用/);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('handoff fixes: previewToWork before review, targeted BLOCK repair reuses completed nodes, status reports role', async () => {
  const ws = await mkWorkspace();
  try {
    const calledTasks = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      const userPrompt = body.messages[1].content;
      const m = userPrompt.match(/^TASK:\s*(\S+)/m);
      const taskId = m ? m[1] : 'unknown';
      calledTasks.push({ taskId, hasFeedback: userPrompt.includes('REVIEW_REPAIR_FEEDBACK') });
      const payload =
        taskId === 't1'
          ? { summary: 'ok t1', files: [{ path: 'fig.json', content: '{"name":"arch","rows":[]}' }] }
          : {
              summary: 'ok t2',
              files: [
                {
                  path: 'calc.py',
                  content: userPrompt.includes('REVIEW_REPAIR_FEEDBACK')
                    ? 'def calc(x): return max(0, x)\n'
                    : 'def calc(x): return x\n',
                },
              ],
            };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
      };
    };

    let reviewRound = 0;
    const codexImpl = async () => {
      reviewRound += 1;
      return reviewRound === 1
        ? {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 't2 缺少负数边界处理',
              blocking_issues: [{ location: 't2/calc.py:1', issue: '未钳位负数', impact: '越界', fix: '使用 max(0, x)' }],
              non_blocking: [],
              evidence: ['t2/calc.py 直接返回 x'],
            }),
          }
        : {
            text: JSON.stringify({
              verdict: 'PASS',
              summary: '修复后全部通过',
              blocking_issues: [],
              non_blocking: [],
              evidence: ['t2/calc.py 已使用 max(0, x)'],
            }),
          };
    };

    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl,
      codexImpl,
    });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'handoff-e2e',
        tasks: [
          { id: 't1', role: 'write', instruction: '生成图配置', outputs: [{ path: 'fig.json', format: 'json' }] },
          { id: 't2', role: 'code', instruction: '生成 calc.py', outputs: [{ path: 'calc.py', format: 'python' }] },
        ],
      },
      allowedApplyTargets: ['src/orig.py'],
    });

    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    assert.equal(calledTasks.length, 2);

    // formation_status reports actual task roles
    const st = await svc.getStatus({ workspaceRoot: ws, runId: locked.runId });
    const roleMap = Object.fromEntries(st.nodes.map((n) => [n.id, n.role]));
    assert.deepEqual(roleMap, { t1: 'write', t2: 'code' });

    // previewToWork works in EXECUTED stage (before review) and stays confined to _work/preview/<runId>/
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          previewToWork: true,
          dryRun: false,
          mappings: [{ taskId: 't1', outputPath: 'fig.json', targetPath: 'src/orig.py' }],
        }),
      (e) => e.code === 'EPERMISSION'
    );
    const preview = await svc.applyOutputs({
      workspaceRoot: ws,
      runId: locked.runId,
      previewToWork: true,
      dryRun: false,
      mappings: [{ taskId: 't1', outputPath: 'fig.json' }],
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.applied[0].to, `_work/preview/${locked.runId}/t1/fig.json`);

    // Stage 3 review BLOCKs t2
    const rev1 = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev1.verdict, 'BLOCK');

    // Targeted repair re-runs ONLY t2 (t1 reused with zero re-billing)
    const repaired = await svc.executeRun({
      workspaceRoot: ws,
      runId: locked.runId,
      isResume: true,
      repairTasks: [{ id: 't2', feedback: '负数输入需要钳位为 0' }],
    });
    assert.equal(repaired.ok, true);
    assert.equal(calledTasks.length, 3);
    assert.equal(calledTasks[2].taskId, 't2');
    assert.equal(calledTasks[2].hasFeedback, true);

    // Second review PASSes
    const rev2 = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev2.verdict, 'PASS');
    assert.equal(rev2.stage, 'REVIEW_PASSED');

    // Dashboard view & read-only artifact preview
    const dash = await svc.getDashboardView({ workspaceRoot: ws });
    assert.equal(dash.ok, true);
    assert.equal(dash.run.runId, locked.runId);
    assert.equal(dash.run.stage, 'REVIEW_PASSED');
    assert.equal(dash.run.nodes.length, 2);
    assert.equal(dash.run.review.verdict, 'PASS');

    const art = await svc.readDashboardArtifact({
      workspaceRoot: ws,
      runId: locked.runId,
      taskId: 't2',
      outputPath: 'calc.py',
    });
    assert.equal(art.ok, true);
    assert.match(art.content, /max\(0, x\)/);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('draftPlanFromGoal produces a validated DAG plan directly from natural-language goal', async () => {
  const ws = await mkWorkspace();
  try {
    const mockCodex = async () => ({
      text: JSON.stringify({
        plan: {
          version: 1,
          name: 'demo-draft',
          tasks: [
            {
              id: 'step-a',
              role: 'code',
              instruction: '实现核心函数',
              inputs: [{ from: 'workspace', path: '_work/spec.md' }],
              outputs: [{ path: 'demo.py', format: 'python', mustContain: ['def '] }],
            },
          ],
        },
        allowedReportOutputs: ['reports/out.md'],
        allowedApplyTargets: ['src/orig.py'],
      }),
    });
    const svc = createFormationService({ env: testEnv(ws), codexImpl: mockCodex });
    const drafted = await svc.draftPlanFromGoal({
      workspaceRoot: ws,
      goal: '根据口径实现核心函数并准备报告',
      desiredOutputs: 'src/orig.py, reports/out.md',
    });
    assert.equal(drafted.ok, true);
    assert.equal(drafted.plan.tasks.length, 1);
    assert.deepEqual(drafted.allowedReportOutputs, ['reports/out.md']);
    assert.deepEqual(drafted.allowedApplyTargets, ['src/orig.py']);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('large-context & upstream limit hardening: ETRUNCATED skips wasted repair, ECONTEXT_LENGTH, Retry-After, UTF-8 review cap, stale lock recovery', async () => {
  const ws = await mkWorkspace();
  try {
    // 1) finish_reason=length must fail fast with ETRUNCATED without wasting a repair call
    let truncCalls = 0;
    const truncFetch = async () => {
      truncCalls += 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: '{"summary":"partial","files":[{"path":"a.py","content":"x' }, finish_reason: 'length' }],
          }),
      };
    };
    const svc1 = createFormationService({ env: testEnv(ws), fetchImpl: truncFetch });
    const lock1 = await svc1.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'truncation-fast-fail',
        tasks: [{ id: 't1', role: 'code', instruction: 'gen', outputs: [{ path: 'a.py', format: 'python' }] }],
      },
    });
    const res1 = await svc1.executeRun({ workspaceRoot: ws, runId: lock1.runId });
    assert.equal(res1.ok, false);
    assert.equal(truncCalls, 1, 'truncated output must NOT burn a second repair call');
    assert.equal(res1.nodes[0].error.code, 'ETRUNCATED');
    await svc1.closeRun({ workspaceRoot: ws, runId: lock1.runId });

    // 2) HTTP 400 context_length_exceeded maps to ECONTEXT_LENGTH
    const ctxFetch = async () => ({
      ok: false,
      status: 400,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: 'This model maximum context length is 65536 tokens.' } }),
    });
    const svc2 = createFormationService({ env: testEnv(ws), fetchImpl: ctxFetch });
    const lock2 = await svc2.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'context-len-err',
        tasks: [{ id: 't1', role: 'code', instruction: 'gen', outputs: [{ path: 'a.py', format: 'python' }] }],
      },
    });
    const res2 = await svc2.executeRun({ workspaceRoot: ws, runId: lock2.runId });
    assert.equal(res2.ok, false);
    assert.equal(res2.nodes[0].error.code, 'ECONTEXT_LENGTH');
    await svc2.closeRun({ workspaceRoot: ws, runId: lock2.runId });

    // 3) 429 Retry-After recovers + large Chinese artifact keeps LOCAL_PRECHECK intact and UTF-8 bytes bounded + stale lock auto-recovers
    let rateCalls = 0;
    const bigChinese = '测试正文——尚待验证。\n' + '中文段落内容'.repeat(4000); // ~72 KB UTF-8 (> 64 KB MAX_REVIEW_BYTES, < 65536? wait: 4000*6*3=72000 > 65536, so split across 2 files)
    const halfChinese = '测试正文——尚待验证。\n' + '中文段落内容'.repeat(2500); // ~45 KB UTF-8 each, 2 files = 90 KB > 64 KB
    const okFetch = async () => {
      rateCalls += 1;
      if (rateCalls === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '0.5' }),
          text: async () => 'rate limited',
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: 'two large Chinese drafts',
                    files: [
                      { path: 'c1.md', content: halfChinese },
                      { path: 'c2.md', content: halfChinese },
                    ],
                  }),
                },
              },
            ],
          }),
      };
    };
    let capturedReviewPrompt = '';
    const mockCodex = async (opts) => {
      capturedReviewPrompt = opts.prompt;
      return {
        text: JSON.stringify({
          verdict: 'BLOCK',
          summary: '命中预检且存在截断',
          blocking_issues: [{ location: 'w1/c1.md:1', issue: '破折号', impact: '违规', fix: '删除' }],
          non_blocking: [],
          evidence: ['LOCAL_PRECHECK'],
        }),
      };
    };
    const svc3 = createFormationService({ env: testEnv(ws), fetchImpl: okFetch, codexImpl: mockCodex });
    const lock3 = await svc3.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'utf8-review-and-stale-lock',
        tasks: [
          {
            id: 'w1',
            role: 'research',
            instruction: '写两份中文长稿',
            outputs: [
              { path: 'c1.md', format: 'text' },
              { path: 'c2.md', format: 'text' },
            ],
          },
        ],
      },
    });
    // Plant a stale lock with a dead PID to verify auto-recovery
    await fs.writeFile(path.join(lock3.runDir, 'lock'), JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }), 'utf8');

    const res3 = await svc3.executeRun({ workspaceRoot: ws, runId: lock3.runId });
    assert.equal(res3.ok, true);
    assert.equal(rateCalls, 2, 'should retry once after 429 and succeed');

    const rev3 = await svc3.reviewRun({ workspaceRoot: ws, runId: lock3.runId });
    assert.equal(rev3.verdict, 'BLOCK');
    assert.match(capturedReviewPrompt, /LOCAL_PRECHECK/, 'LOCAL_PRECHECK must stay at top and never be truncated away');
    assert.ok(
      Buffer.byteLength(capturedReviewPrompt, 'utf8') <= 140000,
      `UTF-8 review prompt should stay tightly bounded, got ${Buffer.byteLength(capturedReviewPrompt, 'utf8')} bytes`
    );
    await svc3.closeRun({ workspaceRoot: ws, runId: lock3.runId });

    // Unused variable guard
    assert.ok(bigChinese.length > 0);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('gpt-6.2-sol audit fixes: apply source binding, truncated PASS override, API image rejection, baseUrl key clearing, permanent quota fast-fail', async () => {
  const ws = await mkWorkspace();
  try {
    // 1) Oversized API review fast-fails BLOCK with zero model calls + apply source binding & duplicate target check
    const bigText = 'X'.repeat(65000);
    let optimisticCalls = 0;
    const optimisticCodex = async () => {
      optimisticCalls += 1;
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'looks fine',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['checked'],
        }),
      };
    };
    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.match(body.messages[1].content, /TASK:/, 'oversized API review must fast-fail before the model call');
        const isT2 = body.messages[1].content.includes('TASK: t2');
        const isT3 = body.messages[1].content.includes('TASK: t3');
        const payload = isT3
          ? { summary: 'f5', files: [{ path: 'f5.txt', content: 'Y'.repeat(15000) }] }
          : isT2
          ? { summary: 'f34', files: [{ path: 'f3.txt', content: bigText }, { path: 'f4.txt', content: bigText }] }
          : { summary: 'f12', files: [{ path: 'f1.txt', content: bigText }, { path: 'f2.txt', content: bigText }] };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }),
        };
      },
      codexImpl: optimisticCodex,
    });
    await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'audit-regression',
        tasks: [
          {
            id: 't1',
            role: 'code',
            instruction: 'gen',
            outputs: [
              { path: 'f1.txt', format: 'text' },
              { path: 'f2.txt', format: 'text' },
            ],
          },
          {
            id: 't2',
            role: 'code',
            instruction: 'gen2',
            outputs: [
              { path: 'f3.txt', format: 'text' },
              { path: 'f4.txt', format: 'text' },
            ],
          },
          {
            id: 't3',
            role: 'code',
            instruction: 'gen3',
            outputs: [{ path: 'f5.txt', format: 'text' }],
          },
        ],
      },
      allowedApplyTargets: ['src/orig.py'],
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);

    // apply previewToWork must reject unregistered files like raw-1.txt, invalid taskId, or duplicate targetPath
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          previewToWork: true,
          dryRun: false,
          mappings: [{ taskId: 't1', outputPath: 'raw-1.txt' }],
        }),
      (e) => e.code === 'EPERMISSION'
    );
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          previewToWork: true,
          dryRun: false,
          mappings: [{ taskId: '../evil', outputPath: 'f1.txt' }],
        }),
      (e) => e.code === 'EINVALIDARGS'
    );
    await assert.rejects(
      () =>
        svc.applyOutputs({
          workspaceRoot: ws,
          runId: locked.runId,
          previewToWork: true,
          dryRun: false,
          mappings: [
            { taskId: 't1', outputPath: 'f1.txt', targetPath: `_work/preview/${locked.runId}/same.txt` },
            { taskId: 't1', outputPath: 'f2.txt', targetPath: `_work/preview/${locked.runId}/same.txt` },
          ],
        }),
      (e) => e.code === 'EINVALIDARGS'
    );
    // dryRun: null must stay safe dryRun=true
    const nullDry = await svc.applyOutputs({
      workspaceRoot: ws,
      runId: locked.runId,
      previewToWork: true,
      dryRun: null,
      mappings: [{ taskId: 't1', outputPath: 'f1.txt' }],
    });
    assert.equal(nullDry.dryRun, true);

    const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev.ok, false);
    assert.equal(rev.verdict, 'BLOCK');
    assert.equal(rev.stage, 'REVIEW_BLOCKED');
    assert.equal(optimisticCalls, 0, 'oversized review packet must not call reviewer model');
    assert.match(rev.blocking_issues[0].issue, /截断/);
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });

    // 2) Changing baseUrl clears old saved API key; reset clears saved Paratera key
    const pluginData = path.join(ws, '_plugin_data_cfg');
    const svcCfg = createFormationService({ env: { PLUGIN_DATA: pluginData } });
    await svcCfg.saveUserSettings({
      channels: {
        paratera: { type: 'openai-compatible', label: 'P', baseUrl: 'https://llmapi.paratera.com/v1', apiKey: 'sk-old-secret-1234' },
        'openai-codex-cli': { type: 'openai-codex-cli', label: 'Codex', codexPath: '', reasoningEffort: 'medium' },
      },
      roles: {
        code: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        write: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        research: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        figure: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' },
        review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
      },
    });
    const moved = await svcCfg.saveUserSettings({
      channels: {
        paratera: { type: 'openai-compatible', label: 'P', baseUrl: 'https://other.example.com/v1' },
        'openai-codex-cli': { type: 'openai-codex-cli', label: 'Codex', codexPath: '', reasoningEffort: 'medium' },
      },
    });
    assert.equal(moved.channels.paratera.hasApiKey, false, 'changing baseUrl must not retain old API key');

    // 3) OpenAI-compatible API review rejects images instead of silently ignoring them
    await fs.writeFile(path.join(ws, '_work', 'fig.png'), Buffer.from([137, 80, 78, 71]));
    const { fetchImpl: okApi } = makeMockFetch({
      summary: 'ok',
      files: [{ path: 'norm.py', content: 'def normalize(s): return s\n' }],
    });
    const svcImg = createFormationService({
      env: { PLUGIN_DATA: pluginData, PARATERA_API_KEY: 'test-k' },
      fetchImpl: okApi,
    });
    await svcImg.saveUserSettings({
      channels: {
        paratera: { type: 'openai-compatible', label: 'P', baseUrl: 'https://llmapi.paratera.com/v1', apiKey: 'sk-img-test-1234' },
        'openai-codex-cli': { type: 'openai-codex-cli', label: 'Codex', codexPath: '', reasoningEffort: 'medium' },
      },
      roles: {
        code: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        write: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        research: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
        figure: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' },
        review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
      },
    });
    const lockImg = await svcImg.planLock({ workspaceRoot: ws, plan: SAMPLE_PLAN });
    await svcImg.executeRun({ workspaceRoot: ws, runId: lockImg.runId });
    await assert.rejects(
      () => svcImg.reviewRun({ workspaceRoot: ws, runId: lockImg.runId, images: ['_work/fig.png'] }),
      (e) => e.code === 'EUNSUPPORTED'
    );
    await svcImg.closeRun({ workspaceRoot: ws, runId: lockImg.runId });

    // 4) Permanent quota 429 (insufficient_quota) fails fast without wasted retries
    let quotaCalls = 0;
    const quotaFetch = async () => {
      quotaCalls += 1;
      return {
        ok: false,
        status: 429,
        headers: new Headers(),
        text: async () => JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }),
      };
    };
    const svcQuota = createFormationService({ env: testEnv(ws), fetchImpl: quotaFetch });
    const lockQuota = await svcQuota.planLock({ workspaceRoot: ws, plan: SAMPLE_PLAN });
    const resQuota = await svcQuota.executeRun({ workspaceRoot: ws, runId: lockQuota.runId });
    assert.equal(resQuota.ok, false);
    assert.equal(quotaCalls, 1, 'insufficient_quota must not retry');
    assert.equal(resQuota.nodes[0].error.code, 'ERATE_LIMIT');
    await svcQuota.closeRun({ workspaceRoot: ws, runId: lockQuota.runId });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('efficiency upgrades: concurrency=4, Stage 2 Python AST syntax & write Chinese red-line prechecks auto-repair before Stage 3', async () => {
  const { DEFAULT_LIMITS } = await import('./server.mjs');
  assert.equal(DEFAULT_LIMITS.concurrency, 4);

  const ws = await mkWorkspace();
  try {
    let pyCalls = 0;
    let writeCalls = 0;
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      const userPrompt = body.messages[1].content;
      if (userPrompt.includes('TASK: py1')) {
        pyCalls += 1;
        const code = pyCalls === 1 ? 'def broken(x:\n    return x\n' : 'def fixed(x):\n    return x + 1\n';
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'py', files: [{ path: 'a.py', content: code }] }) } }],
            }),
        };
      }
      writeCalls += 1;
      const md = writeCalls === 1 ? '实验结果——尚待进一步验证，如下图所示。\n' : '实验误差为 1.2%，见图 1。\n';
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'md', files: [{ path: 'sec.md', content: md }] }) } }],
          }),
      };
    };

    const svc = createFormationService({ env: testEnv(ws), fetchImpl });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'stage2-precheck-test',
        tasks: [
          { id: 'py1', role: 'code', instruction: '写函数', outputs: [{ path: 'a.py', format: 'python' }] },
          { id: 'w1', role: 'write', instruction: '写结论', outputs: [{ path: 'sec.md', format: 'text' }] },
        ],
      },
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    assert.equal(pyCalls, 2, 'Python syntax error must trigger Stage 2 auto-repair');
    assert.equal(writeCalls, 2, 'Chinese red-line violation must trigger Stage 2 auto-repair');
    const fixedPy = await fs.readFile(path.join(locked.runDir, 'tasks', 'py1', 'a.py'), 'utf8');
    const fixedMd = await fs.readFile(path.join(locked.runDir, 'tasks', 'w1', 'sec.md'), 'utf8');
    assert.match(fixedPy, /def fixed/);
    assert.match(fixedMd, /见图 1/);
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('sandbox agent stops re-read loops with diagnostics and nudges wrap-up after passing test', async () => {
  const { runSandboxTask } = await import('./sandbox_agent.mjs');
  const ws = await mkWorkspace();
  const runDir = path.join(ws, '.formation', 'runs', 'run-sandbox-loop');
  await fs.mkdir(runDir, { recursive: true });
  const limits = {
    maxInputBytesPerCall: 393216,
    maxOutputTokensPerCall: 4096,
    maxTotalInputBytes: 16 * 1024 * 1024,
    maxCalls: 64,
    callTimeoutMs: 10000,
    maxArtifactBytes: 256 * 1024,
    maxTaskArtifactBytes: 512 * 1024,
  };
  try {
    // 1) Sliding-window re-reads of the same small file must hit idleRounds cap quickly with diagnostics
    let readRound = 0;
    await assert.rejects(
      () =>
        runSandboxTask({
          task: {
            id: 'loop-read',
            role: 'code',
            instruction: 'edit a.py',
            outputs: [{ path: 'a.py', format: 'python' }],
          },
          planName: 'loop-test',
          rootReal: ws,
          runDir,
          parts: [{ label: 'workspace:a.py', text: 'x = 1\ny = 2\nz = 3\nw = 4\n' }],
          limits,
          endpoint: {
            baseUrl: 'https://mock.local/v1',
            apiKey: 'k',
            model: 'mock',
            fetchImpl: async () => {
              readRound += 1;
              return {
                ok: true,
                status: 200,
                text: async () =>
                  JSON.stringify({
                    choices: [
                      {
                        finish_reason: 'tool_calls',
                        message: {
                          role: 'assistant',
                          content: null,
                          tool_calls: [
                            {
                              id: `c-${readRound}`,
                              type: 'function',
                              function: {
                                name: 'read_file',
                                arguments: JSON.stringify({ path: 'a.py', start_line: 1, end_line: readRound === 1 ? 4 : 3 }),
                              },
                            },
                          ],
                        },
                      },
                    ],
                  }),
              };
            },
          },
        }),
      (e) => e.code === 'EACCEPT' && /rounds=\d+\/50/.test(e.message) && /recent=\[/.test(e.message)
    );
    assert.ok(readRound <= 10, `re-read loop should stop quickly, ran ${readRound} rounds`);

    // 2) After writing output and passing a test, subsequent extra read triggers wrap-up nudge
    let step = 0;
    let sawWrapUpNudge = false;
    const res = await runSandboxTask({
      task: {
        id: 'nudge-ok',
        role: 'code',
        instruction: 'write ok.py and test it',
        outputs: [{ path: 'ok.py', format: 'python' }],
      },
      planName: 'nudge-test',
      rootReal: ws,
      runDir,
      parts: [{ label: 'workspace:ok.py', text: 'def f():\n    return 1\n' }],
      limits,
      endpoint: {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'mock',
        fetchImpl: async (_url, init) => {
          step += 1;
          const body = JSON.parse(init.body);
          if (body.messages.some((m) => m.role === 'tool' && String(m.content).includes('Stop calling tools'))) {
            sawWrapUpNudge = true;
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }],
                }),
            };
          }
          const tc =
            step === 1
              ? { name: 'write_file', arguments: JSON.stringify({ path: 'ok.py', content: 'def f():\n    return 2\n' }) }
              : step === 2
              ? { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['-c', 'import ok; assert ok.f() == 2'] }) }
              : { name: 'read_file', arguments: JSON.stringify({ path: 'ok.py', start_line: 1, end_line: 2 }) };
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [{ id: `s-${step}`, type: 'function', function: tc }],
                    },
                  },
                ],
              }),
          };
        },
      },
    });
    assert.equal(sawWrapUpNudge, true, 'expected wrap-up nudge after passing test');
    assert.equal(res.summary, 'Done.');
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('auto-route + auto-review closed loop repairs blocked node and reaches REVIEW_PASSED in one call', async () => {
  const ws = await mkWorkspace();
  try {
    let t2Calls = 0;
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      const userPrompt = body.messages[1].content;
      const m = userPrompt.match(/^TASK:\s*(\S+)/m);
      const taskId = m ? m[1] : 'unknown';
      if (taskId === 't2') t2Calls += 1;
      const payload =
        taskId === 't1'
          ? { summary: 't1 ok', files: [{ path: 'base.json', content: '{"k":1}' }] }
          : {
              summary: 't2 ok',
              files: [
                {
                  path: 'calc.py',
                  content: userPrompt.includes('REVIEW_REPAIR_FEEDBACK')
                    ? 'def calc(x): return max(0, x)\n'
                    : 'def calc(x): return x\n',
                },
              ],
            };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }),
      };
    };

    let reviewCalls = 0;
    const codexImpl = async () => {
      reviewCalls += 1;
      if (reviewCalls === 2) return reviewReply([{ location: 't2/calc.py:1', issue: 'still needs contract checks', taskIds: ['t2'] }]);
      return reviewCalls === 1
        ? {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 't2 缺少负数边界处理',
              blocking_issues: [
                {
                  location: 't2/calc.py:1',
                  issue: '未钳位负数',
                  impact: '越界',
                  fix: '使用 max(0, x)',
                  taskIds: ['t2'],
                  kind: 'logic',
                },
              ],
              non_blocking: [],
              evidence: ['checked calc.py'],
            }),
          }
        : {
            text: JSON.stringify({
              verdict: 'PASS',
              summary: '自动修复后全部通过',
              blocking_issues: [],
              non_blocking: [],
              evidence: ['calc.py fixed'],
            }),
          };
    };

    const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'auto-repair-loop',
        tasks: [
          { id: 't1', role: 'write', instruction: 'write base.json', outputs: [{ path: 'base.json', format: 'json' }] },
          { id: 't2', role: 'code', instruction: 'write calc.py', outputs: [{ path: 'calc.py', format: 'python' }] },
        ],
      },
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);

    const rev1 = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev1.verdict, 'BLOCK');

    const st = await svc.getStatus({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(st.reviewVerdict, 'BLOCK');
    assert.equal(st.blockingIssues.length, 1);

    const dash = await svc.getDashboardView({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(dash.run.maxReviewRepairs, 3);
    assert.deepEqual(dash.run.suggestedRepairs.map((r) => r.id), ['t2']);

    const looped = await svc.executeRun({
      workspaceRoot: ws,
      runId: locked.runId,
      isResume: true,
      autoRoute: true,
      autoReview: true,
      maxAutoRounds: 2,
    });
    assert.equal(looped.stage, 'REVIEW_PASSED');
    assert.equal(looped.review.verdict, 'PASS');
    assert.equal(looped.autoRepairRounds, 2);
    assert.equal((await svc.getDashboardView({ workspaceRoot: ws, runId: locked.runId })).run.reviewRepairs, 2);
    assert.equal(t2Calls, 3);
    assert.equal(reviewCalls, 3);
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

const readTestJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const reviewReply = (issues = []) => ({
  text: JSON.stringify({
    verdict: issues.length ? 'BLOCK' : 'PASS', summary: 'review result',
    blocking_issues: issues, non_blocking: [], evidence: [],
  }),
});

test('sandbox refreshes changed baselines and upstream inputs without losing unrelated edits', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = await fs.mkdtemp(path.join(ws, 'run-'));
  const sandbox = path.join(runDir, 'sandbox', 'impl');
  const files = ['orig.py', 'keep.py', 'up.py'];
  const parts = (source, upstream, readOnly) => [
    ['workspace:orig.py', source], ['workspace:keep.py', 'keep = 0\n'],
    ['workspace:read.txt', readOnly], ['workspace:up.py', upstream], ['task:parent:up.py', upstream],
  ].map(([label, text]) => ({ label, text }));
  const opts = {
    task: { id: 'impl', role: 'code', instruction: 'Edit the files', outputs: files.map((p) => ({ path: p, format: 'python' })) },
    planName: 'input provenance', rootReal: await fs.realpath(ws), runDir, limits: DEFAULT_LIMITS,
  };
  let step = 0;
  await assert.rejects(runSandboxTask({
    ...opts, parts: parts('source = 0\n', 'up = 0\n', 'old'),
    endpoint: { baseUrl: 'https://mock.example', fetchImpl: async () => {
      if (++step === 1) return sandboxToolReply(step,
        ['write_file', { path: 'keep.py', content: 'keep = 1\n' }],
        ['write_file', { path: 'up.py', content: 'up = 1\n' }]);
      throw new Error('interrupted after work was copied');
    } },
  }), /interrupted/);
  await fs.unlink(path.join(sandbox, 'read.txt'));

  step = 0;
  const result = await runSandboxTask({
    ...opts, parts: parts('source = 2\n', 'up = 2\n', 'fresh'), isResume: true, inputsChanged: true,
    endpoint: { baseUrl: 'https://mock.example', fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      if (++step === 1) {
        const copies = await Promise.all([...files, 'read.txt'].map((p) => fs.readFile(path.join(sandbox, p), 'utf8')));
        assert.deepEqual(copies, ['source = 2\n', 'keep = 1\n', 'up = 2\n', 'fresh']);
        return sandboxToolReply(step);
      }
      if (step === 2) {
        assert.match(messages.at(-1).content, /orig\.py: output was not written/);
        assert.match(messages.at(-1).content, /up\.py: output was not written/);
        return sandboxToolReply(step,
          ['write_file', { path: 'orig.py', content: 'source = 3\n' }],
          ['write_file', { path: 'up.py', content: 'up = 3\n' }]);
      }
      return sandboxToolReply(step);
    } },
  });
  assert.deepEqual(result.diffSummary.map((diff) => diff.change), ['modified', 'modified', 'modified']);
});

test('a paused repair resumes the same round, retains unchanged written outputs and keeps its ledger', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const original = await fs.readFile(path.join(ws, 'src/orig.py'), 'utf8');
  const resetBaseline = 'reset_value = 0\n';
  await fs.writeFile(path.join(ws, 'reset.py'), resetBaseline);
  let phase = 'initial';
  let calls = 0;
  let reviews = 0;
  const fetchImpl = async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    const prompt = messages[1].content;
    if (/TASK: peer\b/.test(prompt)) {
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        summary: 'peer', files: [{ path: 'peer.txt', content: 'peer content' }],
      }) } }] });
    }
    calls++;
    if (phase === 'initial' && calls === 2) return sandboxToolReply(calls);
    if (phase === 'repair') assert.match(prompt, /REVIEW REPAIR FEEDBACK:[\s\S]*adjust edge/);
    if (phase === 'resume') {
      assert.match(prompt, /RESUMED CHECKPOINT:/);
      assert.match(prompt, /REVIEW REPAIR FEEDBACK:[\s\S]*adjust edge/);
      if (calls === 54) {
        const feedback = messages.at(-1).content;
        assert.match(feedback, /reset\.py: output was not written/);
        assert.doesNotMatch(feedback, /src\/orig\.py: output was not written/);
        return sandboxToolReply(calls, ['write_file', { path: 'reset.py', content: 'reset_value = 2\n' }]);
      }
      return sandboxToolReply(calls);
    }
    return sandboxToolReply(calls,
      ['write_file', { path: 'src/orig.py', content: original }],
      ['write_file', { path: 'reset.py', content: 'reset_value = 1\n' }],
      ['write_file', { path: 'partial.py', content: 'revision = ' + calls + '\n' }]);
  };
  const makeService = () => createFormationService({
    env: testEnv(ws), enableSandbox: true, fetchImpl,
    codexImpl: async () => ++reviews === 1
      ? reviewReply([{ location: 'partial.py', issue: 'edge', fix: 'adjust edge', taskIds: ['impl', 'peer'] }])
      : reviewReply(),
  });
  const svc = makeService();
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'pause repair', tasks: [
      { ...SAMPLE_PLAN.tasks[0], inputs: ['src/orig.py', 'reset.py'].map((p) => ({ from: 'workspace', path: p })),
        outputs: ['src/orig.py', 'partial.py', 'reset.py'].map((p) => ({ path: p, format: 'python' })) },
      { id: 'peer', role: 'write', instruction: 'Write peer output', outputs: [{ path: 'peer.txt', format: 'text' }] },
    ],
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  const manifestFile = path.join(locked.runDir, 'manifest.json');
  const stateFile = path.join(locked.runDir, 'state.json');
  const checkpoint = path.join(locked.runDir, 'sandbox/impl/.sandbox_checkpoint.json');
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  phase = 'repair';
  const paused = await svc.executeRun({ ...args, isResume: true, autoReview: true, maxAutoRounds: 2 });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stage, 'PAUSED');
  assert.equal(paused.nodes.find((n) => n.id === 'impl').error.code, 'EPAUSED');
  assert.equal((await svc.getStatus(args)).stage, 'PAUSED');
  assert.equal((await readTestJson(path.join(ws, '.formation/active_run.json'))).stage, 'PAUSED');
  const before = await readTestJson(stateFile);
  const manifest = await readTestJson(manifestFile);
  assert.equal(manifest.reviewRepairs, 1);
  assert.equal(before.budget.calls, 54);
  assert.equal((await readTestJson(checkpoint)).repairId, manifest.pendingRepair.id);

  // Simulate a process exit between persisting the terminal node state and
  // publishing that state through manifest/active_run.
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, stage: 'RUNNING' }));
  const opDir = path.join(locked.runDir, '.operation');
  await fs.mkdir(opDir);
  await fs.writeFile(path.join(opDir, '99999999-12345678-1234-1234-1234-123456789abc'), '');
  const restarted = makeService();
  assert.equal((await restarted.getDashboardView(args)).run.stage, 'PAUSED');
  await fs.writeFile(path.join(locked.runDir, 'sandbox/impl/reset.py'), resetBaseline);
  phase = 'resume';
  const resumed = await restarted.executeRun({ ...args, isResume: true });
  assert.equal(resumed.stage, 'REVIEW_PASSED');
  assert.equal(resumed.autoRepairRounds, 1);
  const after = await readTestJson(stateFile);
  assert.equal(after.fingerprint, before.fingerprint);
  assert.deepEqual(after.nodes.peer, before.nodes.peer);
  assert.equal(after.budget.calls, before.budget.calls + 3);
  assert.equal(after.budget.outputTokensReserved, before.budget.outputTokensReserved + 3 * DEFAULT_LIMITS.maxOutputTokensPerCall);
  assert.ok(after.budget.inputBytes > before.budget.inputBytes);
  assert.equal(reviews, 2);
  assert.equal((await readTestJson(manifestFile)).reviewRepairs, 1);
  await assert.rejects(fs.access(checkpoint), { code: 'ENOENT' });
  await assert.rejects(fs.access(opDir), { code: 'ENOENT' });
});

async function waitForDashboard(svc, args, predicate) {
  for (let i = 0; i < 150; i++) {
    const { run } = await svc.getDashboardView(args);
    if (run && predicate(run)) return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('dashboard did not reach the expected state');
}

test('repair routing respects explicit ownership, isolates ambiguous paths and retains all issue slots', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const longPath = 'nested/' + 'x'.repeat(145) + '/result.txt';
  const outputs = new Map([
    ['a', 'one/report.txt'], ['aa', longPath], ['calc', 'calc.txt'], ['other', 'two/report.txt'],
    ...Array.from({ length: 6 }, (_, n) => ['job-' + n, 'out-' + n + '.txt']),
  ]);
  const issues = [
    { location: 'aa/' + longPath, issue: 'explicit owner only', fix: 'fix explicit', taskIds: ['calc'] },
    { location: 'tasks\\aa\\' + longPath.replaceAll('/', '\\') + ':99', issue: 'long qualified path', fix: 'fix long path' },
    { location: 'calc.txt:1', issue: 'a generic sentence about report.txt.bak', fix: 'fix exact owner' },
    { issue: 'ambiguous basename', location: 'report.txt:2', fix: 'shared check' },
    { issue: 'cross contract', taskIds: ['a', 'aa'], kind: 'contract', fix: 'align contract' },
    ...Array.from({ length: 7 }, (_, n) => ({
      issue: 'shared issue ' + n + ' ' + '说明😀'.repeat(100),
      fix: 'shared fix ' + n + ' ' + '修改😀'.repeat(100),
    })),
  ];
  let reviews = 0;
  let workerCalls = 0;
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: async (url, init) => {
      workerCalls++;
      const id = /^TASK: (\S+)/m.exec(JSON.parse(init.body).messages[1].content)[1];
      return makeMockFetch({ summary: 'done', files: [{ path: outputs.get(id), content: 'complete' }] }).fetchImpl(url, init);
    },
    codexImpl: async () => reviewReply(++reviews === 1 ? issues : [...issues].reverse()),
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'routing boundaries',
    tasks: [...outputs].map(([id, p]) => ({ id, role: 'write', instruction: 'Write the artifact', outputs: [{ path: p, format: 'text' }] })),
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  await svc.executeRun(args);
  await svc.reviewRun(args);
  const before = (await svc.getDashboardView(args)).run;
  const routed = new Map(before.suggestedRepairs.map((r) => [r.id, r.feedback]));
  assert.equal(routed.size, 10);
  assert.match(routed.get('calc'), /explicit owner only/);
  assert.match(routed.get('calc'), /fix exact owner/);
  assert.doesNotMatch(routed.get('aa'), /explicit owner only|fix exact owner/);
  assert.match(routed.get('aa'), /long qualified path[\s\S]*fix long path/);
  assert.match(routed.get('a'), /跨节点对齐: 关联 aa/);
  assert.match(routed.get('other'), /归属待核对.*ambiguous basename/);
  for (const feedback of routed.values()) {
    assert.ok(feedback.length <= 3900);
    assert.ok(feedback.isWellFormed());
    assert.match(feedback, /shared fix 6/);
  }

  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoReview: true, maxAutoRounds: 1.5 }), { code: 'EINVALIDARGS' });
  const coreLock = path.join(locked.runDir, 'lock');
  await fs.writeFile(coreLock, JSON.stringify({ pid: process.pid }));
  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoReview: true }), { code: 'ELOCKED' });
  const rolledBack = (await svc.getDashboardView(args)).run;
  assert.equal(rolledBack.reviewRepairs, 0);
  assert.equal(rolledBack.stage, 'REVIEW_BLOCKED');
  assert.equal(rolledBack.suggestedRepairs.length, 10);
  await fs.unlink(coreLock);

  const launched = await svc.executeRun({ ...args, isResume: true, autoRoute: true, autoReview: true, async: true });
  assert.equal(launched.stage, 'RUNNING');
  const finished = await waitForDashboard(svc, args, (r) => !r.isInflight);
  assert.equal(finished.stage, 'REVIEW_BLOCKED');
  assert.equal(finished.reviewRepairs, 1);
  assert.equal(workerCalls, 20);
  assert.equal(reviews, 2, 'reordered blocking issues must not trigger another round');

  const gateFile = path.join(locked.runDir, 'review_gate.json');
  const gate = await readTestJson(gateFile);
  gate.blocking_issues[0].taskIds = ['job-0'];
  await fs.writeFile(gateFile, JSON.stringify(gate));
  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoRoute: true }), { code: 'ETAMPER' });
});

test('cancelling or closing an in-flight review cannot commit a late PASS', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const fetched = makeMockFetch({ summary: 'ok', files: [{ path: 'norm.py', content: 'def normalize(s): return s\n' }] });
  let reviews = 0;
  let entered = Promise.withResolvers();
  let releaseReview = Promise.withResolvers();
  let aborted = Promise.withResolvers();
  const makeService = () => createFormationService({
    env: testEnv(ws), fetchImpl: fetched.fetchImpl,
    codexImpl: async ({ signal, onProgress, images }) => {
      if (++reviews === 1) return reviewReply([{ location: 'impl', issue: 'fix result', fix: 'review again' }]);
      if (reviews === 2) assert.deepEqual(images, [await fs.realpath(path.join(ws, 'review.png'))]);
      signal.addEventListener('abort', aborted.resolve, { once: true });
      onProgress({ at: new Date().toISOString(), action: 'reading files' });
      entered.resolve();
      await releaseReview.promise;
      return reviewReply();
    },
  });
  const svc = makeService();
  const other = makeService();
  const locked = await svc.planLock({ workspaceRoot: ws, plan: SAMPLE_PLAN });
  const args = { workspaceRoot: ws, runId: locked.runId };
  await fs.writeFile(path.join(ws, 'review.png'), 'mock image bytes');
  await svc.executeRun(args);
  await svc.reviewRun(args);
  const gateFile = path.join(locked.runDir, 'review_gate.json');
  const original = await hashFile(gateFile);
  await svc.executeRun({ ...args, isResume: true, autoReview: true, images: ['review.png'], async: true });
  await entered.promise;
  const reviewing = (await svc.getDashboardView(args)).run;
  assert.equal(reviewing.stage, 'REVIEWING');
  assert.equal(reviewing.reviewProgress.lastAction, 'reading files');
  assert.equal((await other.getDashboardView(args)).run.stage, 'REVIEWING');
  await assert.rejects(svc.reviewRun(args), { code: 'ECONCURRENT' });
  await assert.rejects(other.reviewRun(args), { code: 'ELOCKED' });
  await assert.rejects(other.closeRun(args), { code: 'ELOCKED' });
  assert.equal((await svc.cancelRun(args)).cancelled, true);
  await aborted.promise;
  releaseReview.resolve();
  const cancelled = await waitForDashboard(svc, args, (r) => !r.isInflight);
  assert.equal(cancelled.stage, 'EXECUTED');
  assert.match(cancelled.lastError, /cancelled/);
  assert.equal(cancelled.reviewRepairs, 1);
  assert.equal(await hashFile(gateFile), original);
  const activeFile = path.join(ws, '.formation/active_run.json');
  assert.equal((await readTestJson(activeFile)).stage, 'EXECUTED');

  entered = Promise.withResolvers();
  releaseReview = Promise.withResolvers();
  aborted = Promise.withResolvers();
  const reviewingSync = assert.rejects(svc.reviewRun(args), { code: 'ECANCEL' });
  await entered.promise;
  assert.equal((await svc.getStatus(args)).stage, 'REVIEWING');
  const closing = svc.closeRun(args);
  await aborted.promise;
  await assert.rejects(svc.executeRun({ ...args, isResume: true }), { code: 'ECONCURRENT' });
  releaseReview.resolve();
  await reviewingSync;
  await closing;
  assert.equal((await svc.getStatus(args)).stage, 'CLOSED');
  assert.equal(await hashFile(gateFile), original);
  await assert.rejects(fs.access(activeFile), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(locked.runDir, '.operation')), { code: 'ENOENT' });
});

test('Codex CLI parses split JSONL, prefers output file and rejects unsuccessful turns', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const shim = path.join(ws, 'codex.cmd');
  const script = process.platform === 'win32'
    ? path.join(ws, 'node_modules/@openai/codex/bin/codex.js') : path.join(ws, 'mock-codex.cjs');
  await fs.mkdir(path.dirname(script), { recursive: true });
  if (process.platform === 'win32') await fs.writeFile(shim, '');
  await fs.writeFile(script, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const mode = args[args.indexOf('-m') + 1];",
    "const out = args[args.indexOf('-o') + 1];",
    "const line = (type, data = {}) => JSON.stringify({type, ...data});",
    "const message = (text) => line('item.completed', {item: {type: 'agent_message', text}});",
    "const run = async () => {",
    "  if (mode === 'wait') { process.stdout.write(line('turn.started')+'\\n'); setInterval(() => {}, 2000); return; }",
    "  if (mode === 'file & path') fs.writeFileSync(out, JSON.stringify(args));",
    "  process.stdout.write('noise\\r\\n'+line('turn.started')+'\\r\\n');",
    "  process.stdout.write('x'.repeat(2 * 1024 * 1024 + 10)+'\\n');",
    "  process.stdout.write(message('earlier')+'\\n');",
    "  if (mode === 'failure') { process.stdout.write(line('turn.failed', {error: {message: 'quota exceeded'}})); return; }",
    "  process.stdout.write(message('   ')+'\\n');",
    "  const payload = Buffer.from(message('审查完成'));",
    "  const cut = payload.indexOf(Buffer.from('审')) + 1;",
    "  await new Promise((resolve) => process.stdout.write(payload.subarray(0, cut), resolve));",
    "  await new Promise((resolve) => setTimeout(resolve, 20));",
    "  process.stdout.write(payload.subarray(cut));",
    "}; run();",
  ].join('\n'));
  const opts = { codexBin: process.platform === 'win32' ? shim : script, cwd: ws, system: 'Read only', prompt: 'check' };
  const image = path.join(ws, 'image & data.png');
  const progress = [];
  const file = await callCodexCli({ ...opts, model: 'file & path', images: [image], onProgress: (event) => {
    progress.push(event);
    throw new Error('a progress consumer failed');
  } });
  const args = JSON.parse(file.text);
  assert.equal(args[args.indexOf('-m') + 1], 'file & path');
  assert.equal(args[args.indexOf('-i') + 1], image);
  assert.equal(args[args.indexOf('-s') + 1], 'read-only');
  assert.ok(args.includes('approval_policy="never"'));
  for (const flag of ['--json', 'hooks']) assert.ok(args.includes(flag));
  // Guard against re-introducing flags that break Windows Codex CLI read-only file reads & user provider config
  assert.ok(!args.includes('--ignore-user-config'));
  assert.ok(!args.includes('--ignore-rules'));
  assert.ok(progress.length >= 2);
  assert.equal((await callCodexCli({ ...opts, model: 'fallback' })).text, '审查完成');
  await assert.rejects(callCodexCli({ ...opts, model: 'failure' }), { code: 'ERATE_LIMIT' });
  const ctrl = new AbortController();
  const reason = Object.assign(new Error('test cancellation'), { code: 'ECANCEL' });
  await assert.rejects(callCodexCli({
    ...opts, model: 'wait', signal: ctrl.signal, onProgress: () => ctrl.abort(reason),
  }), { code: 'ECANCEL' });
});

test('dashboard keeps edits only for the current review and renders escaped progress with a live clock', async () => {
  const source = await fs.readFile(new URL('ui/src/app.js', import.meta.url), 'utf8');
  const code = source.replace(/^import[\s\S]*?from '@modelcontextprotocol\/ext-apps';/, '')
    .replace(/^boot\(\)\.catch\([^\n]+$/m, '');
  let response;
  let readGate;
  const clock = { textContent: '' };
  const document = {
    getElementById: (id) => id === 'dash-review-elapsed' ? clock : null,
    addEventListener() {},
  };
  let now = Date.parse('2026-11-25T00:00:12Z');
  class TestDate extends Date { static now() { return now; } }
  const core = vm.runInNewContext(code + '\n({state, refreshDashboard, renderDashboardHtml, updateReviewElapsed, canPollDashboard, parseToolResult});', {
    AbortController,
    Date: TestDate,
    document,
    App: class {
      async callServerTool() {
        const snapshot = response;
        await readGate?.promise;
        return { structuredContent: snapshot };
      }
    },
  });
  const run = { runId: 'same', stage: 'REVIEW_BLOCKED', isActive: true, name: 'review', budget: {}, limits: {},
    nodes: [{ id: 'impl', attempts: '<audit-marker>' }],
    review: { verdict: 'BLOCK', reviewedAt: 'one', blocking_issues: [null] },
    suggestedRepairs: [{ id: 'impl', feedback: '</textarea><audit-marker>' }] };
  response = { workspaceRoot: 'C:/one', run };
  await core.refreshDashboard(false);
  assert.equal(core.state.dashManualRepair, false);
  assert.equal(core.state.dashRepairChecked.impl, true);
  core.state.dashManualRepair = true;
  assert.doesNotMatch(core.renderDashboardHtml(), /<audit-marker/);
  core.state.dashRepairFeedback.impl = '';
  await core.refreshDashboard(true);
  assert.equal(core.state.dashRepairFeedback.impl, '');
  assert.equal(core.state.dashManualRepair, true);

  response = { ...response, run: { ...run, review: { ...run.review, reviewedAt: 'two' },
    suggestedRepairs: [{ id: 'impl', feedback: 'updated suggestion' }] } };
  await core.refreshDashboard(true);
  assert.equal(core.state.dashRepairFeedback.impl, 'updated suggestion');
  assert.equal(core.state.dashManualRepair, false);
  assert.equal(core.parseToolResult({ content: [{ type: 'text', text: 'null' }] }).ok, false);

  readGate = Promise.withResolvers();
  const poll = core.refreshDashboard(true);
  core.state.dashBusy = true;
  assert.equal(core.canPollDashboard(), false);
  response = { workspaceRoot: 'C:/two', run: { ...run, stage: 'REVIEWING', review: null,
    reviewProgress: { startedAt: '2026-11-25T00:00:00Z', events: [null, { action: '<audit-marker>' }] } } };
  readGate.resolve();
  await poll;
  assert.equal(core.state.dashWorkspace, 'C:/one');
  core.state.dashBusy = false;
  await core.refreshDashboard(false);
  const html = core.renderDashboardHtml();
  assert.match(html, /dash-review-elapsed">00:12/);
  assert.match(html, /&lt;audit-marker/);
  assert.doesNotMatch(html, /<audit-marker/);
  now += 1000;
  core.updateReviewElapsed();
  assert.equal(clock.textContent, '00:13');
  core.state.dashRun.reviewProgress.startedAt = 'invalid';
  core.updateReviewElapsed();
  assert.equal(clock.textContent, '');
});

test('dashboard recovers interrupted execution and review without exposing a partial gate', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const fetched = makeMockFetch({ summary: 'ok', files: [{ path: 'norm.py', content: 'def normalize(s): return s\n' }] });
  let reply = reviewReply([{ location: 'norm.py', issue: 'review issue' }]);
  const svc = createFormationService({ env: testEnv(ws), fetchImpl: fetched.fetchImpl, codexImpl: async () => reply });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: SAMPLE_PLAN });
  const args = { workspaceRoot: ws, runId: locked.runId };
  const manifestFile = path.join(locked.runDir, 'manifest.json');
  const stateFile = path.join(locked.runDir, 'state.json');
  const activeFile = path.join(ws, '.formation/active_run.json');
  const gateFile = path.join(locked.runDir, 'review_gate.json');
  await svc.executeRun(args);
  const executed = await readTestJson(manifestFile);
  const state = await readTestJson(stateFile);
  await fs.writeFile(manifestFile, JSON.stringify({ ...executed, stage: 'RUNNING', executionId: 'new-execution' }));
  assert.equal((await svc.getDashboardView(args)).run.stage, 'FAILED', 'previous completed state is stale');
  await fs.writeFile(manifestFile, JSON.stringify({ ...executed, stage: 'RUNNING', artifactsHash: null }));
  assert.equal((await svc.getDashboardView(args)).run.stage, 'EXECUTED', 'completed state from the same execution is recoverable');

  await svc.reviewRun(args);
  const blocked = await readTestJson(manifestFile);
  const gateHash = await hashFile(gateFile);
  await fs.writeFile(manifestFile, JSON.stringify({ ...blocked, stage: 'REVIEWING', reviewReturnStage: 'REVIEW_BLOCKED' }));
  const interrupted = (await svc.getDashboardView(args)).run;
  assert.equal(interrupted.stage, 'REVIEW_BLOCKED');
  assert.equal(interrupted.suggestedRepairs.length, 1);

  reply = reviewReply(Array.from({ length: 13 }, (_, i) => ({ location: 'norm.py', issue: 'issue ' + i })));
  await assert.rejects(svc.reviewRun(args), { code: 'EINVALIDREVIEW' });
  assert.equal((await svc.getStatus(args)).stage, 'REVIEW_BLOCKED');
  assert.equal((await readTestJson(activeFile)).stage, 'REVIEW_BLOCKED');
  assert.equal(await hashFile(gateFile), gateHash);

  await fs.writeFile(manifestFile, JSON.stringify({ ...blocked, stage: 'PAUSED' }));
  await fs.rename(stateFile, stateFile + '.bak');
  await assert.rejects(svc.executeRun({ ...args, isResume: true }), { code: 'ESTATE' });
  await assert.rejects(svc.executeRun({ ...args, isResume: true }), { code: 'ESTATE' });
  assert.equal((await svc.getStatus(args)).stage, 'PAUSED');
  assert.equal(fetched.calls.length, state.budget.calls);
  await fs.rename(stateFile + '.bak', stateFile);
  await fs.writeFile(manifestFile, JSON.stringify(blocked));

  reply = reviewReply();
  const gateWrite = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === gateFile) {
      gateWrite.resolve();
      await releaseWrite.promise;
    }
    return rename(from, to);
  };
  const reviewing = svc.reviewRun(args);
  try {
    assert.equal(await Promise.race([gateWrite.promise.then(() => true), reviewing.then(() => false)]), true);
    assert.equal((await svc.cancelRun(args)).cancelled, false);
  } finally {
    fs.rename = rename;
    releaseWrite.resolve();
  }
  assert.equal((await reviewing).stage, 'REVIEW_PASSED');
  const active = await readTestJson(activeFile);
  await fs.writeFile(activeFile, JSON.stringify({ ...active, stage: 'REVIEWING', reviewGateHash: null }));
  assert.equal((await svc.getStatus(args)).reviewGateUnlocked, false);
  assert.equal((await svc.getDashboardView(args)).run.stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).stage, 'REVIEW_PASSED');
});

test('dashboard artifact preview confines intermediate paths and bounds UTF-8 reads', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const text = 'x'.repeat(24575) + '中' + 'tail';
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: makeMockFetch({ summary: 'ok', files: [{ path: 'doc.txt', content: text }] }).fetchImpl,
  });
  const locked = await svc.planLock({ workspaceRoot: ws, plan: {
    version: 1, name: 'preview bounds',
    tasks: [{ id: 'doc', role: 'write', instruction: 'Write a document', outputs: [{ path: 'doc.txt', format: 'text' }] }],
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  await svc.executeRun(args);
  const opts = { ...args, taskId: 'doc', outputPath: 'doc.txt' };
  const preview = await svc.readDashboardArtifact(opts);
  assert.equal(preview.truncated, true);
  assert.equal(preview.bytes, Buffer.byteLength(text));
  assert.equal(preview.content, 'x'.repeat(24575));
  const taskDir = path.join(locked.runDir, 'tasks/doc');
  await fs.rename(taskDir, taskDir + '-saved');
  const outside = path.join(ws, '_work');
  await fs.writeFile(path.join(outside, 'doc.txt'), 'outside the task directory');
  await fs.symlink(outside, taskDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(svc.readDashboardArtifact(opts), { code: 'EESCAPE' });
});

test('sandbox run_test allows read-only system fonts and matplotlib cache in scratch while denying writes outside scratch', async (t) => {
  const { runSandboxTask } = await import('./sandbox_agent.mjs');
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation', 'runs', 'run-mpl-fonts');
  await fs.mkdir(runDir, { recursive: true });
  const limits = {
    maxInputBytesPerCall: 393216,
    maxOutputTokensPerCall: 4096,
    maxTotalInputBytes: 16 * 1024 * 1024,
    maxCalls: 16,
    callTimeoutMs: 15000,
    maxArtifactBytes: 256 * 1024,
    maxTaskArtifactBytes: 512 * 1024,
  };
  const plotScript = [
    'import os, sys, warnings',
    'try:',
    '    import matplotlib',
    '    matplotlib.use("Agg")',
    '    import matplotlib.pyplot as plt',
    'except ImportError:',
    '    print("NO_MPL")',
    '    sys.exit(0)',
    'plt.rcParams["font.sans-serif"] = ["SimSun", "DejaVu Sans"]',
    'plt.rcParams["axes.unicode_minus"] = False',
    'with warnings.catch_warnings(record=True) as w:',
    '    warnings.simplefilter("always")',
    '    fig, ax = plt.subplots(figsize=(4, 3), dpi=150)',
    '    ax.bar(["常态", "突发"], [12.3, 45.6])',
    '    ax.set_ylabel("端到端时延 (ms)")',
    '    out = ".sandbox-tests/test_zh.png"',
    '    fig.savefig(out)',
    '    plt.close(fig)',
    '    missing = [str(x.message) for x in w if "missing from font" in str(x.message).lower()]',
    '    assert os.path.getsize(out) > 1000',
    '    assert not missing, f"missing glyphs: {missing}"',
    'print("MPL_ZH_OK")',
  ].join('\n') + '\n';

  let step = 0;
  const res = await runSandboxTask({
    task: {
      id: 'mpl-font',
      role: 'code',
      instruction: 'write plot.py and verify Chinese font rendering',
      outputs: [{ path: 'plot.py', format: 'python' }],
    },
    planName: 'mpl-font-test',
    rootReal: ws,
    runDir,
    parts: [],
    limits,
    endpoint: {
      baseUrl: 'https://mock.local/v1',
      apiKey: 'k',
      model: 'mock',
      fetchImpl: async () => {
        step += 1;
        if (step === 1) {
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant', content: null,
                  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'plot.py', content: plotScript }) } }],
                },
              }],
            }),
          };
        }
        if (step === 2) {
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant', content: null,
                  tool_calls: [
                    { id: 'c2', type: 'function', function: { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['plot.py'] }) } },
                    { id: 'c3', type: 'function', function: { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['-c', 'open("../escape.txt","w").write("x")'] }) } },
                  ],
                },
              }],
            }),
          };
        }
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Verified.' } }] }),
        };
      },
    },
  });
  const [mplLog, escapeLog] = res.testLogs;
  assert.equal(mplLog.exitCode, 0, `matplotlib Chinese render failed: ${mplLog.stderr}`);
  assert.match(mplLog.stdout, /MPL_ZH_OK|NO_MPL/);
  assert.notEqual(escapeLog.exitCode, 0, 'writing outside .sandbox-tests must still be denied');
  assert.match(escapeLog.stderr, /sandbox write denied/);
});

test('Stage 3 prompt states Stage 4 binary delivery boundary and auto-repair halts on kind=plan blocks', async () => {
  const ws = await mkWorkspace();
  try {
    let seenPrompt = '';
    let seenGoalFile = '';
    let workerCalls = 0;
    const svc = createFormationService({
      env: testEnv(ws),
      fetchImpl: async () => {
        workerCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'ok',
                  files: [{ path: 'norm.py', content: 'def normalize(s): return s.strip()\n' }],
                }),
              },
            }],
          }),
        };
      },
      codexImpl: async ({ prompt, cwd }) => {
        seenPrompt = prompt;
        seenGoalFile = await fs.readFile(path.join(cwd, 'USER_GOAL.md'), 'utf8');
        return {
          text: JSON.stringify({
            verdict: 'BLOCK',
            summary: 'plan needs revision',
            blocking_issues: [{
              location: 'PLAN.json',
              issue: 'plan scope issue',
              impact: 'cannot fix without re-planning',
              fix: 'revise plan in Stage 1',
              taskIds: ['impl'],
              kind: 'plan',
            }],
            non_blocking: [],
            evidence: ['checked'],
          }),
        };
      },
    });
    const locked = await svc.planLock({
      workspaceRoot: ws,
      userGoal: '生成包含一图一表的 Word 报告',
      plan: SAMPLE_PLAN,
      allowedReportOutputs: ['_work/report.docx', '_work/fig1.png'],
      allowedApplyTargets: ['src/orig.py'],
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);
    const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev.verdict, 'BLOCK');
    assert.match(seenPrompt, /Stage 4/);
    assert.match(seenPrompt, /STAGE4_ALLOWED_REPORT_OUTPUTS/);
    assert.match(seenPrompt, /non_blocking/);
    assert.match(seenGoalFile, /_work\/report\.docx/);

    const callsBefore = workerCalls;
    await assert.rejects(
      () => svc.executeRun({
        workspaceRoot: ws,
        runId: locked.runId,
        isResume: true,
        autoRoute: true,
        autoReview: true,
        maxAutoRounds: 2,
      }),
      (e) => e.code === 'EPLANBLOCKED'
    );
    assert.equal(workerCalls, callsBefore, 'auto-repair must not burn calls when blocked by kind=plan');
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('sandbox Python can import builtin plot_kit and docx_kit read-only and generate valid outputs', async () => {
  const ws = await mkWorkspace();
  try {
    const runDir = path.join(ws, '.formation', 'runs', 'run-kit-smoke');
    await fs.mkdir(runDir, { recursive: true });
    const limits = {
      maxInputBytesPerCall: 393216,
      maxOutputTokensPerCall: 4096,
      maxTotalInputBytes: 16 * 1024 * 1024,
      maxCalls: 16,
      callTimeoutMs: 15000,
      maxArtifactBytes: 256 * 1024,
      maxTaskArtifactBytes: 512 * 1024,
    };
    const kitScript = [
      'import warnings, plot_kit, docx_kit, metrics_kit',
      'with warnings.catch_warnings(record=True) as w:',
      '    warnings.simplefilter("always")',
      '    fig, ax = plot_kit.create_figure(width_cm=15.0, height_cm=6.5)',
      '    ax.plot([1, 2, 4], [10.0, 7.5, 6.2], color=plot_kit.OKABE_ITO[0], marker="o", label="TensorRT")',
      '    plot_kit.style_axes(ax, xlabel="批量大小", ylabel="单帧耗时 / ms", panel_label="(a)")',
      '    ax.legend(frameon=False)',
      '    png, pdf = plot_kit.save_figure(fig, ".sandbox-tests/out", "fig1")',
      '    bad = [str(x.message) for x in w if "missing from font" in str(x.message).lower() or "bold" in str(x.message).lower()]',
      '    assert not bad, f"font warnings: {bad}"',
      's = metrics_kit.summarize_series([10.0, 7.5, 6.2], digits=1)',
      'chk = metrics_kit.check_threshold(6.2, 15.0, op="<=")',
      'assert chk["passed"] and chk["label"] == "达标" and s["n"] == 3',
      'doc = docx_kit.create_report_doc(header_left="测试报告", header_right="性能对比")',
      'docx_kit.add_title(doc, "性能测试报告")',
      'docx_kit.add_heading_cn(doc, "1 对比结果", level=1)',
      'docx_kit.add_body(doc, "吞吐量定义见式（1），对比结果如图 1 所示，指标汇总如表 1 所示。")',
      'docx_kit.add_equation(doc, r"T = \\frac{1000}{t_{f}}", eq_num=1, note_symbols="式中：T 为吞吐量，t 为单帧耗时。")',
      'docx_kit.add_figure(doc, png, "测试图", width_cm=15.0, seq_num=1)',
      'docx_kit.add_three_line_table(doc, ["批量", "耗时 / ms"], [["1", metrics_kit.round_half_up(156.25, 1)]], "测试表", seq_num=1)',
      'doc.save(".sandbox-tests/out/test.docx")',
      'print("KIT_OK", metrics_kit.round_half_up(156.25, 1), chk["label"])',
    ].join('\n') + '\n';

    let step = 0;
    const res = await runSandboxTask({
      task: {
        id: 'kit-test',
        role: 'code',
        instruction: 'use plot_kit and docx_kit',
        outputs: [{ path: 'run_kit.py', format: 'python' }],
      },
      planName: 'kit-test',
      rootReal: ws,
      runDir,
      parts: [],
      limits,
      endpoint: {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'mock',
        fetchImpl: async () => {
          step += 1;
          if (step === 1) {
            return {
              ok: true, status: 200,
              text: async () => JSON.stringify({
                choices: [{
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant', content: null,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'run_kit.py', content: kitScript }) } }],
                  },
                }],
              }),
            };
          }
          if (step === 2) {
            return {
              ok: true, status: 200,
              text: async () => JSON.stringify({
                choices: [{
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant', content: null,
                    tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['run_kit.py'] }) } }],
                  },
                }],
              }),
            };
          }
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }] }),
          };
        },
      },
    });
    assert.equal(res.testLogs[0].exitCode, 0, `kit script failed: ${res.testLogs[0].stderr}`);
    assert.match(res.testLogs[0].stdout, /KIT_OK 156\.3/);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});
