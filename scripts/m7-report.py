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
        ok = [row for row in raw if row["status"] == "200"]
        require(len(raw) == r["count"] and len(ok) == r["ok"], name + ": counts")
        require(raw and len({row["slot"] for row in raw}) == r["concurrency"], name + ": slots")
        require(abs(len(ok) / r["seconds"] - r["rps"]) < .01, name + ": throughput")
        require(sum(int(row["calls"]) for row in raw) == r["calls"], name + ": calls")
        require(sum(int(row["new"] or 0) for row in raw) == r["connections"], name + ": connections")
        require(Counter(row["status"] for row in raw if row["status"] != "200") == r["errors"],
                name + ": errors")
        for row in raw:
            require(row["request"] not in requests, name + ": duplicate request")
            requests.add(row["request"])
        for field, stats in r["timing"].items():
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
            for q in ("p50", "p95", "p99", "mean"):
                values[field + "_" + q] = median(r["timing"][field][q] for r in group)
        groups[c] = values
        print(("| " + str(c) + " | {ok}/{count} | {total_ms_p50:.1f} | {total_ms_p95:.1f} | "
               "{total_ms_p99:.1f} | {rps:.2f} | {cpu_cores:.3f} | {peak_rss_mib:.1f} | "
               "{connections}/{calls} |").format(**values))
    print("\n| 并发 | 到首次 Core RPC | 准备至模型收到请求 | 到模型首次写出（累计） | 模型桩耗时 | 模型写完至结束 |")
    print("|---:|---:|---:|---:|---:|---:|")
    for c, v in groups.items():
        print(("| " + str(c) + " | {until_get_ms_p50:.2f} | {prepare_ms_p50:.2f} | "
               "{until_first_write_ms_p50:.2f} | {stub_total_ms_p50:.2f} | {after_stub_ms_p50:.2f} |").format(**v))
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
    args = parser.parse_args()
    first, a = collect(args.baseline)
    if args.candidate:
        second, b = collect(args.candidate)
        require(a and b, "comparison needs two complete matrices")
        for key in ("cpus", "memory_mib", "stub_ms", "model_protocol"):
            require(first[key] == second[key], f"unmatched {key}")
        require(first["files"]["bench.py"] == second["files"]["bench.py"], "runner changed")
        for key in ("python", "image", "packages", "kernel"):
            if first[key] != second[key]:
                print("需核对环境变化", key)
        print("\n| 并发 | P95 降幅 | 成功吞吐增幅 | 失败率变化（百分点） |")
        print("|---:|---:|---:|---:|")
        for c, x in a.items():
            y = b[c]
            print(f"| {c} | {1-y['total_ms_p95']/x['total_ms_p95']:.2%} | "
                  f"{y['rps']/x['rps']-1:.2%} | {100*(x['ok']/x['count']-y['ok']/y['count']):+.3f} |")


if __name__ == "__main__":
    main()
