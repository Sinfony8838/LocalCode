"""Produce public, aggregate-only evidence for the two-task pilot (Python 3.12)."""

import argparse
import csv
import io
import json
import re
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

MATRIX = [
    ["cmd-01", "solo"], ["cmd-02", "native"], ["cmd-01", "gated"],
    ["cmd-02", "solo"], ["cmd-01", "native"], ["cmd-02", "gated"],
]
ARMS = {"solo": "A", "native": "B", "gated": "C"}
UNIT = 100_000_000
SNAPSHOT = "DeepSeek-V4.1-Flash-1214"
EMPTY = dict.fromkeys("""
    durationMs reason failed target targetPassed targetTotal regression regressionPassed regressionTotal
    requests missingUsage input cached output parentTools childTools parentInput parentOutput parentCacheRead
    childInput childOutput childCacheRead requested denied duplicates delegated verified fallback citations
    verifiedLines retries peakCostCny heldCny reservedCny
""".split())
CHECKS = frozenset("""
    public exact ordered default-absent default-overridden choices choices-reject disabled unchanged optional
    custom-parser label command-help combined hide-alone hide-among reset replace boolean negated false-values
    explicit omit source variadic missing one several repeated coerce optional-omitted optional-flag optional-values
    comma array-default number optional-string optional-number preset-parser preset-variadic empty description
    boolean-default boolean-string preset-help no-boolean-preset env default-help default-only choices-help
""".split())
REASONS = frozenset("""
    invalid-directory missing-lib unexpected-file invalid-file bad-encoding protected-file missing-file
    invalid-patch invalid-content target regression no-patch timeout runtime-error invalid-output
    incomplete-output verifier-error
""".split())


def require(condition, message="Invalid evidence"):
    if not condition:
        raise ValueError(message)


def count(value):
    require(type(value) is int and 0 <= value < 2**53, "Invalid counter")
    return value


def read(path):
    require(not path.is_symlink() and path.is_file() and path.stat().st_size <= 4_000_000)
    return json.loads(path.read_text(encoding="utf-8-sig"), parse_float=Decimal)


def ledger(directory, manifest, result):
    """Cross-check aggregate counters against durable per-request amounts."""
    path = directory / "requests.json"
    if not path.exists():
        require(not result or result["requests"] == 0, "Missing request ledger")
        return {"requests": 0} if result else {}
    items = read(path)
    require(isinstance(items, list) and len({item["id"] for item in items}) == len(items))
    price = manifest["price"]
    charge = hold = missing = 0
    tokens = dict.fromkeys(("input", "cached", "output"), 0)
    for item in items:
        reserved = count(item["reserved"])
        require(reserved > 0)
        if item["charged"] is None:
            hold += reserved
            missing += 1
            continue
        for field in tokens:
            tokens[field] += count(item[field])
        require(0 < item["input"] and item["cached"] <= item["input"])
        computed = ((item["input"] - item["cached"]) * price["input"]
                    + item["cached"] * price["cached"] + item["output"] * price["output"])
        require(count(item["charged"]) == computed, "Usage/price mismatch")
        charge += computed
    summary = {"requests": len(items), "missingUsage": missing, **tokens}
    if result:
        require(all(count(result[k]) == v for k, v in summary.items()), "Ledger/result mismatch")
        require(result["peakCostCny"] * UNIT == charge and result["reservedCny"] * UNIT == charge + hold,
                "Amount mismatch")
    if manifest["source"] == "deepseek" and items:
        summary.update(peakCostCny=charge / UNIT if missing < len(items) else None,
                       heldCny=hold / UNIT, reservedCny=(charge + hold) / UNIT)
    if not items or missing == len(items):
        summary.update(dict.fromkeys(tokens))
    return summary


def scoring(grade, manifest, task):
    require(grade["version"] == manifest["verifier"] and grade["taskVersion"] == manifest["taskVersion"])
    status = grade["status"]
    require(status in ("passed", "failed", "error", "timeout"))
    require(grade["passed"] is (status == "passed"))
    row = {"grade": status, "reason": None, "failed": ""}
    if status != "passed":
        row["reason"] = grade.get("reason") if grade.get("reason") in REASONS else "other"
    for label, size in [("target", 11 if task == "cmd-01" else 15), ("regression", 29)]:
        if label not in grade:
            require(status != "passed")
            continue
        section = grade[label]
        failed = section["failed"]
        require(isinstance(failed, list) and section["total"] == size)
        require(count(section["passed"]) + len(failed) == size and not (grade["passed"] and failed))
        row[label] = f"{section['passed']}/{size}"
        row[label + "Passed"] = section["passed"]
        row[label + "Total"] = size
        for name in failed:
            safe = name if name in CHECKS else "other"
            row["failed"] += (" " if row["failed"] else "") + label + "." + safe
    return row


def telemetry(result, policy):
    trace = result["trace"]
    require(isinstance(trace, list))
    for item in trace:
        require(item.get("policy", policy) == policy and item.get("delegationPolicy", policy) == policy,
                "Wrong trace arm")
    if not trace:
        return {}
    decisions = [e for e in trace if e["type"] == "delegation_decision" and e["allowed"] is False]
    ends = [e for e in trace if e["type"] == "delegation_end"]
    row = {
        "requested": sum(e["type"] == "delegation_request" for e in trace),
        "denied": len(decisions),
        "duplicates": sum(e.get("reason") == "duplicate" for e in decisions),
        "delegated": sum(e["type"] == "delegation_start" for e in trace),
        "verified": sum(e.get("reason") == "verified" for e in ends),
        "fallback": sum(e.get("status") == "fallback" for e in ends),
        "citations": sum(count(e.get("citationCount", 0)) for e in ends),
        "verifiedLines": sum(count(e.get("verifiedCount", 0)) for e in ends),
        "retries": sum(e["type"] in ("request_retry", "explore_request_retry") for e in trace),
    }
    for actor in ("parent", "child"):
        events = [e for e in trace if e.get("actor") == actor]
        usage = [e for e in events if e["type"] == "model_usage"]
        row[actor + "Tools"] = sum(e["type"] == "tool_start" for e in events)
        for key in ("input", "output", "cacheRead"):
            valid = all(key in e for e in usage) and (usage or (actor == "child" and not row["delegated"]))
            row[actor + key[0].upper() + key[1:]] = sum(count(e[key]) for e in usage) if valid else None
    require(row["parentTools"] + row["childTools"] == result["tools"])
    require(all(row[k] == result[k] for k in ("childTools", "requested", "delegated")))
    return row


def summarize(root):
    manifest = read(root / "manifest.json")
    require(manifest["schema"] == 1 and manifest["matrix"] == MATRIX, "Unexpected pilot matrix")
    source = manifest["source"]
    require(source in ("deepseek", "scripted") and manifest["model"] == "deepseek-flash", "Unknown source/model")
    require(manifest["taskVersion"] == "commander-1" and manifest["verifier"] == "commander-grader-1")
    require(manifest["expectedSnapshot"] == SNAPSHOT, "Unknown expected snapshot")
    require(manifest["price"] == {"input": 200, "cached": 4, "output": 800}, "Unknown price schedule")
    require(manifest["cap"] == 2)
    slots = {"-".join(pair) for pair in MATRIX}
    require(all(path.parent.name in slots for path in root.glob("*/result.json")), "Unknown slot")
    rows, seen = [], set()
    for task in ("cmd-01", "cmd-02"):
        for policy, arm in ARMS.items():
            directory = root / f"{task}-{policy}"
            require(not directory.is_symlink() and not directory.is_junction())
            file = directory / "result.json"
            result = read(file) if file.exists() else None
            row = {"task": task, "arm": arm, "policy": policy, "source": source,
                   "order": MATRIX.index([task, policy]) + 1, "engine": "missing", "grade": "missing",
                   **EMPTY}
            if result is not None:
                require(all(result[k] == manifest[k] for k in ("model", "source")), "Source/model mismatch")
                require((result["task"], result["policy"]) == (task, policy), "Slot mismatch")
                require(result["runId"] and result["runId"] not in seen, "Duplicate run")
                seen.add(result["runId"])
                require(re.fullmatch(r"completed|failed|interrupted|timeout|worker_error|budget|transport|truncated|provider_\d{3}", result["status"]))
                row.update(engine=result["status"], durationMs=count(result["durationMs"]))
                row.update(scoring(result["grade"], manifest, task))
                row.update(telemetry(result, policy))
            elif directory.exists():
                row["engine"] = "incomplete"
            row.update(ledger(directory, manifest, result))
            rows.append(row)
    groups = []
    for arm in ARMS.values():
        batch = [r for r in rows if r["arm"] == arm]
        passed = sum(r["grade"] == "passed" for r in batch)
        available = source == "deepseek" and passed and all(
            r["grade"] in {"passed", "failed", "timeout"} and r.get("missingUsage") == 0
            and r["peakCostCny"] is not None for r in batch)
        cost = None
        if available:
            cost = float(sum(Decimal(str(r["peakCostCny"])) for r in batch) / passed)
        groups.append({"arm": arm, "graded": sum(r["grade"] != "missing" for r in batch),
                       "passed": passed, "costPerSuccessCny": cost})
    return {"source": source, "model": manifest["model"] if source == "deepseek" else None,
            "expectedSnapshot": SNAPSHOT if source == "deepseek" else None,
            "taskVersion": manifest["taskVersion"], "verifier": manifest["verifier"],
            "rows": rows, "groups": groups}


def markdown(report):
    live = report["source"] == "deepseek"
    lines = ["# LocalCode " + ("DeepSeek 六格试跑" if live else "离线脚本联调"), "",
             "配置模型为 deepseek-flash，预期快照为 " + SNAPSHOT + "。每格至多一次，仅展示本批结果。" if live else
             "scripted 使用预置响应和控制补丁，令牌计数为模拟值。仅检查协议和判分，不能据此推断模型能力或费用。",
             "", "A 禁止委派，B 允许自主委派，C 在启动前审核并核验返回引用。", "",
             "## 终态和执行状态", "", "|任务|组|次序|引擎|独立判分|目标|回归|未通过项或原因|",
             "|---|---|---|---|---|---|---|---|"]
    rows = report["rows"]
    for row in rows:
        fields = [row.get(k, "—") for k in ("task", "arm", "order", "engine", "grade", "target", "regression")]
        lines.append("|" + "|".join(map(str, fields + [row.get("failed") or row.get("reason") or "—"])) + "|")
    lines.extend(["", "## 调用和委派", "",
                  "|任务|组|请求|重试|主/子工具|申请/拒绝/启动/核验通过|已核验引用/总引用|主输入/输出|子输入/输出|耗时 ms|",
                  "|---|---|---|---|---|---|---|---|---|---|"])
    for row in rows:
        cells = []
        for keys in ("task", "arm", "requests", "retries", "parentTools childTools",
                     "requested denied delegated verified", "verifiedLines citations",
                     "parentInput parentOutput", "childInput childOutput", "durationMs"):
            cells.append("/".join(str(row[k]) if row.get(k) is not None else "—" for k in keys.split()))
        lines.append("|" + "|".join(cells) + "|")
    lines.extend(["", "主子用量取自引擎可观测的 model_usage 事件，缓存读取另列于 CSV。请求数来自网关账本。重试仅计引擎记录的重试事件。"])
    if live:
        lines.extend(["", "## 用量估算", "", "金额单位为元，按高峰价保守估算，非账单。预算占用包含已知估算与未结算预留。缺值用 — 标记。",
                      "", "|任务|组|已知估算|未结算请求|未结算预留|预算占用|", "|---|---|---|---|---|---|"])
        for r in rows:
            lines.append("|" + "|".join(str(r[k]) if r.get(k) is not None else "—" for k in
                                       ("task", "arm", "peakCostCny", "missingUsage", "heldCny", "reservedCny")) + "|")
        lines.extend(["", "每次成功的估算成本按同组全部尝试费用除以独立判分通过数。缺席、判分异常、用量不全或无通过项时不可计算。", ""])
        for group in report["groups"]:
            value = group["costPerSuccessCny"]
            lines.append(f"- {group['arm']} 组" + (f"每次成功约 {value:.8f} 元" if value is not None else "不可计算"))
    lines.extend(["", "## 复盘", ""])
    for r in rows:
        if r["grade"] != "missing" and (r.get("denied") or r.get("fallback") or r["grade"] != "passed"):
            lines.append(f"- {r['task']} {r['arm']} 组的引擎状态为 {r['engine']}，独立判分为 {r['grade']}。"
                         f"拒绝重复请求 {r['duplicates'] if r['duplicates'] is not None else '—'} 次，"
                         f"子任务回退 {r['fallback'] if r['fallback'] is not None else '—'} 次。")
    if not any(r.get("delegated") for r in rows):
        lines.append("未观察到实际委派，无法判断子任务对结果的影响。")
    if lines[-1] == "":
        lines.append("本批未记录拒绝、回退或判分失败。")
    return "\n".join(lines) + "\n"


def write_report(root):
    report = summarize(root)
    table = io.StringIO(newline="")
    writer = csv.DictWriter(table, fieldnames=list(dict.fromkeys(k for r in report["rows"] for k in r)))
    writer.writeheader()
    writer.writerows(report["rows"])
    outputs = {"report.csv": "\ufeff" + table.getvalue(), "report.md": markdown(report),
               "report.json": json.dumps(report, ensure_ascii=False, indent=2) + "\n"}
    with TemporaryDirectory(dir=root) as stage:
        for name, content in outputs.items():
            path = Path(stage) / name
            path.write_bytes(content.encode("utf-8"))
            path.replace(root / name)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    try:
        write_report(args.directory)
    except (KeyError, ValueError, TypeError, OSError, ArithmeticError):
        parser.error("Invalid or unreadable evidence. Check manifest, slots, grades and ledger.")
