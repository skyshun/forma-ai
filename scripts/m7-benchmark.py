"""Isolated route benchmark. Run via m7-benchmark.ps1 with network disabled."""
import asyncio
import collections
import csv
import gzip
import hashlib
import importlib.metadata
import json
import math
import os
import platform
import statistics
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import grpc
import httpx
import uvloop
from forma.v1 import core_pb2 as pb, core_pb2_grpc as rpc

clock = time.perf_counter
OUT = Path("/report")
MODE, REV, IMAGE = sys.argv[1:]
BASE = "http://127.0.0.1:18081/v1"
GUIDE = "请说明您想了解的业务模块。"
QUESTION = "你好，请问我可以做什么？"
traces = {}
serial = 0
conn_no = 0


def utc():
    return datetime.now(timezone.utc).isoformat()


def write_json(name, data):
    (OUT / name).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


GATEWAY_MODE = (os.getenv("AI_MODEL_GATEWAY") or "python").strip().lower()


def fingerprint():
    paths = [Path("bench.py"), Path("uv.lock")]
    if GATEWAY_MODE == "go" and Path("/app/m7-bench-core").exists():
        paths.append(Path("/app/m7-bench-core"))
    for base, pattern in (("app", "*.py"), ("forma", "*.py"), ("contracts/json-schema", "*.json")):
        paths.extend(sorted(Path(base).rglob(pattern)))
    return {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}


def trace(context):
    return traces[dict(context.invocation_metadata())["x-request-id"]]


class CoreFixture(rpc.AiSessionServiceServicer, rpc.ModelServiceServicer, rpc.RegistryServiceServicer):
    async def GetSession(self, request, context):
        item = trace(context)
        item["core"] = clock()
        assert request.session_id == item["session"]
        return pb.GetSessionResponse(session=pb.AiSession(session_id=request.session_id, status="open"))

    async def ResolveModel(self, request, context):
        return pb.ResolveModelResponse(
            api_key="synthetic-only",
            model=pb.ModelConfig(id="fixed", model_id="m7-stub", base_url=BASE, version=1,
                                 timeout_seconds=15, max_retries=0, enabled=True, is_default=True))

    async def ListResources(self, request, context):
        return pb.ListResourcesResponse()

    async def AppendTurn(self, request, context):
        item = trace(context)
        item["append"] = clock()
        assert request.intent == "clarify" and request.session_id == item["session"]
        return pb.AppendTurnResponse(session=pb.AiSession(
            session_id=request.session_id, status="open", last_seq=2))


reply = json.dumps({
    "id": "m7", "object": "chat.completion", "created": 1, "model": "m7-stub",
    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant",
        "content": json.dumps({"intent": "clarify", "resource": "", "reply": GUIDE})}}],
    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}
}).encode()
headers = (f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
           f"Content-Length: {len(reply)}\r\nConnection: keep-alive\r\n\r\n").encode()


async def model(reader, writer):
    """HTTP/1.1 persistent stub. First bytes at 300 ms, final bytes at 500 ms."""
    global conn_no
    conn_no += 1
    connection = conn_no
    new = True
    try:
        while True:
            request = await reader.readuntil(b"\r\n\r\n")
            lines = request.decode().split("\r\n")
            assert lines[0] == "POST /v1/chat/completions HTTP/1.1"
            fields = dict(line.lower().split(": ", 1) for line in lines[1:] if ": " in line)
            body = json.loads(await reader.readexactly(int(fields["content-length"])))
            key = json.loads(body["messages"][-1]["content"])["question"].split()[-1]
            item = traces[key]
            item["calls"] += 1
            item.update(received=clock(), connection=connection, new=int(new))
            new = False
            await asyncio.sleep(0.3)
            writer.write(headers + reply[:len(reply)//2])
            await writer.drain()
            item["first"] = clock()
            await asyncio.sleep(0.2)
            writer.write(reply[len(reply)//2:])
            await writer.drain()
            item["last"] = clock()
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        writer.close()


def process_stats(pid):
    proc = Path(f"/proc/{pid}")
    stat = (proc / "stat").read_text().split()
    return (clock(), (int(stat[13]) + int(stat[14])) / os.sysconf("SC_CLK_TCK"),
            int(stat[23]) * os.sysconf("SC_PAGE_SIZE") / 1048576, int(stat[19]),
            len(list((proc / "fd").iterdir())))


def summarize(values):
    data = sorted(values)
    if not data:
        return {}
    return {**{f"p{n}": data[math.ceil(n*len(data)/100)-1] for n in (50, 95, 99)},
            "mean": round(statistics.mean(data), 3), "max": data[-1]}


async def measure(client, proc, name, concurrency, duration, minimum, go_proc=None):
    samples, go_samples, rows = [], [], []
    started = utc()
    start = clock()
    cpu_start = time.process_time()

    async def sample():
        while True:
            samples.append(process_stats(proc.pid))
            if go_proc is not None:
                go_samples.append(process_stats(go_proc.pid))
            await asyncio.sleep(0.5)

    async def worker(slot):
        global serial
        while clock()-start < duration or len(rows) < minimum:
            serial += 1
            key = f"m7q{serial:07x}".translate(str.maketrans("0123456789", "ghijklmnop"))
            session = str(uuid.UUID(int=serial))
            item = traces[key] = dict(session=session, calls=0)
            path = f"/internal/ai/sessions/{session}/route"
            item["start"] = clock()
            try:
                response = await client.post(path, headers={
                    "Authorization": f"Bearer synthetic-{slot}", "X-Request-ID": key},
                    json={"question": QUESTION + " " + key, "expected_seq": 0})
                item["end"] = clock()
                status = str(response.status_code)
                if status == "200":
                    data = response.json()
                    if not (data["intent"] == "clarify" and data["message"] == GUIDE and
                            data["session"]["session_id"] == session and item["calls"] == 1):
                        status = "invalid"
            except Exception as exc:
                item["end"] = clock()
                status = type(exc).__name__
            row = dict(request=key, slot=slot, status=status, calls=item["calls"],
                       connection=item.get("connection"), new=item.get("new"),
                       start_ms=round((item["start"]-start)*1000, 3))
            for label, a, b in [
                ("total", "start", "end"), ("until_get", "start", "core"),
                ("prepare", "core", "received"), ("until_first_write", "start", "first"),
                ("stub_first", "received", "first"), ("stub_total", "received", "last"),
                ("after_stub", "last", "end"), ("parse_append", "last", "append")
            ]:
                row[label+"_ms"] = round((item[b]-item[a])*1000, 3) if a in item and b in item else None
            rows.append(row)
            del traces[key]
            if status != "200" and len(rows) >= 10 and all(r["status"] != "200" for r in rows[-10:]):
                raise RuntimeError(f"repeated errors: {status}")

    monitor = asyncio.create_task(sample())
    await asyncio.gather(*(worker(i) for i in range(concurrency)))
    elapsed = clock()-start
    monitor.cancel()
    samples.append(process_stats(proc.pid))
    if go_proc is not None:
        go_samples.append(process_stats(go_proc.pid))
    driver_cpu = time.process_time()-cpu_start
    with gzip.open(OUT / (name+".csv.gz"), "wt", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    ok = [r for r in rows if r["status"] == "200"]
    py_cpu = (samples[-1][1] - samples[0][1]) / elapsed
    py_rss = max(s[2] for s in samples)
    go_cpu = ((go_samples[-1][1] - go_samples[0][1]) / elapsed) if go_samples else 0.0
    go_rss = max(s[2] for s in go_samples) if go_samples else 0.0
    result = dict(name=name, started=started, concurrency=concurrency, seconds=round(elapsed, 4),
                  count=len(rows), ok=len(ok), errors=dict(collections.Counter(
                      r["status"] for r in rows if r["status"] != "200")),
                  rps=round(len(ok)/elapsed, 4), calls=sum(r["calls"] for r in rows),
                  connections=sum(r["new"] or 0 for r in rows),
                  cpu_cores=round(py_cpu + go_cpu, 4),
                  python_cpu_cores=round(py_cpu, 4),
                  go_cpu_cores=round(go_cpu, 4),
                  driver_and_stubs_cores=round(driver_cpu/elapsed, 4),
                  peak_rss_mib=round(py_rss + go_rss, 2),
                  python_peak_rss_mib=round(py_rss, 2),
                  go_peak_rss_mib=round(go_rss, 2),
                  peak_threads=max(s[3] for s in samples) + (max(s[3] for s in go_samples) if go_samples else 0),
                  peak_fds=max(s[4] for s in samples) + (max(s[4] for s in go_samples) if go_samples else 0))
    result["timing"] = {k: summarize([r[k] for r in ok if r[k] is not None])
                        for k in rows[0] if k.endswith("_ms") and k != "start_ms"}
    with (OUT/"results.jsonl").open("a") as out:
        print(json.dumps(result), file=out)
    with (OUT/"resources.csv").open("a", newline="") as out:
        csv.writer(out).writerows((name, round(t-start, 4), cpu, rss, threads, fd)
                                   for t, cpu, rss, threads, fd in samples)
    print(name, len(ok), "ok", result["errors"], "rps", result["rps"], result["timing"]["total_ms"])
    if not ok:
        raise RuntimeError("No valid response")


async def main():
    assert MODE in ("smoke", "matrix", "soak")
    assert not (OUT/"manifest.json").exists()
    files = fingerprint()
    write_json("manifest.json", dict(mode=MODE, gateway=GATEWAY_MODE, start=utc(), revision=REV, image=IMAGE,
        python=sys.version, machine=platform.uname().machine, kernel=platform.release(),
        packages={p.metadata["Name"]: p.version for p in importlib.metadata.distributions()},
        files=files, cpus=4, memory_mib=2048, stub_ms=[300, 200], model_protocol="chat"))
    (OUT/"resources.csv").write_text("name,elapsed_s,cpu_s,rss_mib,threads,fd\n")
    core = None
    go_proc = None
    if GATEWAY_MODE == "go":
        go_env = dict(os.environ, CORE_AI_GATEWAY_KEY="1"*64)
        go_proc = subprocess.Popen(
            ["/app/m7-bench-core", "-addr", "127.0.0.1:18082", "-base-url", BASE, "-quiet=true"],
            env=go_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        for _ in range(100):
            if go_proc.poll() is not None:
                err_out = go_proc.stderr.read().decode(errors="replace")
                raise RuntimeError(f"m7-bench-core exited early: {err_out}")
            try:
                r, w = await asyncio.open_connection("127.0.0.1", 18082)
                w.close()
                await w.wait_closed()
                break
            except OSError:
                await asyncio.sleep(0.05)
        else:
            raise RuntimeError("m7-bench-core not ready")
    else:
        fixture = CoreFixture()
        core = grpc.aio.server()
        rpc.add_AiSessionServiceServicer_to_server(fixture, core)
        rpc.add_ModelServiceServicer_to_server(fixture, core)
        rpc.add_RegistryServiceServicer_to_server(fixture, core)
        core.add_insecure_port("127.0.0.1:18082")
        await core.start()
    server = await asyncio.start_server(model, "127.0.0.1", 18081, backlog=512)
    if GATEWAY_MODE == "go":
        env = dict(os.environ, AI_MODEL_GATEWAY="go", CORE_AI_GATEWAY_KEY="1"*64, CORE_AI_KEY="",
                   AI_CORE_GRPC_ADDR="127.0.0.1:18082", AI_ROUTER_MODE="openai",
                   AI_ROUTE_FASTPATH="0", AI_STREAM_TEXT="0")
    else:
        env = dict(os.environ, AI_MODEL_GATEWAY="python", CORE_AI_KEY="0"*64,
                   AI_CORE_GRPC_ADDR="127.0.0.1:18082", AI_ROUTER_MODE="openai",
                   AI_MODEL_BASE_URLS=BASE, AI_ROUTE_FASTPATH="0", AI_STREAM_TEXT="0")
    proc = subprocess.Popen(["uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "18080",
                             "--loop", "uvloop", "--http", "httptools"], env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    async def logs():
        while proc.poll() is None:
            line = await asyncio.to_thread(proc.stderr.readline)
            if MODE == "smoke" and (b"ERROR" in line or b"Error:" in line):
                print(line.decode().strip()[:240])
    reader = asyncio.create_task(logs())
    try:
        async with httpx.AsyncClient(base_url="http://127.0.0.1:18080", timeout=45, trust_env=False,
                limits=httpx.Limits(max_connections=150, max_keepalive_connections=120)) as client:
            for _ in range(300):
                if proc.poll() is not None:
                    raise RuntimeError("Uvicorn did not start")
                try:
                    if (await client.get("/healthz")).status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                await asyncio.sleep(.1)
            else:
                raise RuntimeError("Uvicorn not ready")
            await measure(client, proc, "cold", 1, 0, 1, go_proc=go_proc)
            if MODE == "smoke":
                for n in (1, 10, 50, 100):
                    await measure(client, proc, f"smoke-{n}", n, 3, 1, go_proc=go_proc)
            elif MODE == "matrix":
                for rep, order in enumerate(((1,10,50,100), (100,50,10,1), (10,100,1,50)), 1):
                    for n in order:
                        await measure(client, proc, f"warm-{rep}-{n}", n, 30, 1, go_proc=go_proc)
                        await measure(client, proc, f"steady-{rep}-{n}", n, 180, 100, go_proc=go_proc)
            else:
                await measure(client, proc, "warm-50", 50, 30, 1, go_proc=go_proc)
                for i in range(10):
                    await measure(client, proc, f"soak-{i+1}-50", 50, 180, 100, go_proc=go_proc)
    finally:
        if proc.poll() is None:
            proc.terminate()
        await asyncio.to_thread(proc.wait)
        await reader
        server.close()
        await server.wait_closed()
        if go_proc is not None:
            if go_proc.poll() is None:
                go_proc.terminate()
            await asyncio.to_thread(go_proc.wait)
        if core is not None:
            await core.stop(None)
    assert files == fingerprint(), "sources changed during run"
    write_json("complete.json", dict(end=utc(), source_verified=True))


if __name__ == "__main__":
    uvloop.run(main())
