"""Validate captured raw timings, print the matrices and optionally compare a second run."""
import argparse
import csv
import gzip
import json
import math
from collections import Counter
from pathlib import Path
from statistics import median


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def collect(folder):
    manifest = load(folder / "manifest.json")
    require(load(folder / "complete.json")["source_verified"], "source changed during run")
    results = [json.loads(line) for line in (folder / "results.jsonl").read_text().splitlines()]
    data = {}
    requests = set()
    with (folder / "resources.csv").open() as f:
        sample_counts = Counter(row["name"] for row in csv.DictReader(f))
    for r in results:
        name = r["name"]
        require(name not in data and sample_counts[name] >= 2, name + ": duplicate or missing samples")
        with gzip.open(folder / (name + ".csv.gz"), "rt", newline="") as f:
            raw = list(csv.DictReader(f))
        ok = [
            row
            for row in raw
            if row["status"] == "200" and row.get("terminal", "done") in ("", "done")
        ]
        require(len(raw) == r["count"] and len(ok) == r["ok"], name + ": counts")
        require(raw and len({row["slot"] for row in raw}) == r["concurrency"], name + ": slots")
        require(abs(len(ok) / r["seconds"] - r["rps"]) < .01, name + ": throughput")
        require(sum(int(row["calls"]) for row in raw) == r["calls"], name + ": calls")
        require(sum(int(row["new"] or 0) for row in raw) == r["connections"], name + ": connections")
        require(
            Counter(
                row["status"] if row["status"] != "200" else row.get("terminal", "error")
                for row in raw
                if not (row["status"] == "200" and row.get("terminal", "done") in ("", "done"))
            )
            == r["errors"],
            name + ": errors",
        )
        for row in raw:
            require(row["request"] not in requests, name + ": duplicate request")
            requests.add(row["request"])
        optional_go_fields = {"until_get_ms", "prepare_ms", "parse_append_ms"}
        for field, stats in r["timing"].items():
            if not stats and manifest.get("gateway") == "go" and field in optional_go_fields:
                continue
            vals = sorted(float(row[field]) for row in ok if row[field])
            require(len(vals) == len(ok), name + ": missing " + field)
            for q in [50, 95, 99]:
                require(stats[f"p{q}"] == vals[math.ceil(len(vals) * q / 100) - 1],
                        name + ": " + field)
        if name.startswith(("steady-", "soak-")):
            require(r["seconds"] >= 180 and len(raw) >= 100, name + ": short sample")
        if name.startswith("warm-"):
            require(r["seconds"] >= 30, name + ": short warmup")
        data[name] = r

    mode = manifest["mode"]
    if mode == "soak":
        expected_soak = {"cold", "warm-50"} | {f"soak-{w}-50" for w in range(1, 11)}
        require(data.keys() == expected_soak, f"incomplete soak windows: got {sorted(data.keys())}")
        for w in range(1, 11):
            win = data[f"soak-{w}-50"]
            require(win["concurrency"] == 50, f"soak-{w}-50: expected concurrency 50, got {win['concurrency']}")
            require(win["seconds"] >= 180 and win["count"] >= 100, f"soak-{w}-50: short sample")
            fail_rate = (win["count"] - win["ok"]) / win["count"]
            require(fail_rate <= 0.01, f"soak-{w}-50: unexpected failure rate {fail_rate:.4f} > 0.01")
        print(f"Verified soak {folder.name}: 10/10 windows @ 50c (>=180s each), {len(requests)} requests")
        return manifest, {}
    if mode != "matrix":
        print(f"Verified {mode} {folder.name}: {len(data)} phases, {len(requests)} requests")
        return manifest, {}
    expected = {"cold"} | {f"{kind}-{rep}-{c}" for kind in ("warm", "steady")
                           for c in (1, 10, 50, 100) for rep in (1, 2, 3)}
    require(data.keys() == expected, "incomplete matrix")
    print(f"\n## {folder.name} · {manifest['revision'][:12]}\n")
    print(f"冷请求 {data['cold']['timing']['total_ms']['p50']:.1f} ms。"
          f"共校验 {len(requests)} 个请求，含冷请求与预热。")
    print("\n| 并发 | 稳态成功/总计 | P50 ms | P95 ms | P99 ms | 成功轮/s | CPU 核 | RSS 峰值 MiB | 新连接/调用 |")
    print("|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    groups = {}
    for c in (1, 10, 50, 100):
        group = [data[f"steady-{rep}-{c}"] for rep in (1, 2, 3)]
        values = {k: median(r[k] for r in group) for k in ("cpu_cores", "rps")}
        values["peak_rss_mib"] = max(r["peak_rss_mib"] for r in group)
        values.update({k: sum(r[k] for r in group) for k in ("ok", "count", "calls", "connections")})
        for field in group[0]["timing"]:
            if not group[0]["timing"][field]:
                for q in ("p50", "p95", "p99", "mean"):
                    values[field + "_" + q] = None
                continue
            for q in ("p50", "p95", "p99", "mean"):
                values[field + "_" + q] = median(r["timing"][field][q] for r in group)
        groups[c] = values
        print(("| " + str(c) + " | {ok}/{count} | {total_ms_p50:.1f} | {total_ms_p95:.1f} | "
               "{total_ms_p99:.1f} | {rps:.2f} | {cpu_cores:.3f} | {peak_rss_mib:.1f} | "
               "{connections}/{calls} |").format(**values))
    print("\n| 并发 | 到首次 Core RPC | 准备至模型收到请求 | 到模型首次写出（累计） | 模型桩耗时 | 模型写完至结束 |")
    print("|---:|---:|---:|---:|---:|---:|")
    fmt_opt = lambda x: f"{x:.2f}" if x is not None else "N/A"
    for c, v in groups.items():
        print(f"| {c} | {fmt_opt(v['until_get_ms_p50'])} | {fmt_opt(v['prepare_ms_p50'])} | "
              f"{fmt_opt(v['until_first_write_ms_p50'])} | {fmt_opt(v['stub_total_ms_p50'])} | "
              f"{fmt_opt(v['after_stub_ms_p50'])} |")
    print("\n| 轮次 | 并发 | 秒 | 成功数 | P95 ms | 成功轮/s | 失败数 |")
    print("|---:|---:|---:|---:|---:|---:|---:|")
    for name, r in data.items():
        if name.startswith("steady-"):
            print(f"| {name.split('-')[1]} | {r['concurrency']} | {r['seconds']:.1f} | {r['ok']} | "
                  f"{r['timing']['total_ms']['p95']:.1f} | {r['rps']:.2f} | {r['count']-r['ok']} |")
    return manifest, groups


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", nargs="?", type=Path)
    parser.add_argument(
        "--enforce-gates",
        action="store_true",
        help="Exit non-zero if stability or regression gates (M7 Section 5.3) are breached.",
    )
    args = parser.parse_args()
    first, a = collect(args.baseline)
    if args.candidate:
        second, b = collect(args.candidate)
        require(a and b, "comparison needs two complete matrices")
        for key in ("cpus", "memory_mib", "stub_ms", "model_protocol"):
            require(first[key] == second[key], f"unmatched {key}")
        if first["files"]["bench.py"] != second["files"]["bench.py"]:
            if first.get("gateway", "python") == second.get("gateway", "python"):
                raise ValueError("runner changed")
            print("需核对环境变化 bench.py (gateway=", first.get("gateway", "python"), "vs", second.get("gateway", "python"), ")")
        for key in ("python", "image", "packages", "kernel"):
            if first[key] != second[key]:
                print("需核对环境变化", key)
        print("\n| 并发 | P95 降幅 | 成功吞吐增幅 | 失败率变化（百分点） |")
        print("|---:|---:|---:|---:|")
        for c, x in a.items():
            y = b[c]
            p95_reduction = 1 - y["total_ms_p95"] / x["total_ms_p95"]
            rps_gain = y["rps"] / x["rps"] - 1
            base_fail = (x["count"] - x["ok"]) / x["count"]
            cand_fail = (y["count"] - y["ok"]) / y["count"]
            fail_delta_pp = 100 * (cand_fail - base_fail)
            print(f"| {c} | {p95_reduction:.2%} | {rps_gain:.2%} | {fail_delta_pp:+.3f} |")
            if args.enforce_gates and c in (1, 50):
                require(p95_reduction >= -0.05, f"c={c}: P95 regressed beyond 5% ({p95_reduction:.2%})")
                require(rps_gain >= -0.05, f"c={c}: throughput regressed beyond 5% ({rps_gain:.2%})")
                require(cand_fail <= 0.01, f"c={c}: failure rate {cand_fail:.4f} > 1%")
                require(fail_delta_pp <= 0.2, f"c={c}: failure rate regressed {fail_delta_pp:+.3f}pp > +0.2pp")


if __name__ == "__main__":
    main()
