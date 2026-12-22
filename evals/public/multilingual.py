"""Non-model controls for a fixed subset of SWE-bench Multilingual."""
import argparse
from hashlib import sha256
from importlib.metadata import version
import io
import json
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import sleep
from urllib.request import urlopen
from uuid import uuid4

REVISION = "846e647b9f33c0b51b739d005d13d85493c9af09"
PARQUET_SHA = "92abca7cb527b41a9f66d03a26ce441ff7319e3a49f985998fd56be4bb9b08b2"
URL = f"https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual/resolve/{REVISION}/data/test-00000-of-00001.parquet"
CACHE = Path(__file__).resolve().parent / "cache" / f"{REVISION}.parquet"
HARNESS = "5.0.2"
# All test tasks in the smallest JS/TS repo, selected without inspecting model outcomes.
PINS = {
    "immutable-js__immutable-js-2005": {
        "base": "77434b3cbbc8ee21206f4cc6965e1c9b09cc92b6",
        "gold": "ee2a6dd8664143cf3294ae60364d1ec790671c99414defef9e03548bf30b493f",
        "amd64": "sha256:2f1811a80bd93e1dfd40883a565ccf5933e69fd6a93b88fd4fbbd9cac439647f",
    },
    "immutable-js__immutable-js-2006": {
        "base": "493afba6ec17d9c999dc5a15ac80c71c6bdba1c3",
        "gold": "731c25ddabfc2a005c9019171b1245621233bf1b683214fc369ccdb95b65c5c7",
        "amd64": "sha256:1ac139875abc24e7660edf19827b8071492f9f26b37f559ff6bd67566f09602a",
    },
}


def dataset(download=False):
    import pyarrow.parquet as pq

    if download:
        for attempt in range(3):
            try:
                with urlopen(URL, timeout=45) as response:
                    data = response.read(2_000_000)
                break
            except OSError:
                if attempt == 2:
                    raise
                sleep(2 ** attempt)
    else:
        data = CACHE.read_bytes()
    if sha256(data).hexdigest() != PARQUET_SHA:
        raise ValueError("Unexpected SWE-bench Multilingual file, refusing to load")
    if download:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=CACHE.parent, delete=False) as temp:
            temp.write(data)
        Path(temp.name).replace(CACHE)
    rows = pq.read_table(io.BytesIO(data), filters=[("repo", "=", "immutable-js/immutable-js")]).to_pylist()
    if sorted(row["instance_id"] for row in rows) != sorted(PINS):
        raise ValueError("Unexpected subset")
    for row in rows:
        pin = PINS[row["instance_id"]]
        if row["base_commit"] != pin["base"] or sha256(row["patch"].encode()).hexdigest() != pin["gold"]:
            raise ValueError("Unexpected base or reference patch")
        if not row["FAIL_TO_PASS"] or not row["PASS_TO_PASS"] or not row["test_patch"]:
            raise ValueError("Missing regression controls")
        row["image"] = row["image"].removesuffix(":latest") + "@" + pin["amd64"]
    return rows


def arguments(row, arm, run_id):
    """The official CLI skips empty submissions. Use the harness negative-test switch."""
    if arm not in ("original", "gold"):
        raise ValueError("Unknown control")
    key = row["instance_id"]
    prediction = {"instance_id": key, "model_name_or_path": arm,
                  "model_patch": row["patch"] if arm == "gold" else ""}
    return dict(predictions={key: prediction}, instances=[row], max_workers=1,
                run_id=run_id, timeout=900, skip_patch=arm == "original")


def check_report(row, arm, report):
    key = row["instance_id"]
    if set(report) != {key}:
        raise ValueError(f"{arm} {key}: missing or mismatched report")
    detail = report[key]
    if detail.get("infra_failure") is not False or detail.get("patch_successfully_applied") is not True:
        raise ValueError(f"{arm} {key}: infrastructure or test execution failure")
    if arm not in ("original", "gold") or detail.get("resolved") is not (arm == "gold"):
        raise ValueError(f"{arm} {key}: unexpected resolution")
    for group in ("FAIL_TO_PASS", "PASS_TO_PASS"):
        status = detail["tests_status"][group]
        expected = "failure" if arm == "original" and group == "FAIL_TO_PASS" else "success"
        opposite = "success" if expected == "failure" else "failure"
        if sorted(status[expected]) != sorted(row[group]) or status[opposite] != []:
            raise ValueError(f"{arm} {key}: missing, extra or unexpected {group} outcomes")
    return {"id": key, "arm": arm, "resolved": detail["resolved"],
            "FAIL_TO_PASS": len(row["FAIL_TO_PASS"]), "PASS_TO_PASS": len(row["PASS_TO_PASS"])}


def run(rows):
    if version("swebench") != HARNESS:
        raise RuntimeError(f"Install swebench=={HARNESS} for Docker controls")
    from swebench.harness.constants import LOG_REPORT, RUN_EVALUATION_LOG_DIR
    from swebench.harness.run_evaluation import run_instances

    run_id = "localcode-" + uuid4().hex
    results = []
    for row in rows:
        key = row["instance_id"]
        for arm in ("original", "gold"):
            run_instances(**arguments(row, arm, run_id))
            report = RUN_EVALUATION_LOG_DIR / run_id / arm / key / LOG_REPORT
            results.append(check_report(row, arm, json.loads(report.read_text(encoding="utf-8"))))
    return {"run_id": run_id, "revision": REVISION, "harness": HARNESS, "controls": results}


def inspect(rows):
    summary = []
    for row in rows:
        key = row["instance_id"]
        base = arguments(row, "original", "offline")
        gold = arguments(row, "gold", "offline")
        if not base["skip_patch"] or base["predictions"][key]["model_patch"] or gold["skip_patch"]:
            raise ValueError("Invalid control wiring")
        if sha256(gold["predictions"][key]["model_patch"].encode()).hexdigest() != PINS[key]["gold"]:
            raise ValueError("Incorrect reference patch passed to evaluator")
        summary.append({"id": key, "base": row["base_commit"], "image": row["image"],
                        "gold_sha256": PINS[key]["gold"], "FAIL_TO_PASS": len(row["FAIL_TO_PASS"]),
                        "PASS_TO_PASS": len(row["PASS_TO_PASS"])})
    return {"revision": REVISION, "docker_executed": False, "tasks": summary}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("fetch", "inspect", "run"))
    mode = parser.parse_args().mode
    subset = dataset(download=mode == "fetch")
    print(json.dumps(run(subset) if mode == "run" else inspect(subset), indent=2))
