// Offline unit + integration tests for gemini-workflow formation MCP server.
// Uses mock Paratera HTTP and mock Codex CLI — zero paid API calls.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveParateraApiKey } from './providers.mjs';
import { createFormationService } from './server.mjs';

async function mkWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-test-ws-'));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, '_work'), { recursive: true });
  await fs.writeFile(path.join(dir, '_work', 'spec.md'), '口径：精度保留 2 位小数。\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'orig.py'), 'def old(): return 0\n', 'utf8');
  return dir;
}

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
      env: { PARATERA_API_KEY: 'test-paratera-key' },
      fetchImpl,
      codexImpl,
    });

    // Stage 1: Opus plan lock
    const locked = await svc.planLock({
      workspaceRoot: ws,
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
      env: { PARATERA_API_KEY: 'test-key' },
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
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-cred-'));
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
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-custom-ws-'));
  const pluginData = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-custom-data-'));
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
