#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$InstallRoot = '',
    [string]$Source = '',
    [ValidatePattern('^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$')][string]$Version,
    [string]$Archive
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This installer requires Windows.' }
if (!$InstallRoot) {
    $InstallRoot = if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'current.json') -PathType Leaf) {
        $PSScriptRoot
    } else { Join-Path $env:LOCALAPPDATA 'LocalACP' }
}
$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallRoot)
$currentFile = Join-Path $root 'current.json'
if (!$Source -and (Test-Path -LiteralPath $currentFile -PathType Leaf)) {
    $Source = (Get-Content -LiteralPath $currentFile -Raw | ConvertFrom-Json).source
}
if (!$Source) {
    $Source = @(
        (Join-Path $env:ProgramFiles 'Microsoft VS Code Insiders')
        (Join-Path $env:LOCALAPPDATA 'Programs/Microsoft VS Code Insiders')
    ) | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'bin/code-insiders.cmd') -PathType Leaf } | Select-Object -First 1
}
if (!$Source) { throw 'VS Code Insiders was not found. Specify its installation directory with -Source.' }
if ($Archive -and $Version) { throw 'Choose either -Archive or -Version.' }
$sourceRoot = (Resolve-Path -LiteralPath $Source).Path
if ($root.TrimEnd('\') -ieq $sourceRoot.TrimEnd('\') -or
    $root.StartsWith($sourceRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a Local ACP directory outside the installed editor.'
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$null = New-Item -ItemType Directory -Force -Path $root
$lock = [IO.File]::Open((Join-Path $root '.update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$stage = Join-Path $root ('update-' + [guid]::NewGuid().ToString('N'))
try {
    $null = New-Item -ItemType Directory -Path $stage
    if ($Archive) {
        $zip = (Resolve-Path -LiteralPath $Archive).Path
    } else {
        $asset = 'local-acp-windows-x64.zip'
        $base = 'https://github.com/aNNiPAk/vscode-local-acp/releases'
        $download = if ($Version) { "$base/download/$Version/$asset" } else { "$base/latest/download/$asset" }
        $zip = Join-Path $stage $asset
        Invoke-WebRequest -Uri $download -OutFile $zip
        Invoke-WebRequest -Uri "$download.sha256" -OutFile "$zip.sha256"
    }
    $hashText = (Get-Content -LiteralPath "$zip.sha256" -Raw).Trim()
    if ($hashText -notmatch '^([a-fA-F0-9]{64})\s+local-acp-windows-x64\.zip$') { throw 'Invalid Local ACP checksum file.' }
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ine $Matches[1]) { throw 'The Local ACP archive checksum did not match.' }
    $packageName = "bridge-$hash"
    $package = Join-Path $root $packageName
    if (!(Test-Path -LiteralPath $package)) {
        $expanded = Join-Path $stage 'package'
        $null = New-Item -ItemType Directory -Path $expanded
        Expand-Archive -LiteralPath $zip -DestinationPath $expanded
        [IO.Directory]::Move($expanded, $package)
    }
    $prepare = Join-Path $package 'scripts/prepare-insiders-1.150.ps1'
    if (!(Test-Path -LiteralPath $prepare -PathType Leaf)) { throw 'This Local ACP release does not include the Insiders installer.' }
    $probe = & $prepare -Source $sourceRoot -ProbeOnly
    $patch = Join-Path $package 'patches/vscode-insiders-1.150/patch.mjs'
    $fingerprint = @(
        $probe.workbench.sha256
        $probe.copilot.sha256
        foreach ($file in @('patches/vscode-insiders-1.150/patch.mjs', 'patches/vscode-insiders-1.150/probe.mjs',
            'patches/vscode-copilot/observe-local-session.patch')) {
            (Get-FileHash -LiteralPath (Join-Path $package $file)).Hash
        }
    ) -join ':'
    $editorHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($fingerprint))).ToLowerInvariant()
    $editorName = "editor-$($probe.commit.Substring(0, 10))-$($editorHash.Substring(0, 16))"
    $editorDir = Join-Path $root $editorName
    if (!(Test-Path -LiteralPath $editorDir)) {
        # Backups are keyed to the absolute editor path, so prepare at its final location.
        try {
            & $prepare -Source $sourceRoot -Destination $editorDir | Out-Host
        } catch {
            if ((Split-Path -Parent $editorDir) -ieq $root.TrimEnd('\') -and
                $editorName -match '^editor-[a-f0-9]{10}-[a-f0-9]{16}$' -and
                (Test-Path -LiteralPath $editorDir -PathType Container)) {
                Remove-Item -LiteralPath $editorDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            throw
        }
    }
    $app = Join-Path $editorDir ($probe.commit.Substring(0, 10) + '/resources/app')
    $check = & $node $patch check $app (Join-Path $editorDir 'local-acp-backup')
    if ($LASTEXITCODE -ne 0 -or ($check | ConvertFrom-Json).status -cne 'patched') {
        throw 'The prepared editor failed the Local ACP check. The active installation was not changed.'
    }

    Copy-Item -LiteralPath (Join-Path $package 'scripts/start-windows.ps1') -Destination (Join-Path $root 'Start-LocalACP.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $package 'scripts/update-local-acp.ps1') -Destination (Join-Path $root 'Update-LocalACP.ps1') -Force
    $state = Join-Path $stage 'current.json'
    [ordered]@{ package = $packageName; editor = "$editorName/Code - Insiders.exe"; commit = $probe.commit; source = $sourceRoot } |
        ConvertTo-Json | Set-Content -LiteralPath $state -Encoding utf8
    [IO.File]::Move($state, $currentFile, $true)
    [pscustomobject]@{ Editor = Join-Path $editorDir 'Code - Insiders.exe'; Commit = $probe.commit
        Start = Join-Path $root 'Start-LocalACP.ps1'; Update = Join-Path $root 'Update-LocalACP.ps1' }
} finally {
    if ((Split-Path -Parent $stage) -ieq $root.TrimEnd('\') -and (Split-Path -Leaf $stage) -match '^update-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
    $lock.Dispose()
}
