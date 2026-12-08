#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$InstallRoot = '',
    [string]$Source = '',
    [ValidatePattern('^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$')][string]$Version,
    [string]$Archive,
    [switch]$Restore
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
if ($Restore -and ($Archive -or $Version)) { throw 'Restore uses the currently installed Local ACP package.' }
$sourceRoot = (Resolve-Path -LiteralPath $Source).Path
if ($root.TrimEnd('\') -ieq $sourceRoot.TrimEnd('\') -or
    $root.StartsWith($sourceRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a Local ACP directory outside the installed editor.'
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$null = New-Item -ItemType Directory -Force -Path $root
$lock = [IO.File]::Open((Join-Path $root '.update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$stage = Join-Path $root ('update-' + [guid]::NewGuid().ToString('N'))
function Invoke-InstalledPatch([string]$Package, [string]$Mode) {
    $prepare = Join-Path $Package 'scripts/prepare-insiders-1.150.ps1'
    $patch = Join-Path $Package 'patches/vscode-insiders-1.150/patch.mjs'
    $build = & $prepare -Source $sourceRoot -LocateOnly
    $backup = Join-Path (Split-Path -Parent $build.App) 'local-acp-backup'
    $running = Get-Process -Name 'Code - Insiders' -ErrorAction SilentlyContinue | Where-Object {
        !$_.Path -or $_.Path.StartsWith($sourceRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
    }
    if ($running) { throw 'Close all windows and background processes for this VS Code Insiders installation, then retry.' }
    foreach ($directory in @('out/vs/workbench', 'extensions/copilot/dist')) {
        $testFile = Join-Path (Join-Path $build.App $directory) ('.local-acp-write-' + [guid]::NewGuid().ToString('N'))
        try {
            $handle = [IO.FileStream]::new($testFile, 'CreateNew', 'Write', 'None', 1, 'DeleteOnClose')
            $handle.Dispose()
        } catch [UnauthorizedAccessException] {
            throw 'Cannot write to the installed editor. Reopen PowerShell 7 as Administrator under the same Windows account and retry.'
        }
    }
    $legacy = Join-Path $root 'backups'
    if (Test-Path -LiteralPath $legacy -PathType Container) {
        $key = & $node -e 'const fs=require("node:fs"), c=require("node:crypto"); console.log(c.createHash("sha256").update(fs.realpathSync(process.argv[1]).toLowerCase()).digest("hex").slice(0,16))' $build.App
        if ($LASTEXITCODE -ne 0 -or $key -cnotmatch '^[a-f0-9]{16}$') { throw 'Could not identify the installed app directory.' }
        $old = Join-Path $legacy $key
        $new = Join-Path $backup $key
        if ((Test-Path -LiteralPath (Join-Path $old 'manifest.json') -PathType Leaf) -and !(Test-Path -LiteralPath $new)) {
            $null = New-Item -ItemType Directory -Force -Path $backup
            Copy-Item -LiteralPath $old -Destination $new -Recurse
        }
    }
    & $node $patch check $build.App $backup | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Local ACP could not verify Insiders commit $($build.Commit)." }
    $result = & $node $patch $Mode $build.App $backup
    if ($LASTEXITCODE -ne 0) { throw "Local ACP could not ${Mode} the installed editor." }
    $expected = if ($Mode -eq 'restore') { 'restored' } else { 'patched' }
    if (($result | ConvertFrom-Json).status -cne $expected) { throw 'Unexpected Local ACP patch result.' }
    return $build
}
try {
    if ($Restore) {
        $active = Get-Content -LiteralPath $currentFile -Raw | ConvertFrom-Json
        $null = Invoke-InstalledPatch (Join-Path $root $active.package) 'restore'
        Write-Output 'Original bundles restored. Run Update-LocalACP.ps1 to reapply Local ACP.'
        return
    }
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
    $editor = (Resolve-Path -LiteralPath (Join-Path $sourceRoot 'Code - Insiders.exe')).Path
    $build = Invoke-InstalledPatch $package 'apply'
    Copy-Item -LiteralPath (Join-Path $package 'scripts/start-windows.ps1') -Destination (Join-Path $root 'Start-LocalACP.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $package 'scripts/update-local-acp.ps1') -Destination (Join-Path $root 'Update-LocalACP.ps1') -Force
    $state = Join-Path $stage 'current.json'
    [ordered]@{ package = $packageName; editor = $editor; commit = $build.Commit; source = $sourceRoot } |
        ConvertTo-Json | Set-Content -LiteralPath $state -Encoding utf8
    [IO.File]::Move($state, $currentFile, $true)
    [pscustomobject]@{ Editor = $editor; Commit = $build.Commit
        Start = Join-Path $root 'Start-LocalACP.ps1'; Update = Join-Path $root 'Update-LocalACP.ps1' }
} finally {
    if ((Split-Path -Parent $stage) -ieq $root.TrimEnd('\') -and (Split-Path -Leaf $stage) -match '^update-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
    $lock.Dispose()
}
