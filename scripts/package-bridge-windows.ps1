#requires -Version 7.0
param([Parameter(Mandatory)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$null = New-Item -ItemType Directory -Force -Path $output
$stage = Join-Path $output ("bridge-staging-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $stage
$archive = Join-Path $output 'local-acp-windows-x64.zip'
if (Test-Path -LiteralPath $archive) { throw 'Choose an output directory without an existing Local ACP archive.' }

Push-Location -LiteralPath $root
try {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw 'Could not install bridge dependencies.' }
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the Local ACP bridge.' }
    foreach ($relative in @(
        'README.md', 'package.json', 'package-lock.json',
        'dist/acp-agent', 'dist/ipc-protocol', 'dist/vscode-bridge',
        'packages/vscode-bridge/extension.cjs', 'packages/vscode-bridge/package.json',
        'scripts/start-windows.ps1', 'scripts/install-windows.ps1',
        'scripts/uninstall-windows.ps1', 'scripts/bb-settings.ps1',
        'scripts/prepare-insiders-1.150.ps1', 'scripts/update-local-acp.ps1',
        'patches/vscode-insiders-1.150/patch.mjs', 'patches/vscode-insiders-1.150/probe.mjs',
        'patches/vscode-copilot/observe-local-session.patch'
    )) {
        $target = Join-Path $stage $relative
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target)
        Copy-Item -LiteralPath (Join-Path $root $relative) -Destination $target -Recurse
    }

    $relayDir = Join-Path $stage 'packages/windows-pipe/publish'
    $previousGoOS = $env:GOOS
    $previousGoArch = $env:GOARCH
    $previousCgo = $env:CGO_ENABLED
    try {
        $env:GOOS = 'windows'
        $env:GOARCH = 'amd64'
        $env:CGO_ENABLED = '0'
        & go -C packages/windows-pipe build -trimpath -ldflags '-s -w' -o (Join-Path $relayDir 'WindowsPipe.exe') .
        if ($LASTEXITCODE -ne 0) { throw 'Could not publish the Windows named pipe relay.' }
    } finally {
        $env:GOOS = $previousGoOS
        $env:GOARCH = $previousGoArch
        $env:CGO_ENABLED = $previousCgo
    }
    & npm.cmd ci --prefix $stage --omit=dev
    if ($LASTEXITCODE -ne 0) { throw 'Could not stage bridge runtime dependencies.' }
    $vsixStage = Join-Path $stage 'vsix-stage'
    $null = New-Item -ItemType Directory -Path $vsixStage
    foreach ($name in @('dist', 'node_modules', 'README.md')) {
        Copy-Item -Recurse -LiteralPath (Join-Path $stage $name) -Destination (Join-Path $vsixStage $name)
    }
    Copy-Item -LiteralPath 'packages/vscode-bridge/extension.cjs' -Destination $vsixStage
    $vsixRelay = Join-Path $vsixStage 'packages/windows-pipe/publish'
    $null = New-Item -ItemType Directory -Path $vsixRelay -Force
    Copy-Item -LiteralPath (Join-Path $relayDir 'WindowsPipe.exe') -Destination $vsixRelay
    $manifest = Get-Content 'packages/vscode-bridge/package.json' -Raw | ConvertFrom-Json -AsHashtable
    $manifest.dependencies = (Get-Content 'package.json' -Raw | ConvertFrom-Json -AsHashtable).dependencies
    $manifest | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $vsixStage 'package.json')
    $vsix = Join-Path $stage 'local-acp-win32-x64.vsix'
    Push-Location -LiteralPath $vsixStage
    try {
        & npm.cmd exec --yes --package '@vscode/vsce@3.6.1' -- vsce package --skip-license --allow-missing-repository --target win32-x64 --out $vsix
        if ($LASTEXITCODE -ne 0) { throw 'Could not package the Local ACP extension.' }
    } finally { Pop-Location }
    if ((Resolve-Path -LiteralPath $vsixStage).Path -ieq (Join-Path (Resolve-Path -LiteralPath $stage).Path 'vsix-stage')) {
        Remove-Item -LiteralPath $vsixStage -Recurse -Force
    }
    Copy-Item -LiteralPath $vsix -Destination $output
    Copy-Item -Recurse -LiteralPath 'node_modules/typescript' -Destination (Join-Path $stage 'node_modules/typescript')

    $bridgeCommit = & git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Could not identify the bridge commit.' }
    $editorCommit = & git rev-parse --verify 'HEAD:editor'
    if ($LASTEXITCODE -ne 0) { throw 'Could not identify the pinned editor commit.' }
    @{ bridgeCommit = $bridgeCommit; editorCommit = $editorCommit; platform = 'win32-x64' } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stage 'build-info.json')

    & tar.exe -a -cf $archive -C $stage .
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the Local ACP archive.' }
    Get-FileHash -LiteralPath $archive -Algorithm SHA256 |
        ForEach-Object { "$($_.Hash.ToLowerInvariant())  local-acp-windows-x64.zip" } |
        Set-Content -Encoding ascii -LiteralPath "$archive.sha256"
    Write-Output $archive
} finally {
    Pop-Location
    $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
    $resolvedOutput = (Resolve-Path -LiteralPath $output).Path.TrimEnd('\')
    if ((Split-Path -Parent $resolvedStage).TrimEnd('\') -ieq $resolvedOutput -and
        (Split-Path -Leaf $resolvedStage) -match '^bridge-staging-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
