#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Compatibility entry point for the Node.js Formation permission hook."""

import json
from pathlib import Path
import subprocess
import sys


def main() -> int:
    hook = Path(__file__).with_suffix(".mjs")
    try:
        return subprocess.call(["node", str(hook)])
    except OSError as exc:
        print(json.dumps({"decision": "deny", "reason": f"无法启动 Formation 门禁（需要 Node.js）：{exc}"}))
        return 0


if __name__ == "__main__":
    sys.exit(main())
