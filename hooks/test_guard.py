#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline unit tests for the Formation PreToolUse hook."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GUARD_PY = Path(__file__).resolve().parent / "formation_guard.py"
GUARD_MJS = Path(__file__).resolve().parent / "formation_guard.mjs"


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def run_guard(payload: dict, use_mjs: bool = True) -> dict:
    cmd = ["node", str(GUARD_MJS)] if use_mjs else [sys.executable, str(GUARD_PY)]
    proc = subprocess.run(
        cmd,
        input=json.dumps({"modelName": "gemini-4-neon", **payload}, ensure_ascii=False),
        text=True,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    return json.loads(proc.stdout.strip())


def setup_run(root: Path, stage: str = "PLANNED", with_valid_gate: bool = False):
    run_id = "run-test-1"
    run_dir = root / ".formation" / "runs" / run_id
    (run_dir / "tasks" / "impl").mkdir(parents=True, exist_ok=True)
    plan_bytes = (json.dumps({"version": 1, "name": "t", "tasks": []}, indent=2) + "\n").encode("utf-8")
    (run_dir / "plan.json").write_bytes(plan_bytes)
    plan_hash = sha256_bytes(plan_bytes)

    art_bytes = b"def ok(): return 1\n"
    art_file = run_dir / "tasks" / "impl" / "a.py"
    art_file.write_bytes(art_bytes)
    art_hash = sha256_bytes(art_bytes)

    state = {
        "nodes": {
            "impl": {
                "status": "completed",
                "outputs": [{"path": "a.py", "sha256": art_hash, "bytes": len(art_bytes)}],
            }
        }
    }
    (run_dir / "state.json").write_text(json.dumps(state), encoding="utf-8")

    entries = [{"taskId": "impl", "path": "a.py", "sha256": art_hash, "bytes": len(art_bytes)}]
    artifacts_hash = sha256_bytes(json.dumps(entries, separators=(",", ":")).encode("utf-8"))

    gate_hash = None
    if with_valid_gate:
        gate_obj = {
            "version": 1,
            "runId": run_id,
            "verdict": "PASS",
            "status": "REVIEW_PASSED",
            "planHash": plan_hash,
            "artifactsHash": artifacts_hash,
        }
        gate_bytes = (json.dumps(gate_obj, indent=2) + "\n").encode("utf-8")
        (run_dir / "review_gate.json").write_bytes(gate_bytes)
        gate_hash = sha256_bytes(gate_bytes)

    manifest = {
        "version": 1,
        "runId": run_id,
        "stage": stage,
        "planHash": plan_hash,
        "reviewGateHash": gate_hash,
        "allowedReportOutputs": ["reports/final.md"],
        "allowedApplyTargets": ["src/app.py"],
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    active = {
        "version": 1,
        "runId": run_id,
        "stage": stage,
        "planHash": plan_hash,
        "reviewGateHash": gate_hash,
    }
    (root / ".formation" / "active_run.json").write_text(json.dumps(active), encoding="utf-8")
    return run_dir


class TestFormationGuard(unittest.TestCase):
    def test_inactive_workspace_allows_recognized_model_to_write(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            res = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "any.md")}},
            })
            self.assertEqual(res["decision"], "allow")

    def test_blocks_report_and_source_before_review_pass(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            setup_run(root, stage="EXECUTED", with_valid_gate=False)

            # _work/ is allowed for scratch specs and indices
            r_work = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "_work" / "spec.md")}},
            })
            self.assertEqual(r_work["decision"], "allow")

            # Report write denied before REVIEW_PASSED
            r_rep = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "reports" / "final.md")}},
            })
            self.assertEqual(r_rep["decision"], "deny")

            # Direct tampering with .formation denied
            r_tamper = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / ".formation" / "active_run.json")}},
            })
            self.assertEqual(r_tamper["decision"], "deny")

            # Shell tampering with .formation denied
            r_cmd = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "run_command", "args": {"CommandLine": "del .formation\\active_run.json"}},
            })
            self.assertEqual(r_cmd["decision"], "deny")

            # Legitimate lint command allowed
            r_lint = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "run_command", "args": {"CommandLine": "python lint_docx.py report.docx"}},
            })
            self.assertEqual(r_lint["decision"], "allow")

    def test_review_passed_allows_whitelisted_report_only_and_detects_tampering(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            run_dir = setup_run(root, stage="REVIEW_PASSED", with_valid_gate=True)

            # Whitelisted report path allowed
            r_ok = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "reports" / "final.md")}},
            })
            self.assertEqual(r_ok["decision"], "allow")

            # Non-whitelisted business file still denied
            r_bad = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "edit_file", "args": {"Path": str(root / "src" / "app.py")}},
            })
            self.assertEqual(r_bad["decision"], "deny")

            # Tampering with DS artifact invalidates gate immediately
            (run_dir / "tasks" / "impl" / "a.py").write_bytes(b"hacked\n")
            r_tampered = run_guard({
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "reports" / "final.md")}},
            })
            self.assertEqual(r_tampered["decision"], "deny")

    def test_python_fallback_guard_parity(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            setup_run(root, stage="REVIEW_PASSED", with_valid_gate=True)
            payload_ok = {
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "write_file", "args": {"Path": str(root / "reports" / "final.md")}},
            }
            payload_deny = {
                "cwd": str(root),
                "workspacePaths": [str(root)],
                "toolCall": {"name": "edit_file", "args": {"Path": str(root / "src" / "app.py")}},
            }
            self.assertEqual(run_guard(payload_ok, use_mjs=False)["decision"], "allow")
            self.assertEqual(run_guard(payload_deny, use_mjs=False)["decision"], "deny")
            payload_ok["modelName"] = "auto"
            self.assertEqual(run_guard(payload_ok, use_mjs=False)["decision"], "deny")

    def test_commands_share_stage_write_permissions(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "_work").mkdir()
            (root / "_work" / "render.py").write_text(
                "from pathlib import Path\nPath('reports/final.md').write_text('sample')\n",
                encoding="utf-8",
            )
            cmds = [
                ("echo draft >reports/final.md", "allow"),
                ('Set-Content -LiteralPath "reports/final.md" -Value draft', "allow"),
                ('echo draft | Out-File -FilePath "reports/final.md"', "allow"),
                ('python -c "open(\'reports/final.md\', \'w\')"', "allow"),
                ("python _work/render.py", "allow"),
                ("python renderer.py --output reports/final.md", "allow"),
                ("[IO.File]::WriteAllText('reports/final.md', 'draft')", "allow"),
                ("git apply _work/sample.patch", "deny"),
                ("Add-Content -Path src/app.py -Value draft", "deny"),
                ("python renderer.py --out _work/page.png --output reports/other.md", "deny"),
                ("Set-Content -Path $unknown -Value draft", "deny"),
            ]
            for stage in ["PLANNED", "EXECUTED", "REVIEW_BLOCKED", "REVIEW_PASSED"]:
                setup_run(root, stage=stage, with_valid_gate=stage == "REVIEW_PASSED")
                for command, reviewed in cmds:
                    with self.subTest(stage=stage, command=command):
                        self.assertEqual(self.run_command(root, command)["decision"],
                                         reviewed if stage == "REVIEW_PASSED" else "deny")

    def test_read_only_commands_and_work_output_are_allowed(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "_work").mkdir()
            (root / "_work" / "checker.py").write_text(
                "from pathlib import Path\nPath('input.txt').read_text()\n", encoding="utf-8",
            )
            for stage in ["PLANNED", "REVIEW_PASSED"]:
                setup_run(root, stage=stage, with_valid_gate=stage == "REVIEW_PASSED")
                for command in [
                    "rg -o text reports/final.md",
                    "git apply --check _work/sample.patch",
                    "python _work/checker.py",
                    "python lint_docx.py reports/final.docx",
                    "python docx_render.py reports/final.docx --out-dir _work/pages",
                    "Get-Content reports/final.md | Out-File -FilePath _work/check.txt",
                    "Get-Content reports/final.md 2>&1",
                    "cd _work; echo ok > check.txt",
                ]:
                    with self.subTest(stage=stage, command=command):
                        self.assertEqual(self.run_command(root, command)["decision"], "allow")
                self.assertEqual(self.run_command(root, "echo ok > check.txt", Cwd=str(root / "_work"))["decision"], "allow")

    def test_command_gate_detects_tampered_review_artifacts(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            run_dir = setup_run(root, stage="REVIEW_PASSED", with_valid_gate=True)
            command = 'echo validated > reports/final.md'
            self.assertEqual(self.run_command(root, command)["decision"], "allow")
            (run_dir / "tasks" / "impl" / "a.py").write_text("changed", encoding="utf-8")
            self.assertEqual(self.run_command(root, command)["decision"], "deny")
            self.assertEqual(self.run_command(root, "echo scratch > _work/check.txt")["decision"], "allow")

    @staticmethod
    def run_command(root, command, **kwargs):
        return run_guard({
            "cwd": str(root), "workspacePaths": [str(root)],
            "toolCall": {"name": "run_command", "args": {"CommandLine": command, **kwargs}},
        })


if __name__ == "__main__":
    unittest.main(verbosity=2)
