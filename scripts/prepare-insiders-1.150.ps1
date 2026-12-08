#requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$Destination,
    [string]$Source = (Join-Path $env:ProgramFiles 'Microsoft VS Code Insiders')
)
$ErrorActionPreference = 'Stop'
$sourceRoot = (Resolve-Path -LiteralPath $Source).Path
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $target) { throw 'Choose a new directory for the patched editor.' }
if ($target.StartsWith($sourceRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Choose a destination outside the installed editor.'
}
$node = (Get-Command node.exe -CommandType Application).Source
$patchDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'patches/vscode-insiders-1.150'
$version = @(& (Join-Path $sourceRoot 'bin/code-insiders.cmd') --version)
if ($LASTEXITCODE -ne 0 -or $version.Count -lt 3 -or $version[1] -cnotmatch '^[a-f0-9]{40}$' -or $version[2] -cne 'x64') {
    throw 'Could not identify the active VS Code Insiders x64 build.'
}
$app = $version[1].Substring(0, 10) + '/resources/app'
& $node (Join-Path $patchDir 'probe.mjs') (Join-Path $sourceRoot $app)
if ($LASTEXITCODE -ne 0) { throw 'The installed editor did not pass the Local ACP probe.' }
& robocopy.exe $sourceRoot $target /E /XJ /R:1 /W:1 /NJH /NJS /NFL /NDL /NP
if ($LASTEXITCODE -ge 8) { throw "Copy failed ($LASTEXITCODE). Choose a new destination when retrying." }
& $node (Join-Path $patchDir 'patch.mjs') apply (Join-Path $target $app) (Join-Path $target 'local-acp-backup')
if ($LASTEXITCODE -ne 0) { throw 'Could not patch the editor copy.' }
Join-Path $target 'Code - Insiders.exe'
