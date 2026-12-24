"""Explicit opt-in only. Never run against the user's real application tables."""

import json
import os
import re
from datetime import UTC, datetime
from time import monotonic, sleep

import routing_smoke
from routing_smoke import CASES, EXAMPLES, start

from app.agents.gateway import ModelGateway, Unavailable
from app.sessions import Core

environment = routing_smoke.environment


def test_selected_model(environment, monkeypatch):
    selection = json.loads(os.environ["FORMA_EVALUATION"])
    client, delegate, _ = environment
    folder = EXAMPLES.parent / "tmp"
    folder.mkdir(exist_ok=True)
    path = folder / ("routes-" + datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ") + ".jsonl")
    print("Report", path, selection)
    original = ModelGateway.classify
    resolve = Core.resolve_model
    results = []
    unavailable = 0
    if previous_report := os.getenv("FORMA_RESUME_REPORT"):
        assert re.fullmatch(r"routes-[0-9]{8}T[0-9]{6}Z\.jsonl", previous_report)
        with (folder / previous_report).open(encoding="utf-8") as old:
            for line in old:
                row = json.loads(line)
                assert all(row[k] == v for k, v in selection.items())
                if row["status"] == 200:
                    results.append(row)
    completed = {row["case"]: row for row in results}

    def checked(core):
        resolved = resolve(core)
        model = resolved.model
        if (model.id, model.model_id, model.version) != (
            selection["id"],
            selection["model"],
            selection["version"],
        ) or model.max_retries != 0:
            raise RuntimeError("Evaluation model or retry budget changed")
        return resolved

    def measured(gateway, text, resource):
        result["provider"] = True
        try:
            return original(gateway, text, resource)
        except Unavailable as exc:
            result["error"] = exc.category
            raise
        finally:
            result["usage"] = gateway.usage

    monkeypatch.setattr(Core, "resolve_model", checked)
    monkeypatch.setattr(ModelGateway, "classify", measured)
    with path.open("x", encoding="utf-8") as report:
        for case in CASES:
            if prior := completed.get(case["id"]):
                assert prior["expected"] == case["expected"]
                print(json.dumps(prior, ensure_ascii=False), file=report, flush=True)
                continue
            headers = delegate(case["role"])
            url = start(client, headers)
            seq = 0
            if previous := case.get("previous"):
                # Set the known context locally. The measured turn always runs in openai mode.
                monkeypatch.setenv("AI_ROUTER_MODE", "rules")
                setup = client.post(
                    url + "/route",
                    headers=headers,
                    json={
                        "question": "查询 " + previous,
                        "expected_seq": 0,
                    },
                )
                assert setup.json()["resource"] == previous
                seq = 2
            monkeypatch.setenv("AI_ROUTER_MODE", "openai")
            result = {
                **selection,
                "case": case["id"],
                "expected": case["expected"],
                "provider": False,
                "usage": [],
                "actual": None,
            }
            before = monotonic()
            response = client.post(
                url + "/route",
                headers=headers,
                json={
                    "question": case["question"],
                    "expected_seq": seq,
                },
            )
            result["ms"] = round((monotonic() - before) * 1000)
            result["status"] = response.status_code
            if response.status_code == 200:
                result["actual"] = {k: response.json()[k] for k in ("intent", "resource")}
                if result["provider"]:
                    unavailable = 0
            else:
                unavailable += 1
            result["passed"] = result["actual"] == case["expected"]
            results.append(result)
            print(json.dumps(result, ensure_ascii=False), file=report, flush=True)
            print(
                case["id"],
                result["status"],
                result["actual"],
                result.get("error"),
                result["ms"],
                flush=True,
            )
            if unavailable >= 2:
                break
            if result["provider"]:
                sleep(max(0, 13 - (monotonic() - before)))
    assert len(results) == len(CASES)
    assert any(r["provider"] for r in results)
    failed = [r["case"] for r in results if not r["passed"]]
    assert not failed, failed
