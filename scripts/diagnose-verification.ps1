# Manual local diagnostic only. No build, pull, external endpoint or CLI container mutation.
$ErrorActionPreference = 'Stop'
$docker = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
$endpoint = & $docker context inspect desktop-linux --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -cne 'npipe:////./pipe/dockerDesktopLinuxEngine') { throw 'Unexpected Docker endpoint' }
& $docker --context desktop-linux version --format 'Server={{.Server.Version}} API={{.Server.APIVersion}} Minimum={{.Server.MinAPIVersion}}'
if ($LASTEXITCODE -ne 0) { throw 'Local Engine unavailable' }
$review = node --import tsx scripts/prepare-verification.ts --review | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $review.dependencyDigest -cnotmatch '^[a-f0-9]{64}$' -or $review.definitionsDigest -cnotmatch '^[a-f0-9]{64}$') { throw 'Input review failed' }
$id = Read-Host 'Independently reviewed local verification image ID (sha256:...)'
if ($id -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Invalid local image ID' }
$metadata = & $docker --context desktop-linux image inspect $id --format '{{.Id}} {{.Os}} {{.Architecture}} {{json .Config.Labels}}'
if ($LASTEXITCODE -ne 0) { throw 'Image inspection failed' }
$fields = $metadata -split ' ',4
$labels = $fields[3] | ConvertFrom-Json
if ($fields[0] -cne $id -or $fields[1] -cne 'linux' -or $fields[2] -cne 'amd64' -or
    $labels.'codeguardian.profile' -cne 'synthetic-number-v1' -or
    $labels.'codeguardian.dependencies' -cne $review.dependencyDigest -or
    $labels.'codeguardian.definitions' -cne $review.definitionsDigest) { throw 'Image review mismatch' }
Write-Output "Reviewed $id linux/amd64 synthetic-number-v1"
$review | ConvertTo-Json -Compress
$prior = $env:CODEGUARDIAN_VERIFICATION_IMAGE
try {
    $env:CODEGUARDIAN_VERIFICATION_IMAGE = $id
    node --import tsx --test --test-reporter=tap src/agents/quality-verifier/project/tests/docker.integration.ts |
        Select-String -Pattern '^# (verification |tests |pass |fail |cancelled |skipped )|^(not )?ok ' |
        ForEach-Object { $_.Line }
    $testExit = $LASTEXITCODE
} finally {
    $env:CODEGUARDIAN_VERIFICATION_IMAGE = $prior
}
$remaining = @(& $docker --context desktop-linux ps -a --no-trunc --filter 'label=codeguardian.disposable' --format '{{.ID}}')
if ($LASTEXITCODE -ne 0) { throw 'Post-run inventory unavailable' }
Write-Output "Disposable containers listed after test: $($remaining.Count)"
if ($testExit -ne 0) { throw 'Synthetic integration failed' }
