import csv
import json
import tempfile
import unittest
from pathlib import Path

import report


class PilotReportTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = dict(
            schema=1, source="deepseek", model="deepseek-flash", matrix=report.MATRIX,
            cap=2, price=dict(input=200, cached=4, output=800), taskVersion="commander-1",
            verifier="commander-grader-1", expectedSnapshot="DeepSeek-V4.1-Flash-1214",
        )
        self.save("manifest.json", self.manifest)

    def save(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value), encoding="utf-8")

    def slot(self, name, *, passed=False, missing=False):
        task, policy = name.rsplit("-", 1)
        size = 11 if task == "cmd-01" else 15
        grade = dict(version=self.manifest["verifier"], taskVersion=self.manifest["taskVersion"],
                     status="passed" if passed else "failed", passed=passed,
                     reason=None if passed else "target",
                     target=dict(total=size, passed=size - int(not passed),
                                 failed=[] if passed else ["public"]),
                     regression=dict(total=29, passed=29, failed=[]))
        ledger = [dict(id="fixture", charged=260400, reserved=350000, input=1000, cached=100, output=100)]
        if missing:
            ledger.append(dict(id="hold", charged=None, reserved=100000))
        trace = [
            dict(type="run_start", delegationPolicy=policy),
            dict(type="request_retry", reason="=DO_NOT_EXPORT()"),
            dict(type="model_usage", actor="parent", input=900, output=100, cacheRead=100),
            dict(type="tool_start", actor="parent", toolName="DO_NOT_EXPORT"),
        ]
        if policy == "gated":
            trace.extend([
                dict(type="delegation_request", policy=policy),
                dict(type="delegation_decision", policy=policy, allowed=True),
                dict(type="delegation_start", policy=policy),
                dict(type="tool_start", actor="child"),
                dict(type="delegation_end", policy=policy, reason="verified", verifiedCount=1, citationCount=1),
                dict(type="delegation_request", policy=policy),
                dict(type="delegation_decision", policy=policy, allowed=False, reason="duplicate"),
            ])
        result = dict(task=task, policy=policy, source=self.manifest["source"], model="deepseek-flash",
                      runId=name + "_DO_NOT_EXPORT", status="completed", trace=trace, durationMs=1500,
                      requested=2 if policy == "gated" else 0, delegated=int(policy == "gated"),
                      tools=1 + int(policy == "gated"), childTools=int(policy == "gated"),
                      requests=len(ledger), missingUsage=int(missing), input=1000, output=100, cached=100,
                      peakCostCny=0.002604, reservedCny=0.003604 if missing else 0.002604, grade=grade)
        self.save(name + "/result.json", result)
        self.save(name + "/requests.json", ledger)
        return result

    def test_mixed_outcomes_and_missing(self):
        self.slot("cmd-01-solo", passed=True)
        self.slot("cmd-02-solo")
        self.slot("cmd-01-gated", passed=True, missing=True)
        self.slot("cmd-02-gated")
        self.slot("cmd-01-native", passed=True)
        data = report.write_report(self.root)
        self.assertEqual(len(data["rows"]), 6)
        self.assertEqual(data["rows"][4]["engine"], "missing")
        self.assertEqual(data["groups"][0]["costPerSuccessCny"], 0.005208)
        self.assertIsNone(data["groups"][1]["costPerSuccessCny"])
        self.assertIsNone(data["groups"][2]["costPerSuccessCny"])
        gated = data["rows"][2]
        self.assertEqual(gated["heldCny"], 0.001)
        for k in ("parentTools", "childTools", "denied", "delegated", "verified", "verifiedLines", "retries"):
            self.assertEqual(gated[k], 1)
        self.assertEqual(gated["parentInput"], 900)
        self.assertIsNone(gated["childInput"])
        self.assertEqual(data["rows"][3]["failed"], "target.public")
        self.assertEqual(data["rows"][3]["engine"], "completed")
        self.assertEqual(data["rows"][3]["grade"], "failed")
        self.assertTrue((self.root / "report.csv").read_bytes().startswith(b"\xef\xbb\xbf"))
        for file in self.root.glob("report.*"):
            self.assertNotIn("DO_NOT_EXPORT", file.read_text(encoding="utf-8-sig"))

    def test_scripted_amounts_suppressed(self):
        self.manifest["source"] = "scripted"
        self.save("manifest.json", self.manifest)
        self.slot("cmd-01-native", passed=True)
        self.slot("cmd-02-native")
        data = report.write_report(self.root)
        self.assertIsNone(data["model"])
        self.assertIsNone(data["groups"][1]["costPerSuccessCny"])
        with (self.root / "report.csv").open(encoding="utf-8-sig", newline="") as stream:
            rows = list(csv.DictReader(stream))
        self.assertEqual(len(rows), 6)
        for row in rows:
            for key in ("peakCostCny", "heldCny", "reservedCny"):
                self.assertEqual(row[key], "")
        self.assertNotIn("0.002604", (self.root / "report.md").read_text(encoding="utf-8"))

    def test_zero_success_and_incomplete_attempt(self):
        self.slot("cmd-01-solo")
        self.slot("cmd-02-solo")
        self.save("cmd-01-gated/requests.json", [dict(id="request", reserved=250000, charged=None)])
        data = report.summarize(self.root)
        self.assertIsNone(data["groups"][0]["costPerSuccessCny"])
        row = data["rows"][2]
        self.assertEqual(row["engine"], "incomplete")
        self.assertEqual(row["reservedCny"], 0.0025)
        self.assertIsNone(row["peakCostCny"])
        self.assertIsNone(row["input"])

    def test_inconsistent_sources_keys_and_charges_fail_closed(self):
        for field, bad in (("source", "scripted"), ("policy", "gated"), ("model", "unknown"),
                           ("task", "cmd-02"), ("peakCostCny", 0), ("status", "=DO_NOT_EXPORT()")):
            row = self.slot("cmd-01-solo")
            row[field] = bad
            self.save("cmd-01-solo/result.json", row)
            with self.subTest(field=field), self.assertRaises(ValueError):
                report.write_report(self.root)
        self.assertFalse((self.root / "report.csv").exists())

    def test_manifest_validation(self):
        for field, bad in (("schema", 2), ("matrix", report.MATRIX[:-1]), ("source", "unknown"),
                           ("model", "unknown"), ("cap", 3), ("verifier", "other")):
            self.save("manifest.json", {**self.manifest, field: bad})
            with self.subTest(field=field), self.assertRaises(ValueError):
                report.summarize(self.root)
