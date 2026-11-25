#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""科研实验数据统计、统一常规四舍五入与达标判定轻量工具库（零外部依赖）。

用于消除数据脚本、表格与正文之间的舍入口径分歧（如 Python %.1f 银行家舍入）和统计重复代码。
"""

import json
import math
import statistics
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

__all__ = [
    "round_half_up",
    "round_float",
    "pct_change",
    "summarize_series",
    "check_threshold",
    "save_metrics_json",
]


def round_half_up(value, digits=1) -> str:
    """常规四舍五入（ROUND_HALF_UP）并格式化为定长小数字符串。"""
    q = Decimal("1" if digits <= 0 else "0." + "0" * (digits - 1) + "1")
    d = Decimal(str(value)).quantize(q, rounding=ROUND_HALF_UP)
    return f"{d:.{digits}f}"


def round_float(value, digits=1) -> float:
    """常规四舍五入并返回 float。"""
    return float(round_half_up(value, digits=digits))


def pct_change(baseline, current, digits=1) -> dict:
    """计算相对变化百分比：(current - baseline) / baseline * 100。"""
    base = float(baseline)
    curr = float(current)
    if base == 0:
        raise ValueError("baseline must be non-zero for pct_change")
    raw = (curr - base) / base * 100.0
    rounded = round_float(raw, digits=digits)
    return {
        "baseline": base,
        "current": curr,
        "pct": rounded,
        "text": f"{round_half_up(raw, digits=digits)}%",
        "abs_text": f"{round_half_up(abs(raw), digits=digits)}%",
    }


def _percentile(sorted_vals, p):
    if not sorted_vals:
        raise ValueError("values must be non-empty")
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return sorted_vals[int(k)]
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def summarize_series(values, digits=2) -> dict:
    """计算样本的 n / mean / std / min / p50 / p95 / max（统一 ROUND_HALF_UP）。"""
    nums = sorted(float(v) for v in values)
    if not nums:
        raise ValueError("values must be non-empty")
    mean_v = statistics.fmean(nums)
    std_v = statistics.stdev(nums) if len(nums) > 1 else 0.0
    return {
        "n": len(nums),
        "mean": round_float(mean_v, digits),
        "std": round_float(std_v, digits),
        "min": round_float(nums[0], digits),
        "p50": round_float(_percentile(nums, 50), digits),
        "p95": round_float(_percentile(nums, 95), digits),
        "max": round_float(nums[-1], digits),
    }


def check_threshold(value, limit, op="<=", pass_label="达标", fail_label="未达标") -> dict:
    """统一阈值达标判定，支持 <=, <, >=, >。"""
    v = float(value)
    lim = float(limit)
    ops = {
        "<=": v <= lim,
        "<": v < lim,
        ">=": v >= lim,
        ">": v > lim,
    }
    if op not in ops:
        raise ValueError(f"unsupported op: {op}")
    passed = ops[op]
    return {
        "value": v,
        "limit": lim,
        "op": op,
        "passed": passed,
        "label": pass_label if passed else fail_label,
    }


def save_metrics_json(path, data) -> Path:
    """以确定性 UTF-8 JSON 格式落盘指标文件。"""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return out
