param(
    [ValidateSet("smoke","matrix","soak")][string]$Mode = "smoke",
    [string]$Image = "forma-ai-orchestrator:latest",
    [string]$Name = ("run-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [ValidateSet("python","go")][string]$Gateway = "python"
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
$extraEnv = @("--env", "AI_MODEL_GATEWAY=$Gateway")
if ($Gateway -eq "go") {
    $goBin = Join-Path $root "tmp/m7-bench-core"
    New-Item -ItemType Directory -Force -Path (Join-Path $root "tmp") | Out-Null
    Push-Location (Join-Path $root "services/core-engine")
    try {
        $prevCgo = $env:CGO_ENABLED; $prevGoos = $env:GOOS; $prevGoarch = $env:GOARCH
        $env:CGO_ENABLED = "0"; $env:GOOS = "linux"; $env:GOARCH = "amd64"
        go build -mod=readonly -o $goBin ./cmd/m7bench
        if ($LASTEXITCODE -ne 0) { throw "Failed to build Linux m7bench binary" }
    } finally {
        $env:CGO_ENABLED = $prevCgo; $env:GOOS = $prevGoos; $env:GOARCH = $prevGoarch
        Pop-Location
    }
    $options += @("--mount","type=bind,src=$goBin,dst=/app/m7-bench-core,readonly")
}
docker @options --env PYTHONDONTWRITEBYTECODE=1 --env PYTHONHASHSEED=0 @extraEnv $imageId python -u /app/bench.py $Mode $revision $imageId
if ($LASTEXITCODE -ne 0) { throw "Benchmark failed. Inspect $out" }
