"""Offline, allowlisted analysis of paired engineering runs and frozen pilot data."""
import argparse
from collections import Counter, defaultdict
import hashlib
from itertools import combinations
import json
import math
from pathlib import Path
import re
import statistics

from report import ARMS, SNAPSHOT, count, ledger, read, require, summarize, telemetry

FAMILIES = {"cli": "development", "ledger": "development", "queue": "validation", "route": "holdout"}
CODES = set("""
invalid_arguments path_type not_found invalid_regex no_results permission_denied repeated_call budget_exhausted
tool_error model_error transport delegation_denied delegation_fallback compaction_failed cancelled worker_error
timeout truncated budget interrupted grader_error grader_timeout no_patch checks_failed task_failed unknown
aborted edit_conflict binary_or_large_file execution_error
""".split())


def ratio(top, bottom):
    return top / bottom if bottom else None


def reliability(n, c, k):
    """Unbiased over size-k subsets of n exchangeable trials, without replacement."""
    require(0 <= c <= n and k >= 1)
    if n < k:
        return None
    total = math.comb(n, k)
    return math.comb(c, k) / total, 1 - math.comb(n - c, k) / total


def details(result, directory, *, legacy=False):
    trace = result["trace"]
    starts = {e["toolId"]: e for e in trace if e["type"] == "tool_start"}
    ends = [e for e in trace if e["type"] == "tool_end"]
    require(len(starts) == sum(e["type"] == "tool_start" for e in trace))
    require(len({e["toolId"] for e in ends}) == len(ends))
    for e in ends:
        start = starts.get(e["toolId"])
        require(start and start["toolName"] == e["toolName"] and start["actor"] == e["actor"])
        require(type(e["isError"]) is bool)
    events = Counter(e["code"] for e in trace if e.get("code") in CODES)
    patch = None
    if result.get("patchSha256"):
        file = directory / "patch.json"
        patch = read(file)
        require(hashlib.sha256(file.read_bytes()).hexdigest() == result["patchSha256"], "Patch digest mismatch")
        require(isinstance(patch, dict))
        if "changedFiles" in result:
            require(count(result["changedFiles"]) == len(patch), "Patch file count mismatch")
    require(not result["grade"]["passed"] or patch, "Pass without a patch")
    caps = [e["canDelegate"] for e in trace if e["type"] == "capabilities"]
    if caps:
        require(caps == [result["policy"] != "solo"])
    settled = [e for e in trace if e["type"] == "run_settled"]
    # The engine counts independently. A missing start/end pair otherwise
    # looks internally consistent when the runner recounts the remaining log.
    totals = {"toolCalls": len(starts), **{
        actor + "ToolCalls": sum(e["actor"] == actor for e in starts.values())
        for actor in ("parent", "child")}}
    # The runner appends outcome records after the engine trace. The engine
    # must start first, settle last, and finish each tool after its own start.
    # Allow interleaved/concurrent tools, but never treat a reordered log as
    # complete merely because its independent counters still agree.
    engine = [e for e in trace if e["type"] != "outcome"]
    end_of_engine = len(engine)
    ordered = (bool(engine) and engine[0]["type"] == "run_start" and
               engine[-1]["type"] == "run_settled" and
               all(e["type"] != "outcome" for e in trace[:end_of_engine]))
    active = set()
    for e in engine:
        if e["type"] == "tool_start":
            active.add(e["toolId"])
        elif e["type"] == "tool_end":
            if e["toolId"] not in active:
                ordered = False
            else:
                active.remove(e["toolId"])
    complete = (ordered and (legacy or len(caps) == 1) and sum(e["type"] == "run_start" for e in trace) == 1 and
                len(settled) == 1 and len(ends) == len(starts) and
                all(settled[0].get(k) == v for k, v in totals.items()))
    if result["status"] == "transport" and not events["transport"]:
        events["transport"] = 1
    return dict(tools=len(starts), toolOK=sum(not e["isError"] for e in ends), unfinished=len(starts)-len(ends),
                searches=sum(e["toolName"] == "search" for e in starts.values()),
                searchErrors=sum(e["toolName"] == "search" and e["isError"] for e in ends),
                emptySearches=sum(e.get("code") == "no_results" for e in ends) if caps else None,
                traceComplete=complete, patch=bool(patch),
                offered=caps[0] if caps else None, codes=dict(events),
                toolMs=[count(e["elapsedMs"] - starts[e["toolId"]]["elapsedMs"]) for e in ends])


def engineering(root, manifest):
    require(manifest["schema"] == 2 and manifest["source"] in ("scripted", "deepseek"))
    require(manifest["taskVersion"] == "engineering-1" and manifest["verifier"] == "engineering-grader-1")
    require(manifest["expectedSnapshot"] == SNAPSHOT)
    require(manifest["model"] == "deepseek-flash" and manifest["price"] == dict(input=200, cached=4, output=800))
    require(manifest["context"] == 65536 and manifest["toolLimit"] == 36 and manifest["timeoutMs"] == 360000)
    require(manifest["cap"] == (1 if manifest["source"] == "deepseek" else 2) and manifest["thinking"] == "disabled" and manifest["temperature"] * 10 == 2)
    require(re.fullmatch("[a-f0-9]{64}", manifest["worker"]))
    tasks = {item["id"]: item for item in manifest["tasks"]}
    planned = {f"{family}-0{n}" for family in FAMILIES for n in range(1,4)
               if manifest["source"] == "scripted" or family == "queue"}
    require(tasks.keys() == planned and len(tasks) == len(manifest["tasks"]))
    frozen = read(Path(__file__).resolve().parents[1] / "tasks" / "engineering-1.json")
    require([item for item in frozen if item["id"] in planned] == manifest["tasks"],"Task drift")
    slots = set()
    for task, spec in tasks.items():
        require(spec["split"] == FAMILIES[task.split("-")[0]])
        for key in ["revision", "rubric"]:
            require(re.fullmatch("[a-f0-9]{64}",spec[key]))
        for policy in ARMS:
            for r in range(1, 3 if spec["split"] == "validation" else 2):
                slots.add(f"{task}-{policy}-{r}")
    require(all(p.parent.name in slots for p in root.glob("*/result.json")), "Unplanned slot")
    rows, seen = [], set()
    for cell in manifest["matrix"]:
        task, policy, r, slot = (cell[k] for k in ["task","policy","round","slot"])
        require(slot in slots and slot == f"{task}-{policy}-{r}", "Unexpected or repeated slot")
        slots.remove(slot)
        spec = tasks[task]
        directory = root / slot
        require(not directory.is_symlink() and not directory.is_junction())
        row = dict(arm=ARMS[policy], task=task, split=spec["split"], round=r, grade="missing",
                   engine="incomplete" if directory.exists() else "missing")
        file = directory / "result.json"
        result = read(file) if file.exists() else None
        if result is not None:
            require(all(result[k] == v for k,v in cell.items()))
            require(all(result[k] == manifest[k] for k in ["source","model","worker"]))
            require(result["runId"] and result["runId"] not in seen)
            seen.add(result["runId"])
            require(re.fullmatch(r"completed|failed|interrupted|timeout|worker_error|budget|transport|truncated|provider_\d{3}",result["status"]))
            grade = result["grade"]
            require(grade["version"] == manifest["verifier"] and grade["taskVersion"] == manifest["taskVersion"])
            require(grade["status"] in ("passed","failed","error","timeout"))
            require(grade["passed"] is (grade["status"] == "passed"))
            require(all(grade[k] == spec[k] for k in ["revision","rubric"]))
            for label in ("target","regression"):
                if label in grade:
                    section = grade[label]
                    require(section["total"] == spec[label+"Count"], "Unexpected check count")
                    require(count(section["total"]) > 0 and count(section["passed"]) + len(section["failed"]) == section["total"])
                    require(not grade["passed"] or not section["failed"])
                else:
                    require(not grade["passed"])
            row.update(engine=result["status"], grade=grade["status"], durationMs=count(result["durationMs"]))
            row.update(telemetry(result, policy))
            row.update(details(result, directory))
            require(result["trace"] or row["engine"] != "completed", "Missing completed trace")
            require(row["tools"] <= manifest["toolLimit"], "Tool limit exceeded")
        row.update(ledger(directory,manifest,result))
        rows.append(row)
    require(not slots, "Manifest lost planned slots")
    return rows


def load(root):
    manifest = read(root / "manifest.json")
    if manifest["schema"] == 2:
        return manifest["source"], engineering(root, manifest)
    pilot = summarize(root)
    for row in pilot["rows"]:
        row.update(round=1,split="pilot")
        directory = root / (row["task"]+"-"+row["policy"])
        if row["grade"] != "missing":
            # Version 1 had no capability event, but did log independent engine counts.
            row.update(details(read(directory/"result.json"),directory,legacy=True))
    return pilot["source"], pilot["rows"]


def comparable(row):
    return row.get("traceComplete",True) and row["engine"] in {"completed","failed","timeout","budget","truncated"} and row["grade"] in {"passed","failed","timeout"}


def latency(values):
    if not values:
        return None
    return dict(n=len(values),p50=statistics.median(values),p95=sorted(values)[math.ceil(len(values)*.95)-1])


def group(rows, source, k):
    by_task = defaultdict(list)
    for row in rows:
        by_task[row["task"]].append(row)
    def total(name):
        return sum(r.get(name) or 0 for r in rows)
    def wins(batch):
        return sum(r["grade"] == "passed" for r in batch)
    estimates = [reliability(len(batch), wins(batch), k) for batch in by_task.values()
                 if len(batch) >= k and all(map(comparable,batch))]
    observed = [r for r in rows if r["grade"] != "missing"]
    complete = len(observed) == len(rows)
    settled = complete and all(r.get("missingUsage") == 0 and r.get("input") is not None for r in rows)
    priced = settled and source == "deepseek" and all(r.get("peakCostCny") is not None and r["grade"] != "error" for r in rows)
    traced = [r for r in observed if r.get("traceComplete",True)]
    triggers = sum((r.get("delegated") or 0)>0 for r in traced)
    return dict(planned=len(rows), observed=len(observed), passed=wins(rows),
                gradeCounts=dict(Counter(r["grade"] for r in rows)), engineCounts=dict(Counter(r["engine"] for r in rows)),
                successRate=ratio(wins(rows),len(rows)), tasks=len(by_task), completeTasksAtK=len(estimates),
                passAll=statistics.mean(a for a,_ in estimates) if estimates else None,
                passAny=statistics.mean(b for _,b in estimates) if estimates else None,
                toolSuccessRate=ratio(total("toolOK"),total("tools")), unfinishedTools=total("unfinished"),
                searchFailureRate=ratio(total("searchErrors"),total("searches")), searches=total("searches"),
                searchErrors=total("searchErrors"), emptySearches=total("emptySearches") if observed and all(
                    r.get("emptySearches") is not None for r in observed) else None,
                patchRate=ratio(total("patch"),len(rows)), delegatedRuns=triggers, requested=total("requested"),
                completeTraces=len(traced), incompleteTraces=len(observed)-len(traced), triggerRate=ratio(triggers,len(traced)) if rows[0]["arm"]!="A" else None,
                knownInput=total("input"), knownCached=total("cached"), knownOutput=total("output"),
                cacheRate=ratio(total("cached"),total("input")) if settled else None, usageComplete=settled,
                costPerSuccessCny=ratio(total("peakCostCny"),wins(rows)) if priced else None,
                durationMs=latency([r["durationMs"] for r in observed]),
                toolMs=latency([v for r in observed for v in r["toolMs"]]),
                eventCounts=dict(sum((Counter(r.get("codes",{})) for r in rows),Counter())))

def paired(rows):
    blocks = defaultdict(dict)
    for row in rows:
        blocks[row["task"],row["round"]][row["arm"]] = row
    pairs = {}
    for left,right in combinations(ARMS.values(),2):
        counts = Counter()
        for block in blocks.values():
            a,b = block[left],block[right]
            if not (comparable(a) and comparable(b)):
                counts["incomplete"] += 1
                continue
            x,y = a["grade"] == "passed", b["grade"] == "passed"
            counts["both" if x and y else "leftOnly" if x else "rightOnly" if y else "neither"] += 1
        pairs[left+right] = dict(planned=len(blocks), comparable=len(blocks)-counts["incomplete"], **counts)
    return pairs


def analyze(root,k):
    require(k >= 1)
    source,rows = load(root)
    groups = {}
    for split in sorted({r["split"] for r in rows}):
        subset = [r for r in rows if r["split"] == split]
        groups[split] = {"arms": {arm:group([r for r in subset if r["arm"]==arm],source,k)
                                   for arm in ARMS.values()}, "pairs":paired(subset)}
    return dict(source=source,k=k,groups=groups,rows=rows)


def markdown(data):
    k = data["k"]
    def fmt(x):
        return "—" if x is None else f"{x:.3f}"
    origin = "真实模型尝试，费用尚未经账单核对。" if data["source"] == "deepseek" else "模拟响应仅用于工程验收。"
    lines = ["# LocalCode · " + data["source"], "",
             origin + "单次通过率按所有计划格计算。重复指标仅含记录完整且可比较的题目。小样本仅做描述。",
             "工具成功指调用未报错，包含正常空结果。费用为高峰估算，缺回执或无成功时留空。详细事件、用量和缺失记录见 JSON。"]
    for name,split in data["groups"].items():
        lines += ["", "## "+name,"", f"|组|通过/计划|有效题数|pass^{k}|pass@{k}|工具成功率|搜索错/总|补丁率|触发率|完整轨迹/已记录|耗时 p50/p95 ms|元/成功|",
                  "|---|---|---|---|---|---|---|---|---|---|---|---|"]
        for arm,r in split["arms"].items():
            delay = r["durationMs"]
            lines.append("|"+"|".join([arm,f'{r["passed"]}/{r["planned"]}',str(r["completeTasksAtK"]),
                         fmt(r["passAll"]),fmt(r["passAny"]),fmt(r["toolSuccessRate"]),f'{r["searchErrors"]}/{r["searches"]}',
                         fmt(r["patchRate"]),fmt(r["triggerRate"]),f'{r["completeTraces"]}/{r["observed"]}',f'{delay["p50"]}/{delay["p95"]}' if delay else "—",
                         fmt(r["costPerSuccessCny"])])+"|")
        lines.append("")
        for arms,pair in split["pairs"].items():
            lines.append(f'- {arms} 同题同轮可比 {pair["comparable"]}/{pair["planned"]}，仅左通过 {pair.get("leftOnly",0)}，仅右通过 {pair.get("rightOnly",0)}。')
    return "\n".join(lines)+"\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory",type=Path)
    parser.add_argument("output",type=Path,help="New output directory, separate from source evidence")
    parser.add_argument("--k",type=int,default=2)
    args = parser.parse_args()
    data = analyze(args.directory,args.k)
    args.output.mkdir(parents=True,exist_ok=False)
    (args.output/"metrics.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf-8")
    (args.output/"metrics.md").write_text(markdown(data),encoding="utf-8")
    print(markdown(data))
