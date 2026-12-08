#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$SourceRoot = (Join-Path (Split-Path -Parent $PSScriptRoot) 'editor'),
    [switch]$PrepareOnly
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This build script packages Windows x64 VS Code.' }
$root = Split-Path -Parent $PSScriptRoot
$pinnedCore = & git -C $root rev-parse --verify ':editor' 2>$null
if ($LASTEXITCODE -ne 0) { $pinnedCore = $null }
if (!(Test-Path -LiteralPath (Join-Path $SourceRoot '.git'))) {
    throw 'Initialize the editor submodule with git submodule update --init, or pass -SourceRoot for a separate checkout.'
}
$source = (Resolve-Path -LiteralPath $SourceRoot).Path
$expectedCommit = '8d578c35358882e1372cc5bd96e1c3e4fdc28525'
$updatedCommit = 'be5531a90f90f4b542c62017a78e08091a72a3e3'
$previousCommit = 'd8e7b56cfb4be060f87f3851bb8261846054f639'
$head = & git -C $source rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0 -or $head -cnotin @($pinnedCore, $updatedCommit, $expectedCommit, $previousCommit)) {
    throw 'Use the pinned editor submodule or a supported upstream VS Code checkout.'
}
$repo = (& git -C $source rev-parse --show-toplevel).Trim()
if ($LASTEXITCODE -ne 0 -or [IO.Path]::GetFullPath($repo) -ine $source) {
    throw 'Point SourceRoot to the root of the separate VS Code checkout.'
}

if ($head -ceq $pinnedCore) {
    & git -C $source diff --quiet HEAD --
    if ($LASTEXITCODE -ne 0) { throw 'The pinned editor checkout has tracked modifications.' }
} else {
    $patchDirectory = Join-Path $root 'patches/vscode-copilot'
    [string[]]$patches = if ($head -ceq $updatedCommit) {
        Join-Path $root 'patches/vscode-insiders-1.150/be5531a90-source.patch'
    } elseif ($head -ceq $expectedCommit) {
        Join-Path $root 'patches/vscode-insiders-1.150/local-acp-source.patch'
    } else {
        (Join-Path $patchDirectory 'observe-local-session.patch'),
        (Join-Path $patchDirectory 'local-endpoint-no-redirect.patch')
    }
    & git -C $source apply --recount --check @patches 2>$null
    if ($LASTEXITCODE -eq 0) {
        & git -C $source apply --recount @patches
        if ($LASTEXITCODE -ne 0) { throw 'Could not apply the Local ACP patches.' }
    } else {
        & git -C $source apply --recount --reverse --check @patches 2>$null
        if ($LASTEXITCODE -ne 0) {
            throw 'Use a clean checkout or a checkout with the exact Local ACP patches applied.'
        }
    }
}
if ($PrepareOnly) {
    [pscustomobject]@{ SourceRoot = $source; Commit = $head; PatchesApplied = $true; PinnedEditor = $head -ceq $pinnedCore }
    return
}

$destination = Join-Path (Split-Path -Parent $source) 'VSCode-win32-x64'
if (Test-Path -LiteralPath $destination) {
    throw "The upstream build replaces its output directory. Move the existing build at $destination before continuing."
}
Push-Location -LiteralPath $source
$previousNodeGyp = $env:npm_config_node_gyp
try {
    $requiredNode = [version](Get-Content -Raw .nvmrc).Trim()
    $node = [version](& node -p 'process.versions.node')
    if ($LASTEXITCODE -ne 0 -or $node.Major -ne $requiredNode.Major -or $node -lt $requiredNode) {
        throw "Use Node $requiredNode or newer within major version $($requiredNode.Major)."
    }
    if ((& node -p 'process.arch') -cne 'x64') { throw 'Use x64 Node.js for this build.' }
    $package = Get-Content -Raw package.json | ConvertFrom-Json
    $pinnedPnpm = $package.packageManager -replace '^pnpm@', ''
    $pnpm = & pnpm --version
    if ($LASTEXITCODE -ne 0 -or $pnpm -cne $pinnedPnpm) {
        throw "This VS Code commit requires pnpm $pinnedPnpm on PATH."
    }
    if (!$env:npm_config_node_gyp) {
        $nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $bundledNodeGyp = Join-Path (Split-Path -Parent $nodePath) 'node_modules/npm/node_modules/node-gyp/bin/node-gyp.js'
        if (!(Test-Path -LiteralPath $bundledNodeGyp -PathType Leaf)) {
            throw 'Use Node.js with bundled npm or set npm_config_node_gyp to the absolute path to node-gyp.js.'
        }
        $env:npm_config_node_gyp = $bundledNodeGyp
    }
    & pnpm install --frozen-lockfile | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'VS Code dependency installation failed. Check the preceding pnpm and compiler output.' }
    & pnpm run gulp vscode-win32-x64 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'VS Code x64 packaging failed. Check the preceding Gulp output.' }
    $product = Get-Content -Raw product.json | ConvertFrom-Json
    $editor = (Resolve-Path -LiteralPath (Join-Path $destination ($product.nameShort + '.exe'))).Path
    [pscustomobject]@{ Editor = $editor; Commit = $head; SourceRoot = $source }
} finally {
    $env:npm_config_node_gyp = $previousNodeGyp
    Pop-Location
}
