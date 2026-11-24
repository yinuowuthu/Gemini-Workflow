#!/usr/bin/env node
// Antigravity PreInvocation hard invocation-cap guard for Claude main sessions.
//
// Enforces a strict <= 5 model invocations per execution loop on Claude models
// AND on unresolved/opaque model names (e.g. "auto" or empty), while always
// allowing explicitly identified non-Claude / low-cost models (Gemini, Flash, GPT, etc.).
//
// Fail-closed: malformed JSON, non-integer invocationNum, oversize input, or
// stdin read timeout terminates cleanly with exit code 0 so the host enforces it.

const MAX_INVOCATIONS = 5;
const MAX_UNLIMITED_CAP = 15;
const WARN_WRAP_UP_AT = 3; // 4th call (0-based): last call allowed to invoke tools
const WARN_TEXT_ONLY_AT = 4; // 5th call (0-based): final call, text-only response
const READ_TIMEOUT_MS = 2000;
const MAX_STDIN_BYTES = 512 * 1024;

const SAFE_NON_CLAUDE_RE = /\b(gemini|flash|gpt|deepseek|o1|o3|o4|qwen|llama)\b/i;
const CLAUDE_MODEL_RE = /claude|opus|sonnet|haiku/i;
// Strict opt-in token only: must be on its own line or exact leading token, never casual prose.
const STRICT_BYPASS_RE = /(?:^|\r?\n)\s*\[\[UNLIMIT_TURNS\]\]\s*(?:$|\r?\n)/;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n', () => {
    process.exit(0);
  });
}

function terminateMsg(userMessage) {
  return {
    terminationBehavior: 'terminate',
    injectSteps: [
      {
        errorMessage: { userMessage },
      },
    ],
  };
}

function readStdinJsonStrict() {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      finish({ ok: false, err: 'stdin 读取超时' });
    }, READ_TIMEOUT_MS);

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(res);
    };

    process.stdin.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_STDIN_BYTES) {
        return finish({ ok: false, err: 'stdin 载荷超过 512 KB 上限' });
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          finish({ ok: true, data: parsed });
        } else {
          finish({ ok: false, err: 'stdin 载荷不是 JSON 对象' });
        }
      } catch {
        // wait for more bytes until complete JSON object arrives
      }
    });

    process.stdin.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return finish({ ok: false, err: 'stdin 为空' });
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          finish({ ok: true, data: parsed });
        } else {
          finish({ ok: false, err: 'stdin 载荷不是 JSON 对象' });
        }
      } catch (e) {
        finish({ ok: false, err: `JSON 解析失败: ${e.message}` });
      }
    });

    process.stdin.on('error', (e) => finish({ ok: false, err: `stdin 错误: ${e.message}` }));
    process.stdin.resume();
  });
}

function parseInvocationNum(payload) {
  // Protojson may omit int32 default value 0 on the very first invocation.
  if (!Object.prototype.hasOwnProperty.call(payload, 'invocationNum') || payload.invocationNum === undefined) {
    return { ok: true, value: 0 };
  }
  const raw = payload.invocationNum;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return { ok: true, value: raw };
  }
  return { ok: false, err: `invocationNum 字段非法（值=${JSON.stringify(raw)}）` };
}

function handle(readRes) {
  if (!readRes.ok) {
    return terminateMsg(
      `【额度保护安全熔断（fail-closed）】PreInvocation 钩子载荷异常（${readRes.err}），为防止失控消耗额度已中止本次调用。`
    );
  }

  const payload = readRes.data;
  const modelName = typeof payload.modelName === 'string' ? payload.modelName.trim() : '';

  // Explicitly identified non-Claude / low-cost models (Gemini, Flash, GPT, etc.) are never blocked.
  if (modelName && SAFE_NON_CLAUDE_RE.test(modelName) && !CLAUDE_MODEL_RE.test(modelName)) {
    return {};
  }

  const isExplicitClaude = CLAUDE_MODEL_RE.test(modelName);
  const invRes = parseInvocationNum(payload);
  if (!invRes.ok) {
    return terminateMsg(
      `【额度保护安全熔断（fail-closed）】${invRes.err}，已中止本次调用以防绕过轮次上限。`
    );
  }
  const inv = invRes.value;

  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  const hasStrictBypass = STRICT_BYPASS_RE.test(lastUserInput);
  const limit = hasStrictBypass ? MAX_UNLIMITED_CAP : MAX_INVOCATIONS;

  if (inv >= limit) {
    const modelNote = isExplicitClaude
      ? `当前模型（${modelName}）`
      : `当前模型路由未明确识别（modelName="${modelName || '空'}"，已按受保护策略限流；若需无限制执行请显式切换为 Gemini）`;
    const bypassHint = hasStrictBypass
      ? `已达豁免硬天花板（${MAX_UNLIMITED_CAP} 次调用）`
      : `单次执行循环已达调用上限（≤ ${MAX_INVOCATIONS} 次调用）`;
    return terminateMsg(
      `【额度保护硬熔断】${modelNote}${bypassHint}，已自动中止以防继续消耗额度。请先检查当前进度（如有待锁计划可切到面板或 Gemini 核对 formation_status），再回复继续下一步；如确需单次放宽上限，请在独立一行附带 [[UNLIMIT_TURNS]]。`
    );
  }

  if (!hasStrictBypass && inv === WARN_WRAP_UP_AT) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              '【额度保护收尾提示】这是本轮允许发起工具调用的最后一次机会（下一轮将仅限纯文字回复，再下一轮物理熔断）。如需摸底请立即派发 scout 子代理（Model="flash"）并结束本轮；切勿继续跑碎命令。',
          },
        },
      ],
    };
  }

  if (!hasStrictBypass && inv === WARN_TEXT_ONLY_AT) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              '【额度保护最后一次调用】这是本次执行循环的最后一次调用（第 5/5 次），下一次将被物理熔断。严禁再调用任何工具（包括 scout、run_command 或 formation_plan_lock，避免工具执行后无法读取结果留下半完成状态），请立即仅用纯文字向用户汇报现状、对齐方案或请求确认！',
          },
        },
      ],
    };
  }

  return {};
}

readStdinJsonStrict().then((readRes) => {
  emit(handle(readRes));
});
