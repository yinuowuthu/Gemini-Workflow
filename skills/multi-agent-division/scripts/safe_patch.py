#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""safe_patch.py - deterministic UTF-8 text patcher (Python standard library only).

Plan format, CLI, guarantees and limits: see SAFE_PATCH.md.

Exit codes:
    0  dry-run validated, or apply committed every target
    1  plan content rejected (nothing written)
    2  bad CLI or plan structure (nothing written)
    3  commit phase failed (state may be partial; see "written"/"not_written")
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import uuid
from datetime import datetime, timezone

PLAN_VERSION = 1
BACKUP_DIR = ".safe-patch-backups"
BOM = b"\xef\xbb\xbf"
MAX_BYTES = 32 * 1024 * 1024
PY_SUFFIXES = (".py", ".pyw")

EXIT_OK = 0
EXIT_PATCH = 1
EXIT_USAGE = 2
EXIT_COMMIT = 3


class PatchError(Exception):
    """A single, user-facing rejection with a stable machine-readable code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# --------------------------------------------------------------------------- plan

def load_plan(path):
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
    except OSError as exc:
        raise PatchError("plan_unreadable", "cannot read plan: %s" % exc.strerror)
    if len(raw) > MAX_BYTES:
        raise PatchError("plan_too_large", "plan exceeds the size limit")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise PatchError("plan_not_utf8", "plan is not valid UTF-8")
    try:
        plan = json.loads(text)
    except ValueError as exc:
        raise PatchError("plan_not_json", "plan is not valid JSON: %s" % exc)
    if not isinstance(plan, dict):
        raise PatchError("plan_invalid", "plan must be a JSON object")
    return plan


def validate_plan(plan):
    version = plan.get("version")
    if version != PLAN_VERSION:
        raise PatchError("plan_version", "unsupported plan version: %r" % (version,))
    files = plan.get("files")
    if not isinstance(files, list):
        raise PatchError("plan_invalid", "files must be a list")
    entries = []
    for index, item in enumerate(files):
        where = "files[%d]" % index
        if not isinstance(item, dict):
            raise PatchError("plan_invalid", where + " must be an object")
        rel = item.get("path")
        digest = item.get("sha256")
        replacements = item.get("replacements")
        if not isinstance(rel, str) or not rel.strip():
            raise PatchError("plan_invalid", where + ".path must be a non-empty string")
        if not isinstance(digest, str) or len(digest) != 64 or any(
            char not in "0123456789abcdefABCDEF" for char in digest
        ):
            raise PatchError("plan_invalid", where + ".sha256 must be 64 hex characters")
        if not isinstance(replacements, list):
            raise PatchError("plan_invalid", where + ".replacements must be a list")
        cleaned = []
        for rep_index, rep in enumerate(replacements):
            at = "%s.replacements[%d]" % (where, rep_index)
            if not isinstance(rep, dict):
                raise PatchError("plan_invalid", at + " must be an object")
            old = rep.get("old")
            new = rep.get("new")
            if not isinstance(old, str) or old == "":
                raise PatchError("plan_invalid", at + ".old must be a non-empty string")
            if not isinstance(new, str):
                raise PatchError("plan_invalid", at + ".new must be a string")
            cleaned.append({"old": old, "new": new})
        entries.append({"path": rel, "sha256": digest.lower(), "replacements": cleaned})
    return entries


# --------------------------------------------------------------------------- paths

def resolve_target(root_real, rel):
    """Map a plan-relative path to an absolute path proven to sit inside root."""
    if "\x00" in rel:
        raise PatchError("path_invalid", "path contains a NUL character")
    drive, _ = os.path.splitdrive(rel)
    text = rel.replace("\\", "/")
    if drive or text.startswith("/"):
        raise PatchError("path_absolute", "absolute paths are not allowed: %r" % rel)
    parts = []
    for part in text.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise PatchError("path_escapes_root", "'..' is not allowed: %r" % rel)
        if part == BACKUP_DIR:
            raise PatchError("path_reserved", "target inside the backup directory: %r" % rel)
        parts.append(part)
    if not parts:
        raise PatchError("path_invalid", "path resolves to the root itself: %r" % rel)
    candidate = os.path.join(root_real, *parts)
    if os.path.islink(candidate):
        raise PatchError("path_symlink", "symlink targets are not supported: %r" % rel)
    actual = os.path.realpath(candidate)
    try:
        common = os.path.commonpath([root_real, actual])
    except ValueError:
        raise PatchError("path_escapes_root", "path escapes root: %r" % rel)
    if os.path.normcase(common) != os.path.normcase(root_real):
        raise PatchError("path_escapes_root", "path escapes root: %r" % rel)
    if not os.path.isfile(actual):
        raise PatchError("target_missing", "not an existing regular file: %r" % rel)
    return actual, "/".join(parts)


# --------------------------------------------------------------------------- text

def _lf(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def render_patched_bytes(data, replacements, display_path):
    """Return the patched bytes, keeping the original BOM and newline style."""
    has_bom = data.startswith(BOM)
    body = data[len(BOM):] if has_bom else data
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PatchError(
            "decode_error", "%s is not valid UTF-8 (byte offset %d)" % (display_path, exc.start)
        )
    eol = "\r\n" if "\r\n" in text else "\n"
    normalized = _lf(text)
    for index, rep in enumerate(replacements):
        old = _lf(rep["old"])
        new = _lf(rep["new"])
        hits = normalized.count(old)
        if hits != 1:
            raise PatchError(
                "old_not_unique",
                "%s replacement[%d]: old text matched %d time(s), expected exactly 1"
                % (display_path, index, hits),
            )
        normalized = normalized.replace(old, new, 1)
    final_text = normalized.replace("\n", eol)
    if display_path.lower().endswith(PY_SUFFIXES):
        try:
            compile(final_text, display_path, "exec", dont_inherit=True)
        except SyntaxError as exc:
            raise PatchError(
                "python_syntax_error",
                "%s: python syntax error at line %s: %s" % (display_path, exc.lineno, exc.msg),
            )
        except ValueError as exc:
            raise PatchError("python_syntax_error", "%s: cannot compile: %s" % (display_path, exc))
    return (BOM if has_bom else b"") + final_text.encode("utf-8")


# --------------------------------------------------------------------------- jobs

def build_jobs(root_real, entries):
    """Validate every target and compute every result. Writes nothing."""
    jobs = []
    errors = []
    seen = {}
    for entry in entries:
        rel = entry["path"]
        try:
            actual, rel_norm = resolve_target(root_real, rel)
            key = os.path.normcase(actual)
            if key in seen:
                raise PatchError(
                    "duplicate_target",
                    "target listed more than once: %r and %r" % (seen[key], rel),
                )
            seen[key] = rel_norm
            try:
                with open(actual, "rb") as handle:
                    before = handle.read(MAX_BYTES + 1)
            except OSError as exc:
                raise PatchError("read_failed", "cannot read %s: %s" % (rel_norm, exc.strerror))
            if len(before) > MAX_BYTES:
                raise PatchError("file_too_large", "%s exceeds the size limit" % rel_norm)
            digest = hashlib.sha256(before).hexdigest()
            if digest != entry["sha256"]:
                raise PatchError("sha256_mismatch", "%s does not match the plan sha256" % rel_norm)
            after = render_patched_bytes(before, entry["replacements"], rel_norm)
            jobs.append(
                {
                    "rel": rel_norm,
                    "abs": actual,
                    "before": before,
                    "before_sha": digest,
                    "after": after,
                    "after_sha": hashlib.sha256(after).hexdigest(),
                }
            )
        except PatchError as exc:
            errors.append({"path": rel, "code": exc.code, "message": exc.message})
    return jobs, errors


# --------------------------------------------------------------------------- io

def _write_atomic(path, payload):
    directory = os.path.dirname(path) or "."
    handle_fd, tmp = tempfile.mkstemp(prefix=".safe-patch-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(handle_fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            shutil.copymode(path, tmp)
        except OSError:
            pass
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _sha256_file(path):
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def _check_backup_root(root_real, backup_dir):
    """Refuse a backup container that is a symlink/junction or resolves outside root."""
    container = os.path.join(root_real, BACKUP_DIR)
    if os.path.islink(container):
        raise PatchError("backup_unsafe", "backup container is a symlink or junction")
    actual = os.path.realpath(backup_dir)
    try:
        common = os.path.commonpath([root_real, actual])
    except ValueError:
        raise PatchError("backup_unsafe", "backup directory escapes root")
    if os.path.normcase(common) != os.path.normcase(root_real):
        raise PatchError("backup_unsafe", "backup directory escapes root")
    if os.path.normcase(actual) != os.path.normcase(os.path.abspath(backup_dir)):
        raise PatchError("backup_unsafe", "backup path redirects outside its expected location")


def _new_backup_dir(root_real):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return os.path.join(root_real, BACKUP_DIR, "%s-%s" % (stamp, uuid.uuid4().hex[:12]))


# --------------------------------------------------------------------------- report

def emit(payload):
    text = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    stream = sys.stdout
    if hasattr(stream, "reconfigure"):
        encoding = (getattr(stream, "encoding", "") or "").replace("-", "").lower()
        if encoding not in ("utf8", "utf8mb4"):
            try:
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
            except (ValueError, OSError):
                pass
    stream.write(text + "\n")
    stream.flush()


def _base(dry_run):
    return {
        "dry_run": dry_run,
        "written": [],
        "not_written": [],
        "files": [],
        "backups": {},
        "errors": [],
        "cross_file_atomic": False,
    }


def _fail(dry_run, status, errors, code):
    payload = _base(dry_run)
    payload["status"] = status
    payload["errors"] = errors
    emit(payload)
    return code


# --------------------------------------------------------------------------- run

def run(plan_path, root, apply):
    root_real = os.path.realpath(os.path.abspath(root))
    if not os.path.isdir(root_real):
        return _fail(
            not apply,
            "usage_error",
            [{"path": "", "code": "root_missing", "message": "root is not a directory"}],
            EXIT_USAGE,
        )
    try:
        entries = validate_plan(load_plan(plan_path))
    except PatchError as exc:
        return _fail(
            not apply,
            "plan_rejected",
            [{"path": "", "code": exc.code, "message": exc.message}],
            EXIT_USAGE,
        )

    jobs, errors = build_jobs(root_real, entries)
    if errors:
        return _fail(not apply, "validation_failed", errors, EXIT_PATCH)

    summary = [
        {
            "path": job["rel"],
            "action": "would_patch" if not apply else "patched",
            "sha256_before": job["before_sha"],
            "sha256_after": job["after_sha"],
        }
        for job in jobs
    ]
    if not jobs:
        payload = _base(not apply)
        payload["status"] = "nothing_to_do"
        emit(payload)
        return EXIT_OK
    if not apply:
        payload = _base(True)
        payload["status"] = "dry_run_ok"
        payload["files"] = summary
        emit(payload)
        return EXIT_OK

    # Re-check every target immediately before committing: the path must still
    # resolve to the validated real file, and the bytes must still carry the planned hash.
    changed = []
    for job in jobs:
        try:
            current_path, _ = resolve_target(root_real, job["rel"])
            if os.path.normcase(current_path) != os.path.normcase(job["abs"]):
                raise PatchError("target_moved", "target no longer resolves to the validated path")
            current = _sha256_file(job["abs"])
        except PatchError as exc:
            changed.append({"path": job["rel"], "code": exc.code, "message": exc.message})
            continue
        except OSError as exc:
            changed.append(
                {"path": job["rel"], "code": "read_failed", "message": "cannot re-read: %s" % exc.strerror}
            )
            continue
        if current != job["before_sha"]:
            changed.append(
                {"path": job["rel"], "code": "changed_before_commit", "message": "sha256 changed before commit"}
            )
    if changed:
        payload = _base(False)
        payload["status"] = "aborted"
        payload["not_written"] = [item["rel"] for item in jobs]
        payload["errors"] = changed
        emit(payload)
        return EXIT_PATCH

    backup_dir = _new_backup_dir(root_real)
    try:
        _check_backup_root(root_real, backup_dir)
    except PatchError as exc:
        return _fail(
            False,
            "backup_failed",
            [{"path": "", "code": exc.code, "message": exc.message}],
            EXIT_COMMIT,
        )
    try:
        os.makedirs(backup_dir, exist_ok=False)
    except OSError as exc:
        return _fail(
            False,
            "backup_failed",
            [{"path": "", "code": "backup_dir_failed", "message": "cannot create backup dir: %s" % exc.strerror}],
            EXIT_COMMIT,
        )
    backups = {}
    for job in jobs:
        dest = os.path.join(backup_dir, *job["rel"].split("/"))
        try:
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "xb") as handle:
                handle.write(job["before"])
        except OSError as exc:
            payload = _base(False)
            payload["status"] = "backup_failed"
            payload["backup_dir"] = backup_dir
            payload["backups"] = backups
            payload["not_written"] = [item["rel"] for item in jobs]
            payload["errors"] = [
                {"path": job["rel"], "code": "backup_failed", "message": "cannot write backup: %s" % exc.strerror}
            ]
            emit(payload)
            return EXIT_COMMIT
        backups[job["rel"]] = dest

    written = []
    not_written = []
    write_errors = []
    for position, job in enumerate(jobs):
        if write_errors:
            not_written.append(job["rel"])
            continue
        try:
            _write_atomic(job["abs"], job["after"])
        except OSError as exc:
            not_written.append(job["rel"])
            write_errors.append(
                {"path": job["rel"], "code": "write_failed", "message": "cannot replace file: %s" % exc.strerror}
            )
            continue
        written.append(job["rel"])

    payload = _base(False)
    payload["status"] = "applied" if not not_written else "partial"
    payload["written"] = written
    payload["not_written"] = not_written
    payload["files"] = summary
    payload["backups"] = backups
    payload["backup_dir"] = backup_dir
    payload["errors"] = write_errors
    emit(payload)
    return EXIT_OK if not not_written else EXIT_COMMIT


def build_parser():
    parser = argparse.ArgumentParser(
        prog="safe_patch.py",
        description="Apply a version 1 JSON patch plan to UTF-8 text files (dry-run by default).",
    )
    parser.add_argument("plan", help="path to the JSON plan file")
    parser.add_argument("--root", required=True, help="root directory the plan paths are relative to")
    parser.add_argument("--apply", action="store_true", help="actually write; without it nothing is modified")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    return run(args.plan, args.root, args.apply)


if __name__ == "__main__":
    sys.exit(main())
