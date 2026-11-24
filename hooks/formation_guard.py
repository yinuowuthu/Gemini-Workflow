#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Antigravity PreToolUse hard permission guard for gemini-workflow.

Reads hook JSON payload from stdin and writes {"decision": "allow" | "deny", "reason": ...} to stdout.

Behavior:
- Inactive (no .formation/active_run.json in workspace): immediately returns allow.
- Active (.formation/active_run.json exists): fail-closed enforcement:
  1. Blocks ANY direct write_file/edit_file or run_command targeting `.formation/`
     (prevents models from forging review_gate.json or deleting active_run.json).
  2. Always allows `_work/` scratch files and Antigravity's own `artifactDirectoryPath`.
  3. Before `REVIEW_PASSED`, denies all workspace writes/edits outside `_work/`.
  4. After `REVIEW_PASSED`, cryptographically verifies plan.json hash, review_gate.json hash,
     verdict == "PASS", and every DS artifact SHA256 in state.json; only allows writes/edits
     to paths explicitly whitelisted in `manifest.allowedReportOutputs` (plus `_work/`).
"""

import hashlib
import json
import os
import re
import sys
from pathlib import Path

FORMATION_CMD_RE = re.compile(r"""(?:^|[\s"'/\\=:])\.formation(?:$|[\s"'/\\;:,])""", re.IGNORECASE)


def emit(decision: str, reason: str = "") -> int:
    payload = {"decision": decision}
    if reason:
        payload["reason"] = reason
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def resolve_nonexistent_safe(p: Path) -> Path:
    """Resolve existing ancestor via realpath and append remaining segments."""
    cur = p
    suffix = []
    while not cur.exists():
        parent = cur.parent
        if parent == cur:
            break
        suffix.append(cur.name)
        cur = parent
    base = cur.resolve()
    for seg in reversed(suffix):
        base = base / seg
    return base


def is_inside(parent: Path, child: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def norm_rel(rel_path: Path) -> str:
    return rel_path.as_posix().lower() if os.name == "nt" else rel_path.as_posix()


def find_active_workspace(payload: dict, target_path: Path | None) -> Path | None:
    candidates: list[Path] = []
    for wp in payload.get("workspacePaths") or []:
        if isinstance(wp, str) and wp.strip():
            candidates.append(Path(wp))
    cwd = payload.get("cwd")
    if isinstance(cwd, str) and cwd.strip():
        candidates.append(Path(cwd))

    # Deduplicate resolved candidates
    seen = set()
    roots: list[Path] = []
    for c in candidates:
        try:
            r = c.resolve()
        except OSError:
            continue
        key = str(r).lower() if os.name == "nt" else str(r)
        if key not in seen:
            seen.add(key)
            roots.append(r)

    # First check roots that contain target_path
    if target_path is not None:
        for r in roots:
            if is_inside(r, target_path) and (r / ".formation" / "active_run.json").exists():
                return r

    # Fallback: check any candidate root with an active run
    for r in roots:
        if (r / ".formation" / "active_run.json").exists():
            return r
    return None


def verify_active_state(root: Path) -> tuple[bool, str, dict | None]:
    active_file = root / ".formation" / "active_run.json"
    try:
        active = json.loads(active_file.read_text(encoding="utf-8"))
    except Exception as exc:
        return False, f"active_run.json 损坏或无法读取（fail-closed）：{exc}", None

    run_id = active.get("runId")
    if not isinstance(run_id, str) or not re.match(r"^[a-z0-9][a-z0-9-]{0,63}$", run_id):
        return False, "active_run.json 中的 runId 非法（fail-closed）", None

    run_dir = root / ".formation" / "runs" / run_id
    manifest_file = run_dir / "manifest.json"
    plan_file = run_dir / "plan.json"
    try:
        manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
        plan_hash_actual = sha256_file(plan_file)
    except Exception as exc:
        return False, f"编队 manifest/plan 缺失或损坏（fail-closed）：{exc}", None

    if plan_hash_actual != manifest.get("planHash") or plan_hash_actual != active.get("planHash"):
        return False, "plan.json 哈希校验失败，疑似被篡改，已硬阻断", None

    if manifest.get("stage") != active.get("stage"):
        return False, "active_run.json 与 manifest.json 阶段不一致，疑似被篡改，已硬阻断", None

    return True, "", {"active": active, "manifest": manifest, "run_dir": run_dir}


def verify_review_gate(run_dir: Path, manifest: dict, active: dict) -> tuple[bool, str]:
    gate_file = run_dir / "review_gate.json"
    state_file = run_dir / "state.json"
    if not gate_file.exists():
        return False, "缺少 review_gate.json，禁止越过 GPT Sol 独立 Review"
    try:
        gate_bytes = gate_file.read_bytes()
        gate = json.loads(gate_bytes.decode("utf-8"))
    except Exception as exc:
        return False, f"review_gate.json 损坏：{exc}"

    gate_hash = sha256_bytes(gate_bytes)
    if gate_hash != manifest.get("reviewGateHash") or gate_hash != active.get("reviewGateHash"):
        return False, "review_gate.json 哈希与锁定记录不一致，禁止绕过审查闸门"
    if gate.get("verdict") != "PASS" or gate.get("status") != "REVIEW_PASSED":
        return False, f"GPT Sol Review 尚未通过（verdict={gate.get('verdict')}），禁止写最终报告"
    if gate.get("planHash") != manifest.get("planHash"):
        return False, "review_gate.json 对应的 planHash 与当前计划不一致"

    # Re-verify every DS artifact on disk against state.json and gate.artifactsHash
    try:
        state = json.loads(state_file.read_text(encoding="utf-8"))
    except Exception as exc:
        return False, f"state.json 缺失或损坏：{exc}"

    entries = []
    for task_id, node in sorted((state.get("nodes") or {}).items()):
        if node.get("status") != "completed":
            return False, f"节点 {task_id} 未完成（status={node.get('status')}），禁止进入阶段 4"
        for out in sorted(node.get("outputs") or [], key=lambda x: x.get("path", "")):
            rel = out.get("path", "")
            art = run_dir / "tasks" / task_id / Path(*rel.split("/"))
            if not art.exists() or art.is_symlink() or not art.is_file():
                return False, f"隔离区产物缺失或异常：{task_id}/{rel}"
            raw = art.read_bytes()
            actual = sha256_bytes(raw)
            if actual != out.get("sha256"):
                return False, f"隔离区产物 {task_id}/{rel} 在 Review 后被篡改，已硬阻断"
            entries.append({"taskId": task_id, "path": rel, "sha256": actual, "bytes": len(raw)})

    artifacts_hash = sha256_bytes(json.dumps(entries, separators=(",", ":")).encode("utf-8"))
    if artifacts_hash != gate.get("artifactsHash"):
        return False, "产物集合哈希与 review_gate.json 不匹配，已硬阻断"

    return True, ""


def handle_hook(payload: dict) -> tuple[str, str]:
    tool_call = payload.get("toolCall") or {}
    tool_name = str(tool_call.get("name") or "").lower()
    args = tool_call.get("args") or {}

    if tool_name in ("write_file", "edit_file"):
        raw_path = args.get("Path") or args.get("path") or ""
        if not raw_path:
            return "allow", ""
        target = resolve_nonexistent_safe(Path(raw_path))

        # Always allow Antigravity's own conversation artifact directory
        art_dir = payload.get("artifactDirectoryPath")
        if isinstance(art_dir, str) and art_dir.strip():
            if is_inside(resolve_nonexistent_safe(Path(art_dir)), target):
                return "allow", ""

        root = find_active_workspace(payload, target)
        if root is None:
            return "allow", ""

        ok, err_msg, ctx = verify_active_state(root)
        if not ok:
            return "deny", err_msg

        manifest = ctx["manifest"]
        active = ctx["active"]
        run_dir = ctx["run_dir"]

        if not is_inside(root, target):
            return "deny", f"编队激活期间禁止写入工作区外部路径：{raw_path}"

        rel = target.relative_to(root)
        top = rel.parts[0].lower() if rel.parts else ""

        # Never allow any agent tool to directly modify .formation internal gate files
        if top == ".formation":
            return "deny", "硬权限拦截：禁止直接读写 .formation 内部状态与闸门文件，只能通过 formation_* MCP 工具操作。"

        # Always allow _work/ scratch specs, state.md, index.md, sections/
        if top == "_work":
            return "allow", ""

        stage = manifest.get("stage")
        if stage != "REVIEW_PASSED":
            return (
                "deny",
                f"硬权限拦截：当前编队 runId={manifest.get('runId')} 处于阶段 {stage}，"
                f"尚未通过 GPT Sol 只读 Review（REVIEW_PASSED），禁止写入 {rel.as_posix()}。"
                "请先执行 formation_run 与 formation_review，或仅将过程草稿写入 _work/。",
            )

        gate_ok, gate_err = verify_review_gate(run_dir, manifest, active)
        if not gate_ok:
            return "deny", f"硬权限拦截：{gate_err}"

        allowed = {
            (p.replace("\\", "/").lower() if os.name == "nt" else p.replace("\\", "/"))
            for p in (manifest.get("allowedReportOutputs") or [])
        }
        rel_norm = norm_rel(rel)
        if rel_norm not in allowed:
            return (
                "deny",
                f"硬权限拦截：路径 {rel.as_posix()} 不在已锁定计划的 allowedReportOutputs 白名单内。"
                "如需合并已审代码/产物到业务源码，请调用 formation_apply（受 allowedApplyTargets 白名单保护）。",
            )
        return "allow", ""

    if tool_name == "run_command":
        cmd = str(args.get("CommandLine") or args.get("command") or "")
        root = find_active_workspace(payload, None)
        if root is None:
            return "allow", ""

        ok, err_msg, _ = verify_active_state(root)
        if not ok:
            return "deny", err_msg

        if FORMATION_CMD_RE.search(cmd):
            return (
                "deny",
                "硬权限拦截：编队激活期间禁止通过命令行访问、修改或删除 .formation 目录中的状态与闸门文件。",
            )
        return "allow", ""

    return "allow", ""


def read_stdin_json() -> dict:
    """Read a complete JSON object from stdin without blocking on EOF."""
    buf = bytearray()
    fd = sys.stdin.fileno()
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        buf.extend(chunk)
        text = buf.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            continue
    text = buf.decode("utf-8", errors="replace").strip()
    return json.loads(text) if text else {}


def main() -> int:
    try:
        payload = read_stdin_json()
    except Exception as exc:
        return emit("deny", f"PreToolUse hook 输入解析失败（fail-closed）：{exc}")

    decision, reason = handle_hook(payload)
    return emit(decision, reason)


if __name__ == "__main__":
    sys.exit(main())
