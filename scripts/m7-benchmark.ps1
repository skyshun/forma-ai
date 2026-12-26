param(
    [ValidateSet("smoke","matrix","soak")][string]$Mode = "smoke",
    [string]$Image = "forma-ai-orchestrator:latest",
    [string]$Name = ("run-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
)
$ErrorActionPreference = "Stop"
if ($Name -notmatch '^[a-z0-9][a-z0-9-]{0,60}$') { throw "Invalid run name" }
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root "examples/demos/m7-baseline/$Name"
if (Test-Path -LiteralPath $out) { throw "Choose an unused run name" }
$imageId = docker image inspect --format '{{.Id}}' $Image
if ($LASTEXITCODE -ne 0) { throw "Build the AI orchestrator image before running the benchmark" }
$revision = git -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw "Cannot identify checkout" }
New-Item -ItemType Directory -Path $out | Out-Null
$ai = Join-Path $root "services/ai-orchestrator"
$options = @("run","--rm","--name","forma-m7-$Name","--network","none","--cpus","4","--memory","2g","--cap-drop","ALL","--security-opt","no-new-privileges")
$options += @("--mount","type=bind,src=$ai/app,dst=/app/app,readonly")
$options += @("--mount","type=bind,src=$ai/forma,dst=/app/forma,readonly")
$options += @("--mount","type=bind,src=$ai/uv.lock,dst=/app/uv.lock,readonly")
$options += @("--mount","type=bind,src=$root/contracts/json-schema,dst=/app/contracts/json-schema,readonly")
$options += @("--mount","type=bind,src=$PSScriptRoot/m7-benchmark.py,dst=/app/bench.py,readonly")
$options += @("--mount","type=bind,src=$out,dst=/report")
docker @options --env PYTHONDONTWRITEBYTECODE=1 --env PYTHONHASHSEED=0 $imageId python -u /app/bench.py $Mode $revision $imageId
if ($LASTEXITCODE -ne 0) { throw "Benchmark failed. Inspect $out" }
