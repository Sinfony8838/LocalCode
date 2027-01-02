import hashlib
import unittest
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from decimal import Decimal

from metrics import details, engineering, group, markdown, paired, reliability, SNAPSHOT


def record(arm, grade, n=1, **fields):
    defaults = dict(task="queue-01",arm=arm,round=n,grade=grade,engine="completed",durationMs=2,toolMs=[1],
                    tools=2,toolOK=1,searches=1,searchErrors=1,emptySearches=0,patch=True,delegated=0,
                    input=20,cached=10,output=2,missingUsage=0,peakCostCny=0.2)
    return {**defaults,**fields}


class MetricsTest(unittest.TestCase):
    def test_malformed_cells_never_become_valid_pairs(self):
        tasks = json.loads((Path(__file__).resolve().parents[1]/"tasks"/"engineering-1.json").read_text(encoding="utf8"))
        tasks = [t for t in tasks if t["split"] == "validation"]
        cells = [dict(task=t["id"], policy=p, round=r, slot=f'{t["id"]}-{p}-{r}') for t in tasks
                 for p in ("solo","native","gated") for r in (1,2)]
        manifest = dict(schema=2, source="deepseek", model="deepseek-flash", expectedSnapshot=SNAPSHOT, tasks=tasks,
                        matrix=cells, context=65536, toolLimit=36, timeoutMs=360000, cap=1, temperature=Decimal("0.2"),
                        thinking="disabled", price=dict(input=200,cached=4,output=800), taskVersion="engineering-1",
                        verifier="engineering-grader-1",worker="a"*64)
        with TemporaryDirectory() as name:
            root = Path(name)
            self.assertEqual(len(engineering(root,manifest)),18)
            with self.assertRaises(ValueError):
                engineering(root,{**manifest,"expectedSnapshot":"unverified"})
            task = tasks[0]
            grade = dict(status="failed",passed=False,reason="no-patch",version=manifest["verifier"],
                         taskVersion=manifest["taskVersion"],revision=task["revision"],rubric=task["rubric"],
                         target=dict(passed=1,total=1,failed=[]))
            result = dict(**cells[0],source="deepseek",model=manifest["model"],worker=manifest["worker"],grade=grade,
                          runId="case",durationMs=1,requests=0,status="completed",trace=[])
            file = root / cells[0]["slot"] / "result.json"
            file.parent.mkdir()
            file.write_text(json.dumps(result))
            with self.assertRaisesRegex(ValueError,"check count"):
                engineering(root,manifest)
            grade["target"] = dict(passed=task["targetCount"]-1,total=task["targetCount"],failed=["public"])
            file.write_text(json.dumps(result))
            with self.assertRaisesRegex(ValueError,"trace"):
                engineering(root,manifest)

    def test_collected_patch_survives_grader_error(self):
        with TemporaryDirectory() as name:
            root = Path(name)
            content = b'{"lib/x.js":"changed"}'
            (root / "patch.json").write_bytes(content)
            result = dict(trace=[], status="completed", changedFiles=1,
                          patchSha256=hashlib.sha256(content).hexdigest(),
                          grade=dict(passed=False, status="error", reason="verifier-error"))
            self.assertTrue(details(result, root)["patch"])
            with self.assertRaisesRegex(ValueError, "file count"):
                details({**result, "changedFiles":0}, root)

    def test_report_labels_real_and_scripted_separately(self):
        report = dict(k=2, groups={})
        self.assertNotIn("模拟响应", markdown(dict(report, source="deepseek")))
        self.assertNotIn("真实模型", markdown(dict(report, source="scripted")))

    def test_loss_of_complete_tool_pair_is_detected(self):
        settled = dict(type="run_settled", toolCalls=1, parentToolCalls=1, childToolCalls=0)
        result = dict(status="completed", policy="solo", grade=dict(passed=False),
                      trace=[dict(type="run_start"),dict(type="capabilities",canDelegate=False),settled])
        with TemporaryDirectory() as name:
            row = details(result, Path(name))
            self.assertFalse(row["traceComplete"])
            self.assertEqual(group([record("A","failed",**row)], "scripted", 1)["completeTasksAtK"], 0)
            settled.update(toolCalls=0, parentToolCalls=0)
            self.assertTrue(details(result, Path(name))["traceComplete"])

    def test_out_of_order_trace_does_not_count_as_complete(self):
        start = dict(type="run_start")
        caps = dict(type="capabilities", canDelegate=False)
        tool = dict(type="tool_start", toolId="p1", toolName="search", actor="parent", elapsedMs=2)
        end = dict(type="tool_end", toolId="p1", toolName="search", actor="parent",
                   elapsedMs=3, isError=False)
        settled = dict(type="run_settled", toolCalls=1, parentToolCalls=1, childToolCalls=0)
        outcome = dict(type="outcome", stage="task", code="task_failed")
        result = dict(status="completed", policy="solo", grade=dict(passed=False))
        with TemporaryDirectory() as name:
            root = Path(name)
            valid = [start, caps, tool, end, settled, outcome]
            self.assertTrue(details(dict(result, trace=valid), root)["traceComplete"])
            child = dict(tool, toolId="d1.t1", actor="child")
            child_end = dict(end, toolId="d1.t1", actor="child")
            concurrent = [start, dict(caps, canDelegate=True), tool, child, end, child_end,
                          dict(settled, toolCalls=2, childToolCalls=1), outcome]
            self.assertTrue(details(dict(result, policy="gated", trace=concurrent), root)["traceComplete"])
            legacy = [event for event in valid if event["type"] != "capabilities"]
            self.assertTrue(details(dict(result, trace=legacy), root, legacy=True)["traceComplete"])
            self.assertFalse(details(dict(result, trace=legacy), root)["traceComplete"])
            for label, trace in {
                "late-start": [caps, start, tool, end, settled, outcome],
                "end-before-start": [start, caps, end, tool, settled, outcome],
                "early-settlement": [start, caps, tool, settled, end, outcome],
                "interleaved-outcome": [start, caps, tool, outcome, end, settled],
                "post-settlement-event": [start, caps, tool, end, settled,
                                          dict(type="request_retry"), outcome],
            }.items():
                with self.subTest(label=label):
                    row = details(dict(result, trace=trace), root)
                    self.assertFalse(row["traceComplete"])
                    a = record("A", "failed", **row)
                    self.assertEqual(group([a], "scripted", 1)["completeTasksAtK"], 0)
                    self.assertEqual(paired([a, record("B", "passed"), record("C", "passed")])
                                     ["AB"]["comparable"], 0)

    def test_distinct_k_estimands(self):
        self.assertEqual(reliability(2,1,2), (0,1))
        self.assertIsNone(reliability(1,1,2))
        a,b = reliability(4,2,2)
        self.assertAlmostEqual(a,1/6)
        self.assertAlmostEqual(b,5/6)
        with self.assertRaises(ValueError):
            reliability(2,3,2)

    def test_cost_includes_failed_attempts_but_never_mock_or_missing_receipts(self):
        rows = [record("B","failed"),record("B","passed",2,delegated=1)]
        actual = group(rows,"deepseek",2)
        self.assertEqual(actual["costPerSuccessCny"],0.4)
        self.assertEqual(actual["triggerRate"],0.5)
        self.assertEqual(actual["toolSuccessRate"],0.5)
        self.assertEqual(actual["searchFailureRate"],1)
        self.assertEqual(actual["cacheRate"],0.5)
        self.assertIsNone(group(rows,"scripted",2)["costPerSuccessCny"])
        rows[0]["missingUsage"] = 1
        self.assertIsNone(group(rows,"deepseek",2)["costPerSuccessCny"])

    def test_missing_not_repeated_or_paired(self):
        rows = [record("A","passed"),record("A","missing",2,engine="missing")]
        summary = group(rows,"deepseek",2)
        self.assertEqual(summary["successRate"],0.5)
        self.assertIsNone(summary["passAny"])
        self.assertIsNone(summary["triggerRate"])
        for arm in "BC":
            rows += [record(arm,"failed"),record(arm,"passed",2)]
        pairs = paired(rows)
        self.assertEqual(pairs["AB"]["comparable"],1)
        self.assertEqual(pairs["AC"]["leftOnly"],1)
        self.assertEqual(pairs["BC"]["both"],1)

    def test_grader_error_and_transport_are_explicit(self):
        rows = [record("C","error"),record("C","failed",2,engine="transport")]
        result = group(rows,"deepseek",1)
        self.assertEqual(result["completeTasksAtK"],0)
        self.assertEqual(result["gradeCounts"]["error"],1)
        self.assertEqual(result["engineCounts"]["transport"],1)
        self.assertIsNone(result["costPerSuccessCny"])
