// Offline unit + integration tests for gemini-workflow formation MCP server.
// Uses mock Paratera HTTP and mock Codex CLI — zero paid API calls.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { callCodexCli, resolveParateraApiKey, WORKER_SYSTEM } from './providers.mjs';
import { BUDGET_EXHAUSTED, buildTaskPrompt, computeInputDigest, DEFAULT_LIMITS, exhaustedRunBudget, runPlan, validateOutput, validatePlan } from './core.mjs';
import { compactMessages, estimateSandboxInputBytes, runSandboxTask } from './sandbox_agent.mjs';
import { createFormationService, reviewTimeoutForEffort, startStdioServer } from './server.mjs';
import { checkTexArtifacts } from './tex_precheck.mjs';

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

const lockTestPlan = (svc, args) => svc.planLock({ userGoal: '完成各节点声明的交付物。', ...args });
const smokeTestAction = ['run_test', { command: 'python', args: ['-c', 'assert True'] }];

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
    { name: 'run_test', args: { command: 'python', args: ['.\\test_orig.py'] } },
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
      assert.equal(body.tools.length, 9);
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
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'Sandbox repair',
    tasks: [{
      id: 'impl', role: 'code', instruction: 'Make answer return 42.',
      testCommand: { command: 'python', args: ['./test_orig.py'] },
      inputs: ['src/orig.py', 'test_orig.py'].map((p) => ({ from: 'workspace', path: p })),
      outputs: [{ path: 'src/orig.py', format: 'python', mustContain: ['return 42'] }],
    }],
  } });
  const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(requests, 6);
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
  locked = await lockTestPlan(svc, { workspaceRoot: ws, userGoal: 'Review all three artifacts.', plan: {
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
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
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
    assert.equal(seen.get(id), 3);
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

test('sandbox nudges on declared-output stalls despite green tests, then checkpoints an ignored nudge', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'rounds');
  await fs.mkdir(runDir);
  const task = { id: 'green-loop', role: 'code', instruction: 'deliver result', outputs: [{ path: 'out.txt', format: 'text' }] };
  const options = {
    task, runDir, rootReal: await fs.realpath(ws), planName: 'stall test', limits: DEFAULT_LIMITS,
    executeTest: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  };
  const endpoint = { model: 'mock', apiKey: 'key', baseUrl: 'https://mock.local/v1' };
  let round = 0;
  const nudges = [];
  await assert.rejects(runSandboxTask({
    ...options,
    endpoint: { ...endpoint, fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      if (round > 0) {
        const last = JSON.parse(messages.at(-1).content);
        assert.equal(last.exitCode, 0);
        if (last.host_hint) {
          nudges.push(round);
          assert.match(last.host_hint, /out\.txt.*write_file.*FORMATION_TEST_OUTPUT_DIR.*promote_artifact/);
          assert.ok(last.scratch_files.some((file) => file.path === `.sandbox-tests/build-${round}.py`));
          assert.ok(last.scratch_files.every((file) => !/cache|\.pyc$/.test(file.path)));
        }
      }
      round += 1;
      const script = `.sandbox-tests/build-${round}.py`;
      const cache = round === 1 ? [
        ['write_file', { path: '.sandbox-tests/.pytest_cache/token', content: 'cache' }],
        ['write_file', { path: '.sandbox-tests/token.pyc', content: 'cache' }],
        ['write_file', { path: '.sandbox-tests/generated.txt', content: 'ready\n' }],
      ] : [];
      return sandboxToolReply(round,
        ...cache, ['write_file', { path: script, content: `print(${round})\n` }],
        ['run_test', { command: 'python', args: [script] }]);
    } },
  }), (e) => {
    assert.equal(e.diagnostics?.earlyStopReason, 'no_output_progress');
    assert.equal(e.diagnostics.touchedCount, 0);
    assert.equal(e.diagnostics.roundsUsed, 25);
    assert.equal(e.diagnostics.triage.verdict, 'STUCK_PLAN_MISMATCH');
    assert.match(e.diagnostics.lastTestSummary, /exitCode=0/);
    return true;
  });
  assert.deepEqual(nudges, [12, 15]);
  let resumeRound = 0;
  const resumed = await runSandboxTask({
    ...options, isResume: true,
    endpoint: { ...endpoint, fetchImpl: async (_url, { body }) => {
      assert.match(JSON.parse(body).messages[1].content, /RESUMED CHECKPOINT:[\s\S]*promote_artifact/);
      resumeRound += 1;
      return resumeRound === 1
        ? sandboxToolReply(resumeRound, ['promote_artifact', { from_path: '.sandbox-tests/generated.txt', to_path: 'out.txt' }])
        : sandboxToolReply(resumeRound);
    } },
  });
  assert.equal(resumed.files.get('out.txt').content, 'ready\n');
  assert.equal(resumed.stats.totalRoundsUsed, 26);
});

test('sandbox allows incremental edits and bounds repeated identical writes and failures', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'rounds');
  await fs.mkdir(runDir);
  const task = { id: 'incremental', role: 'code', instruction: 'Deliver the result', requireTest: true,
    outputs: [{ path: 'out.txt', format: 'text' }] };
  const options = { task, planName: 'incremental edits', runDir, rootReal: await fs.realpath(ws), limits: DEFAULT_LIMITS };
  let round = 0;
  const incremental = await runSandboxTask({
    ...options,
    executeTest: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    endpoint: acceptanceEndpoint(async () => {
      round++;
      if (round === 1) return sandboxToolReply(round, ['write_file', { path: 'out.txt', content: 'revision 1' }]);
      if (round === 13) return sandboxToolReply(round, ['run_test', { command: 'python', args: ['-c', 'assert True'] }]);
      return sandboxToolReply(round, ['edit_file', { path: 'out.txt', old_text: 'revision ' + (round - 1), new_text: 'revision ' + round }]);
    }),
  });
  assert.equal(round, 13);
  assert.equal(incremental.files.get('out.txt').content, 'revision 12');
  assert.equal(incremental.stats.toolCounts.edit_file, 11);

  round = 0;
  await assert.rejects(runSandboxTask({
    ...options, task: { ...task, id: 'repeated-failure' },
    executeTest: async () => ({ exitCode: 1, stdout: 'attempt ' + round, stderr: 'AssertionError: wrong result' }),
    endpoint: acceptanceEndpoint(async () => {
      round++;
      return sandboxToolReply(round, ['write_file', { path: 'out.txt', content: 'same bytes' }],
        ['run_test', { command: 'python', args: ['-c', 'assert False'] }]);
    }),
  }), (e) => {
    assert.equal(e.blockReason, 'BLOCKED_STALLED');
    assert.equal(e.diagnostics.verifiedCount, 1);
    return true;
  });
  assert.equal(round, 3);
  const checkpoint = await readTestJson(path.join(runDir, 'sandbox/repeated-failure/.sandbox_checkpoint.json'));
  assert.equal(checkpoint.idleRounds, 2);
  assert.deepEqual(Object.values(checkpoint.failureFingerprints), [3]);
});

test('sandbox indexes copied inputs and shares safe bounded read coverage across read tools', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'reads');
  await fs.mkdir(runDir);
  const py = 'class Engine:\r\n    def hidden(self): pass\r\nasync def 驱动(): pass\r\n' +
    Array.from({ length: 12 }, (_, i) => `def f${i}(): pass\r\n`).join('');
  const parts = [
    { label: 'workspace:src/engine.py', text: py },
    { label: 'workspace:note.txt', text: 'first\nsecond\nthird' },
    ...Array.from({ length: 2 }, (_, i) => ({ label: `workspace:long-${i}.txt`, text: 'long line\n' + 'x'.repeat(18000) })),
  ];
  let round = 0;
  const outside = path.join(ws, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'private.txt'), 'outside marker');
  await assert.rejects(runSandboxTask({
    task: { id: 'batch', role: 'code', instruction: 'deliver result', outputs: [{ path: 'out.txt', format: 'text' }] },
    planName: 'read test', runDir, rootReal: await fs.realpath(ws), limits: DEFAULT_LIMITS, parts,
    endpoint: { model: 'mock', apiKey: 'key', baseUrl: 'https://mock.local/v1', fetchImpl: async (_url, { body }) => {
      const { messages, tools } = JSON.parse(body);
      round += 1;
      if (round === 1) {
        assert.match(messages[0].content, /Prefer read_files/);
        assert.ok(messages[1].content.includes(`src/engine.py (15 lines, ${Buffer.byteLength(py)} bytes): class Engine, def 驱动`));
        assert.match(messages[1].content, /def f9\b/);
        assert.doesNotMatch(messages[1].content, /def (hidden|f10)\b/);
        assert.match(messages[1].content, /note\.txt \(3 lines, 18 bytes\)/);
        assert.equal(tools.find((tool) => tool.function.name === 'read_files').function.parameters.properties.paths.maxItems, 8);
        await fs.symlink(outside, path.join(runDir, 'sandbox/batch/linked'), process.platform === 'win32' ? 'junction' : 'dir');
        return sandboxToolReply(round, ['read_files', { paths: [
          'note.txt', 'long-0.txt', 'long-1.txt', '../../../outside/private.txt', 'linked/private.txt',
        ], max_lines_per_file: 2 }]);
      }
      const last = JSON.parse(messages.at(-1).content);
      if (round === 2) {
        assert.equal(last.files[0].text, 'first\nsecond');
        assert.ok(last.files[1].truncated && last.files[2].truncated);
        assert.ok(last.files.reduce((total, file) => total + (file.text?.length || 0), 0) <= 12000);
        assert.match(last.files[3].error, /segments/);
        assert.match(last.files[4].error, /ordinary directory/);
        assert.doesNotMatch(JSON.stringify(last), /outside marker/);
        return sandboxToolReply(round, ['read_file', { path: 'long-0.txt', start_line: 2 }]);
      }
      if (round === 3) {
        assert.equal(last.note, undefined, 'A partially returned line must allow a larger follow-up read');
        return sandboxToolReply(round, ['read_files', { paths: Array(9).fill('note.txt') }]);
      }
      if (round === 4) assert.match(last.error, /1 to 8/);
      if (round >= 5) assert.match(last.note || last.files[0].note, /already read earlier/);
      return round % 2
        ? sandboxToolReply(round, ['read_files', { paths: ['note.txt'], max_lines_per_file: 2 }])
        : sandboxToolReply(round, ['read_file', { path: 'note.txt', start_line: 2, end_line: 2 }]);
    } },
  }), (e) => {
    assert.equal(e.code, 'EACCEPT');
    assert.equal(e.diagnostics?.roundsUsed, 8);
    assert.ok(e.diagnostics.toolCounts.read_files > 1);
    return true;
  });
});

test('plan lock warns about code node output load and disjoint top-level directories without blocking', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = createFormationService({ env: testEnv(ws) });
  const outputs = (directory, count) => Array.from({ length: count }, (_, i) => ({ path: `${directory}/out-${i}.txt` }));
  const input = [{ from: 'workspace', path: 'src/orig.py' }];
  const bounded = { id: 'aligned', role: 'code', instruction: 'Update source', inputs: input, outputs: outputs('src', 5) };
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: '规划静态体检', sharedContract: '统一使用 UTF-8 文本。', tasks: [
      { ...bounded, id: 'overloaded', outputs: outputs('src', 6) },
      { ...bounded, id: 'mapped', outputs: outputs('results', 1) },
      bounded,
      { ...bounded, id: 'research', role: 'research', outputs: outputs('other', 6) },
    ],
  } });
  assert.equal(locked.stage, 'PLANNED');
  assert.equal(locked.planWarnings.length, 2);
  assert.match(locked.planWarnings[0], /overloaded.*6.*串联节点/);
  assert.match(locked.planWarnings[1], /mapped.*src.*results.*路径映射/);
  assert.equal(await hashFile(path.join(locked.runDir, 'plan.json')), locked.planHash);
  await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  const aligned = await lockTestPlan(svc, { workspaceRoot: ws, plan: { version: 1, name: '目录对齐', tasks: [bounded] } });
  assert.equal(aligned.planWarnings, undefined);
});

test('sandbox compacts old reasoning and tool output through all 24 rounds', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  await fs.writeFile(path.join(ws, 'large.txt'), longSandboxInput);
  let round = 0;
  let initialMessages;
  let removedReasoning = false;
  let compactedRead = false;
  let removedWriteExchange = false;
  let preservedReadIndex = false;
  const originalMessages = new Map();
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      assert.ok(Buffer.byteLength(body) <= Math.floor(DEFAULT_LIMITS.maxInputBytesPerCall * 0.85));
      round++;
      initialMessages ??= messages.slice(0, 2);
      const [originalTask, index] = messages[1].content.split('\n\nREAD RANGES (path, hash, lines):\n');
      assert.deepEqual([messages[0], { ...messages[1], content: originalTask }], initialMessages);
      preservedReadIndex ||= /large\.txt \([\da-f]{8}\): \d+-\d+/.test(index || '');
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
        ['write_file', { path: 'out.txt', content: `# ${round} ${'x'.repeat(110000)}\n` }]);
      if (round <= 22) return sandboxToolReply(round, ['read_file', sandboxReadArgs(round)]);
      if (round === 23) return sandboxToolReply(round, ['write_file', { path: 'out.txt', content: 'value = 42\n' }]);
      return sandboxToolReply(round);
    },
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'Sandbox context compaction',
    tasks: [{ id: 'impl', role: 'code', instruction: 'Read the input and write the answer.',
      inputs: [{ from: 'workspace', path: 'large.txt' }], outputs: [{ path: 'out.txt', format: 'text', mustContain: ['value = 42'] }] }],
  } });
  const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(round, 23);
  assert.ok(removedReasoning);
  assert.ok(compactedRead);
  assert.ok(removedWriteExchange);
  assert.ok(preservedReadIndex);
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/impl/out.txt'), 'utf8'), 'value = 42\n');
});

test('legacy sandbox resume keeps partial outputs, sealed nodes and the original fingerprint', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  await fs.copyFile(path.join(ws, 'src/orig.py'), path.join(ws, 'src/orig.txt'));
  const updated = 'def old(): return 42\n';
  const added = 'answer = 42\n';
  await fs.writeFile(path.join(ws, 'large.txt'), longSandboxInput);
  await fs.writeFile(path.join(ws, 'details.txt'), Array.from({ length: 20 }, (_, i) => `detail ${i}`).join('\n'));
  let resuming = false;
  const steps = new Map();
  const fetchImpl = async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    const id = /TASK: (t[1-4])\b/.exec(messages[1].content)[1];
    const round = (steps.get(id) || 0) + 1;
    steps.set(id, round);
    if (id !== 't1') {
      if (resuming) assert.equal(id, 't2', 'Completed nodes must be reused');
      if (id === 't2' || round === 15) return sandboxToolReply(round, ['write_file', { path: `${id}.txt`, content: 'value = 1\n' }]);
      return sandboxToolReply(round, ['read_file', { path: 'details.txt', start_line: round, end_line: round }]);
    }
    if (!resuming) {
      if (round === 1) return sandboxToolReply(round,
        ['write_file', { path: 'src/orig.txt', content: updated }],
        ['write_file', { path: 'new.txt', content: added }]);
      throw new Error('Simulated connection loss after writing sandbox outputs');
    }
    if (round === 1) {
      assert.match(messages[1].content, /RESUMED SANDBOX PROGRESS:[^\n]*\nsrc\/orig\.txt\nnew\.txt/);
      return sandboxToolReply(round, ['read_file', { path: 'src/orig.txt' }]);
    }
    const last = JSON.parse(messages.at(-1).content);
    if (round === 2) assert.equal(last.text, updated);
    else assert.ok(last.text.startsWith('测'), 'Missing declared input should be copied again');
    if (round <= 23) return sandboxToolReply(round, ['read_file', sandboxReadArgs(round - 1)]);
    return sandboxToolReply(round, ['write_file', { path: 'final.txt', content: 'complete' }]);
  };
  const makeService = () => createFormationService({ env: testEnv(ws), enableSandbox: true, fetchImpl });
  const svc = makeService();
  const makeTask = (id, dependsOn = []) => ({
    id, role: 'code', instruction: 'Write the requested file.', dependsOn,
    inputs: [{ from: 'workspace', path: 'details.txt' }],
    outputs: [{ path: `${id}.txt`, format: 'text' }],
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'Legacy sandbox resume',
    tasks: [makeTask('t3'), makeTask('t4'), {
      id: 't1', role: 'code', instruction: 'Update the source and add a second file.', dependsOn: ['t3', 't4'],
      inputs: ['src/orig.txt', 'large.txt'].map((p) => ({ from: 'workspace', path: p })),
      outputs: ['src/orig.txt', 'new.txt', 'final.txt'].map((p) => ({ path: p, format: 'text' })),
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
  const { testTimeoutMs: _addedDefault, ...legacyLimits } = oldLimits;
  const oldFingerprint = createHash('sha256').update(JSON.stringify({
    plan: before.plan, roles: before.roles, limits: legacyLimits, system: before.system,
  })).digest('hex');
  await fs.writeFile(stateFile, JSON.stringify({ ...before, limits: legacyLimits, fingerprint: oldFingerprint }));
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, limits: legacyLimits }));
  const sandbox = path.join(locked.runDir, 'sandbox/t1');
  assert.equal(await fs.readFile(path.join(sandbox, 'src/orig.txt'), 'utf8'), updated);
  assert.equal(await fs.readFile(path.join(sandbox, 'new.txt'), 'utf8'), added);
  await fs.writeFile(path.join(sandbox, '.sandbox_checkpoint.json'), JSON.stringify({
    roundsUsed: 2, totalRoundsUsed: 2, touchedCount: 2, totalOutputs: 3, outputHashes: {},
  }));
  await fs.unlink(path.join(sandbox, 'large.txt'));

  resuming = true;
  steps.delete('t1');
  const result = await makeService().executeRun({ workspaceRoot: ws, runId: locked.runId, isResume: true });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(result.resumed, true);
  assert.deepEqual(Object.fromEntries(steps), { t3: 15, t4: 15, t1: 24, t2: 1 });
  const after = await readJson(stateFile);
  assert.equal(after.fingerprint, oldFingerprint);
  assert.deepEqual(after.limits, legacyLimits);
  assert.deepEqual((await readJson(manifestFile)).limits, legacyLimits);
  assert.equal(after.budget.calls, 57);
  assert.equal(after.budget.outputTokensReserved, 57 * 65536);
  for (const id of ['t3', 't4']) assert.deepEqual(after.nodes[id], before.nodes[id]);
  const taskDir = path.join(locked.runDir, 'tasks/t1');
  assert.equal(await fs.readFile(path.join(taskDir, 'src/orig.txt'), 'utf8'), updated);
  assert.equal(await fs.readFile(path.join(taskDir, 'new.txt'), 'utf8'), added);
  const evidence = await readJson(path.join(taskDir, '.sandbox_evidence.json'));
  assert.deepEqual(evidence.diffSummary.map((diff) => diff.change), ['modified', 'added', 'added']);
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
    const locked = await lockTestPlan(svc, {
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
        lockTestPlan(svc, {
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
        lockTestPlan(svc, {
          workspaceRoot: ws,
          plan: SAMPLE_PLAN,
          allowedReportOutputs: ['../outside.md'],
        }),
      (e) => e.code === 'EINVALIDPATH'
    );

    // Reject .formation target in allowedReportOutputs
    await assert.rejects(
      () =>
        lockTestPlan(svc, {
          workspaceRoot: ws,
          plan: SAMPLE_PLAN,
          allowedReportOutputs: ['.formation/review_gate.json'],
        }),
      (e) => e.code === 'EINVALIDPATH'
    );

    const locked = await lockTestPlan(svc, {
      workspaceRoot: ws,
      plan: SAMPLE_PLAN,
      allowedApplyTargets: ['src/orig.py'],
    });

    // Second active run rejected while first is still open
    await assert.rejects(() => lockTestPlan(svc, { workspaceRoot: ws, plan: SAMPLE_PLAN }), (e) => e.code === 'EACTIVERUN');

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
    const lockSchema = responses[1].result.tools.find(({ name }) => name === 'formation_plan_lock').inputSchema;
    assert.ok(lockSchema.required.includes('userGoal'));
    assert.equal(lockSchema.properties.inheritFromRunId.type, 'string');
    assert.match(lockSchema.properties.plan.description, /256 KiB.*UTF-8/);
    assert.equal(lockSchema.properties.plan.properties.sharedContract.maxLength, 4000);
    assert.match(lockSchema.properties.plan.properties.sharedContract.description, /parallel.*Stage 3/);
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
        'formation_handoff_export',
        'formation_handoff_import',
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

    const locked = await lockTestPlan(svc, {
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
    const locked = await lockTestPlan(svc, {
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
    assert.equal(rev.blocking_issues[0].kind, 'plan');
    assert.match(rev.blocking_issues[0].fix, /Codex CLI/);
    const resumeArgs = { workspaceRoot: ws, runId: locked.runId, isResume: true, autoReview: true };
    assert.deepEqual((await perTaskSvc.getDashboardView(resumeArgs)).run.suggestedRepairs, []);
    await assert.rejects(perTaskSvc.executeRun(resumeArgs), { code: 'EPLANBLOCKED' });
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
    const locked = await lockTestPlan(svc, {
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
    const locked = await lockTestPlan(svc, {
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
    const mockCodex = async ({ system }) => {
      assert.match(system, /fromScratch/);
      assert.match(system, /requireTest/);
      assert.match(system, /testCommand/);
      assert.match(system, /FORMATION_TEST_OUTPUT_DIR/);
      return { text: JSON.stringify({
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
      }) };
    };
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
    const lock1 = await lockTestPlan(svc1, {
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
    const lock2 = await lockTestPlan(svc2, {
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
    const lock3 = await lockTestPlan(svc3, {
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
    const locked = await lockTestPlan(svc, {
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
    const lockImg = await lockTestPlan(svcImg, { workspaceRoot: ws, plan: SAMPLE_PLAN });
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
    const lockQuota = await lockTestPlan(svcQuota, { workspaceRoot: ws, plan: SAMPLE_PLAN });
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
    const locked = await lockTestPlan(svc, {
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

test('sandbox agent stops re-read loops with diagnostics and finishes after passing test', async () => {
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

    // 2) The host can complete as soon as the verified output has a passing test.
    let step = 0;
    const res = await runSandboxTask({
      task: {
        id: 'nudge-ok',
        role: 'code',
        instruction: 'write ok.py and test it',
        requireTest: true,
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
        fetchImpl: async () => {
          step += 1;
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
    assert.equal(step, 2);
    assert.equal(res.verification.testPassed, true);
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
              files: [{ path: 'cases.txt', content: 'Revision ' + t2Calls }],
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
      if (reviewCalls === 2) return reviewReply([{ location: 't2/cases.txt:1', issue: 'still needs contract checks', taskIds: ['t2'] }]);
      return reviewCalls === 1
        ? {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 't2 缺少负数边界处理',
              blocking_issues: [
                {
                  location: 't2/cases.txt:1',
                  issue: '未钳位负数',
                  impact: '越界',
                  fix: '使用 max(0, x)',
                  taskIds: ['t2'],
                  kind: 'logic',
                },
                { location: 't2/cases.txt:2', issue: '缺少边界校验', taskIds: ['t2'] },
              ],
              non_blocking: [],
              evidence: ['checked cases.txt'],
            }),
          }
        : {
            text: JSON.stringify({
              verdict: 'PASS',
              summary: '自动修复后全部通过',
              blocking_issues: [],
              non_blocking: [],
            evidence: ['cases.txt fixed'],
            }),
          };
    };

    const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl });
    const locked = await lockTestPlan(svc, {
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'auto-repair-loop',
        tasks: [
          { id: 't1', role: 'write', instruction: 'write base.json', outputs: [{ path: 'base.json', format: 'json' }] },
          { id: 't2', role: 'code', instruction: 'write boundary cases', outputs: [{ path: 'cases.txt', format: 'text' }] },
        ],
      },
    });
    const ran = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(ran.ok, true);

    const rev1 = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(rev1.verdict, 'BLOCK');

    const st = await svc.getStatus({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(st.reviewVerdict, 'BLOCK');
    assert.equal(st.blockingIssues.length, 2);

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

test('unchanged sandbox repair skips re-review and exposes live execution progress', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const release = Promise.withResolvers();
  let workerCalls = 0;
  let reviewCalls = 0;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async () => {
      const call = ++workerCalls;
      if (call === 4) await release.promise;
      return call % 2 ? sandboxToolReply(call, ['write_file', { path: 'out.txt', content: 'same bytes' }])
        : sandboxToolReply(call, smokeTestAction);
    },
    codexImpl: async () => {
      reviewCalls++;
      return reviewReply([{ location: 'out.txt:1', issue: 'check this result' }]);
    },
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'unchanged sandbox repair',
    tasks: [{ id: 'impl', role: 'code', instruction: 'Write a result', requireTest: true, outputs: [{ path: 'out.txt', format: 'text' }] }],
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  const gateFile = path.join(locked.runDir, 'review_gate.json');
  const originalGate = await readTestJson(gateFile);
  const evidenceFile = path.join(locked.runDir, 'tasks/impl/.sandbox_evidence.json');
  const evidenceHash = await hashFile(evidenceFile);
  await svc.executeRun({ ...args, isResume: true, autoReview: true, async: true });
  let finished;
  try {
    const running = await waitForDashboard(svc, args, (r) => r.execProgress?.verification.impl?.verifiedCount === 1);
    assert.equal(running.stage, 'RUNNING');
    assert.ok(running.execProgress.events.length <= 5);
    assert.ok(running.execProgress.events.some(({ action }) => action === 'impl · 已验证 1/1 份产物'));
    assert.equal(running.lastReviewSummary, 'review result');
    assert.deepEqual(running.lastBlockingIssues, ['check this result']);
  } finally {
    release.resolve();
    finished = await waitForDashboard(svc, args, (r) => !r.isInflight);
  }
  assert.equal(workerCalls, 4);
  assert.equal(reviewCalls, 1, 'no additional Stage 3 call');
  assert.equal(finished.stage, 'REVIEW_BLOCKED');
  assert.equal(finished.reviewRepairs, 1);
  assert.match(finished.lastError, /产物和测试证据均无变化.*跳过复审/);
  assert.equal((await readTestJson(path.join(locked.runDir, 'manifest.json'))).lastError, finished.lastError);
  const updatedGate = await readTestJson(gateFile);
  assert.deepEqual(updatedGate.blocking_issues, originalGate.blocking_issues);
  assert.equal(updatedGate.reviewedAt, originalGate.reviewedAt);
  assert.notEqual(updatedGate.sandboxEvidenceDigest, originalGate.sandboxEvidenceDigest);
  assert.notEqual(await hashFile(evidenceFile), evidenceHash, 'worker accounting changed even though test evidence did not');
});

test('automatic repair stops when reworded blockers still cover the same nodes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let workerCalls = 0;
  let reviewCalls = 0;
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: (url, init) => makeMockFetch({
      summary: 'updated', files: [{ path: 'out.txt', content: 'revision ' + ++workerCalls }],
    }).fetchImpl(url, init),
    codexImpl: async () => reviewReply([++reviewCalls === 1
      ? { location: 'out.txt:1', issue: 'Missing boundary case' }
      : { location: 'out.txt:17', issue: 'Edge input still needs coverage' }]),
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'stalled automatic repair',
    tasks: [{ id: 'impl', role: 'write', instruction: 'Write a result', outputs: [{ path: 'out.txt', format: 'text' }] }],
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  const result = await svc.executeRun({ ...args, isResume: true, autoReview: true, maxAutoRounds: 2 });
  assert.equal(result.stage, 'REVIEW_BLOCKED');
  assert.equal(result.autoRepairRounds, 1);
  assert.equal(result.review.blocking_issues[0].location, 'out.txt:17');
  assert.equal(workerCalls, 2);
  assert.equal(reviewCalls, 2);
  const manifest = await readTestJson(path.join(locked.runDir, 'manifest.json'));
  assert.equal(manifest.reviewRepairs, 1);
  assert.match(manifest.lastError, /阻断项未减少.*节点范围也未缩小/);
  assert.equal((await svc.getDashboardView(args)).run.lastError, manifest.lastError);
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/impl/out.txt'), 'utf8'), 'revision 2');
});

test('automatic routing asks for a responsible node when every blocker is unassigned', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const workerCalls = [];
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: (url, init) => {
      const id = /^TASK: (\S+)/m.exec(JSON.parse(init.body).messages[1].content)[1];
      workerCalls.push(id);
      return makeMockFetch({ summary: 'done', files: [{ path: `${id}.txt`, content: 'result' }] }).fetchImpl(url, init);
    },
    codexImpl: async () => reviewReply([{ location: 'unknown.txt:42', issue: 'Unassigned issue', taskIds: ['missing'] }]),
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'unassigned review issue',
    tasks: ['impl', 'peer'].map((id) => ({
      id, role: 'write', instruction: 'Write a result', outputs: [{ path: `${id}.txt`, format: 'text' }],
    })),
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  for (const auto of [{ autoRoute: true }, { autoReview: true }]) {
    await assert.rejects(svc.executeRun({ ...args, isResume: true, ...auto }), {
      code: 'EUNROUTEDREPAIR', message: /手动指定负责节点/,
    });
  }
  const blocked = (await svc.getDashboardView(args)).run;
  assert.equal(blocked.stage, 'REVIEW_BLOCKED');
  assert.deepEqual(blocked.suggestedRepairs, []);
  assert.equal(blocked.reviewRepairs, 0);
  assert.match(blocked.lastError, /手动指定负责节点/);
  assert.deepEqual([...workerCalls].sort(), ['impl', 'peer']);
  assert.equal((await svc.executeRun({ ...args, isResume: true,
    repairTasks: [{ id: 'impl', feedback: 'Resolve the unassigned issue' }],
  })).stage, 'EXECUTED');
  assert.equal(workerCalls.at(-1), 'impl');
  assert.equal(workerCalls.length, 3);
});

test('sandbox refreshes changed baselines and upstream inputs without losing unrelated edits', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = await fs.mkdtemp(path.join(ws, 'run-'));
  const sandbox = path.join(runDir, 'sandbox', 'impl');
  const files = ['orig.txt', 'keep.txt', 'up.txt'];
  const parts = (source, upstream, readOnly) => [
    ['workspace:orig.txt', source], ['workspace:keep.txt', 'keep = 0\n'],
    ['workspace:read.txt', readOnly], ['workspace:up.txt', upstream], ['task:parent:up.txt', upstream],
  ].map(([label, text]) => ({ label, text }));
  const opts = {
    task: { id: 'impl', role: 'code', instruction: 'Edit the files', outputs: files.map((p) => ({ path: p, format: 'text' })) },
    planName: 'input provenance', rootReal: await fs.realpath(ws), runDir, limits: DEFAULT_LIMITS,
  };
  let step = 0;
  await assert.rejects(runSandboxTask({
    ...opts, parts: parts('source = 0\n', 'up = 0\n', 'old'),
    endpoint: { baseUrl: 'https://mock.example', fetchImpl: async () => {
      if (++step === 1) return sandboxToolReply(step,
        ['write_file', { path: 'keep.txt', content: 'keep = 1\n' }],
        ['write_file', { path: 'up.txt', content: 'up = 1\n' }]);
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
        assert.match(messages.at(-1).content, /orig\.txt: output was not written/);
        assert.match(messages.at(-1).content, /up\.txt: output was not written/);
        return sandboxToolReply(step,
          ['write_file', { path: 'orig.txt', content: 'source = 3\n' }],
          ['write_file', { path: 'up.txt', content: 'up = 3\n' }]);
      }
      return sandboxToolReply(step);
    } },
  });
  assert.deepEqual(result.diffSummary.map((diff) => diff.change), ['modified', 'modified', 'modified']);
});

test('a paused repair resumes the same round, retains unchanged written outputs and keeps its ledger', async (t) => {
  const ws = await mkWorkspace();
  await fs.writeFile(path.join(ws, 'details.txt'), Array.from({ length: 60 }, (_, i) => `detail ${i}`).join('\n'));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const original = await fs.readFile(path.join(ws, 'src/orig.py'), 'utf8');
  await fs.writeFile(path.join(ws, 'src/orig.txt'), original);
  const resetBaseline = 'reset_value = 0\n';
  await fs.writeFile(path.join(ws, 'reset.txt'), resetBaseline);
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
    if (phase === 'initial' && calls === 2) return sandboxToolReply(calls, smokeTestAction);
    if (phase === 'repair') assert.match(prompt, /REVIEW REPAIR FEEDBACK:[\s\S]*adjust edge/);
    if (phase === 'resume') {
      assert.match(prompt, /RESUMED CHECKPOINT:/);
      assert.match(prompt, /REVIEW REPAIR FEEDBACK:[\s\S]*adjust edge/);
      if (calls === 54) {
        const feedback = messages.at(-1).content;
        assert.match(feedback, /reset\.txt: output was not written/);
        assert.doesNotMatch(feedback, /src\/orig\.py: output was not written/);
        return sandboxToolReply(calls, ['write_file', { path: 'reset.txt', content: 'reset_value = 2\n' }]);
      }
      return calls === 55 ? sandboxToolReply(calls, smokeTestAction) : sandboxToolReply(calls);
    }
    if (phase === 'repair') {
      if (calls === 3) return sandboxToolReply(calls, ['write_file', { path: 'src/orig.txt', content: original }]);
      if (calls === 23) return sandboxToolReply(calls, ['write_file', { path: 'reset.txt', content: 'reset_value = 1\n' }]);
      if (calls === 43) return sandboxToolReply(calls, ['write_file', { path: 'partial.txt', content: 'revision = 43\n' }]);
      return sandboxToolReply(calls, ['read_file', { path: 'details.txt', start_line: calls, end_line: calls }]);
    }
    return sandboxToolReply(calls,
      ['write_file', { path: 'src/orig.txt', content: original }],
      ['write_file', { path: 'reset.txt', content: 'reset_value = 1\n' }],
      ['write_file', { path: 'partial.txt', content: 'revision = ' + calls + '\n' }]);
  };
  const makeService = () => createFormationService({
    env: testEnv(ws), enableSandbox: true, fetchImpl,
    codexImpl: async () => ++reviews === 1
      ? reviewReply([{ location: 'partial.txt', issue: 'edge', fix: 'adjust edge', taskIds: ['impl', 'peer'] }])
      : reviewReply(),
  });
  const svc = makeService();
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'pause repair', tasks: [
      { ...SAMPLE_PLAN.tasks[0], requireTest: true, inputs: ['src/orig.txt', 'reset.txt', 'details.txt'].map((p) => ({ from: 'workspace', path: p })),
        outputs: ['src/orig.txt', 'partial.txt', 'reset.txt'].map((p) => ({ path: p, format: 'text' })) },
      { id: 'peer', role: 'write', instruction: 'Write peer output', outputs: [{ path: 'peer.txt', format: 'text' }] },
    ],
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  const manifestFile = path.join(locked.runDir, 'manifest.json');
  const stateFile = path.join(locked.runDir, 'state.json');
  const checkpoint = path.join(locked.runDir, 'sandbox/impl/.sandbox_checkpoint.json');
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  await Promise.all(['partial.txt', 'reset.txt'].map((p) => fs.unlink(path.join(locked.runDir, 'sandbox/impl', p))));
  phase = 'repair';
  const paused = await svc.executeRun({ ...args, isResume: true, autoReview: true, maxAutoRounds: 2 });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stage, 'PAUSED');
  assert.equal(paused.nodes.find((n) => n.id === 'impl').error.code, 'EPAUSED');
  assert.equal(paused.nodes.find((n) => n.id === 'impl').blockReason, 'PAUSED_BUDGET');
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
  await fs.writeFile(path.join(locked.runDir, 'sandbox/impl/reset.txt'), resetBaseline);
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

test('repair routing respects explicit ownership, limits ambiguous paths to candidate owners and retains routed issue slots', async (t) => {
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
      ...(n > 0 && { taskIds: ['a'] }),
    })),
  ];
  let reviews = 0;
  const workerCalls = new Map();
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: async (url, init) => {
      const id = /^TASK: (\S+)/m.exec(JSON.parse(init.body).messages[1].content)[1];
      const call = (workerCalls.get(id) || 0) + 1;
      workerCalls.set(id, call);
      return makeMockFetch({ summary: 'done', files: [{ path: outputs.get(id), content: 'complete ' + call }] }).fetchImpl(url, init);
    },
    codexImpl: async () => reviewReply(++reviews === 1 ? issues : [...issues].reverse()),
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    version: 1, name: 'routing boundaries',
    tasks: [...outputs].map(([id, p]) => ({ id, role: 'write', instruction: 'Write the artifact', outputs: [{ path: p, format: 'text' }] })),
  } });
  const args = { workspaceRoot: ws, runId: locked.runId };
  await svc.executeRun(args);
  await svc.reviewRun(args);
  const before = (await svc.getDashboardView(args)).run;
  const routed = new Map(before.suggestedRepairs.map((r) => [r.id, r.feedback]));
  assert.deepEqual([...routed.keys()], ['a', 'aa', 'calc', 'other']);
  assert.match(routed.get('calc'), /explicit owner only/);
  assert.match(routed.get('calc'), /fix exact owner/);
  assert.doesNotMatch(routed.get('aa'), /explicit owner only|fix exact owner/);
  assert.match(routed.get('aa'), /long qualified path[\s\S]*fix long path/);
  assert.match(routed.get('a'), /跨节点对齐: 关联 aa/);
  assert.match(routed.get('other'), /归属待核对.*ambiguous basename/);
  for (const [id, feedback] of routed) {
    assert.ok(feedback.length <= 3900);
    assert.ok(feedback.isWellFormed());
    assert.doesNotMatch(feedback, /shared fix 0/);
    if (id === 'a') assert.match(feedback, /shared fix 6/);
    else assert.doesNotMatch(feedback, /shared fix/);
  }

  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoReview: true, maxAutoRounds: 1.5 }), { code: 'EINVALIDARGS' });
  const coreLock = path.join(locked.runDir, 'lock');
  await fs.writeFile(coreLock, JSON.stringify({ pid: process.pid }));
  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoReview: true }), { code: 'ELOCKED' });
  const rolledBack = (await svc.getDashboardView(args)).run;
  assert.equal(rolledBack.reviewRepairs, 0);
  assert.equal(rolledBack.stage, 'REVIEW_BLOCKED');
  assert.equal(rolledBack.suggestedRepairs.length, 4);
  await fs.unlink(coreLock);

  const launched = await svc.executeRun({ ...args, isResume: true, autoRoute: true, autoReview: true, async: true });
  assert.equal(launched.stage, 'RUNNING');
  const finished = await waitForDashboard(svc, args, (r) => !r.isInflight);
  assert.equal(finished.stage, 'REVIEW_BLOCKED');
  assert.equal(finished.reviewRepairs, 1);
  for (const [id, calls] of workerCalls) assert.equal(calls, routed.has(id) ? 2 : 1, id);
  assert.equal(reviews, 2, 'reordered blocking issues must not trigger another round');
  assert.match(finished.lastError, /相同的阻断项/);

  const gateFile = path.join(locked.runDir, 'review_gate.json');
  const gate = await readTestJson(gateFile);
  gate.blocking_issues[0].taskIds = ['job-0'];
  await fs.writeFile(gateFile, JSON.stringify(gate));
  await assert.rejects(svc.executeRun({ ...args, isResume: true, autoRoute: true }), { code: 'ETAMPER' });
});

test('cancelling or closing an in-flight review cannot commit a late PASS', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let workerCalls = 0;
  let reviews = 0;
  let entered = Promise.withResolvers();
  let releaseReview = Promise.withResolvers();
  let aborted = Promise.withResolvers();
  const makeService = () => createFormationService({
    env: testEnv(ws), fetchImpl: (url, init) => makeMockFetch({
      summary: 'ok', files: [{ path: 'norm.txt', content: 'revision ' + ++workerCalls }],
    }).fetchImpl(url, init),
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
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
    ...SAMPLE_PLAN, tasks: [{ ...SAMPLE_PLAN.tasks[0], outputs: [{ path: 'norm.txt', format: 'text' }] }],
  } });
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
  assert.equal(reviewing.lastReviewSummary, 'review result');
  assert.deepEqual(reviewing.lastBlockingIssues, ['fix result']);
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

  core.state.dashRun = { ...run, stage: 'RUNNING', review: null,
    execProgress: { events: [{ action: 'impl · 已验证 1/1 份产物' }] },
    lastReviewSummary: '检查失败', lastBlockingIssues: ['<audit-marker>'],
  };
  const runningHtml = core.renderDashboardHtml();
  assert.match(runningHtml, /impl · 已验证 1\/1 份产物/);
  assert.match(runningHtml, /上轮审查：检查失败/);
  assert.match(runningHtml, /&lt;audit-marker&gt;/);
  assert.doesNotMatch(runningHtml, /<audit-marker/);

  core.state.dashRun = { ...run, suggestedRepairs: [], lastError: '请手动指定负责节点。' };
  const blockedHtml = core.renderDashboardHtml();
  assert.match(blockedHtml, /<strong>请手动指定负责节点。<\/strong>/);
  assert.match(blockedHtml, /btn-toggle-manual-repair/);
  assert.doesNotMatch(blockedHtml, /data-dash-act="auto-repair"/);
});

test('dashboard requires fresh confirmation or guidance for risky resumes and escapes its HTML', async () => {
  const source = await fs.readFile(new URL('ui/src/app.js', import.meta.url), 'utf8');
  const code = source.replace(/^import[\s\S]*?from '@modelcontextprotocol\/ext-apps';/, '')
    .replace(/^boot\(\)\.catch\([^\n]+$/m, '');
  const handlers = new Map();
  const bound = (id) => ({ addEventListener: (event, fn) => handlers.set(`${id}:${event}`, fn) });
  const button = { ...bound('resume'), dataset: { dashAct: 'resume' }, disabled: true };
  const root = {
    querySelector: () => button,
    querySelectorAll: (selector) => selector === '[data-dash-act]' ? [button] : [],
  };
  const fields = { app: root, 'dash-resume-guidance': bound('guidance'), 'dash-resume-confirm': bound('confirm') };
  const requests = [];
  let run;
  const core = vm.runInNewContext(code + '\n({state, refreshDashboard, renderDashboardHtml, runIntervention});', {
    AbortController,
    document: { getElementById: (id) => fields[id] || null, addEventListener() {} },
    App: class {
      async callServerTool(request) {
        if (request.name === 'formation_dashboard_get') {
          return { structuredContent: { workspaceRoot: 'C:/one', run: structuredClone(run) } };
        }
        requests.push(request);
        return { structuredContent: { ok: true, async: true, stage: 'RUNNING' } };
      }
    },
  });
  const marker = '</textarea><audit-marker>';
  const setRun = (stage, blockReason, diagnostics) => ({
    runId: 'same', stage, isActive: true, name: 'resume',
    nodes: [{ id: 'impl', status: 'paused', blockReason, diagnostics, verification: { verifiedCount: 5, totalOutputs: 7 } }],
  });
  for (const [stage, blockReason, diag] of [
    ['PAUSED', 'BLOCKED_PLAN', { pauseCount: 2 }],
    ['FAILED', 'BLOCKED_STALLED', { totalRoundsUsed: 100 }],
    ['FAILED', 'BLOCKED_ENVIRONMENT', { triage: { verdict: 'STUCK_ENVIRONMENT', reason: marker } }],
  ]) {
    run = setRun(stage, blockReason, diag);
    await core.refreshDashboard(false);
    const html = core.renderDashboardHtml();
    assert.match(html, /已验证 5\/7/);
    assert.ok(html.includes(blockReason));
    assert.match(html, /class="btn btn-sm" data-dash-act="resume" disabled/);
    assert.ok(html.indexOf('dash-resume-confirm') > html.indexOf('node-list'));
    assert.doesNotMatch(html, /<audit-marker/);
    await core.runIntervention('resume');
    assert.equal(requests.length, 0);
  }
  handlers.get('guidance:input')({ target: { value: '  ' } });
  assert.equal(button.disabled, true);
  handlers.get('confirm:change')({ target: { checked: true } });
  assert.equal(button.disabled, false);
  await core.runIntervention('resume');
  assert.equal(requests[0].name, 'formation_resume');
  assert.equal(requests[0].arguments.guidance, undefined);
  assert.equal(requests[0].arguments.approveBlocked, true);
  assert.equal(core.state.dashResumeConfirmed, false);
  await core.runIntervention('resume');
  assert.equal(requests.length, 1);

  handlers.get('guidance:input')({ target: { value: ` ${marker} ` } });
  assert.equal(button.disabled, false);
  const guidedHtml = core.renderDashboardHtml();
  assert.match(guidedHtml, /&lt;\/textarea&gt;&lt;audit-marker&gt;/);
  assert.doesNotMatch(guidedHtml, /<audit-marker/);
  await core.runIntervention('resume');
  assert.equal(requests[1].arguments.guidance, marker);
  assert.equal(core.state.dashResumeGuidance, '');

  run = setRun('PAUSED', 'PAUSED_BUDGET', { pauseCount: 1, totalRoundsUsed: 50 });
  await core.refreshDashboard(false);
  const normal = core.renderDashboardHtml();
  assert.match(normal, /class="btn btn-sm btn-primary" data-dash-act="resume"\s*>/);
  assert.doesNotMatch(normal, /dash-resume-confirm/);

  run = setRun('BLOCKED_BUDGET_EXHAUSTED', 'BLOCKED_BUDGET_EXHAUSTED', null);
  await core.refreshDashboard(false);
  const terminal = core.renderDashboardHtml();
  assert.match(terminal, /累计预算已用尽.*增量重锁/);
  assert.doesNotMatch(terminal, /data-dash-act="resume"/);
  await core.runIntervention('resume');
  assert.equal(requests.length, 2);

  run.canSealBudget = true;
  await core.refreshDashboard(false);
  assert.match(core.renderDashboardHtml(), /data-dash-act="resume"[^>]*>[\s\S]*封存已验齐产物/);
  await core.runIntervention('resume');
  assert.equal(requests[2].name, 'formation_resume');
  assert.equal(requests[2].arguments.guidance, undefined);

  const packaged = await fs.readFile(new URL('ui/settings.html', import.meta.url), 'utf8');
  assert.ok(packaged.includes('app.js sha256=' + createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex')));
  assert.equal([...packaged.matchAll(/<\/?script(?=[\s/>])/gi)].length, 2);
  const script = /<script>([\s\S]+)<\/script>/i.exec(packaged)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /seededFrom/);
  assert.match(script, /\\u5E26\\u5E95\\u7A3F\\u4FEE\\u8BA2/i);
  assert.match(script, /dash-resume-confirm/);
  assert.match(script, /BLOCKED_BUDGET_EXHAUSTED/);
  assert.match(script, /dashResumeConfirmed/);
  assert.match(script, /execProgress/);
  assert.match(script, /lastBlockingIssues/);
});

test('dashboard recovers interrupted execution and review without exposing a partial gate', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const fetched = makeMockFetch({ summary: 'ok', files: [{ path: 'norm.py', content: 'def normalize(s): return s\n' }] });
  let reply = reviewReply([{ location: 'norm.py', issue: 'review issue' }]);
  const svc = createFormationService({ env: testEnv(ws), fetchImpl: fetched.fetchImpl, codexImpl: async () => reply });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: SAMPLE_PLAN });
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
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: {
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
    '    out = os.path.join(os.environ["FORMATION_TEST_OUTPUT_DIR"], "test_zh.png")',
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
      requireTest: true,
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
                    { id: 'c2', type: 'function', function: { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['-c', 'open("../escape.txt","w").write("x")'] }) } },
                    { id: 'c3', type: 'function', function: { name: 'run_test', arguments: JSON.stringify({ command: 'python', args: ['plot.py'] }) } },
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
  const [escapeLog, mplLog] = res.testLogs;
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
    const locked = await lockTestPlan(svc, {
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
      'import os, warnings, plot_kit, docx_kit, metrics_kit',
      'out_dir = os.path.join(os.environ["FORMATION_TEST_OUTPUT_DIR"], "out")',
      'with warnings.catch_warnings(record=True) as w:',
      '    warnings.simplefilter("always")',
      '    fig, ax = plot_kit.create_figure(width_cm=15.0, height_cm=6.5)',
      '    ax.plot([1, 2, 4], [10.0, 7.5, 6.2], color=plot_kit.OKABE_ITO[0], marker="o", label="TensorRT")',
      '    plot_kit.style_axes(ax, xlabel="批量大小", ylabel="单帧耗时 / ms", panel_label="(a)")',
      '    ax.legend(frameon=False)',
      '    png, pdf = plot_kit.save_figure(fig, out_dir=out_dir, stem="fig1")',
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
      'docx_kit.add_figure(doc, image_path=png, caption_text="测试图", width_cm=15.0, seq_num=1)',
      'docx_kit.add_three_line_table(doc, ["批量", "耗时 / ms"], [["1", metrics_kit.round_half_up(156.25, 1)]], caption_text="测试表", seq_num=1)',
      'docx_kit.add_markdown_body(doc, md_text="一段文字")',
      'assert metrics_kit.pct_change(baseline=10, current=15)["pct"] == 50',
      'doc.save(os.path.join(out_dir, "test.docx"))',
      'print("KIT_OK", metrics_kit.round_half_up(156.25, 1), chk["label"])',
    ].join('\n') + '\n';

    let step = 0;
    const res = await runSandboxTask({
      task: {
        id: 'kit-test',
        role: 'code',
        instruction: 'use plot_kit and docx_kit',
        requireTest: true,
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

test('sandbox run_test allows os.devnull and resolved devnull writes without sandbox denial', async () => {
  const ws = await mkWorkspace();
  try {
    const runDir = path.join(ws, '.formation', 'runs', 'devnull-test');
    await fs.mkdir(runDir, { recursive: true });
    let step = 0;
    const script = [
      'import os',
      'with open(os.devnull, "w", encoding="utf-8") as f:',
      '    f.write("ok1\\n")',
      'resolved = os.path.realpath(os.devnull)',
      'with open(resolved, "w", encoding="utf-8") as f:',
      '    f.write("ok2\\n")',
      'print("DEVNULL_OK")',
      '',
    ].join('\n');
    const res = await runSandboxTask({
      task: { id: 'devnull', role: 'code', instruction: 'test devnull', requireTest: true, outputs: [{ path: 'check.py', format: 'python' }] },
      planName: 'devnull-plan',
      rootReal: await fs.realpath(ws),
      runDir,
      parts: [],
      limits: { ...DEFAULT_LIMITS, maxCalls: 10 },
      endpoint: {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'mock',
        fetchImpl: async () => {
          step += 1;
          if (step === 1) return sandboxToolReply(step, ['write_file', { path: 'check.py', content: script }]);
          if (step === 2) return sandboxToolReply(step, ['run_test', { command: 'python', args: ['check.py'] }]);
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }] }),
          };
        },
      },
    });
    assert.equal(res.testLogs[0].exitCode, 0, `devnull script failed: ${res.testLogs[0].stderr}`);
    assert.match(res.testLogs[0].stdout, /DEVNULL_OK/);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('promote_artifact copies generated scratch file to declared output and rejects escapes or undeclared targets', async () => {
  const ws = await mkWorkspace();
  try {
    const runDir = path.join(ws, '.formation', 'runs', 'promote-test');
    await fs.mkdir(runDir, { recursive: true });
    const toolErrors = [];
    let step = 0;
    const genCode = [
      'import os',
      'out_dir = os.path.join(os.environ["FORMATION_TEST_OUTPUT_DIR"], "final")',
      'os.makedirs(out_dir, exist_ok=True)',
      'with open(os.path.join(out_dir, "table.csv"), "w", encoding="utf-8", newline="\\n") as f:',
      '    f.write("id,val\\n1,42.5\\n2,99.0\\n")',
      'print("GENERATED")',
      '',
    ].join('\n');
    const res = await runSandboxTask({
      task: {
        id: 'prom',
        role: 'code',
        instruction: 'generate csv in scratch and promote it',
        outputs: [
          { path: 'gen.py', format: 'python' },
          { path: 'outputs/table.csv', format: 'text' },
        ],
      },
      planName: 'promote-plan',
      rootReal: await fs.realpath(ws),
      runDir,
      parts: [],
      limits: { ...DEFAULT_LIMITS, maxCalls: 16 },
      endpoint: {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'mock',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          for (const m of body.messages) {
            if (m.role === 'tool' && typeof m.content === 'string' && m.content.includes('"error"')) {
              toolErrors.push(JSON.parse(m.content).error);
            }
          }
          step += 1;
          if (step === 1) return sandboxToolReply(step, ['write_file', { path: 'gen.py', content: genCode }]);
          if (step === 2) return sandboxToolReply(step, ['run_test', { command: 'python', args: ['gen.py'] }]);
          if (step === 3) {
            return sandboxToolReply(
              step,
              ['promote_artifact', { from_path: 'gen.py', to_path: 'outputs/table.csv' }],
              ['promote_artifact', { from_path: '.sandbox-tests/final/table.csv', to_path: 'undeclared.csv' }],
            );
          }
          return sandboxToolReply(step, ['promote_artifact', { from_path: '.sandbox-tests/final/table.csv', to_path: 'outputs/table.csv' }]);
        },
      },
    });
    assert.equal(res.files.get('outputs/table.csv')?.content, 'id,val\n1,42.5\n2,99.0\n');
    assert.ok(toolErrors.some((e) => /Source path must be inside \.sandbox-tests\//i.test(e)));
    assert.ok(toolErrors.some((e) => /not a declared output/i.test(e)));
    assert.equal(res.stats.toolCounts.promote_artifact, 3);
    assert.ok(res.stats.avgToolsPerRound > 1);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('compactMessages drops payload below target budget while keeping system, initial user, and latest exchange', () => {
  const messages = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'INITIAL TASK' },
  ];
  for (let i = 1; i <= 10; i++) {
    messages.push({
      role: 'assistant',
      content: null,
      reasoning_content: 'R'.repeat(6000),
      tool_calls: [{ id: `tc-${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `f${i}.py` }) } }],
    });
    messages.push({
      role: 'tool',
      tool_call_id: `tc-${i}`,
      content: JSON.stringify({ text: 'X'.repeat(8000) }),
    });
  }
  const before = Buffer.byteLength(JSON.stringify(messages));
  const target = Math.floor(before * 0.55);
  compactMessages(messages, target);
  const after = Buffer.byteLength(JSON.stringify(messages));
  assert.ok(after <= target, `expected compacted size ${after} <= ${target}`);
  assert.equal(messages[0].content, 'SYSTEM PROMPT');
  assert.equal(messages[1].content, 'INITIAL TASK');
  assert.equal(messages[messages.length - 1].tool_call_id, 'tc-10');
});

test('sandbox stall early-stops on repeated sandbox denials, saves scratch inventory + rule triage fallback, and injects handoff on resume', async () => {
  const ws = await mkWorkspace();
  try {
    const runDir = path.join(ws, '.formation', 'runs', 'triage-test');
    await fs.mkdir(runDir, { recursive: true });
    let step = 0;
    const denyScript = 'open("forbidden_root.txt", "w").write("no")\n';
    await assert.rejects(
      runSandboxTask({
        task: { id: 'triage', role: 'code', instruction: 'produce out.txt', outputs: [{ path: 'out.txt', format: 'text' }] },
        planName: 'triage-plan',
        rootReal: await fs.realpath(ws),
        runDir,
        parts: [],
        limits: { ...DEFAULT_LIMITS, maxCalls: 20 },
        endpoint: {
          baseUrl: 'https://mock.local/v1',
          apiKey: 'k',
          model: 'mock',
          fetchImpl: async () => {
            step += 1;
            if (step === 1) return sandboxToolReply(step, ['write_file', { path: '.sandbox-tests/bad.py', content: denyScript }]);
            return sandboxToolReply(step, ['run_test', { command: 'python', args: ['.sandbox-tests/bad.py'] }]);
          },
        },
        triageEndpoint: {
          baseUrl: 'https://triage.invalid/v1',
          apiKey: 'k',
          model: 'triage-mock',
          fetchImpl: async () => { throw new Error('network down'); },
        },
      }),
      (err) => {
        assert.equal(err.code, 'EACCEPT');
        assert.equal(err.diagnostics?.pauseCount, 1);
        assert.equal(err.diagnostics?.totalRoundsUsed, 4);
        assert.equal(err.diagnostics?.triage?.verdict, 'STUCK_ENVIRONMENT');
        assert.equal(err.diagnostics?.triage?.source, 'rule');
        assert.ok(err.diagnostics?.scratchFileCount >= 1);
        return true;
      },
    );

    let sawResumeContext = '';
    step = 0;
    const resumed = await runSandboxTask({
      task: { id: 'triage', role: 'code', instruction: 'produce out.txt', outputs: [{ path: 'out.txt', format: 'text' }] },
      planName: 'triage-plan',
      rootReal: await fs.realpath(ws),
      runDir,
      parts: [],
      limits: { ...DEFAULT_LIMITS, maxCalls: 20 },
      isResume: true,
      humanGuidance: 'Write directly via write_file or promote_artifact.',
      endpoint: {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        model: 'mock',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          if (!sawResumeContext) sawResumeContext = body.messages[1].content;
          step += 1;
          if (step === 1) return sandboxToolReply(step, ['write_file', { path: 'out.txt', content: 'ok\n' }]);
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Fixed.' } }] }),
          };
        },
      },
    });
    assert.match(sawResumeContext, /RESUMED CHECKPOINT:/);
    assert.match(sawResumeContext, /\.sandbox-tests\/bad\.py/);
    assert.match(sawResumeContext, /HUMAN GUIDANCE/);
    assert.match(sawResumeContext, /promote_artifact/);
    assert.equal(resumed.stats.totalRoundsUsed, 5);
    assert.equal(resumed.stats.pauseCount, 1);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('formation_resume forwards human guidance to sandbox without consuming reviewRepairs', async () => {
  const ws = await mkWorkspace();
  try {
    let phase = 1;
    let sawGuidance = '';
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      const userText = body.messages[1]?.content || '';
      if (phase === 1) {
        if (body.messages.length === 2) {
          return sandboxToolReply(1, ['write_file', { path: '.sandbox-tests/bad.py', content: 'open("bad.txt", "w").write("x")\n' }]);
        }
        return sandboxToolReply(body.messages.length, ['run_test', { command: 'python', args: ['.sandbox-tests/bad.py'] }]);
      }
      if (!sawGuidance) sawGuidance = userText;
      if (body.messages.length === 2) {
        return sandboxToolReply(1, ['write_file', { path: 'out.py', content: 'x = 1\n' }]);
      }
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done with guidance.' } }] }),
      };
    };

    const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl: async () => reviewReply() });
    const locked = await lockTestPlan(svc, {
      workspaceRoot: ws,
      plan: {
        version: 1,
        name: 'guidance-test',
        tasks: [{ id: 't1', role: 'code', instruction: 'write out.py', outputs: [{ path: 'out.py', format: 'python' }] }],
      },
    });

    const first = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId, enableSandbox: true });
    assert.equal(first.ok, false);
    const dashBefore = await svc.getDashboardView({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(dashBefore.run.reviewRepairs, 0);
    assert.equal(dashBefore.run.nodes[0].diagnostics?.triage?.verdict, 'STUCK_ENVIRONMENT');

    phase = 2;
    const resumed = await svc.executeRun({
      workspaceRoot: ws,
      runId: locked.runId,
      isResume: true,
      enableSandbox: true,
      guidance: 'Do not write to root from Python; write out.py via write_file.',
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.stage, 'EXECUTED');
    assert.match(sawGuidance, /HUMAN GUIDANCE/);
    assert.match(sawGuidance, /Do not write to root from Python/);
    const dashAfter = await svc.getDashboardView({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(dashAfter.run.reviewRepairs, 0);
    assert.equal(dashAfter.run.nodes[0].diagnostics, null);
    assert.ok(dashAfter.run.nodes[0].sandboxStats?.totalRoundsUsed >= 5);
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

const acceptanceEndpoint = (fetchImpl) => ({
  baseUrl: 'https://sandbox.mock/v1', apiKey: 'test', model: 'mock', fetchImpl,
});
const acceptanceRoles = Object.fromEntries(['code', 'write', 'research', 'figure', 'review']
  .map((role) => [role, { provider: 'mock', model: 'mock' }]));
const successfulTest = { exitCode: 0, stdout: '', stderr: '' };
const testAction = ['run_test', { command: 'python', args: ['simulate.py'] }];

test('acceptance A: host collects five CSVs from one batch and commits after two Markdown writes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/acceptance-a');
  const csvs = Array.from({ length: 5 }, (_, i) => ({
    path: 'results/table-' + i + '.csv', format: 'text', mustContain: ['value'],
    fromScratch: 'final/table-' + i + '.csv',
  }));
  const plan = { version: 1, name: 'Rerun simulation', tasks: [{
    id: 'rerun', role: 'code', instruction: 'Run the simulation and document the results.',
    outputs: [...csvs, ...['summary.md', 'method.md'].map((p) => ({ path: p, mustContain: ['#'], presentationOnly: true }))],
  }] };
  let requests = 0;
  let runs = 0;
  const result = await runPlan(plan, {
    root: ws, runDir, roles: acceptanceRoles, generate: () => assert.fail('Expected sandbox execution'),
    sandboxRunner: (opts) => runSandboxTask({
      ...opts,
      executeTest: async (sandbox, _command, _args, _signal, batch) => {
        runs++;
        const batchDir = path.join(sandbox, batch);
        assert.deepEqual(await fs.readdir(batchDir), []);
        await fs.mkdir(path.join(batchDir, 'final'));
        for (const [i, output] of csvs.entries()) {
          await fs.writeFile(path.join(batchDir, output.fromScratch), 'value\n' + i + '\n');
        }
        return successfulTest;
      },
      endpoint: acceptanceEndpoint(async (_url, { body }) => {
        ++requests;
        if (requests === 1) return sandboxToolReply(requests, testAction);
        assert.equal(requests, 2, 'The host must finish without another model request');
        const testResult = JSON.parse(JSON.parse(body).messages.at(-1).content);
        assert.deepEqual(testResult.collected, csvs.map((o) => o.path));
        assert.deepEqual(testResult.verification, { verifiedCount: 5, touchedCount: 5, totalOutputs: 7, testPassed: true });
        const state = await readTestJson(path.join(runDir, 'state.json'));
        assert.equal(state.nodes.rerun.verification.verifiedCount, 5);
        assert.deepEqual(state.nodes.rerun.outputs, []);
        return sandboxToolReply(requests,
          ['write_file', { path: 'summary.md', content: '# Summary\n' }],
          ['write_file', { path: 'method.md', content: '# Method\n' }]);
      }),
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(requests, 2);
  assert.equal(runs, 1);
  assert.equal(result.nodes[0].verification.verifiedCount, 7);
  const evidence = await readTestJson(path.join(runDir, 'tasks/rerun/.sandbox_evidence.json'));
  assert.equal(evidence.stats.toolCounts.promote_artifact, 0);
  assert.equal(evidence.stats.toolCounts.write_file, 2);
  for (const [i, output] of csvs.entries()) {
    assert.equal(await fs.readFile(path.join(runDir, 'tasks/rerun', output.path), 'utf8'), 'value\n' + i + '\n');
  }
});

test('acceptance B: interrupted generation and publishing recover only candidates from the current version', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/acceptance-b');
  const checkpointPath = path.join(runDir, 'sandbox/rerun/.sandbox_checkpoint.json');
  const publishedDoc = path.join(runDir, 'tasks/rerun/summary.md');
  const inputFile = path.join(ws, '_work/spec.md');
  const plan = { version: 1, name: 'Batch recovery', tasks: [{
    id: 'rerun', role: 'code', instruction: 'Generate one table and describe it.',
    inputs: [{ from: 'workspace', path: '_work/spec.md' }],
    outputs: [{ path: 'table.csv', fromScratch: 'table.csv', mustContain: ['value'] }, { path: 'summary.md', presentationOnly: true }],
  }, {
    id: 'downstream', role: 'write', instruction: 'Read both results.', dependsOn: ['rerun'],
    inputs: ['table.csv', 'summary.md'].map((p) => ({ from: 'task', task: 'rerun', path: p })),
    outputs: [{ path: 'downstream.txt' }],
  }] };
  let phase = 'generate';
  let requests = 0;
  let downstream = 0;
  const batches = [];
  const options = {
    root: ws, runDir, roles: acceptanceRoles,
    generate: async () => {
      downstream++;
      return { text: JSON.stringify({ summary: '', files: [{ path: 'downstream.txt', content: 'done' }] }) };
    },
    sandboxRunner: (opts) => runSandboxTask({
      ...opts,
      executeTest: async (sandbox, _command, _args, _signal, batch) => {
        batches.push(batch);
        assert.deepEqual(await fs.readdir(path.join(sandbox, batch)), []);
        if (phase === 'generate') await fs.writeFile(path.join(sandbox, batch, 'table.csv'), 'value\nold\n');
        return successfulTest;
      },
      endpoint: acceptanceEndpoint(async (_url, { body }) => {
        requests++;
        const messages = JSON.parse(body).messages;
        if (phase === 'generate') {
          if (requests === 1) return sandboxToolReply(requests, testAction);
          return new Response('Interrupted after generation', { status: 400 });
        }
        if (phase === 'publish') {
          assert.match(messages[1].content, /RESUMED CHECKPOINT/);
          assert.match(messages[1].content, /table\.csv/);
          // Force a failure after the first declared output is written.
          await fs.mkdir(publishedDoc, { recursive: true });
          return sandboxToolReply(requests, ['write_file', { path: 'summary.md', content: '# Old result\n' }]);
        }
        if (phase === 'recover') assert.fail('Verified outputs must recover without another model call');
        assert.doesNotMatch(messages[1].content, /RESUMED SANDBOX PROGRESS/);
        if (messages.length === 2) {
          return sandboxToolReply(requests,
            ['promote_artifact', { from_path: batches[0] + '/table.csv', to_path: 'table.csv' }],
            testAction, ['write_file', { path: 'summary.md', content: '# New result\n' }]);
        }
        assert.match(messages.find((message) => message.role === 'tool').content, /managed by the host/);
        const testResult = messages.find((message) => message.role === 'tool' && JSON.parse(message.content).verification);
        assert.equal(JSON.parse(testResult.content).verification.verifiedCount, 0);
        return new Response('No current table was generated', { status: 400 });
      }),
    }),
  };
  assert.equal((await runPlan(plan, options)).ok, false);
  const original = await readTestJson(checkpointPath);
  assert.equal(original.version, 2);
  assert.equal(original.verifiedCount, 1);
  assert.ok(original.verified['table.csv'].sha256);
  assert.equal(original.budget.calls, 2);

  phase = 'publish';
  const interrupted = await runPlan(plan, options);
  assert.equal(interrupted.ok, false);
  assert.deepEqual(interrupted.nodes[0].outputs, []);
  assert.equal(downstream, 0);
  assert.equal((await readTestJson(checkpointPath)).verifiedCount, 2);
  await fs.rmdir(publishedDoc);
  phase = 'recover';
  const recovered = await runPlan(plan, options);
  assert.equal(recovered.ok, true, JSON.stringify(recovered.nodes));
  assert.equal(downstream, 1);
  assert.equal(requests, 3);
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/rerun/table.csv'), 'utf8'), 'value\nold\n');

  await fs.writeFile(inputFile, 'new input');
  phase = 'new-version';
  const stale = await runPlan(plan, options);
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.nodes[0].outputs, []);
  assert.equal(downstream, 1);
  assert.equal(batches.length, 2);
  assert.notEqual(batches[0], batches[1]);
  const checkpoint = await readTestJson(checkpointPath);
  assert.notEqual(checkpoint.generation, original.generation);
  assert.equal(checkpoint.verified['table.csv'], undefined);

  for (const mode of ['cancel', 'timeout']) {
    const controller = new AbortController();
    let turn = 0;
    const task = { ...plan.tasks[0], id: mode };
    await assert.rejects(runSandboxTask({
      task, planName: plan.name, rootReal: await fs.realpath(ws), runDir, signal: controller.signal,
      limits: { ...DEFAULT_LIMITS, callTimeoutMs: 100 },
      executeTest: async (sandbox, _command, _args, _signal, batch) => {
        await fs.writeFile(path.join(sandbox, batch, 'table.csv'), 'value\ncurrent\n');
        return successfulTest;
      },
      endpoint: acceptanceEndpoint(async () => {
        if (++turn === 1) return sandboxToolReply(turn, testAction);
        if (mode === 'cancel') controller.abort({ code: 'ECANCEL', message: 'Stopped after generation' });
        return new Promise((resolve) => setTimeout(() => resolve(sandboxToolReply(turn)), 200));
      }),
    }), { code: mode === 'cancel' ? 'ECANCEL' : 'ETIMEOUT_CALL' });
    const saved = await readTestJson(path.join(runDir, 'sandbox', mode, '.sandbox_checkpoint.json'));
    assert.equal(saved.verifiedCount, 1);
    assert.equal(saved.lastTestPassed, true);
    assert.equal(saved.totalRoundsUsed, 2);
  }
});

test('acceptance C: host stops redundant testing, plan lock rejects path conflicts, and MCP gates blocked resumes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = await fs.mkdtemp(path.join(ws, 'rerun-'));
  let requests = 0;
  let runs = 0;
  const completed = await runSandboxTask({
    task: { id: 'impl', role: 'code', instruction: 'Deliver checked content', requireTest: true,
      outputs: [{ path: 'result.txt', format: 'text', mustContain: ['verified'] }] },
    planName: 'Early acceptance', rootReal: await fs.realpath(ws), runDir, limits: DEFAULT_LIMITS,
    executeTest: async () => { runs++; return successfulTest; },
    endpoint: acceptanceEndpoint(async () => {
      requests++;
      return requests === 1 ? sandboxToolReply(requests, ['write_file', { path: 'result.txt', content: 'verified\n' }])
        : sandboxToolReply(requests, testAction);
    }),
  });
  assert.equal(completed.verification.testPassed, true);
  assert.equal(requests, 2);
  assert.equal(runs, 1);

  let workerCalls = 0;
  let recover = false;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async () => {
      workerCalls++;
      if (!recover) return sandboxToolReply(workerCalls, ['list_files', { dir: '' }]);
      return workerCalls === 7 ? sandboxToolReply(workerCalls, ['write_file', { path: 'result.txt', content: 'done' }])
        : sandboxToolReply(workerCalls);
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  startStdioServer({ svc, input, output });
  const responses = output[Symbol.asyncIterator]();
  t.after(() => { input.destroy(); output.destroy(); });
  let id = 0;
  async function call(name, args) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const { value } = await responses.next();
    const response = JSON.parse(value.toString('utf8'));
    assert.equal(response.id, id);
    return response.result;
  }
  const task = { id: 'impl', role: 'code', instruction: 'Deliver the file.', outputs: [{ path: 'result.txt' }] };
  const conflict = await call('formation_plan_lock', { workspaceRoot: ws, plan: {
    version: 1, name: 'Conflict', tasks: [{ ...task, outputs: [{ path: 'compute_est/Summary.md' }, { path: 'COMPUTE_EST' }] }],
  } });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /file\/directory output conflict/);
  const locked = await call('formation_plan_lock', {
    workspaceRoot: ws, userGoal: '完成交付物。', plan: { version: 1, name: 'Direct resume gate', tasks: [task] },
  });
  const { runId, runDir: lockedDir } = locked.structuredContent;
  const args = { workspaceRoot: ws, runId };
  assert.equal((await call('formation_run', args)).structuredContent.nodes[0].blockReason, 'BLOCKED_STALLED');
  const statePath = path.join(lockedDir, 'state.json');
  const state = await readTestJson(statePath);
  assert.equal(workerCalls, 6);
  for (const blockReason of ['BLOCKED_STALLED', 'BLOCKED_PLAN', 'BLOCKED_ENVIRONMENT']) {
    state.nodes.impl.blockReason = blockReason;
    const bytes = JSON.stringify(state);
    await fs.writeFile(statePath, bytes);
    const refused = await call('formation_resume', { ...args, async: true });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.error.code, 'ERESUMEBLOCKED');
    assert.equal(refused.structuredContent.blockers[0].blockReason, blockReason);
    assert.equal(refused.structuredContent.blockers[0].verification.verifiedCount, 0);
    assert.equal(await fs.readFile(statePath, 'utf8'), bytes);
    assert.equal(workerCalls, 6);
  }
  const wrongGuidance = await call('formation_resume', { ...args, guidance: { another: 'Retry' } });
  assert.equal(wrongGuidance.isError, true);
  recover = true;
  assert.equal((await call('formation_resume', { ...args, approveBlocked: true })).structuredContent.stage, 'EXECUTED');
  assert.equal(workerCalls, 7);
});

test('mapped outputs require the latest complete passing batch and the final parameter revision', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'revision-tests');
  await fs.mkdir(runDir);
  const action = (name) => ['run_test', { command: 'python', args: [name + '.py'] }];
  const write = (file, content) => ['write_file', { path: file, content }];
  const outputs = [{ path: 'table.csv', format: 'text', fromScratch: 'table.csv', mustContain: ['value'] },
    { path: 'case.md', format: 'text' }];
  for (const scenario of ['failed-batch', 'changed-markdown', 'different-command', 'changed-input', 'legacy-batch']) {
    const task = { id: scenario, role: 'code', instruction: 'Generate and verify the table', outputs };
    if (scenario === 'different-command') task.testCommand = { command: 'python', args: ['combined.py'] };
    let calls = 0;
    const options = {
      task, runDir, rootReal: await fs.realpath(ws), planName: 'revision binding', limits: DEFAULT_LIMITS,
      parts: [{ label: 'workspace:settings.ini', text: 'value=5' }],
      executeTest: async (sandbox, _command, [script], _signal, batch) => {
        if (script === 'residual.py') return { ...successfulTest, exitCode: 1, stderr: 'Residual outside tolerance' };
        if (script !== 'smoke.py') {
          const value = await fs.readFile(path.join(sandbox, 'case.md'), 'utf8');
          await fs.writeFile(path.join(sandbox, batch, 'table.csv'), 'value\n' + value + '\n');
        }
        return successfulTest;
      },
      endpoint: acceptanceEndpoint(async (_url, { body }) => {
        const messages = JSON.parse(body).messages;
        if (++calls === 1) {
          const finalActions = {
            'failed-batch': [action('residual'), action('smoke')],
            'changed-markdown': [write('case.md', 'new')],
            'different-command': [action('alternate')],
            'changed-input': [],
            'legacy-batch': [],
          };
          if (scenario === 'changed-input' || scenario === 'legacy-batch') {
            return sandboxToolReply(calls, write('case.md', 'old'), action('combined'), write('case.md', 'old'));
          }
          return sandboxToolReply(calls, write('case.md', 'old'), action('combined'), ...finalActions[scenario]);
        }
        const lastTest = messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content)).findLast((r) => r.verification);
        if (scenario === 'failed-batch') {
          assert.equal(lastTest.exitCode, 0);
          assert.equal(lastTest.verification.testPassed, false);
          assert.match(lastTest.collectionErrors[0].error, /current test batch/);
        }
        return new Response('Stop before retrying', { status: 400 });
      }),
    };
    if (scenario === 'changed-input' || scenario === 'legacy-batch') {
      const completed = await runSandboxTask(options);
      assert.equal(completed.files.get('table.csv').content, 'value\nold\n');
      const checkpointPath = path.join(runDir, 'sandbox', scenario, '.sandbox_checkpoint.json');
      if (scenario === 'legacy-batch') {
        const checkpoint = await readTestJson(checkpointPath);
        delete checkpoint.testBinding;
        await fs.writeFile(checkpointPath, JSON.stringify(checkpoint));
      } else {
        options.parts = [{ label: 'workspace:settings.ini', text: 'value=7' }];
      }
      await assert.rejects(runSandboxTask({
        ...options, isResume: true,
        endpoint: acceptanceEndpoint(async () => new Response('A fresh batch is required', { status: 400 })),
      }), (e) => e.diagnostics.testPassed === false && e.diagnostics.verifiedCount < 2);
      continue;
    }
    await assert.rejects(runSandboxTask(options), (e) => e.diagnostics.testPassed === false && e.diagnostics.verifiedCount === 1);
    assert.equal(calls, 2);
    const checkpoint = await readTestJson(path.join(runDir, 'sandbox', scenario, '.sandbox_checkpoint.json'));
    assert.equal(checkpoint.testBinding, null);
    assert.equal(checkpoint.verified['table.csv'], undefined);
  }
});

test('specPath rejects unsafe files at lock and review, and hanging spec I/O has a deadline', { timeout: 5000 }, async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const plan = { version: 1, name: 'Spec validation', tasks: [
    { id: 'draft', role: 'research', instruction: 'Produce a text artifact', outputs: [{ path: 'out.txt' }] },
  ] };
  const spec = path.join(ws, '_work', 'spec.md');
  const fetchImpl = makeMockFetch({ summary: '', files: [{ path: 'out.txt', content: 'done' }] }).fetchImpl;
  const svc = createFormationService({ env: testEnv(ws), fetchImpl, reviewTimeoutMsOverride: 150,
    codexImpl: async () => assert.fail('Unsafe or unread spec must prevent model review') });
  const lockArgs = { workspaceRoot: ws, plan, specPath: '_work/spec.md' };
  await fs.unlink(spec);
  await assert.rejects(lockTestPlan(svc, lockArgs), { code: 'ESPECMISSING' });
  await fs.mkdir(spec);
  await assert.rejects(lockTestPlan(svc, lockArgs), { code: 'ESPECPATH' });
  await fs.rmdir(spec);
  await fs.writeFile(spec, Buffer.alloc(262145));
  await assert.rejects(lockTestPlan(svc, lockArgs), { code: 'ESPECTOOBIG' });
  await fs.unlink(spec);
  await fs.symlink(path.join(ws, 'src'), path.join(ws, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(lockTestPlan(svc, { ...lockArgs, specPath: 'linked/orig.py' }), { code: 'ESPECPATH' });
  if (process.platform !== 'win32') {
    assert.equal(spawnSync('mkfifo', [spec], { stdio: 'inherit' }).status, 0);
    await assert.rejects(lockTestPlan(svc, lockArgs), { code: 'ESPECPATH' });
    await fs.unlink(spec);
  }
  await fs.writeFile(spec, 'requirements');
  const locked = await lockTestPlan(svc, lockArgs);
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  await fs.writeFile(spec, Buffer.alloc(262145));
  await assert.rejects(svc.reviewRun(args), { code: 'ESPECTOOBIG' });
  if (process.platform !== 'win32') {
    await fs.unlink(spec);
    assert.equal(spawnSync('mkfifo', [spec], { stdio: 'inherit' }).status, 0);
    await assert.rejects(svc.reviewRun(args), { code: 'ESPECPATH' });
    await fs.unlink(spec);
  }
  await fs.writeFile(spec, 'valid spec');
  const originalLstat = fs.lstat;
  let entered = Promise.withResolvers();
  let io = Promise.withResolvers();
  t.mock.method(fs, 'lstat', async (file, ...rest) => {
    if (path.normalize(file) === path.normalize(spec)) {
      entered.resolve();
      await io.promise;
    }
    return originalLstat(file, ...rest);
  });
  const timedOut = assert.rejects(svc.reviewRun(args), { code: 'ETIMEOUT' });
  await entered.promise;
  await timedOut;
  assert.equal((await svc.getStatus(args)).stage, 'EXECUTED');
  io.resolve();

  entered = Promise.withResolvers();
  io = Promise.withResolvers();
  const cancelled = assert.rejects(svc.reviewRun(args), { code: 'ECANCEL' });
  await entered.promise;
  assert.equal((await svc.closeRun(args)).stage, 'CLOSED');
  await cancelled;
  io.resolve();
  await assert.rejects(fs.access(path.join(locked.runDir, 'review_gate.json')), { code: 'ENOENT' });
});

test('execution lock publishes a full owner record and recovers a legacy empty lock safely', { timeout: 5000 }, async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/lock-regression');
  const lock = path.join(runDir, 'lock');
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(lock, '');
  const plan = { version: 1, name: 'Lock publication', tasks: [
    { id: 'draft', role: 'research', instruction: 'Produce a text artifact', outputs: [{ path: 'out.txt' }] },
  ] };
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const options = {
    root: ws, runDir, roles: acceptanceRoles, runId: 'lock-regression',
    generate: async () => {
      entered.resolve();
      await unblock.promise;
      return { text: JSON.stringify({ summary: '', files: [{ path: 'out.txt', content: 'done' }] }) };
    },
  };
  await assert.rejects(runPlan(plan, options), { code: 'ELOCKED' });
  const old = new Date(Date.now() - 10000);
  await fs.utimes(lock, old, old);
  const running = runPlan(plan, options);
  await entered.promise;
  try {
    const [owner] = await fs.readdir(lock);
    const record = await readTestJson(path.join(lock, owner));
    assert.equal(record.pid, process.pid);
    assert.equal(record.runId, options.runId);
    assert.ok(Number.isFinite(Date.parse(record.startedAt)));
    await assert.rejects(runPlan(plan, options), { code: 'ELOCKED' });
    assert.deepEqual(await readTestJson(path.join(lock, owner)), record);
  } finally {
    unblock.resolve();
  }
  assert.equal((await running).ok, true);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  assert.ok((await fs.readdir(runDir)).every((item) => !item.startsWith('lock-pending-')));
});

test('total budget exhaustion is terminal for all limits but preserves zero-call checkpoint sealing', async (t) => {
  for (const [code, limit] of [
    ['EMAXCALLS', { maxCalls: 1 }],
    ['EINPUTTOTAL', {}],
    ['EOUTPUTTOTAL', { maxTotalReservedOutputTokens: 1 }],
    ['seal', { maxCalls: 1 }],
  ]) {
    const ws = await mkWorkspace();
    t.after(() => fs.rm(ws, { recursive: true, force: true }));
    let calls = 0;
    const svc = createFormationService({ env: testEnv(ws), enableSandbox: true,
      fetchImpl: async () => {
        calls++;
        return code === 'seal' ? sandboxToolReply(calls, ['write_file', { path: 'out.txt', content: 'valid' }])
          : sandboxToolReply(calls, ['list_files', {}]);
      } });
    const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: { version: 1, name: 'Budget exhaustion', tasks: [
      { id: 'impl', role: 'code', instruction: 'Produce one file', outputs: [{ path: 'out.txt' }] },
    ] } });
    const manifestFile = path.join(locked.runDir, 'manifest.json');
    const manifest = await readTestJson(manifestFile);
    Object.assign(manifest.limits, limit);
    if (code === 'EINPUTTOTAL') {
      const plan = await readTestJson(path.join(locked.runDir, 'plan.json'));
      manifest.limits.maxTotalInputBytes = estimateSandboxInputBytes(plan.name, plan.tasks[0], [], manifest.limits, manifest.roles.code.model);
    }
    await fs.writeFile(manifestFile, JSON.stringify(manifest));
    const args = { workspaceRoot: ws, runId: locked.runId };
    const rename = fs.rename;
    if (code === 'seal') {
      fs.rename = async (from, to) => {
        if (to === path.join(locked.runDir, 'tasks', 'impl', 'out.txt')) {
          throw Object.assign(new Error('Simulated interruption while publishing the verified output'), { code: 'EIO' });
        }
        return rename(from, to);
      };
    }
    let result;
    try { result = await svc.executeRun(args); } finally { fs.rename = rename; }
    assert.equal(result.stage, 'BLOCKED_BUDGET_EXHAUSTED');
    assert.equal(result.nodes[0].blockReason, 'BLOCKED_BUDGET_EXHAUSTED');
    assert.equal(result.nodes[0].error.code, code === 'seal' ? 'EIO' : code);
    assert.equal((await svc.getDashboardView(args)).run.stage, result.stage);
    const stateFile = path.join(locked.runDir, 'state.json');
    const ledger = await readTestJson(stateFile);
    assert.equal(ledger.status, 'BLOCKED_BUDGET_EXHAUSTED');
    if (code === 'seal') {
      assert.equal((await svc.getDashboardView(args)).run.canSealBudget, true);
      assert.equal((await svc.executeRun({ ...args, isResume: true })).stage, 'EXECUTED');
      const sealed = await readTestJson(stateFile);
      assert.equal(sealed.nodes.impl.outputs.length, 1);
      assert.deepEqual(sealed.budget, ledger.budget);
      assert.equal(calls, 1);
      continue;
    }
    for (let i = 0; i < 2; i++) {
      await assert.rejects(svc.executeRun({ ...args, isResume: true, approveBlocked: true }), { code });
    }
    assert.deepEqual(await readTestJson(stateFile), ledger);
    assert.equal(calls, 1);
    if (code === 'EMAXCALLS') {
      const legacy = { ...ledger, status: 'failed', nodes: { impl: { ...ledger.nodes.impl, status: 'paused', blockReason: 'PAUSED_BUDGET' } } };
      delete legacy.budgetExhaustion;
      await fs.writeFile(stateFile, JSON.stringify(legacy));
      const savedManifest = await readTestJson(manifestFile);
      await fs.writeFile(manifestFile, JSON.stringify({ ...savedManifest, stage: 'PAUSED' }));
      assert.equal((await svc.getStatus(args)).stage, 'BLOCKED_BUDGET_EXHAUSTED');
    }
  }
});

test('sandbox searches safely, remembers ranged reads by hash and validates batch writes immediately', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'batch-tools');
  await fs.mkdir(runDir);
  let round = 0;
  const fixedFiles = ['write_files', { files: [
    { path: 'out.txt', edits: [{ old_text: 'needle', new_text: 'required!' }] }, { path: 'other.json', content: '{}' },
  ] }];
  const results = (body) => JSON.parse(body).messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  const res = await runSandboxTask({
    task: { id: 'batch-tools', role: 'code', instruction: 'Search and repair two text artifacts', outputs: [
      { path: 'out.txt', format: 'text', mustContain: ['required!'] }, { path: 'other.json', format: 'json' },
    ] },
    runDir, rootReal: await fs.realpath(ws), planName: 'Batch tool acceptance', limits: DEFAULT_LIMITS,
    parts: [{ label: 'workspace:src/sample.txt', text: 'first\nneedle 42\nthird' }],
    endpoint: acceptanceEndpoint(async (_url, { body }) => {
      switch (++round) {
        case 1:
          await fs.symlink(path.join(ws, 'src'), path.join(runDir, 'sandbox/batch-tools', 'linked'),
            process.platform === 'win32' ? 'junction' : 'dir');
          return sandboxToolReply(round, ['search_files', { query: 'needle', max_matches: 5 }],
            ['search_files', { query: 'old', dir: 'linked' }]);
        case 2: {
          const [search, escaped] = results(body);
          assert.deepEqual(search.matches, [{ path: 'src/sample.txt', line: 2, excerpt: 'needle 42' }]);
          assert.match(escaped.error, /ordinary directory/);
          return sandboxToolReply(round, ['write_files', { files: [
            { path: 'out.txt', content: 'bad\nneedle' }, { path: 'other.json', content: '{' },
          ] }], ['read_files', { paths: [{ path: 'out.txt', start_line: 2, end_line: 2 }, 'src/sample.txt'], max_lines_per_file: 2 }]);
        }
        case 3: {
          const [write, read] = results(body).slice(-2);
          assert.equal(write.files[0].verified, false);
          assert.match(write.files[0].validationError, /required!/);
          assert.match(write.files[1].validationError, /not valid JSON/);
          assert.equal(read.files[0].text, 'needle');
          return sandboxToolReply(round, ['write_files', { files: [
            { path: 'other.json', content: '{"unexpected":1}' }, { path: 'out.txt', edits: [{ old_text: 'absent', new_text: 'required!' }] },
          ] }], ['read_file', { path: 'out.txt', start_line: 2, end_line: 2 }]);
        }
        case 4: {
          const [write, read] = results(body).slice(-2);
          assert.match(write.error, /not found/);
          assert.match(read.note, /already read earlier/);
          assert.equal(await fs.readFile(path.join(runDir, 'sandbox/batch-tools/other.json'), 'utf8'), '{');
          const rename = fs.rename;
          t.mock.method(fs, 'rename', async (source, dest) => {
            if (dest === path.join(runDir, 'sandbox/batch-tools/other.json')) {
              throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
            }
            return rename(source, dest);
          }, { times: Infinity });
          return sandboxToolReply(round, fixedFiles);
        }
        case 5: {
          assert.match(results(body).at(-1).error, /simulated write failure/);
          fs.rename.mock.restore();
          assert.equal(await fs.readFile(path.join(runDir, 'sandbox/batch-tools/out.txt'), 'utf8'), 'bad\nneedle');
          return sandboxToolReply(round, fixedFiles, ['read_file', { path: 'out.txt', start_line: 2, end_line: 2 }]);
        }
        case 6: {
          const [write, read] = results(body).slice(-2);
          assert.ok(write.files.every((file) => file.verified));
          assert.equal(read.text, 'required!');
          assert.equal(read.note, undefined);
          return Response.json({ choices: [{ message: { content: 'truncated' }, finish_reason: 'length' }] });
        }
        default: assert.fail('Validated results should seal after length');
      }
    }),
  });
  assert.equal(res.files.get('out.txt').content, 'bad\nrequired!');
  assert.equal(res.verification.verifiedCount, 2);
  assert.equal(round, 5);
});

test('sandbox recognizes distinct directories and incremental edits, and allows Python after missing pytest', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'sandbox-progress');
  await fs.mkdir(runDir);
  let round = 0;
  const timeout = 91000;
  const res = await runSandboxTask({
    task: { id: 'progress', role: 'code', instruction: 'Produce and validate two files', requireTest: true,
      outputs: [{ path: 'out.txt', format: 'text' }, { path: 'other.txt', format: 'text' }] },
    runDir, rootReal: await fs.realpath(ws), planName: 'Sandbox progress', limits: { ...DEFAULT_LIMITS, testTimeoutMs: timeout },
    parts: Array.from({ length: 7 }, (_, i) => ({ label: `workspace:d${i}/readme.md`, text: 'input' })),
    executeTest: async (_sandbox, command, _args, _signal, _batch, _python, timeoutMs) => {
      assert.equal(timeoutMs, timeout);
      return command === 'pytest' ? { ...successfulTest, exitCode: 1, stderr: 'ImportError: No module named pytest' } : successfulTest;
    },
    endpoint: acceptanceEndpoint(async (_url, { body }) => {
      round++;
      if (round <= 7) return sandboxToolReply(round, ['list_files', { dir: `d${round - 1}` }]);
      if (round <= 11) return sandboxToolReply(round, ['write_file', { path: 'out.txt', content: `revision ${round}` }]);
      if (round === 12) return sandboxToolReply(round, ['run_test', { command: 'pytest' }]);
      assert.match(JSON.parse(JSON.parse(body).messages.at(-1).content).host_hint, /Use python with equivalent assertions/);
      return sandboxToolReply(round, ['write_file', { path: 'other.txt', content: 'final' }],
        ['run_test', { command: 'python', args: ['-c', 'assert True'] }]);
    }),
  });
  assert.equal(round, 13);
  assert.equal(res.files.get('out.txt').content, 'revision 11');
  assert.equal(res.verification.testPassed, true);
  let scratchRound = 0;
  await assert.rejects(runSandboxTask({
    task: { id: 'scratch', role: 'code', instruction: 'Produce one file', outputs: [{ path: 'out.txt', format: 'text' }] },
    runDir, rootReal: await fs.realpath(ws), planName: 'Scratch churn', limits: DEFAULT_LIMITS,
    endpoint: acceptanceEndpoint(async () => {
      scratchRound++;
      return sandboxToolReply(scratchRound, ['write_file', { path: '.sandbox-tests/tmp.txt', content: String(scratchRound) }]);
    }),
  }), { blockReason: 'BLOCKED_STALLED' });
  assert.equal(scratchRound, 7);
});

test('sandbox preflight indexes large input sets and compacts an oversized latest exchange', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const inputs = await Promise.all(Array.from({ length: 21 }, async (_, i) => {
    const file = `src/large-${i}.txt`;
    await fs.writeFile(path.join(ws, file), 'x'.repeat(22500));
    return { from: 'workspace', path: file };
  }));
  const task = { id: 'impl', role: 'code', instruction: 'Produce one file', outputs: [{ path: 'out.txt' }] };
  let lockedCalls = 0;
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: true, fetchImpl: async (_url, { body }) => {
    assert.ok(Buffer.byteLength(body) < 20000);
    if (++lockedCalls === 1) return sandboxToolReply(1, ['write_file', { path: 'out.txt', content: 'ready' }]);
    return sandboxToolReply(2);
  } });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: { version: 1, name: 'Large index', tasks: [{ ...task, inputs }] } });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: locked.runId })).ok, true);
  let round = 0;
  const res = await runSandboxTask({
    task: { ...task, id: 'oversized-turn', outputs: [{ path: 'out.txt', format: 'text' }] },
    runDir: locked.runDir, rootReal: await fs.realpath(ws), planName: 'Oversized exchange',
    limits: { ...DEFAULT_LIMITS, maxInputBytesPerCall: 17000 },
    endpoint: acceptanceEndpoint(async (_url, { body }) => {
      assert.ok(Buffer.byteLength(body) <= 17000);
      if (++round === 1) return sandboxToolReply(1, ['write_file', { path: '.sandbox-tests/staging.txt', content: 'x'.repeat(32000) }]);
      if (round === 2) {
        assert.match(JSON.parse(body).messages.at(-1).content, /compacted an oversized exchange/);
        return sandboxToolReply(2, ['write_file', { path: 'out.txt', content: 'ready' }]);
      }
      return sandboxToolReply(3);
    }),
  });
  assert.equal(res.files.get('out.txt').content, 'ready');
});

test('configured test timeout terminates Python and permits a subsequent passing test', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'test-timeout');
  await fs.mkdir(runDir);
  let calls = 0;
  const res = await runSandboxTask({
    task: { id: 'timeout', role: 'code', instruction: 'Produce and verify a file', requireTest: true,
      outputs: [{ path: 'out.txt', format: 'text' }] },
    planName: 'Configurable test deadline', runDir, rootReal: await fs.realpath(ws),
    limits: { ...DEFAULT_LIMITS, testTimeoutMs: 400 },
    endpoint: acceptanceEndpoint(async (_url, { body }) => {
      if (++calls === 1) return sandboxToolReply(1,
        ['write_file', { path: 'out.txt', content: 'ready' }],
        ['run_test', { command: 'python', args: ['-c', 'import time; time.sleep(3)'] }]);
      const failed = JSON.parse(JSON.parse(body).messages.at(-1).content);
      assert.equal(failed.exitCode, null);
      assert.match(failed.stderr, /timed out after 400 ms/);
      return sandboxToolReply(2, ['run_test', { command: 'python', args: ['-c', "assert open('out.txt').read() == 'ready'"] }]);
    }),
  });
  assert.equal(res.verification.testPassed, true);
  assert.equal(calls, 2);
});

test('write_files rejects duplicates without creating stray directories, excludes scratch from delivery quota, and distinguishes edit failure args', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, 'write-batch-hardening');
  await fs.mkdir(runDir);
  let calls = 0;
  const res = await runSandboxTask({
    task: {
      id: 'batch-check',
      role: 'code',
      instruction: 'Write declared output safely',
      outputs: [{ path: 'nested/out.txt', format: 'text', mustContain: ['final ok'] }],
    },
    planName: 'Batch hardening',
    runDir,
    rootReal: await fs.realpath(ws),
    limits: { ...DEFAULT_LIMITS, maxArtifactBytes: 120000, maxTaskArtifactBytes: 120000 },
    endpoint: acceptanceEndpoint(async () => {
      calls++;
      if (calls === 1) {
        return sandboxToolReply(1, ['write_files', {
          files: [
            { path: 'nested/out.txt', content: 'first' },
            { path: 'nested/out.txt', content: 'dup' },
          ],
        }]);
      }
      if (calls === 2) {
        const exists = await fs.access(path.join(runDir, 'sandbox', 'batch-check', 'nested')).then(() => true, () => false);
        assert.equal(exists, false, 'failed write_files batch must not create parent directories');
        return sandboxToolReply(2, ['write_files', {
          files: [
            { path: '.sandbox-tests/a.py', content: 'x'.repeat(80000) },
            { path: '.sandbox-tests/b.py', content: 'y'.repeat(80000) },
            { path: 'nested/out.txt', content: 'alpha beta' },
          ],
        }]);
      }
      if (calls === 3) {
        return sandboxToolReply(3,
          ['edit_file', { path: 'nested/out.txt', old_text: 'missing_1', new_text: 'z' }],
          ['edit_file', { path: 'nested/out.txt', old_text: 'missing_2', new_text: 'z' }],
          ['edit_file', { path: 'nested/out.txt', old_text: 'missing_3', new_text: 'z' }],
          ['write_file', { path: 'nested/out.txt', content: 'final ok' }],
        );
      }
      return sandboxToolReply(4);
    }),
  });
  assert.equal(res.files.get('nested/out.txt').content, 'final ok');
  assert.equal(calls, 3);
});

test('exhaustedRunBudget preserves persisted BLOCKED_BUDGET_EXHAUSTED even under legacy 32-call limits', () => {
  const legacyLimits = {
    ...DEFAULT_LIMITS,
    maxCalls: 32,
    maxTotalInputBytes: 2 * 1024 * 1024,
    maxTotalReservedOutputTokens: 32 * DEFAULT_LIMITS.maxOutputTokensPerCall,
  };
  const persisted = {
    status: BUDGET_EXHAUSTED,
    budgetExhaustion: 'EMAXCALLS',
    limits: legacyLimits,
    budget: { calls: 32, inputBytes: 1000, outputTokensReserved: 1000 },
    nodes: { t1: { status: 'failed', blockReason: BUDGET_EXHAUSTED, error: { code: 'EMAXCALLS', message: 'exhausted' } } },
  };
  assert.equal(exhaustedRunBudget(persisted, legacyLimits, true), 'EMAXCALLS');
});

test('cross-user handoff bundle transfers completed nodes, sandbox checkpoints and workspace inputs across channels and resets exhausted budget', async (t) => {
  const wsA = await mkWorkspace();
  const wsB = await mkWorkspace();
  t.after(async () => {
    await fs.rm(wsA, { recursive: true, force: true });
    await fs.rm(wsB, { recursive: true, force: true });
  });
  // Put a custom input file only in wsA (not in wsB) to verify workspaceInputs snapshot transfer
  await fs.writeFile(path.join(wsA, 'src', 'params.txt'), 'alpha=0.42\n', 'utf8');

  const plan = {
    version: 1,
    name: 'cross-machine-relay',
    tasks: [
      {
        id: 'prep',
        role: 'write',
        instruction: 'Write config summary from params.txt',
        inputs: [{ from: 'workspace', path: 'src/params.txt' }],
        outputs: [{ path: 'prep.json', format: 'json' }],
      },
      {
        id: 'impl',
        role: 'code',
        dependsOn: ['prep'],
        instruction: 'Produce a.py and b.py using prep.json and params.txt',
        inputs: [
          { from: 'workspace', path: 'src/params.txt' },
          { from: 'task', task: 'prep', path: 'prep.json' },
        ],
        outputs: [
          { path: 'a.py', format: 'python' },
          { path: 'b.py', format: 'python' },
          { path: 'summary.md', presentationOnly: true },
        ],
      },
    ],
  };

  // Machine A: runs with tight budget (maxCalls=3), finishes `prep` (1 call) and writes `a.py` in `impl` (1 call), then exhausts budget on call 3
  let callsA = 0;
  const svcA = createFormationService({
    env: testEnv(wsA),
    enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const parsed = JSON.parse(body);
      const userPrompt = parsed.messages[1]?.content || '';
      callsA += 1;
      if (/TASK:\s*prep\b/.test(userPrompt)) {
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'prep ok', files: [{ path: 'prep.json', content: '{"alpha":0.42}' }] }) } }],
        });
      }
      if (callsA === 2) {
        return sandboxToolReply(1, ['write_file', { path: 'a.py', content: 'A = 42\n' }],
          ['write_file', { path: 'summary.md', content: '# Interim presentation\n' }]);
      }
      return sandboxToolReply(2, ['read_file', { path: 'src/params.txt' }]);
    },
  });

  const lockedA = await lockTestPlan(svcA, { workspaceRoot: wsA, plan });
  const manifestFileA = path.join(lockedA.runDir, 'manifest.json');
  const mA = await readTestJson(manifestFileA);
  await fs.writeFile(manifestFileA, JSON.stringify({ ...mA, limits: { ...mA.limits, maxCalls: 2 } }));

  const runA = await svcA.executeRun({ workspaceRoot: wsA, runId: lockedA.runId });
  assert.equal(runA.ok, false);
  assert.equal(runA.stage, BUDGET_EXHAUSTED);

  // Export handoff bundle on Machine A
  const exported = await svcA.exportHandoff({
    workspaceRoot: wsA,
    runId: lockedA.runId,
    note: 'A 额度用完了，prep 已完，impl 已写好 a.py，请接手补 b.py',
  });
  assert.equal(exported.ok, true);
  assert.ok(exported.bytes > 0);
  assert.equal(exported.counts.workspaceInputs, 1);
  assert.equal(exported.counts.presentationFiles, 1);
  const presentationFile = path.join(lockedA.runDir, 'sandbox-presentation/impl/summary.md');
  await fs.appendFile(presentationFile, 'Changed after the checkpoint.\n');
  await assert.rejects(svcA.exportHandoff({ workspaceRoot: wsA, runId: lockedA.runId }), { code: 'EHASH' });

  // Machine B: configure a completely different custom channel & model
  const svcBInit = createFormationService({ env: testEnv(wsB), enableSandbox: true });
  const curSettingsB = await svcBInit.getSettingsView();
  await svcBInit.saveUserSettings({
    channels: {
      ...curSettingsB.channels,
      relaych: { type: 'openai-compatible', label: 'Relay Channel', baseUrl: 'https://relay.example/v1', apiKey: 'relay-key' },
    },
    roles: {
      ...curSettingsB.roles,
      code: { channel: 'relaych', model: 'relay-coder-v2' },
      write: { channel: 'relaych', model: 'relay-writer-v2' },
    },
  });

  let prepCallsB = 0;
  let implCallsB = 0;
  let sawPreservedA = false;
  const svcB = createFormationService({
    env: testEnv(wsB),
    enableSandbox: true,
    fetchImpl: async (url, { body }) => {
      assert.match(url, /^https:\/\/relay\.example\/v1\/chat\/completions$/);
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, 'relay-coder-v2');
      const userPrompt = parsed.messages[1]?.content || '';
      if (/TASK:\s*prep\b/.test(userPrompt)) {
        prepCallsB += 1;
        throw new Error('completed prep node must NOT be re-executed after handoff import');
      }
      implCallsB += 1;
      sawPreservedA ||= /RESUMED SANDBOX PROGRESS:[^\n]*\na\.py\nsummary\.md/.test(userPrompt);
      if (implCallsB === 1) {
        return sandboxToolReply(1, ['write_file', { path: 'b.py', content: 'B = 99\n' }]);
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Finished b.py on machine B.' } }] }),
      };
    },
  });

  const imported = await svcB.importHandoff({
    workspaceRoot: wsB,
    bundlePath: exported.bundlePath,
    resetBudget: true,
    note: 'B 接棒继续',
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.stage, 'PAUSED');
  assert.deepEqual(imported.restoredCompletedNodes, ['prep']);
  assert.equal(imported.restoredInputs, 1);
  assert.equal(await fs.readFile(path.join(wsB, 'src', 'params.txt'), 'utf8'), 'alpha=0.42\n');
  assert.equal(await fs.readFile(path.join(wsB, '.formation/runs', imported.runId, 'sandbox-presentation/impl/summary.md'), 'utf8'),
    '# Interim presentation\n');

  const dashB = await svcB.getDashboardView({ workspaceRoot: wsB, runId: imported.runId });
  assert.equal(dashB.run.handoffHistory.length, 1);
  assert.equal(dashB.run.handoffHistory[0].fromRunId, lockedA.runId);
  assert.equal(dashB.run.handoffHistory[0].budgetReset, true);

  // Resume on Machine B: prep is reused with 0 calls, impl inherits a.py and completes with b.py
  const resumedB = await svcB.executeRun({ workspaceRoot: wsB, runId: imported.runId, isResume: true });
  assert.equal(resumedB.ok, true, JSON.stringify(resumedB.nodes));
  assert.equal(resumedB.stage, 'EXECUTED');
  assert.equal(prepCallsB, 0);
  assert.equal(implCallsB, 1);
  assert.equal(sawPreservedA, true);
  await svcB.closeRun({ workspaceRoot: wsB, runId: imported.runId });
});

const planOf = (...tasks) => ({ version: 1, name: '编队契约验证', tasks });
const textTask = (id, fields = {}) => ({
  id, role: 'write', instruction: `Produce ${id}`, outputs: [{ path: `${id}.txt` }], ...fields,
});
const workerReply = (files) => Response.json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
    summary: 'written', files: Object.entries(files).map(([path, content]) => ({ path, content })),
  }) } }],
});
const promptTask = (prompt) => /^TASK: ([a-z][a-z0-9-]*)$/m.exec(prompt)?.[1];

test('incremental relock inherits a verified DAG prefix, then CLI and API review and apply use the complete run', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const args = { workspaceRoot: ws, userGoal: '生成并复核数据及说明。', allowedApplyTargets: ['reports/result.csv'] };
  const calls = [];
  let stageTwoFix = false;
  let cliReviews = 0;
  let apiReviews = 0;
  let sourceEvidence;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      const prompt = messages[1].content;
      const id = promptTask(prompt);
      if (!id) {
        apiReviews++;
        assert.match(prompt, /TEST_EVIDENCE tasks\/prep\/\.sandbox_evidence\.json/);
        assert.ok(prompt.includes(sourceEvidence));
        for (const id of ['prep', 'note', 'extra', 'draft', 'final']) assert.match(prompt, new RegExp('ARTIFACT ' + id + '/'));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: reviewReply().text } }] });
      }
      calls.push(id);
      if (id === 'prep') {
        const script = 'import os\nfrom pathlib import Path\nPath(os.environ["FORMATION_TEST_OUTPUT_DIR"], "result.csv").write_text("answer\\n42\\n")\n';
        return sandboxToolReply(1, ['write_file', { path: 'gen.py', content: script }],
          ['run_test', { command: 'python', args: ['./gen.py'] }]);
      }
      if (id === 'note') assert.match(prompt, /<<<task:prep:result\.csv>>>\nanswer\r?\n42/);
      if (id === 'draft' && !stageTwoFix) return new Response('mock route rejected the original request', { status: 403 });
      return workerReply({ [id === 'draft' ? 'fixed.txt' : `${id}.txt`]: 'reviewed content' });
    },
    codexImpl: async ({ cwd }) => {
      cliReviews++;
      assert.equal(await fs.readFile(path.join(cwd, 'tasks/prep/.sandbox_evidence.json'), 'utf8'), sourceEvidence);
      const index = await fs.readFile(path.join(cwd, 'INDEX.txt'), 'utf8');
      for (const id of ['prep', 'note', 'extra', 'draft', 'final']) assert.match(index, new RegExp('tasks/' + id + '/'));
      return reviewReply();
    },
  });
  const prep = textTask('prep', { role: 'code', inputs: [{ from: 'workspace', path: '_work/spec.md' }],
    testCommand: { command: 'python', args: ['gen.py'] },
    outputs: [{ path: 'gen.py', format: 'python' }, { path: 'result.csv', fromScratch: 'result.csv' }] });
  const note = textTask('note', { dependsOn: ['prep'], inputs: [{ from: 'task', task: 'prep', path: 'result.csv' }] });
  const extra = textTask('extra', { role: 'research', dependsOn: ['prep'] });
  const draft = textTask('draft', { dependsOn: ['note'] });
  const final = textTask('final', { dependsOn: ['draft'], inputs: [{ from: 'task', task: 'draft', path: 'draft.txt' }] });
  const first = await svc.planLock({ ...args, plan: planOf(final, note, prep, extra, draft) });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: first.runId })).stage, 'FAILED');
  sourceEvidence = await fs.readFile(path.join(first.runDir, 'tasks/prep/.sandbox_evidence.json'), 'utf8');
  const fixedPlan = planOf(
    { ...final, inputs: [{ from: 'task', task: 'draft', path: 'fixed.txt' }] },
    note, prep, extra, { ...draft, instruction: 'Use the corrected deliverable', outputs: [{ path: 'fixed.txt' }] },
  );
  stageTwoFix = true;
  calls.length = 0;
  const next = await svc.planLock({ ...args, plan: fixedPlan, inheritFromRunId: first.runId });
  assert.deepEqual(next.inheritedTasks, ['note', 'prep', 'extra']);
  assert.deepEqual(next.seededTasks, []);
  assert.deepEqual(next.pendingTasks, ['final', 'draft']);
  assert.equal(next.stage, 'PLANNED');
  const nextArgs = { workspaceRoot: ws, runId: next.runId };
  const before = (await svc.getDashboardView(nextArgs)).run;
  assert.equal(before.isActive, true);
  assert.equal(before.budget.calls, 0);
  assert.ok(before.nodes.filter(({ status }) => status === 'completed').every((node) => node.inheritedFrom === first.runId));
  await assert.rejects(svc.reviewRun(nextArgs), { code: 'ESTAGE' });
  assert.equal((await svc.executeRun(nextArgs)).stage, 'EXECUTED');
  assert.deepEqual(calls, ['draft', 'final']);
  const state = await readTestJson(path.join(next.runDir, 'state.json'));
  assert.equal(state.budget.calls, 2);
  assert.equal(state.nodes.prep.attempts, 0);
  assert.equal(await fs.readFile(path.join(next.runDir, 'tasks/prep/.sandbox_evidence.json'), 'utf8'), sourceEvidence);
  assert.equal((await svc.reviewRun(nextArgs)).verdict, 'PASS');
  assert.equal(cliReviews, 1);
  const mappings = [{ taskId: 'prep', outputPath: 'result.csv', targetPath: 'reports/result.csv' }];
  assert.equal((await svc.applyOutputs({ ...nextArgs, mappings, dryRun: false })).ok, true);
  assert.match(await fs.readFile(path.join(ws, 'reports/result.csv'), 'utf8'), /answer\r?\n42/);

  await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
  const all = await svc.planLock({ ...args, plan: fixedPlan, inheritFromRunId: next.runId });
  assert.deepEqual(all.pendingTasks, []);
  assert.equal(all.stage, 'EXECUTED');
  const allArgs = { workspaceRoot: ws, runId: all.runId };
  await assert.rejects(svc.applyOutputs({ ...nextArgs, mappings }), { code: 'EGATELOCKED' });
  assert.equal((await svc.reviewRun(allArgs)).verdict, 'PASS');
  assert.equal(apiReviews, 1);
  await fs.appendFile(path.join(all.runDir, 'tasks/prep/.sandbox_evidence.json'), '\n');
  await assert.rejects(svc.applyOutputs({ ...allArgs, mappings }), { code: 'ETAMPER' });
});

test('incremental relock rejects unsafe sources and reruns nodes with changed inputs, contracts or hashes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const root = await fs.realpath(ws);
  let calls = 0;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      calls++;
      const id = promptTask(JSON.parse(body).messages[1].content);
      return id === 'checked' ? sandboxToolReply(calls, ['write_file', { path: 'checked.txt', content: 'valid' }], smokeTestAction)
        : workerReply({ [`${id}.txt`]: 'valid' });
    },
  });
  const a = textTask('source', { inputs: [{ from: 'workspace', path: '_work/spec.md' }] });
  const b = textTask('child', { dependsOn: ['source'], inputs: [{ from: 'task', task: 'source', path: 'source.txt' }] });
  const c = textTask('checked', { role: 'code', requireTest: true });
  const d = textTask('product');
  const e = textTask('stable');
  const plan = planOf(b, a, c, d, e);
  const args = { workspaceRoot: ws, userGoal: '验证工作区材料与依赖。', plan };
  const first = await svc.planLock(args);
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: first.runId })).ok, true);
  const previous = await fs.readFile(path.join(root, '.formation/active_run.json'), 'utf8');
  await assert.rejects(svc.planLock({ ...args, inheritFromRunId: '../outside' }), { code: 'EINVALIDRUN' });
  await assert.rejects(svc.planLock({ ...args, inheritFromRunId: 'missing' }), { code: 'ERUNNOTFOUND' });
  await fs.symlink(first.runDir, path.join(first.runDir, '..', 'linked-run'), 'junction');
  await assert.rejects(svc.planLock({ ...args, inheritFromRunId: 'linked-run' }), { code: 'EESCAPE' });
  assert.equal(await fs.readFile(path.join(root, '.formation/active_run.json'), 'utf8'), previous);

  const changed = await svc.planLock({ ...args, inheritFromRunId: first.runId,
    plan: planOf(b, { ...a, instruction: 'Use a different source contract.' }, c, d, e) });
  assert.deepEqual(changed.pendingTasks, ['child', 'source']);
  await svc.closeRun({ workspaceRoot: ws, runId: changed.runId });
  await fs.appendFile(path.join(ws, '_work/spec.md'), '\nChanged input');
  await fs.appendFile(path.join(first.runDir, 'tasks/checked/.sandbox_evidence.json'), '\n');
  await fs.writeFile(path.join(first.runDir, 'tasks/product/product.txt'), 'other');
  const dirty = await svc.planLock({ ...args, inheritFromRunId: first.runId });
  assert.deepEqual(dirty.inheritedTasks, ['stable']);
  assert.deepEqual(dirty.seededTasks, ['child', 'source', 'checked']);
  assert.deepEqual(dirty.pendingTasks, ['child', 'source', 'checked', 'product']);
  assert.equal(calls, 5);
});

test('incremental relock skips intact tasks, patches sandbox and single-call drafts, and runs new tasks fresh', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  await fs.writeFile(path.join(ws, 'format.txt'), 'source-of-truth');
  const script = [
    'import os', 'from pathlib import Path', 'GROUPS = 4', '# preserve this existing implementation',
    'def make():', '    Path(os.environ["FORMATION_TEST_OUTPUT_DIR"], "result.csv").write_text(f"groups\\n{GROUPS}\\n")',
    'if __name__ == "__main__":', '    make()', '',
  ].join('\n');
  const draft = `${'Existing paragraph to preserve.\r\n'.repeat(80)}The chart covers four groups.\r\n`;
  const oldCommand = { command: 'python', args: ['impl.py'] };
  const newCommand = { command: 'python', args: ['-c',
    'from pathlib import Path; import impl; assert impl.GROUPS == 5; assert Path("format.txt").read_text() == "source-of-truth"; impl.make()'] };
  const code = textTask('build', { role: 'code', testCommand: oldCommand, outputs: [
    { path: 'impl.py', format: 'python' }, { path: 'result.csv', fromScratch: 'result.csv' },
    { path: 'legacy.txt' }, { path: 'format.txt' },
  ] });
  const paper = textTask('paper', { outputs: [{ path: 'paper.tex' }] });
  const stable = textTask('stable');
  let source;
  let revision;
  let codeRound = 0;
  const calls = [];
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: true, fetchImpl: async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    const prompt = messages[1].content;
    const id = promptTask(prompt);
    calls.push(id);
    if (!revision) {
      if (id === 'build') return sandboxToolReply(1, ['write_files', { files: [
        { path: 'impl.py', content: script }, { path: 'legacy.txt', content: 'previous interface notes' },
        { path: 'format.txt', content: 'expired' },
      ] }], ['run_test', oldCommand]);
      return id === 'paper' ? workerReply({ 'paper.tex': draft }) : workerReply({ 'stable.txt': 'unchanged' });
    }
    if (id === 'paper') {
      assert.ok(prompt.includes(`PREVIOUS DRAFT (from ${source.runId}, revise in place per new instruction)`));
      assert.ok(prompt.includes(draft));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        summary: 'updated group count', files: [{ path: 'paper.tex', edits: [{ old_text: 'four groups', new_text: 'five groups' }] }],
      }) } }] });
    }
    if (id === 'fresh') {
      assert.doesNotMatch(prompt, /PREVIOUS DRAFT/);
      return workerReply({ 'fresh.txt': 'new output' });
    }
    assert.equal(id, 'build');
    const previousDraft = prompt.slice(prompt.indexOf('PREVIOUS DRAFT'));
    assert.ok(previousDraft.includes(`from ${source.runId}`));
    assert.match(previousDraft, /edit_file[\s\S]*impl\.py[\s\S]*result\.csv \(read-only reference\)[\s\S]*legacy\.txt/);
    assert.doesNotMatch(previousDraft, /format\.txt/);
    switch (++codeRound) {
      case 1:
        await assert.rejects(fs.access(path.join(revision.runDir, 'tasks/build/.sandbox_evidence.json')));
        return sandboxToolReply(1); // Initial drafts alone must never satisfy acceptance.
      case 2:
        assert.match(messages.at(-1).content, /output was not written or edited[\s\S]*current test batch/);
        return sandboxToolReply(2, ['read_files', { paths: ['impl.py', 'result.csv', 'format.txt', 'legacy.txt'] }]);
      case 3:
        assert.match(messages.at(-1).content, /preserve this existing implementation/);
        assert.match(messages.at(-1).content, /groups\\n4/);
        assert.match(messages.at(-1).content, /source-of-truth/);
        assert.match(messages.at(-1).content, /previous interface notes/);
        assert.doesNotMatch(messages.at(-1).content, /expired/);
        return sandboxToolReply(3, ['edit_file', { path: 'impl.py', old_text: 'GROUPS = 4', new_text: 'GROUPS = 5' }],
          ['run_test', newCommand]);
      default: assert.fail('Unexpected sandbox retry');
    }
  } });
  const lock = (plan, inheritFromRunId) => lockTestPlan(svc, { workspaceRoot: ws, plan, inheritFromRunId });
  const run = (runId) => svc.executeRun({ workspaceRoot: ws, runId });
  source = await lock(planOf(code, paper, stable), null);
  assert.equal((await run(source.runId)).stage, 'EXECUTED');
  const oldEvidence = await hashFile(path.join(source.runDir, 'tasks/build/.sandbox_evidence.json'));
  calls.length = 0;
  revision = await lock(planOf({ ...code, instruction: 'Change group count and keep implementation', requireTest: true,
    testCommand: newCommand, inputs: [{ from: 'workspace', path: 'format.txt' }], outputs: code.outputs.slice(0, 2) },
  { ...paper, instruction: 'Update the exact count', outputs: [{ path: 'paper.tex', mustContain: ['five groups'] }] }, stable,
  textTask('fresh')), source.runId);
  assert.deepEqual(revision.inheritedTasks, ['stable']);
  assert.deepEqual(revision.seededTasks, ['build', 'paper']);
  assert.deepEqual(revision.pendingTasks, ['build', 'paper', 'fresh']);
  assert.equal(revision.stage, 'PLANNED');
  assert.equal((await svc.getDashboardView({ workspaceRoot: ws, runId: revision.runId })).run.nodes[0].seededFrom, source.runId);
  const before = await readTestJson(path.join(revision.runDir, 'state.json'));
  assert.deepEqual(before.nodes.build.outputs, []);
  assert.equal(before.nodes.build.verification, undefined);
  assert.deepEqual(before.nodes.build.seedFiles.map(({ path }) => path), ['impl.py', 'result.csv', 'legacy.txt']);
  assert.equal(before.nodes.fresh.seededFrom, undefined);
  await fs.writeFile(path.join(source.runDir, 'tasks/paper/paper.tex'), 'changed after lock');
  assert.equal((await run(revision.runId)).stage, 'EXECUTED');
  assert.deepEqual(calls.sort(), ['build', 'build', 'build', 'fresh', 'paper']);
  assert.equal(await fs.readFile(path.join(revision.runDir, 'tasks/paper/paper.tex'), 'utf8'), draft.replace('four groups', 'five groups'));
  assert.equal(await fs.readFile(path.join(revision.runDir, 'tasks/build/impl.py'), 'utf8'), script.replace('GROUPS = 4', 'GROUPS = 5'));
  assert.match(await fs.readFile(path.join(revision.runDir, 'tasks/build/result.csv'), 'utf8'), /groups\r?\n5/);
  const state = await readTestJson(path.join(revision.runDir, 'state.json'));
  assert.equal(state.nodes.stable.attempts, 0);
  assert.notEqual(state.nodes.build.sandboxEvidenceHash, oldEvidence);
  const evidence = await readTestJson(path.join(revision.runDir, 'tasks/build/.sandbox_evidence.json'));
  assert.equal(evidence.verification.testPassed, true);
  assert.deepEqual(evidence.testLogs.at(-1).args, newCommand.args);
  assert.equal(evidence.diffSummary[0].change, 'modified');
});

test('a relock recovers paused sandbox and failed task drafts, rejecting unsafe or oversized files', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const good = 'preserve the working draft';
  const partial = textTask('partial', { role: 'code', outputs: ['keep.txt', 'invalid.txt', 'large.txt', 'link/leak.txt', 'input.txt']
    .map((path) => ({ path })), inputs: [{ from: 'workspace', path: 'input.txt' }] });
  const broken = textTask('broken', { role: 'research' });
  const plan = validatePlan(planOf(partial, broken));
  await fs.writeFile(path.join(ws, 'input.txt'), 'original workspace input');
  const model = 'DeepSeek-V4.1-Flash-1017';
  const part = { label: 'workspace:input.txt', text: 'original workspace input' };
  const firstBytes = estimateSandboxInputBytes(plan.name, plan.tasks[0], [part], DEFAULT_LIMITS, model);
  const secondBytes = Buffer.byteLength(WORKER_SYSTEM.research + buildTaskPrompt(plan.name, plan.tasks[1], []));
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: true,
    limits: { concurrency: 1, maxTotalInputBytes: firstBytes + secondBytes + 10 }, fetchImpl: async (_url, { body }) => {
      const id = promptTask(JSON.parse(body).messages[1].content);
      if (id === 'partial') return sandboxToolReply(1, ['write_file', { path: 'keep.txt', content: good }]);
      return new Response('mock failure', { status: 403 });
    } });
  const first = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: first.runId })).stage, 'FAILED');
  const previous = await readTestJson(path.join(first.runDir, 'state.json'));
  assert.equal(previous.nodes.partial.status, 'paused');
  assert.equal(previous.nodes.broken.status, 'failed');
  const sandbox = path.join(first.runDir, 'sandbox/partial');
  await fs.writeFile(path.join(sandbox, 'invalid.txt'), Buffer.from([0xff, 0xfe]));
  await fs.writeFile(path.join(sandbox, 'large.txt'), Buffer.alloc(DEFAULT_LIMITS.maxArtifactBytes + 1, 65));
  await fs.writeFile(path.join(ws, 'src/leak.txt'), 'outside the source sandbox');
  await fs.symlink(path.join(ws, 'src'), path.join(sandbox, 'link'), 'junction');
  await fs.mkdir(path.join(first.runDir, 'tasks/broken'), { recursive: true });
  await fs.writeFile(path.join(first.runDir, 'tasks/broken/broken.txt'), 'partially committed text');
  const modified = planOf({ ...partial, instruction: 'Revise', inputs: [] }, broken);
  const next = await lockTestPlan(svc, { workspaceRoot: ws, plan: modified, inheritFromRunId: first.runId });
  assert.deepEqual(next.seededTasks, ['partial', 'broken']);
  assert.deepEqual(next.inheritedTasks, []);
  const state = await readTestJson(path.join(next.runDir, 'state.json'));
  assert.deepEqual(state.nodes.partial.seedFiles.map(({ path }) => path), ['keep.txt']);
  assert.equal(await fs.readFile(path.join(next.runDir, 'seeds/partial/keep.txt'), 'utf8'), good);
  assert.equal(await fs.readFile(path.join(next.runDir, 'seeds/broken/broken.txt'), 'utf8'), 'partially committed text');
  assert.deepEqual(state.nodes.broken.outputs, []);
});

test('single-call drafts are omitted with a diagnostic when the mandatory prompt needs the budget', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const short = 'preserve this short draft';
  const huge = '长段落'.repeat(1200);
  let revision = false;
  const svc = createFormationService({ env: testEnv(ws), limits: { maxInputBytesPerCall: 8192, maxTotalInputBytes: 2400 },
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      if (!revision) return workerReply({ 'one.txt': huge, 'two.txt': short });
      assert.match(messages[1].content, /PREVIOUS DRAFT[\s\S]*preserve this short draft/);
      assert.doesNotMatch(messages[1].content, /<<<one\.txt>>>/);
      assert.ok(Buffer.byteLength(messages[0].content + messages[1].content) <= 2400);
      return workerReply({ 'one.txt': 'new long draft', 'two.txt': short + ' revised' });
    },
  });
  const task = textTask('writer', { role: 'research', outputs: [{ path: 'one.txt' }, { path: 'two.txt' }] });
  const lock = (plan, inheritFromRunId) => lockTestPlan(svc, { workspaceRoot: ws, plan, inheritFromRunId });
  const run = (runId) => svc.executeRun({ workspaceRoot: ws, runId });
  const first = await lock(planOf(task), null);
  assert.equal((await run(first.runId)).stage, 'EXECUTED');
  const next = await lock(planOf({ ...task, instruction: 'Update both files' }), first.runId);
  assert.deepEqual(next.seededTasks, ['writer']);
  revision = true;
  assert.equal((await run(next.runId)).stage, 'EXECUTED');
  const { nodes } = await svc.getStatus({ workspaceRoot: ws, runId: next.runId });
  assert.match(nodes[0].seedDiagnostics.join('\n'), /one\.txt.*输入预算.*跳过/);
  assert.equal(nodes[0].attempts, 1);
});

test('the shared contract reaches every Stage 2 role and both reviewers, and changes invalidate prior acceptance', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const contract = '仅 main.tex 定义 fig:taxonomy。\n趋势图统计 4 类，表头为 Year / Count，导出至少 300 dpi。';
  const tasks = ['code', 'write', 'research', 'figure', 'review'].map((role) => textTask(role, { role }));
  const plan = { ...planOf(...tasks), sharedContract: `\n${contract}\n` };
  const stageTwo = new Set();
  let cliReviews = 0;
  let apiReviews = 0;
  const inspectWorker = (prompt) => {
    const role = promptTask(prompt);
    assert.ok(prompt.includes(`SHARED CONTRACT (applies to all tasks):\n${contract}`));
    stageTwo.add(role);
    return { role, file: `${role}.txt` };
  };
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      const prompt = messages[1].content;
      if (!promptTask(prompt)) {
        apiReviews++;
        assert.match(prompt, /PLAN（含 plan\.sharedContract 跨节点契约）/);
        assert.ok(prompt.includes(JSON.stringify(contract)));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: reviewReply().text } }] });
      }
      const { role, file } = inspectWorker(prompt);
      return role === 'code' ? sandboxToolReply(1, ['write_file', { path: file, content: 'existing content' }])
        : workerReply({ [file]: 'existing content' });
    },
    codexImpl: async ({ cwd, prompt }) => {
      if (promptTask(prompt)) {
        const { file } = inspectWorker(prompt);
        return { text: JSON.stringify({ summary: 'existing content', files: [{ path: file, content: 'existing content' }] }) };
      }
      cliReviews++;
      assert.match(prompt, /plan\.sharedContract/);
      assert.equal((await readTestJson(path.join(cwd, 'PLAN.json'))).sharedContract, contract);
      return reviewReply();
    },
  });
  const lock = (newPlan, inheritFromRunId) => lockTestPlan(svc, { workspaceRoot: ws, plan: newPlan, inheritFromRunId });
  const args = (runId) => ({ workspaceRoot: ws, runId });
  const first = await lock(plan, null);
  assert.equal((await svc.executeRun(args(first.runId))).stage, 'EXECUTED');
  const state = await readTestJson(path.join(first.runDir, 'state.json'));
  assert.deepEqual(stageTwo, new Set(tasks.map(({ role }) => role)));
  for (const task of state.plan.tasks) {
    const expected = await computeInputDigest(task, ws, () => null, DEFAULT_LIMITS.maxInputBytesPerCall, contract);
    assert.equal(state.nodes[task.id].inputDigest, expected);
    assert.notEqual(expected, await computeInputDigest(task, ws, () => null, DEFAULT_LIMITS.maxInputBytesPerCall));
  }
  assert.equal((await svc.reviewRun(args(first.runId))).verdict, 'PASS');
  assert.equal(cliReviews, 1);
  await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
  const copied = await lock(plan, first.runId);
  const ids = tasks.map(({ id }) => id);
  assert.deepEqual(copied.inheritedTasks, ids);
  const copiedState = await readTestJson(path.join(copied.runDir, 'state.json'));
  assert.equal((await svc.reviewRun(args(copied.runId))).verdict, 'PASS');
  assert.equal(apiReviews, 1);
  const amended = await lock({ ...plan, sharedContract: contract.replace('4 类', '5 类') }, copied.runId);
  assert.notEqual(amended.planHash, copied.planHash);
  assert.deepEqual(amended.inheritedTasks, []);
  assert.deepEqual(amended.seededTasks, ids);
  assert.deepEqual(amended.pendingTasks, ids);
  const pending = await readTestJson(path.join(amended.runDir, 'state.json'));
  assert.notEqual(pending.fingerprint, copiedState.fingerprint);
  assert.ok(Object.values(pending.nodes).every((node) => node.seededFrom === copied.runId && !node.inputDigest && !node.outputs.length));
});

test('the contract is bounded and counted in both sandbox and single-call lock budgets', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const sharedContract = '图表分辨率至少 300 dpi。';
  for (const role of ['write', 'code']) {
    const bare = validatePlan(planOf(textTask(role, { role })));
    const task = bare.tasks[0];
    const sandbox = role === 'code';
    const bytes = sandbox ? estimateSandboxInputBytes(bare.name, task, [], DEFAULT_LIMITS, 'DeepSeek-V4.1-Flash-1017')
      : Buffer.byteLength(WORKER_SYSTEM[role] + buildTaskPrompt(bare.name, task, []));
    const svc = createFormationService({ env: testEnv(ws), enableSandbox: sandbox, limits: { maxInputBytesPerCall: bytes } });
    const lock = (plan) => lockTestPlan(svc, { workspaceRoot: ws, plan });
    await assert.rejects(lock({ ...bare, sharedContract }), { code: 'EINPUTPERCALL' });
    const locked = await lock(bare);
    await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  }
  const plan = planOf(textTask('article'));
  for (const value of [null, { filename: 'main.tex' }, '字'.repeat(4001), '\0', '\uD800']) {
    assert.throws(() => validatePlan({ ...plan, sharedContract: value }), /sharedContract.*4000/);
  }
  assert.equal(validatePlan({ ...plan, sharedContract: '📄'.repeat(4000) }).sharedContract, '📄'.repeat(4000));
  assert.deepEqual(validatePlan({ ...plan, sharedContract: ' \n ' }), validatePlan(plan));
});

test('plan lock flags missing deliverable extensions, the shared contract and unwired assembly inputs', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = createFormationService({ env: testEnv(ws) });
  const figures = textTask('graphics', { outputs: [{ path: 'plot.py', format: 'python' }] });
  const text = textTask('chapters', { outputs: [{ path: 'sections/body.tex' }] });
  const assemble = textTask('template', { instruction: '装配主模板并读取 plot.py 和 sections/body.tex。', dependsOn: ['chapters'] });
  const userGoal = '读取原文件 input.odt，生成 main.tex，无需导出 .zip。最终交付 PDF、Word (.docx)、.xlsx、.pptx 和 HTML 成品。';
  const args = { workspaceRoot: ws, userGoal, allowedReportOutputs: ['report/page.HTML'] };
  const locked = await svc.planLock({ ...args, plan: planOf(figures, text, assemble) });
  assert.match(locked.planWarnings[0], /sharedContract.*共享文件名.*标签归属.*统计口径.*分辨率/);
  assert.match(locked.planWarnings[1], /template.*plot\.py.*body\.tex.*dependsOn.*inputs/);
  const outputWarnings = locked.planWarnings.filter((warning) => /Stage 3 Review 将据此判 BLOCK/.test(warning));
  assert.deepEqual(outputWarnings.map((warning) => warning.match(/交付 (\.\w+)/)[1]), ['.pdf', '.docx', '.xlsx', '.pptx']);
  await svc.closeRun({ workspaceRoot: ws, runId: locked.runId });
  const correctedPlan = { ...planOf(figures, text, { ...assemble, dependsOn: ['graphics', 'chapters'], inputs: [
    { from: 'task', task: 'graphics', path: 'plot.py' }, { from: 'task', task: 'chapters', path: 'sections/body.tex' },
  ] }), sharedContract: '图由 plot.py 生成，摘要由主模板提供。' };
  const corrected = await svc.planLock({ ...args, plan: correctedPlan,
    allowedReportOutputs: [...args.allowedReportOutputs, 'report/main.PDF', 'report/main.docx', 'report/main.xlsx', 'report/main.pptx'] });
  assert.equal(corrected.planWarnings, undefined);
  await svc.closeRun({ workspaceRoot: ws, runId: corrected.runId });
  const english = await svc.planLock({ workspaceRoot: ws, plan: planOf(text),
    userGoal: 'Read source.pdf. Do not export a .pptx. Deliver final/report.docx and HTML.' });
  assert.deepEqual(english.planWarnings.map((warning) => warning.match(/交付 (\.\w+)/)[1]), ['.docx', '.html']);
});

test('whitelist-only relocks recover a plan-level BLOCK with zero Stage 2 calls and a fresh guard unlock', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const report = 'reports/final.PDF';
  const target = 'publish/worker.txt';
  let stageTwoCalls = 0;
  let reviewCalls = 0;
  const svc = createFormationService({ env: testEnv(ws), fetchImpl: async (_url, { body }) => {
    stageTwoCalls++;
    const id = promptTask(JSON.parse(body).messages[1].content);
    return workerReply({ [`${id}.txt`]: 'reviewed content' });
  }, codexImpl: async ({ cwd }) => {
    reviewCalls++;
    const material = await fs.readFile(path.join(cwd, 'USER_GOAL.md'), 'utf8');
    return material.includes(report) ? reviewReply() : reviewReply([{
      location: 'allowedReportOutputs', kind: 'plan', issue: 'PDF path is missing', impact: 'Cannot publish', fix: 'Add output path',
    }]);
  } });
  const plan = { ...planOf(textTask('worker'), textTask('analysis', { role: 'research' })), sharedContract: '统一指标定义。' };
  const args = { workspaceRoot: ws, plan, userGoal: '请交付最终 PDF 报告。', allowedApplyTargets: ['old/worker.txt'] };
  const first = await svc.planLock(args);
  assert.ok(first.planWarnings.some((warning) => /\.pdf.*allowedReportOutputs.*BLOCK/.test(warning)));
  const run = (runId) => ({ workspaceRoot: ws, runId });
  assert.equal((await svc.executeRun(run(first.runId))).stage, 'EXECUTED');
  assert.equal((await svc.reviewRun(run(first.runId))).verdict, 'BLOCK');
  assert.equal((await svc.getDashboardView(run(first.runId))).run.canAutoRepair, false);

  const corrected = { ...args, allowedReportOutputs: [report] };
  const second = await svc.planLock({ ...corrected, inheritFromRunId: first.runId });
  assert.equal(second.planHash, first.planHash);
  assert.equal(second.planWarnings, undefined);
  assert.equal(second.stage, 'EXECUTED');
  assert.deepEqual(second.inheritedTasks, ['worker', 'analysis']);
  assert.deepEqual(second.seededTasks, []);
  assert.deepEqual(second.pendingTasks, []);
  assert.equal((await svc.getStatus(run(second.runId))).budget.calls, 0);
  const guard = (Path) => runGuard(ws, 'gemini-4-neon', 'write_file', { Path });
  assert.equal((await guard(report)).decision, 'deny');
  assert.equal((await svc.reviewRun(run(second.runId))).verdict, 'PASS');
  assert.equal((await guard(report)).decision, 'allow');
  assert.equal((await guard('reports/another.pdf')).decision, 'deny');

  const third = await svc.planLock({ ...corrected, allowedApplyTargets: [target], inheritFromRunId: second.runId });
  assert.equal(third.stage, 'EXECUTED');
  assert.deepEqual(third.inheritedTasks, second.inheritedTasks);
  assert.deepEqual(third.pendingTasks, []);
  assert.equal((await guard(report)).decision, 'deny');
  assert.equal((await svc.reviewRun(run(third.runId))).verdict, 'PASS');
  const mappings = [{ taskId: 'worker', outputPath: 'worker.txt', targetPath: target }];
  assert.equal((await svc.applyOutputs({ ...run(third.runId), mappings, dryRun: false })).ok, true);
  assert.equal(await fs.readFile(path.join(ws, target), 'utf8'), 'reviewed content');
  assert.equal(stageTwoCalls, 2);
  assert.equal(reviewCalls, 3);
});

test('handoff carries pending drafts and a shared contract, and retry cannot auto-accept a pristine sandbox seed', async (t) => {
  const source = await mkWorkspace();
  const receiver = await mkWorkspace();
  t.after(() => Promise.all([source, receiver].map((ws) => fs.rm(ws, { recursive: true, force: true }))));
  const code = textTask('code', { role: 'code' });
  const plan = { ...planOf(code), sharedContract: 'Count 4 groups' };
  const makeService = (ws, fetchImpl) => createFormationService({ env: testEnv(ws), enableSandbox: true, fetchImpl });
  const svc = makeService(source, async () => sandboxToolReply(1, ['write_file', { path: 'code.txt', content: 'Group count: 4' }]));
  const original = await lockTestPlan(svc, { workspaceRoot: source, plan });
  assert.equal((await svc.executeRun({ workspaceRoot: source, runId: original.runId })).stage, 'EXECUTED');
  const sharedContract = 'Count 5 groups';
  const pending = await lockTestPlan(svc, { workspaceRoot: source, plan: { ...plan, sharedContract }, inheritFromRunId: original.runId });
  await fs.writeFile(path.join(pending.runDir, 'seeds/code/unregistered.txt'), 'not part of the saved draft');
  const bundle = await svc.exportHandoff({ workspaceRoot: source, runId: pending.runId });
  assert.equal(bundle.counts.seedFiles, 1);
  assert.equal(bundle.counts.taskFiles, 0);
  let calls = 0;
  const importedSvc = makeService(receiver, async (_url, { body }) => {
    const { messages } = JSON.parse(body);
    assert.ok(messages[1].content.includes(sharedContract));
    assert.ok(messages[1].content.includes(`PREVIOUS DRAFT (from ${original.runId}`));
    if (++calls === 1) return new Response('temporary authorization failure', { status: 403 });
    return sandboxToolReply(1, ['edit_file', { path: 'code.txt', old_text: 'count: 4', new_text: 'count: 5' }]);
  });
  const imported = await importedSvc.importHandoff({ workspaceRoot: receiver, bundlePath: bundle.bundlePath });
  const args = { workspaceRoot: receiver, runId: imported.runId };
  assert.equal((await importedSvc.getDashboardView(args)).run.nodes[0].seededFrom, original.runId);
  assert.equal((await importedSvc.executeRun(args)).stage, 'FAILED');
  const importedDir = path.join(receiver, '.formation/runs', imported.runId);
  assert.equal(await fs.readFile(path.join(importedDir, 'sandbox/code/code.txt'), 'utf8'), 'Group count: 4');
  await fs.rm(path.join(importedDir, 'sandbox/code/.sandbox_checkpoint.json'), { force: true });
  assert.equal((await importedSvc.executeRun({ ...args, isResume: true, approveBlocked: true })).stage, 'EXECUTED');
  assert.equal(await fs.readFile(path.join(importedDir, 'tasks/code/code.txt'), 'utf8'), 'Group count: 5');
  assert.equal(calls, 2);
});

test('lock rejects binary output, unsafe script paths and sandbox mapping conflicts before execution', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: true });
  const code = textTask('impl', { role: 'code' });
  for (const suffix of ['.PDF', '.PNG', '.docx', '.tgz', '.whl', '.woff2', '.so', '.mp4']) {
    assert.throws(() => validatePlan(planOf({ ...code, outputs: [{ path: 'artifact' + suffix }] })), /Stage 2.*UTF-8.*Stage 4/);
  }
  for (const script of ['../verify.py', 'C:/verify.py', './.formation/verify.py']) {
    assert.throws(() => validatePlan(planOf({ ...code, testCommand: { command: 'python', args: [script] } })), { code: 'EINVALIDPLAN' });
  }
  const lock = (...tasks) => lockTestPlan(svc, { workspaceRoot: ws, plan: planOf(...tasks) });
  await assert.rejects(lock({ ...code, outputs: [{ path: 'nested/.sandbox-tests/out.txt' }] }), /unavailable sandbox path/);
  await assert.rejects(lock({ ...code, outputs: [{ path: 'src/orig.py/out.txt' }],
    inputs: [{ from: 'workspace', path: 'src/orig.py' }] }), /sandbox file\/directory conflict/);
  const upstream = ['first', 'second'].map((id) => textTask(id, { outputs: [{ path: 'shared.txt' }] }));
  await assert.rejects(lock(...upstream, { ...code, dependsOn: ['first', 'second'],
    inputs: upstream.map(({ id }) => ({ from: 'task', task: id, path: 'shared.txt' })) }), /sandbox input collision/);
  await assert.rejects(lock({ ...code, outputs: [{ path: 'bad.csv', fromScratch: '.sandbox_inputs.json' }] }), /unavailable sandbox path/);

  await svc.saveUserSettings({ roles: { code: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' } } });
  for (const fields of [
    { requireTest: true }, { testCommand: { command: 'python', args: ['verify.py'] } },
    { outputs: [{ path: 'data.csv', fromScratch: 'data.csv' }] },
  ]) {
    await assert.rejects(lock({ ...code, ...fields }), { code: 'ESANDBOXENV' });
  }
  await svc.saveUserSettings({ roles: { code: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
  const result = await lock({ ...code, requireTest: true, outputs: [{ path: 'data.csv' }] });
  assert.ok(result.planWarnings.some((warning) => /fromScratch.*FORMATION_TEST_OUTPUT_DIR/.test(warning)));
});

test('lock requires userGoal, estimates non-sandbox upstream inputs and preflights the selected review channel', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = createFormationService({ env: testEnv(ws), enableSandbox: false });
  const simple = { workspaceRoot: ws, plan: planOf(textTask('simple')) };
  await assert.rejects(svc.planLock(simple), /userGoal/);
  await assert.rejects(svc.planLock({ ...simple, userGoal: '   ' }), /userGoal/);
  await assert.rejects(svc.planLock({ ...simple, userGoal: '长'.repeat(6001) }), /6000.*specPath/);
  const upstream = ['one', 'two', 'three'].map((id) => textTask(id));
  const downstream = textTask('merge', { dependsOn: upstream.map(({ id }) => id),
    inputs: upstream.map(({ id }) => ({ from: 'task', task: id, path: id + '.txt' })) });
  await assert.rejects(lockTestPlan(svc, { workspaceRoot: ws, plan: planOf(...upstream, downstream) }), /inline upstream artifacts/);

  const specPath = '_work/large-spec.txt';
  await fs.writeFile(path.join(ws, specPath), 'S'.repeat(259000));
  await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
  await assert.rejects(lockTestPlan(svc, { ...simple, specPath }), { code: 'EREVIEWBUDGET' });
  const warned = await lockTestPlan(svc, { ...simple, plan: planOf(textTask('a'), textTask('b')) });
  assert.ok(warned.planWarnings.some((warning) => /API Review.*262144/.test(warning)));
  await svc.closeRun({ workspaceRoot: ws, runId: warned.runId });
  await svc.saveUserSettings({ roles: { review: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' } } });
  assert.equal((await svc.planLock({ ...simple, specPath, userGoal: '🌐'.repeat(3500) })).ok, true);
});

test('a request can exceed the remaining input budget while smaller ready tasks still run', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const calls = [];
  const svc = createFormationService({
    env: testEnv(ws), limits: { concurrency: 1 },
    fetchImpl: async (_url, { body }) => {
      const id = promptTask(JSON.parse(body).messages[1].content);
      calls.push(id);
      return workerReply({ [id + '.txt']: 'ready' });
    },
  });
  const plan = planOf(textTask('large', { instruction: 'X'.repeat(4800) }), textTask('small'));
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  const manifestFile = path.join(locked.runDir, 'manifest.json');
  const manifest = await readTestJson(manifestFile);
  manifest.limits.maxTotalInputBytes = 3600;
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'PAUSED');
  assert.deepEqual(calls, ['small']);
  const { run } = await svc.getDashboardView(args);
  assert.equal(run.budgetExhausted, false);
  assert.equal(run.nodes[0].error.code, 'EINPUTREMAINING');
  assert.equal(run.nodes[0].blockReason, 'PAUSED_BUDGET');
  assert.equal(run.nodes[1].status, 'completed');
  const oldState = { status: BUDGET_EXHAUSTED, budgetExhaustion: 'EINPUTTOTAL', budget: run.budget };
  assert.equal(exhaustedRunBudget(oldState, manifest.limits), null);
});

test('API Review charges the full test evidence and declines an oversized packet before dispatch', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let logBytes = 1;
  let apiCalls = 0;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const request = JSON.parse(body);
      if (!request.tools) {
        apiCalls++;
        assert.match(request.messages[1].content, /TEST_EVIDENCE tasks\/impl\/\.sandbox_evidence\.json/);
        const bytes = request.messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0);
        assert.ok(bytes <= 256 * 1024);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: reviewReply().text } }] });
      }
      return sandboxToolReply(1,
        ['write_files', { files: ['first.txt', 'second.txt'].map((path) => ({ path, content: 'A'.repeat(124000) })) }],
        ['run_test', { command: 'python', args: ['-c', `print("L" * ${logBytes})`] }],
      );
    },
  });
  await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
  const plan = planOf(textTask('impl', { role: 'code', requireTest: true,
    outputs: [{ path: 'first.txt' }, { path: 'second.txt' }] }));
  for (const size of [1, 12000]) {
    logBytes = size;
    const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan });
    const args = { workspaceRoot: ws, runId: locked.runId };
    assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
    const review = await svc.reviewRun(args);
    assert.equal(review.verdict, size === 1 ? 'PASS' : 'BLOCK');
    if (size > 1) assert.ok(review.truncated.length);
    await svc.closeRun(args);
  }
  assert.equal(apiCalls, 1);
});

test('sandbox compacts a second request to the remaining run input bytes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '_work');
  const task = textTask('impl', { role: 'code' });
  const parts = [{ label: 'workspace:reference.txt', text: 'X'.repeat(14000) }];
  const budget = { calls: 0, inputBytes: 0, outputTokensReserved: 0 };
  const planName = 'Test remaining input';
  const first = estimateSandboxInputBytes(planName, task, parts, DEFAULT_LIMITS, 'mock');
  const limits = { ...DEFAULT_LIMITS, maxTotalInputBytes: first * 2 + 700 };
  const sealed = await runSandboxTask({
    rootReal: await fs.realpath(ws), runDir, task, planName, parts, limits,
    getBudget: () => budget,
    onStep: (step) => {
      if (step.type !== 'call-start') return;
      budget.calls++;
      budget.inputBytes += step.inputBytes;
      budget.outputTokensReserved += step.maxTokens;
    },
    endpoint: acceptanceEndpoint(async (_url, { body }) => {
      assert.ok(budget.inputBytes <= limits.maxTotalInputBytes);
      if (budget.calls === 1) return sandboxToolReply(1, ['read_file', { path: 'reference.txt' }]);
      assert.ok(Buffer.byteLength(body) <= first + 700);
      return sandboxToolReply(2, ['write_file', { path: 'impl.txt', content: 'sealed' }]);
    }),
  });
  assert.equal(budget.calls, 2);
  assert.equal(sealed.files.get('impl.txt').content, 'sealed');
});

test('HTTP retries and output-cap downgrade each reserve a request and persist their actual cap', async (t) => {
  for (const maxCalls of [3, 1]) {
    const ws = await mkWorkspace();
    t.after(() => fs.rm(ws, { recursive: true, force: true }));
    const requestedCaps = [];
    const svc = createFormationService({
      env: testEnv(ws), limits: { maxCalls },
      fetchImpl: async (_url, { body }) => {
        requestedCaps.push(JSON.parse(body).max_tokens);
        if (requestedCaps.length === 1) return new Response('busy', { status: 429, headers: { 'Retry-After': '0.01' } });
        if (requestedCaps.length === 2) return new Response('max_tokens must be <= 32768', { status: 400 });
        return workerReply({ 'impl.txt': 'done' });
      },
    });
    const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: planOf(textTask('impl')) });
    const result = await svc.executeRun({ workspaceRoot: ws, runId: locked.runId });
    assert.equal(result.stage, maxCalls === 3 ? 'EXECUTED' : BUDGET_EXHAUSTED);
    assert.deepEqual(requestedCaps, maxCalls === 3 ? [65536, 65536, 32768] : [65536]);
    const state = await readTestJson(path.join(locked.runDir, 'state.json'));
    assert.equal(state.budget.calls, requestedCaps.length);
    assert.equal(state.budget.outputTokensReserved, requestedCaps.reduce((sum, cap) => sum + cap, 0));
    assert.equal(state.nodes.impl.attempts, requestedCaps.length);
    assert.deepEqual(state.nodes.impl.calls.map(({ httpStatus }) => httpStatus), maxCalls === 3 ? [429, 400, 200] : [429]);
    assert.equal(state.budget.inputBytes, state.nodes.impl.calls[0].inputBytes * requestedCaps.length);
  }
});

test('each non-sandbox role gets its own resume guidance and pays for the full prompt', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let continuing = false;
  const roles = ['code', 'write', 'research', 'figure'];
  const guidance = Object.fromEntries(roles.map((role) => [role, `Only ${role} receives this user direction.`]));
  let chargedBytes = 0;
  const seen = [];
  const validatePrompt = (system, prompt) => {
    const role = promptTask(prompt);
    assert.match(prompt, /HUMAN GUIDANCE/);
    for (const [id, note] of Object.entries(guidance)) assert.equal(prompt.includes(note), id === role);
    chargedBytes += Buffer.byteLength(system + prompt);
    seen.push(role);
    return role;
  };
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: false,
    fetchImpl: async (_url, { body }) => {
      if (!continuing) return new Response('failed', { status: 403 });
      const { messages } = JSON.parse(body);
      const id = validatePrompt(messages[0].content, messages[1].content);
      return workerReply({ [id + '.txt']: 'fixed' });
    },
    codexImpl: async ({ system, prompt }) => {
      if (!continuing) throw new Error('offline');
      const id = validatePrompt(system, prompt);
      return { text: JSON.stringify({ summary: 'fixed', files: [{ path: id + '.txt', content: 'fixed' }] }) };
    },
  });
  const plan = planOf(...roles.map((role) => textTask(role, { role })));
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'FAILED');
  const file = path.join(locked.runDir, 'state.json');
  const before = await readTestJson(file);
  continuing = true;
  assert.equal((await svc.executeRun({ ...args, guidance, isResume: true })).stage, 'EXECUTED');
  assert.deepEqual([...seen].sort(), [...roles].sort());
  assert.equal((await readTestJson(file)).budget.inputBytes - before.budget.inputBytes, chargedBytes);
  await svc.closeRun(args);

  const constrained = createFormationService({
    env: testEnv(ws), enableSandbox: false, limits: { maxInputBytesPerCall: 4500 },
    fetchImpl: async () => assert.fail('the guidance exceeds the per-call limit'),
  });
  const small = await lockTestPlan(constrained, { workspaceRoot: ws, plan: planOf(textTask('impl', { instruction: 'X'.repeat(1600) })) });
  const tooBig = await constrained.executeRun({ workspaceRoot: ws, runId: small.runId, guidance: 'Y'.repeat(1800), isResume: true });
  assert.equal(tooBig.nodes[0].error.code, 'EINPUTPERCALL');
  assert.equal(tooBig.usage.calls, 0);
});

test('sandbox reports original test output and per-artifact errors when a passing process fails collection', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let calls = 0;
  const svc = createFormationService({
    env: testEnv(ws), enableSandbox: true,
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      assert.match(messages[0].content, /os\.environ\["FORMATION_TEST_OUTPUT_DIR"\]/);
      assert.match(messages[0].content, /fromScratch.*passing test batch/);
      assert.match(messages[0].content, /add_figure\(doc, image_path, caption_text/);
      assert.match(messages[0].content, /create_figure\(width_cm=15\.0, height_cm=6\.5.*\*\*kwargs/);
      assert.match(messages[0].content, /pct_change\(baseline, current/);
      calls++;
      return sandboxToolReply(calls, ['run_test', { command: 'python', args: ['-c', [
        'import os', 'from pathlib import Path', 'print("original test stdout")',
        'Path(os.environ["FORMATION_TEST_OUTPUT_DIR"],"table.csv").write_text("unexpected header")',
      ].join('\n')] }]);
    },
  });
  const plan = planOf(textTask('impl', { role: 'code', outputs: [{ path: 'table.csv', fromScratch: 'table.csv', mustContain: ['expected,header'] }] }));
  const lock = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  const args = { workspaceRoot: ws, runId: lock.runId };
  assert.equal((await svc.executeRun(args)).stage, 'FAILED');
  const [node] = (await svc.getDashboardView(args)).run.nodes;
  assert.equal(node.error.code, 'EACCEPT');
  assert.match(node.error.message, /Sandbox task impl stopped/);
  const { lastFailedTest, lastTestError, outputChecks } = node.diagnostics;
  assert.equal(lastFailedTest.exitCode, 0);
  assert.equal(lastFailedTest.command, 'python');
  assert.match(lastFailedTest.stdout, /original test stdout/);
  assert.match(lastTestError, /table\.csv:.*missing required text/);
  assert.equal(lastFailedTest.collectionErrors[0].path, 'table.csv');
  assert.match(outputChecks[0].stagingPath, /sandbox\/impl\/\.sandbox-tests\/\.runs\/test-.+\/table\.csv$/);
  assert.equal(outputChecks[0].error, lastFailedTest.collectionErrors[0].error);
  assert.equal(calls, 3);
});

test('new scratch fixtures keep preparation active and repeated output rewrites stop before the round ceiling', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const rootReal = await fs.realpath(ws);
  const runDir = path.join(rootReal, '_work');
  let round = 0;
  const completed = await runSandboxTask({
    rootReal, runDir, task: textTask('fixtures', { role: 'code' }), planName: 'Prepare distinct test files', limits: DEFAULT_LIMITS,
    endpoint: acceptanceEndpoint(async () => {
      round++;
      if (round <= 8) return sandboxToolReply(round, ['write_file', { path: `.sandbox-tests/fixture-${round}.txt`, content: 'sample' }]);
      return sandboxToolReply(round, ['write_file', { path: 'fixtures.txt', content: 'ready' }]);
    }),
  });
  assert.equal(completed.stats.totalRoundsUsed, 9);
  let rewrites = 0;
  await assert.rejects(runSandboxTask({
    rootReal, runDir, task: textTask('churn', { role: 'code', outputs: [{ path: 'out.txt' }, { path: 'missing.txt' }] }),
    planName: 'Repeat writes', limits: DEFAULT_LIMITS,
    endpoint: acceptanceEndpoint(async () => {
      rewrites++;
      return sandboxToolReply(rewrites, ['write_file', { path: 'out.txt', content: 'revision ' + rewrites }]);
    }),
  }), (error) => {
    assert.equal(error.blockReason, 'BLOCKED_STALLED');
    assert.equal(error.diagnostics.earlyStopReason, 'repeated_output_writes');
    assert.equal(error.diagnostics.triage.totalRoundsUsed, rewrites);
    assert.deepEqual(error.diagnostics.triage.repeatedWrites, [{ path: 'out.txt', rewrites: rewrites - 1 }]);
    return true;
  });
  assert.ok(rewrites <= 12);
});

test('SVG acceptance requires a well-formed single SVG root and keeps active content checks', async () => {
  const output = { path: 'figure.svg', format: 'svg' };
  const valid = '<?xml version="1.0" encoding="utf-8" standalone="no"?>\n' +
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
    '<svg xmlns="http://www.w3.org/2000/svg"><g id="label"><text>Q &amp; A</text></g></svg>';
  assert.equal((await validateOutput(output, valid, 'figure', DEFAULT_LIMITS)).content, valid);
  for (const content of [
    'standalone plain text', '<html><svg/></html>', '<svg><g></svg>', '<svg/><svg/>', '<svg width=123/>',
    '<svg><text>&bad;</text></svg>', '<svg><script/></svg>', '<svg onload="alert"/>',
    '<svg><image href="https://example.invalid/a.png"/></svg>',
  ]) {
    await assert.rejects(validateOutput(output, content, 'figure', DEFAULT_LIMITS), { code: 'EACCEPT' });
  }
});

test('handoff verifies and rebinds PASS to the new active run or returns it for independent review', async (t) => {
  const [sender, receiver, changed, tampered] = await Promise.all(Array.from({ length: 4 }, () => mkWorkspace()));
  t.after(() => Promise.all([sender, receiver, changed, tampered].map((ws) => fs.rm(ws, { recursive: true, force: true }))));
  const makeService = (ws) => createFormationService({
    env: testEnv(ws), fetchImpl: async () => workerReply({ 'impl.txt': 'verified' }),
    codexImpl: async () => reviewReply(),
  });
  const origin = makeService(sender);
  const allowed = ['report.txt'];
  const plan = { ...planOf(textTask('impl', { inputs: [{ from: 'workspace', path: '_work/spec.md' }] })),
    sharedContract: '使用规格文件的精度口径。' };
  const locked = await lockTestPlan(origin, { workspaceRoot: sender, plan, specPath: '_work/spec.md',
    allowedReportOutputs: allowed, allowedApplyTargets: allowed });
  const source = { workspaceRoot: sender, runId: locked.runId };
  await origin.executeRun(source);
  assert.equal((await origin.reviewRun(source)).verdict, 'PASS');
  const exported = await origin.exportHandoff(source);

  const importedService = makeService(receiver);
  const imported = await importedService.importHandoff({ workspaceRoot: receiver, bundlePath: exported.bundlePath });
  assert.notEqual(imported.runId, source.runId);
  assert.equal(imported.stage, 'REVIEW_PASSED');
  assert.deepEqual(imported.reviewRebind, { status: 'rebound', verdict: 'PASS' });
  const receiverArgs = { workspaceRoot: receiver, runId: imported.runId };
  const receiverDir = path.join(receiver, '.formation/runs', imported.runId);
  const gateFile = path.join(receiverDir, 'review_gate.json');
  const active = await readTestJson(path.join(receiver, '.formation/active_run.json'));
  const manifest = await readTestJson(path.join(receiverDir, 'manifest.json'));
  assert.equal(active.runId, imported.runId);
  assert.equal((await readTestJson(gateFile)).runId, imported.runId);
  assert.equal(active.reviewGateHash, manifest.reviewGateHash);
  assert.equal(active.reviewGateHash, await hashFile(gateFile));
  assert.equal((await importedService.getStatus(receiverArgs)).reviewGateUnlocked, true);
  assert.equal((await runGuard(receiver, 'gemini-4-neon', 'run_command', { command: 'echo checked > report.txt' })).decision, 'allow');
  const mappings = [{ taskId: 'impl', outputPath: 'impl.txt', targetPath: 'report.txt' }];
  assert.equal((await importedService.applyOutputs({ ...receiverArgs, mappings, dryRun: false })).ok, true);

  await fs.writeFile(path.join(changed, '_work/spec.md'), 'Changed on the receiver');
  const changedService = makeService(changed);
  const stale = await changedService.importHandoff({ workspaceRoot: changed, bundlePath: exported.bundlePath });
  const staleArgs = { workspaceRoot: changed, runId: stale.runId };
  assert.equal(stale.stage, 'EXECUTED');
  assert.equal(stale.reviewRebind.status, 'requires-review');
  assert.match(stale.reviewRebind.reason, /输入.*不一致/);
  await assert.rejects(changedService.applyOutputs({ ...staleArgs, mappings }), { code: 'EGATELOCKED' });
  assert.equal((await changedService.reviewRun(staleArgs)).verdict, 'PASS');

  const oldGate = path.join(locked.runDir, 'review_gate.json');
  const tamperedRecord = await readTestJson(oldGate);
  tamperedRecord.summary = 'Changed after review';
  await fs.writeFile(oldGate, JSON.stringify(tamperedRecord, null, 2) + '\n');
  const badBundle = await origin.exportHandoff(source);
  const recovered = await makeService(tampered).importHandoff({ workspaceRoot: tampered, bundlePath: badBundle.bundlePath });
  assert.equal(recovered.stage, 'EXECUTED');
  assert.equal(recovered.reviewRebind.status, 'requires-review');
  assert.match(recovered.reviewRebind.reason, /review gate does not match/);
});

test('handoff rebinds BLOCK with ownership and auto-review can reuse or update attached image paths', async (t) => {
  const [sender, keep, update] = await Promise.all(Array.from({ length: 3 }, () => mkWorkspace()));
  t.after(() => Promise.all([sender, keep, update].map((ws) => fs.rm(ws, { recursive: true, force: true }))));
  const originalImage = '_work/first.png';
  const replacementImage = '_work/replacement.png';
  const blockers = [{ location: 'impl.txt', issue: 'missing conclusion', impact: 'incomplete', fix: 'add conclusion', kind: 'task', taskIds: ['impl'] }];
  await fs.writeFile(path.join(sender, originalImage), 'image test fixture');
  const origin = createFormationService({
    env: testEnv(sender),
    fetchImpl: async () => workerReply({ 'impl.txt': 'draft' }),
    codexImpl: async ({ images, reasoningEffort }) => {
      assert.deepEqual(images, [await fs.realpath(path.join(sender, originalImage))]);
      assert.equal(reasoningEffort, 'medium');
      return reviewReply(blockers);
    },
  });
  const { channels } = await origin.getSettingsView();
  await origin.saveUserSettings({ channels: { ...channels,
    'openai-codex-cli': { ...channels['openai-codex-cli'], reasoningEffort: 'medium' },
  } });
  const locked = await lockTestPlan(origin, { workspaceRoot: sender, plan: planOf(textTask('impl')) });
  const sourceArgs = { workspaceRoot: sender, runId: locked.runId };
  await origin.executeRun(sourceArgs);
  assert.equal((await origin.reviewRun({ ...sourceArgs, images: [originalImage] })).verdict, 'BLOCK');
  const exported = await origin.exportHandoff(sourceArgs);
  await fs.writeFile(path.join(update, replacementImage), 'updated fixture');
  for (const [receiver, attachments] of [[keep, undefined], [update, [replacementImage]]]) {
    let reviews = 0;
    const svc = createFormationService({
      env: testEnv(receiver),
      fetchImpl: async (_url, { body }) => {
        assert.match(JSON.parse(body).messages[1].content, /REVIEW_REPAIR_FEEDBACK/);
        return workerReply({ 'impl.txt': attachments ? 'draft' : 'draft with conclusion' });
      },
      codexImpl: async ({ images }) => {
        reviews++;
        assert.deepEqual(images, [await fs.realpath(path.join(receiver, attachments?.[0] || originalImage))]);
        return reviewReply();
      },
    });
    const imported = await svc.importHandoff({ workspaceRoot: receiver, bundlePath: exported.bundlePath });
    assert.equal(imported.stage, 'REVIEW_BLOCKED');
    const args = { workspaceRoot: receiver, runId: imported.runId };
    const { run } = await svc.getDashboardView(args);
    assert.equal(run.canAutoRepair, true);
    assert.equal(run.autoRepairDisabledReason, null);
    assert.deepEqual(run.review.blocking_issues, blockers);
    assert.deepEqual(run.reviewImages, [originalImage]);
    assert.equal((await svc.executeRun({ ...args, isResume: true, autoRoute: true, autoReview: true, images: attachments })).stage, 'REVIEW_PASSED');
    assert.deepEqual((await svc.getDashboardView(args)).run.reviewImages, attachments || [originalImage]);
    assert.equal(reviews, 1);
  }
});

test('dashboard copies original diagnostics and sends image edits while inheriting configured review effort', async () => {
  const source = await fs.readFile(new URL('ui/src/app.js', import.meta.url), 'utf8');
  const code = source.replace(/^import[\s\S]*?from '@modelcontextprotocol\/ext-apps';/, '').replace(/^boot\(\)\.catch\([^\n]+$/m, '');
  const requests = [];
  let copied;
  let run;
  const dashboard = vm.runInNewContext(code + '\n({ state, refreshDashboard, renderDashboardHtml, runIntervention, copyTroubleshootingPrompt });', {
    AbortController,
    document: { getElementById: () => null, addEventListener() {} },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    App: class {
      async callServerTool(request) {
        if (request.name === 'formation_dashboard_get') return { structuredContent: { workspaceRoot: 'C:/workspace', run } };
        requests.push(request);
        return { structuredContent: { ok: true } };
      }
    },
  });
  const error = { code: 'EACCEPT', message: 'original <raw error>' };
  const runTest = { command: 'python', args: ['verify.py'], exitCode: 0, stderr: 'RAW STDERR', stdout: 'RAW STDOUT',
    collectionErrors: [{ path: 'missing.txt', error: 'bad header' }] };
  const node = { id: 'impl', status: 'blocked', error, declaredOutputs: ['missing.txt'],
    diagnostics: { lastFailedTest: runTest, lastTestError: 'bad header', stagingPath: 'sandbox/impl',
      outputChecks: [{ path: 'missing.txt', stagingPath: 'sandbox/impl/missing.txt', error: 'bad header' }],
      scratchFiles: [{ path: '.sandbox-tests/other.txt' }], triage: { reason: 'summary only' } } };
  const review = { verdict: 'BLOCK', summary: 'review', blocking_issues: [{ kind: 'plan', taskIds: ['impl'], issue: 'plan changed' }] };
  run = { runId: 'imported', name: '检查任务', stage: 'REVIEW_BLOCKED', isActive: true, review,
    canAutoRepair: false, autoRepairDisabledReason: '计划级阻断项', reviewImages: ['_work/old.png'],
    suggestedRepairs: [{ id: 'impl', feedback: 'candidate' }],
    nodes: [node, { id: 'old', status: 'completed', inheritedFrom: 'previous' }, { id: 'revision', status: 'pending', seededFrom: 'previous' }] };
  await dashboard.refreshDashboard(false);
  const html = dashboard.renderDashboardHtml();
  for (const part of ['复制排错提示词', '已继承', '带底稿修订', '计划级阻断项', 'EACCEPT', 'original &lt;raw error&gt;',
    'summary only', 'sandbox/impl/missing.txt', 'bad header', '_work/old.png', '审查深度随渠道']) {
    assert.ok(html.includes(part), part);
  }
  assert.doesNotMatch(html, /data-dash-act="auto-repair"|<raw error>/);
  await dashboard.copyTroubleshootingPrompt();
  const context = JSON.parse(copied.slice(copied.indexOf('\n\n') + 2));
  assert.equal(context.taskName, run.name);
  assert.equal(context.stage, run.stage);
  assert.deepEqual(context.nodes[0].error, error);
  assert.deepEqual(context.nodes[0].lastFailedTest, runTest);
  assert.deepEqual(context.nodes[0].declaredOutputs, ['missing.txt']);
  assert.deepEqual(context.nodes[0].scratchFiles, [{ path: '.sandbox-tests/other.txt' }]);
  assert.deepEqual(context.review.blockingIssues, review.blocking_issues);
  assert.match(copied, /定点修正[\s\S]*用户确认[\s\S]*inheritFromRunId/);
  await dashboard.runIntervention('auto-repair');
  assert.equal(requests.length, 0);
  await dashboard.runIntervention('review');
  assert.equal(requests[0].name, 'formation_review');
  assert.equal(requests[0].arguments.reasoningEffort, undefined);
  assert.equal(requests[0].arguments.images, undefined);

  run = { ...run, canAutoRepair: true, autoRepairDisabledReason: null };
  await dashboard.refreshDashboard(false);
  dashboard.state.dashReviewImages = '  _work/new.png\n\n_work/second.png  ';
  dashboard.state.dashReviewEffort = 'max';
  await dashboard.runIntervention('auto-repair');
  assert.equal(requests[1].name, 'formation_resume');
  assert.deepEqual([...requests[1].arguments.images], ['_work/new.png', '_work/second.png']);
  assert.equal(requests[1].arguments.reasoningEffort, 'max');

  run = { ...run, reviewReasoningEffortOverride: 'low' };
  await dashboard.refreshDashboard(false);
  assert.match(dashboard.renderDashboardHtml(), /沿用审查深度（low）/);
});

test('LaTeX validation reports swallowed braces and duplicate labels, and ignores comments and literal examples', async () => {
  const output = { path: 'body.tex', format: 'text' };
  const caption = '\\caption{Accuracy reached 71.2% on the full dataset}\n';
  await assert.rejects(validateOutput(output, caption, 'write', DEFAULT_LIMITS), /LaTeX body\.tex: L1.*未转义 %/);
  await assert.rejects(validateOutput(output, '\\section{Top 50%}\ntext\n', 'research', DEFAULT_LIMITS), /L1.*右花括号/);
  await assert.rejects(validateOutput(output, '\\caption{Top 50% on all trials\n', 'research', DEFAULT_LIMITS), /L1.*后续文字/);
  await assert.rejects(validateOutput(output, '\\label{fig:test}\n\\label{fig:test}\n', 'figure', DEFAULT_LIMITS), /L2.*重复.*fig:test.*第 1 行/);
  await assert.rejects(validateOutput(output, '\\label{fig:test}\n\\label % keep this comment\n  {fig:test}\n', 'figure', DEFAULT_LIMITS), /L2.*重复/);
  const valid = [
    '\\caption{Accuracy reached 71.2\\%}',
    '\\section{Valid title 50% intended comment with } inside it',
    '}',
    '\\label{fig:test}% \\label{fig:test}',
    'A normal trailing comment after 10% \\label{fig:test} and }',
    '\\verb|\\label{fig:test} 99%}|',
    '\\verb[\\label{fig:test}[ \\label{fig:second}',
    '\\url{https://example.com/some%20path}',
    '\\begin{verbatim}',
    '\\label{fig:test}',
    '\\caption{80%}',
    '\\end{verbatim}',
    '\\iffalse',
    '\\label{fig:test}',
    '\\fi',
    '\\ifdefined\\optionalCommand \\label{fig:test}\\else\\label{fig:test}\\fi',
    '\\newcommand{\\example}{%',
    '  \\label{fig:test}}',
    '\\\\label{fig:test}',
  ].join('\r\n');
  await validateOutput(output, valid, 'code', DEFAULT_LIMITS);
});

test('Stage 2 uses the rejected TeX response for local edits and preserves the other file', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/tex-retry');
  const invalid = 'Keep this paragraph.\r\n\\caption{Accuracy 71.2% on all trials}\nKeep this line ending.\n';
  const appendix = '\\label{app:item}\nThe second section.\n\\label{app:item}\n';
  const companion = 'keep exactly\r\n';
  let calls = 0;
  const outputs = ['paper.tex', 'appendix.tex', 'refs.txt'].map((path) => ({ path }));
  const result = await runPlan(planOf(textTask('paper', { outputs })), {
    root: ws, runDir, roles: acceptanceRoles,
    generate: async ({ prompt }) => {
      if (++calls === 1) return { text: JSON.stringify({ summary: '', files: [
        { path: 'paper.tex', content: invalid }, { path: 'appendix.tex', content: appendix }, { path: 'refs.txt', content: companion },
      ] }) };
      assert.ok(prompt.includes(invalid));
      assert.match(prompt, /REPAIR NOTE[\s\S]*未转义 %[\s\S]*PREVIOUS DRAFT \(from last reply/);
      assert.match(prompt, /LaTeX appendix\.tex: L3.*重复/);
      return { text: JSON.stringify({ summary: '', files: [
        { path: 'paper.tex', edits: [{ old_text: '71.2%', new_text: '71.2\\%' }] },
        { path: 'appendix.tex', edits: [{ old_text: 'The second section.\n\\label{app:item}', new_text: 'The second section.\n\\label{app:second}' }] },
        { path: 'refs.txt', unchanged: true },
      ] }) };
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.equal(calls, 2);
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/paper/paper.tex'), 'utf8'), invalid.replace('71.2%', '71.2\\%'));
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/paper/appendix.tex'), 'utf8'), appendix.replace(/\{app:item\}\n$/, '{app:second}\n'));
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/paper/refs.txt'), 'utf8'), companion);
});

test('Stage 3 TeX preflight blocks CLI and API reviews before invocation and reports file owners and lines', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let reviewCalls = 0;
  const svc = createFormationService({
    env: testEnv(ws),
    fetchImpl: async (_url, { body }) => {
      const id = promptTask(JSON.parse(body).messages[1].content);
      if (!id) {
        reviewCalls++;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: reviewReply().text } }] });
      }
      const selected = id === 'paper' ? 'Body' : 'Placeholder';
      return workerReply({ [id + '.tex']: [
        '\\begin{abstract}' + selected + '\\end{abstract}',
        '\\begin{IEEEkeywords}workflow\\end{IEEEkeywords}',
        '\\label{fig:arch}',
        '% 中文附注尚待补齐',
      ].join('\n') });
    },
    codexImpl: async () => { reviewCalls++; return reviewReply(); },
  });
  const plan = planOf(...['paper', 'template'].map((id) => textTask(id, {
    role: 'research', outputs: [{ path: id + '.tex' }],
  })));
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  for (const channel of ['cli', 'api']) {
    if (channel === 'api') await svc.saveUserSettings({ roles: { review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' } } });
    const review = await svc.reviewRun(args);
    assert.equal(review.stage, 'REVIEW_BLOCKED');
    assert.match(review.summary, /LaTeX.*3 项阻断.*未调用/);
    assert.deepEqual(review.blocking_issues.map(({ taskIds }) => taskIds), Array(3).fill(['paper', 'template']));
    for (const [command, line] of [['\\begin{abstract}', 1], ['\\begin{IEEEkeywords}', 2], ['\\label{fig:arch}', 3]]) {
      const item = review.blocking_issues.find(({ issue }) => issue.includes(command));
      assert.equal(item.location, 'paper/paper.tex:L' + line);
      assert.ok(item.issue.includes('template/template.tex:L' + line));
    }
    const status = await svc.getStatus(args);
    assert.equal((await svc.getDashboardView(args)).run.canAutoRepair, true);
    assert.ok(status.reviewPrecheckHits.some((hit) => hit.includes('防御性表达')));
    assert.equal((await readTestJson(review.gateFile)).sandbox, 'preflight');
  }
  assert.equal(reviewCalls, 0);
  assert.match(await fs.readFile(path.join(locked.runDir, 'review_bundle/PRECHECK.md'), 'utf8'), /重复定义.*IEEEkeywords/);
});

test('identical labels in independent LaTeX documents do not block their separate compilations', () => {
  const main = '\\documentclass{article}\n\\begin{abstract}One\\end{abstract}\n\\label{sec:intro}\n';
  const files = [
    { taskId: 'one', path: 'one.tex', content: main + '\\input{parts/body}\n' },
    { taskId: 'two', path: 'two.tex', content: main },
  ];
  assert.deepEqual(checkTexArtifacts(files), []);
  files.push({ taskId: 'body', path: 'parts/body.tex', content: '\\label{sec:intro}\n' });
  const issues = checkTexArtifacts(files);
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].taskIds, ['one', 'body']);
});

test('same-run draft repair covers write, research and figure with a bounded, hash-checked baseline', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/same-run-draft');
  const tasks = ['write', 'research', 'figure'].map((role) => textTask(role, {
    role, outputs: [{ path: 'note.txt' }, { path: 'big.txt' }, { path: 'tampered.txt' }],
  }));
  const large = '旧稿'.repeat(1200);
  let repair = false;
  const options = {
    root: ws, runDir, roles: acceptanceRoles, limits: { maxInputBytesPerCall: 3000 },
    generate: async ({ role, prompt, system }) => {
      if (!repair) return { text: JSON.stringify({ summary: '', files: [
        { path: 'note.txt', content: 'prior ' + role + '\r\n' },
        { path: 'big.txt', content: large },
        { path: 'tampered.txt', content: 'verified original' },
      ] }) };
      assert.match(prompt, /REVIEW_REPAIR_FEEDBACK[\s\S]*Change one phrase/);
      assert.ok(prompt.includes('prior ' + role + '\r\n'));
      assert.doesNotMatch(prompt, /<<<big\.txt>>>|forged draft/);
      assert.match(prompt, /Previous draft for "big\.txt" is available only for "unchanged":true/);
      assert.ok(Buffer.byteLength(prompt + system) <= 3000);
      return { text: JSON.stringify({ summary: '', files: [
        { path: 'note.txt', edits: [{ old_text: 'prior', new_text: 'revised' }] },
        { path: 'big.txt', unchanged: true },
        { path: 'tampered.txt', content: 'verified original' },
      ] }) };
    },
  };
  assert.equal((await runPlan(planOf(...tasks), options)).ok, true);
  for (const { id } of tasks) await fs.writeFile(path.join(runDir, 'tasks', id, 'tampered.txt'), 'forged draft');
  repair = true;
  const result = await runPlan(planOf(...tasks), { ...options, repairId: 'round-one',
    repairNotes: Object.fromEntries(tasks.map(({ id }) => [id, 'Change one phrase.'])) });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  const state = await readTestJson(path.join(runDir, 'state.json'));
  for (const { id } of tasks) {
    assert.match(state.nodes[id].seedDiagnostics.join('\n'), /tampered\.txt.*哈希/);
    assert.match(state.nodes[id].seedDiagnostics.join('\n'), /big\.txt.*输入预算/);
    assert.equal(await fs.readFile(path.join(runDir, 'tasks', id, 'note.txt'), 'utf8'), 'revised ' + id + '\r\n');
    assert.equal(await fs.readFile(path.join(runDir, 'tasks', id, 'big.txt'), 'utf8'), large);
  }
});

test('a joint paper and sandbox QA repair tests real upstream files and only reruns affected readers', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const calls = new Map();
  const original = '\\includegraphics{fig_guidance_loop.pdf}\n';
  const previousCheck = 'assert len(figures) > 0';
  const requiredCheck = 'assert figures == ["fig_system_arch.pdf", "fig_results.pdf", "fig_data.pdf"]';
  const testScript = [
    'from pathlib import Path',
    'figures = Path("figures.txt").read_text(encoding="utf-8").splitlines()',
    'paper = Path("paper.tex").read_text(encoding="utf-8")',
    previousCheck,
  ].join('\n') + '\n';
  const issues = [{ taskIds: ['paper', 'qa'], location: 'paper/paper.tex:1', kind: 'contract',
    issue: 'Report and QA disagree with figure inventory.',
    fix: 'paper: reference fig_system_arch.pdf. qa: check the full figure inventory and actual paper reference.' }];
  let reviewCalls = 0;
  const svc = createFormationService({ enableSandbox: true, env: testEnv(ws),
    fetchImpl: async (_url, { body }) => {
      const { messages } = JSON.parse(body);
      const prompt = messages[1].content;
      const id = promptTask(prompt);
      const attempt = (calls.get(id) ?? 0) + 1;
      calls.set(id, attempt);
      if (id === 'inventory') return workerReply({ 'figures.txt': 'fig_system_arch.pdf\nfig_results.pdf\nfig_data.pdf\n' });
      if (id === 'paper') {
        if (attempt === 1) return workerReply({ 'paper.tex': original, 'stable.txt': 'fixed text' });
        assert.ok(prompt.includes(original));
        assert.match(prompt, /跨节点问题只执行 paper[\s\S]*关联 qa/);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          summary: 'local edit', files: [
            { path: 'paper.tex', edits: [{ old_text: 'fig_guidance_loop.pdf', new_text: 'fig_system_arch.pdf' }] },
            { path: 'stable.txt', unchanged: true },
          ],
        }) } }] });
      }
      if (id === 'qa') {
        assert.match(messages[0].content, /real upstream files in COPIED INPUTS[\s\S]*fixture-only test does not verify/);
        assert.match(prompt, /task:paper:paper\.tex/);
        assert.match(prompt, /task:inventory:figures\.txt/);
        if (attempt === 1) return sandboxToolReply(attempt,
          ['write_file', { path: 'verify.py', content: testScript }],
          ['run_test', { command: 'python', args: ['verify.py'] }]);
        assert.equal(attempt, 2, JSON.stringify(messages.at(-1)));
        assert.match(prompt, /跨节点问题只执行 qa[\s\S]*关联 paper/);
        assert.match(prompt, /PREVIOUS DRAFT \(from previous iteration.*\n.*\nverify\.py/);
        return sandboxToolReply(attempt, ['edit_file', { path: 'verify.py', old_text: previousCheck,
          new_text: requiredCheck + '\nassert figures[0] in paper and "fig_guidance_loop.pdf" not in paper' }],
          ['run_test', { command: 'python', args: ['verify.py'] }]);
      }
      if (id === 'changed' && attempt === 2) {
        assert.match(prompt, /INPUTS:[\s\S]*fig_system_arch\.pdf[\s\S]*PREVIOUS DRAFT/);
      }
      return workerReply({ [id + '.txt']: 'checked upstream revision ' + attempt });
    },
    codexImpl: async () => reviewReply(++reviewCalls === 1 ? issues : []),
  });
  const fromPaper = (p) => ({ from: 'task', task: 'paper', path: p });
  const plan = { ...planOf(
    textTask('inventory', { outputs: [{ path: 'figures.txt' }] }),
    textTask('paper', { outputs: [{ path: 'paper.tex' }, { path: 'stable.txt' }] }),
    textTask('qa', { role: 'code', instruction: 'Validate upstream paper.tex and figures.txt against the full plan.',
      dependsOn: ['paper', 'inventory'], inputs: [fromPaper('paper.tex'), { from: 'task', task: 'inventory', path: 'figures.txt' }],
      outputs: [{ path: 'verify.py', format: 'python' }], requireTest: true, testCommand: { command: 'python', args: ['verify.py'] } }),
    textTask('stable', { dependsOn: ['paper'], inputs: [fromPaper('stable.txt')] }),
    textTask('changed', { dependsOn: ['paper'], inputs: [fromPaper('paper.tex')] }),
    textTask('ordered', { dependsOn: ['changed'] }),
  ), sharedContract: 'The first figure is fig_system_arch.pdf. The complete figure inventory contains three figures.' };
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan });
  assert.equal(locked.planWarnings, undefined);
  const args = { workspaceRoot: ws, runId: locked.runId };
  assert.equal((await svc.executeRun(args)).stage, 'EXECUTED');
  await fs.writeFile(path.join(locked.runDir, 'sandbox/qa/verify.py'), 'corrupted staging copy');
  assert.equal((await svc.reviewRun(args)).verdict, 'BLOCK');
  const repaired = await svc.executeRun({ ...args, isResume: true, autoReview: true });
  assert.equal(repaired.stage, 'REVIEW_PASSED', JSON.stringify(repaired));
  for (const id of ['paper', 'qa', 'changed']) assert.equal(calls.get(id), 2, id);
  for (const id of ['inventory', 'stable', 'ordered']) assert.equal(calls.get(id), 1, id);
  assert.match(await fs.readFile(path.join(locked.runDir, 'tasks/qa/verify.py'), 'utf8'), /fig_system_arch\.pdf.*fig_results\.pdf.*fig_data\.pdf/);
  const evidence = await readTestJson(path.join(locked.runDir, 'tasks/qa/.sandbox_evidence.json'));
  assert.equal(evidence.testLogs.at(-1).exitCode, 0);
  const incomplete = await lockTestPlan(svc, { workspaceRoot: ws, inheritFromRunId: locked.runId, plan: { ...plan, tasks: plan.tasks.map((task) =>
    task.id === 'qa' ? { ...task, id: 't5', instruction: 'Generate the IEEE LaTeX template and QA script for paper.tex and figures.txt.',
      inputs: [fromPaper('paper.tex')] } : task) } });
  assert.ok(incomplete.planWarnings.some((warning) => /t5.*figures\.txt.*真实上游文件.*合成夹具/.test(warning)));
});

test('review timeouts cover all five effort levels and explicit CLI effort survives manual and automatic reviews', async (t) => {
  assert.deepEqual(['low', 'medium', 'high', 'xhigh', 'max'].map(reviewTimeoutForEffort), [360000, 360000, 600000, 600000, 600000]);
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const efforts = [];
  let calls = 0;
  const issue = { location: 'draft/draft.txt:1', issue: 'Fix the draft.', taskIds: ['draft'] };
  const svc = createFormationService({ env: testEnv(ws, { CODEX_REVIEW_EFFORT: 'medium' }),
    fetchImpl: async () => workerReply({ 'draft.txt': 'draft ' + ++calls }),
    codexImpl: async ({ reasoningEffort }) => {
      efforts.push(reasoningEffort);
      return reviewReply(efforts.length < 5 ? [issue] : []);
    },
  });
  const locked = await lockTestPlan(svc, { workspaceRoot: ws, plan: planOf(textTask('draft')) });
  const args = { workspaceRoot: ws, runId: locked.runId };
  await svc.executeRun(args);
  assert.equal((await svc.reviewRun(args)).reasoningEffort, 'medium');
  assert.equal((await svc.reviewRun({ ...args, reasoningEffort: 'low' })).reasoningEffort, 'low');
  assert.equal((await svc.reviewRun(args)).reasoningEffort, 'low');
  const automatic = await svc.executeRun({ ...args, isResume: true, autoReview: true });
  assert.equal(automatic.review.reasoningEffort, 'low');
  assert.match(automatic.lastError, /相同的阻断项/);
  assert.equal((await svc.reviewRun({ ...args, reasoningEffort: 'high' })).stage, 'REVIEW_PASSED');
  assert.deepEqual(efforts, ['medium', 'low', 'low', 'low', 'high']);
  const manifest = await readTestJson(path.join(locked.runDir, 'manifest.json'));
  assert.equal(manifest.reviewReasoningEffort, 'high');
  assert.equal(manifest.reviewReasoningEffortOverride, 'high');
  assert.equal((await readTestJson(path.join(locked.runDir, 'review_gate.json'))).reasoningEffort, 'high');
});

test('single-call generation refuses to publish against a changed workspace input and resumes on the current bytes', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/input-race');
  const source = path.join(ws, '_work/spec.md');
  await fs.writeFile(source, 'source before the call');
  let calls = 0;
  const task = textTask('draft', { inputs: [{ from: 'workspace', path: '_work/spec.md' }] });
  const options = {
    root: ws, runDir, roles: acceptanceRoles,
    generate: async ({ prompt }) => {
      if (++calls === 1) {
        assert.match(prompt, /source before the call/);
        await fs.writeFile(source, 'source after the call');
      } else {
        assert.match(prompt, /source after the call/);
      }
      return { text: JSON.stringify({ summary: '', files: [{ path: 'draft.txt', content: 'answer ' + calls }] }) };
    },
  };
  const failed = await runPlan(planOf(task), options);
  assert.equal(failed.nodes[0].error.code, 'EINPUTCHANGED');
  await assert.rejects(fs.stat(path.join(runDir, 'tasks/draft/draft.txt')), { code: 'ENOENT' });
  assert.equal((await runPlan(planOf(task), options)).ok, true);
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/draft/draft.txt'), 'utf8'), 'answer 2');
});

test('an explicit repair restarts non-sandbox code steps instead of accepting a stale partial checkpoint', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const runDir = path.join(ws, '.formation/runs/partial-repair');
  const steps = [];
  let repair = false;
  const outputs = [1, 2, 3].map((n) => ({ path: 'step-' + n + '.txt' }));
  const options = {
    root: ws, runDir, roles: acceptanceRoles,
    generate: async ({ prompt }) => {
      const step = Number(/\[AUTO PER-FILE STEP (\d)/.exec(prompt)[1]);
      steps.push(step);
      if (!repair && step === 2) throw Object.assign(new Error('Provider stopped after step one'), { code: 'EPROVIDER' });
      if (repair && step === 1) assert.match(prompt, /PREVIOUS DRAFT[\s\S]*original output/);
      return { text: JSON.stringify({ summary: '', files: [
        { path: outputs[step - 1].path, content: repair ? 'fixed output' : 'original output' },
      ] }) };
    },
  };
  const plan = planOf(textTask('code', { role: 'code', outputs }));
  assert.equal((await runPlan(plan, options)).ok, false);
  assert.equal((await readTestJson(path.join(runDir, 'state.json'))).nodes.code.partialOutputs.length, 1);
  repair = true;
  const result = await runPlan(plan, { ...options, repairId: 'fix', repairNotes: { code: 'Fix the first output and align the others.' } });
  assert.equal(result.ok, true, JSON.stringify(result.nodes));
  assert.deepEqual(steps, [1, 2, 1, 2, 3]);
  assert.equal(await fs.readFile(path.join(runDir, 'tasks/code/step-1.txt'), 'utf8'), 'fixed output');
});

test('review minor_patches apply atomically, refresh hashes, and unlock formation_apply', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const fetchImpl = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        summary: 'draft written',
        files: [{ path: 'paper.tex', content: '\\section{Intro}\nWe evaluate Method A on Dataset X.\n' }],
      }) } }],
    }),
  });
  const codexImpl = async () => ({
    text: JSON.stringify({
      verdict: 'PASS',
      summary: 'Only one localized wording fix needed; applied via minor_patches.',
      blocking_issues: [],
      minor_patches: [{
        taskId: 'draft',
        path: 'paper.tex',
        reason: 'Align dataset name with plan.',
        edits: [{ old_text: 'Dataset X', new_text: 'Dataset Y' }],
      }],
      non_blocking: [],
      evidence: ['checked tasks/draft/paper.tex'],
    }),
  });
  const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl });
  const locked = await svc.planLock({
    workspaceRoot: ws,
    userGoal: 'Produce paper.tex',
    plan: {
      version: 1, name: '小补丁直通测试',
      tasks: [{ id: 'draft', role: 'write', instruction: 'Write paper.tex', outputs: [{ path: 'paper.tex', format: 'text' }] }],
    },
    allowedApplyTargets: ['paper.tex'],
  });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: locked.runId, isResume: false })).ok, true);
  const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(rev.ok, true);
  assert.equal(rev.stage, 'REVIEW_PASSED');
  assert.equal(rev.applied_minor_patches.length, 1);
  assert.equal(rev.applied_minor_patches[0].taskId, 'draft');
  const updated = await fs.readFile(path.join(locked.runDir, 'tasks/draft/paper.tex'), 'utf8');
  assert.match(updated, /Dataset Y/);
  const applied = await svc.applyOutputs({
    workspaceRoot: ws, runId: locked.runId, dryRun: false,
    mappings: [{ taskId: 'draft', outputPath: 'paper.tex', targetPath: 'paper.tex' }],
  });
  assert.equal(applied.ok, true);
  assert.match(await fs.readFile(path.join(ws, 'paper.tex'), 'utf8'), /Dataset Y/);
});

test('review minor_patches roll back atomically to BLOCK on validation failure or requireTest tasks', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const fetchImpl = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        summary: 'draft written',
        files: [{ path: 'paper.tex', content: '\\caption{Accuracy is 71.2\\% on test.}\n' }],
      }) } }],
    }),
  });
  let badPatch = {
    taskId: 'draft',
    path: 'paper.tex',
    reason: 'Break percent escaping',
    edits: [{ old_text: '71.2\\%', new_text: '71.2%' }],
  };
  const codexImpl = async () => ({
    text: JSON.stringify({
      verdict: 'PASS',
      summary: 'Attempt minor patch',
      blocking_issues: [],
      minor_patches: [badPatch],
      non_blocking: [],
      evidence: [],
    }),
  });
  const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl });
  const locked = await svc.planLock({
    workspaceRoot: ws,
    userGoal: 'Produce paper.tex',
    plan: {
      version: 1, name: '小补丁回滚测试',
      tasks: [{ id: 'draft', role: 'write', instruction: 'Write paper.tex', outputs: [{ path: 'paper.tex', format: 'text' }] }],
    },
  });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: locked.runId, isResume: false })).ok, true);
  const rev = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(rev.ok, false);
  assert.equal(rev.stage, 'REVIEW_BLOCKED');
  assert.equal(rev.verdict, 'BLOCK');
  assert.equal(rev.blocking_issues.length, 1);
  // Original file must remain completely untouched
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/draft/paper.tex'), 'utf8'), '\\caption{Accuracy is 71.2\\% on test.}\n');

  // Also verify unmatched old_text rolls back cleanly
  badPatch = {
    taskId: 'draft',
    path: 'paper.tex',
    reason: 'Non-existent text',
    edits: [{ old_text: 'DOES NOT EXIST', new_text: 'NEW' }],
  };
  const rev2 = await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(rev2.stage, 'REVIEW_BLOCKED');
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/draft/paper.tex'), 'utf8'), '\\caption{Accuracy is 71.2\\% on test.}\n');

  // Verify upstream output consumed by a downstream task is rejected by minor_patches
  await svc.closeRun({ workspaceRoot: ws, runId: locked.runId, reason: 'reset for chain test' });
  let step = 0;
  const svcChain = createFormationService({
    env: testEnv(ws),
    fetchImpl: async () => {
      step += 1;
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            summary: 'ok',
            files: [step === 1 ? { path: 'a.txt', content: 'upstream v1' } : { path: 'b.txt', content: 'downstream v1' }],
          }) } }],
        }),
      };
    },
    codexImpl: async () => ({
      text: JSON.stringify({
        verdict: 'PASS',
        summary: 'Try patching upstream a.txt',
        blocking_issues: [],
        minor_patches: [{ taskId: 'up', path: 'a.txt', reason: 'tweak upstream', edits: [{ old_text: 'v1', new_text: 'v2' }] }],
        non_blocking: [],
        evidence: [],
      }),
    }),
  });
  const chainLock = await svcChain.planLock({
    workspaceRoot: ws,
    userGoal: 'Chain test',
    plan: {
      version: 1, name: '上游补丁拦截测试',
      sharedContract: 'up outputs a.txt, down consumes a.txt',
      tasks: [
        { id: 'up', role: 'write', instruction: 'Write a.txt', outputs: [{ path: 'a.txt', format: 'text' }] },
        { id: 'down', role: 'write', dependsOn: ['up'], inputs: [{ from: 'task', task: 'up', path: 'a.txt' }], instruction: 'Write b.txt', outputs: [{ path: 'b.txt', format: 'text' }] },
      ],
    },
  });
  assert.equal((await svcChain.executeRun({ workspaceRoot: ws, runId: chainLock.runId, isResume: false })).ok, true);
  const chainRev = await svcChain.reviewRun({ workspaceRoot: ws, runId: chainLock.runId });
  assert.equal(chainRev.stage, 'REVIEW_BLOCKED');
  assert.match(chainRev.summary, /下游节点/);
  assert.equal(await fs.readFile(path.join(chainLock.runDir, 'tasks/up/a.txt'), 'utf8'), 'upstream v1');
});

test('re-review anchors on PREVIOUS_REVIEW.md and useStrongModelForRepair escalates single-turn repair to review model', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  let apiCalls = 0;
  const fetchImpl = async () => {
    apiCalls += 1;
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          summary: 'initial draft',
          files: [{ path: 'notes.md', content: 'Initial math derivation v1.' }],
        }) } }],
      }),
    };
  };
  let reviewCalls = 0;
  let strongRepairCalls = 0;
  let sawPrevReviewFile = false;
  const codexImpl = async ({ prompt, cwd, outputSchema }) => {
    if (!outputSchema) {
      strongRepairCalls += 1;
      assert.match(prompt, /PREVIOUS DRAFT[\s\S]*Initial math derivation v1/);
      return {
        text: JSON.stringify({
          summary: 'fixed by strong model',
          files: [{ path: 'notes.md', content: 'Verified math derivation v2.' }],
        }),
      };
    }
    reviewCalls += 1;
    if (reviewCalls === 1) {
      return {
        text: JSON.stringify({
          verdict: 'BLOCK',
          summary: 'Math derivation needs tightening.',
          blocking_issues: [{
            location: 'tasks/draft/notes.md:1',
            issue: 'Derivation is incomplete.',
            impact: 'Reader cannot verify proof.',
            fix: 'Complete derivation in notes.md.',
            taskIds: ['draft'],
            kind: 'logic',
          }],
          minor_patches: [],
          non_blocking: [],
          evidence: ['checked tasks/draft/notes.md'],
        }),
      };
    }
    const prevContent = await fs.readFile(path.join(cwd, 'PREVIOUS_REVIEW.md'), 'utf8');
    sawPrevReviewFile = prevContent.includes('Derivation is incomplete.') && prevContent.includes('已变更=[draft]');
    assert.match(prompt, /复审防漂移纪律/);
    return {
      text: JSON.stringify({
        verdict: 'PASS',
        summary: 'All prior blocking issues resolved.',
        blocking_issues: [],
        minor_patches: [],
        non_blocking: [],
        evidence: ['verified tasks/draft/notes.md'],
      }),
    };
  };
  const svc = createFormationService({ env: testEnv(ws), fetchImpl, codexImpl });
  const locked = await svc.planLock({
    workspaceRoot: ws,
    userGoal: 'Write math notes',
    plan: {
      version: 1, name: '强模型修订与复审锚定测试',
      tasks: [{ id: 'draft', role: 'write', instruction: 'Write notes.md', outputs: [{ path: 'notes.md', format: 'text' }] }],
    },
  });
  assert.equal((await svc.executeRun({ workspaceRoot: ws, runId: locked.runId, isResume: false })).ok, true);
  assert.equal(apiCalls, 1);
  assert.equal((await svc.reviewRun({ workspaceRoot: ws, runId: locked.runId })).stage, 'REVIEW_BLOCKED');

  const dash = await svc.getDashboardView({ workspaceRoot: ws, runId: locked.runId });
  assert.equal(dash.run.strongRepairModel, 'gpt-6.2-sol');

  const repaired = await svc.executeRun({
    workspaceRoot: ws, runId: locked.runId, isResume: true,
    autoRoute: true, autoReview: true, useStrongModelForRepair: true,
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.review.verdict, 'PASS');
  assert.equal(strongRepairCalls, 1);
  assert.equal(apiCalls, 1); // Did NOT call Paratera Flash during escalated repair!
  assert.equal(sawPrevReviewFile, true);
  assert.equal(await fs.readFile(path.join(locked.runDir, 'tasks/draft/notes.md'), 'utf8'), 'Verified math derivation v2.');
});
