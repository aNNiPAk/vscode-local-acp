#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Editor,
    [Parameter(Mandatory)][string]$Workspace,
    [Parameter(Mandatory)][string]$ProfileRoot,
    [Parameter(Mandatory)][string]$PipeName,
    [Parameter(Mandatory)][string]$ModelId,
    [Parameter(Mandatory)][uri]$Endpoint,
    [string]$CopilotDirectory,
    [string]$RelayPath,
    [string]$UserDataDirectory,
    [string]$ExtensionsDirectory,
    [switch]$UseDefaultSharedData,
    [switch]$AutoStart,
    [switch]$DiagnosticLogging,
    [switch]$EnableBbMcp
)
$ErrorActionPreference = 'Stop'
if ($PipeName -cnotmatch '^vscode-local-acp-[a-f0-9]{32}$') { throw 'Invalid Local ACP pipe name.' }
if (!$Endpoint.IsAbsoluteUri -or $Endpoint.Scheme -notin @('http', 'https') -or
    $Endpoint.UserInfo -or $Endpoint.Query -or $Endpoint.Fragment) { throw 'Expected an endpoint URL without credentials or query parameters.' }
$root = Split-Path -Parent $PSScriptRoot
$currentFile = Join-Path $PSScriptRoot 'current.json'
if (Test-Path -LiteralPath $currentFile -PathType Leaf) {
    $current = Get-Content -LiteralPath $currentFile -Raw | ConvertFrom-Json
    $root = Join-Path $PSScriptRoot $current.package
    if (!$Editor) {
        $Editor = if ([IO.Path]::IsPathFullyQualified($current.editor)) { $current.editor }
            else { Join-Path $PSScriptRoot $current.editor }
    }
}
if (!$Editor) { throw 'Specify -Editor or use Start-LocalACP.ps1 from a managed installation.' }
$editorExe = (Resolve-Path -LiteralPath $Editor).Path
if ([IO.Path]::GetExtension($editorExe) -ine '.exe') { throw 'Supply the executable of the patched VS Code build.' }
$folder = (Resolve-Path -LiteralPath $Workspace).Path
if (!(Test-Path -LiteralPath $folder -PathType Container) -and
    [IO.Path]::GetExtension($folder) -ine '.code-workspace') {
    throw 'Expected a workspace folder or .code-workspace file.'
}
$profile = [IO.Path]::GetFullPath($ProfileRoot)
$extension = Join-Path $root 'packages/vscode-bridge'
$relay = (Resolve-Path -LiteralPath $(if ($RelayPath) { $RelayPath } else {
    $published = Join-Path $root 'packages/windows-pipe/publish/WindowsPipe.exe'
    if (Test-Path -LiteralPath $published -PathType Leaf) { $published }
    else { Join-Path $root 'packages/windows-pipe/bin/WindowsPipe.exe' }
})).Path
$null = Resolve-Path -LiteralPath (Join-Path $root 'dist/acp-agent/windows-listener.js')
$userData = if ($UserDataDirectory) { (Resolve-Path -LiteralPath $UserDataDirectory).Path } else { Join-Path $profile 'user-data' }
$extensions = if ($ExtensionsDirectory) { (Resolve-Path -LiteralPath $ExtensionsDirectory).Path } else { Join-Path $profile 'extensions' }
$arguments = @('--new-window','--skip-welcome','--disable-updates','--disable-telemetry',
    '--user-data-dir', $userData, '--extensions-dir', $extensions)
if (!$UseDefaultSharedData) { $arguments += @('--shared-data-dir', (Join-Path $profile 'shared-data')) }
$arguments += "--extensionDevelopmentPath=$extension"
if ($CopilotDirectory) {
    $copilot = (Resolve-Path -LiteralPath $CopilotDirectory).Path
    $arguments += "--extensionDevelopmentPath=$copilot"
}
$processInfo = [Diagnostics.ProcessStartInfo]::new($editorExe)
$processInfo.UseShellExecute = $false
foreach ($argument in ($arguments + $folder)) { $processInfo.ArgumentList.Add($argument) }
$processInfo.Environment['LOCAL_ACP_MODEL_ID'] = $ModelId
$processInfo.Environment['LOCAL_ACP_ENDPOINT'] = $Endpoint.AbsoluteUri
$processInfo.Environment['LOCAL_ACP_RELAY'] = $relay
$processInfo.Environment['LOCAL_ACP_PIPE_NAME'] = $PipeName
$processInfo.Environment['LOCAL_ACP_AUTO_START'] = if ($AutoStart) { '1' } else { '0' }
$processInfo.Environment['LOCAL_ACP_DEBUG'] = if ($DiagnosticLogging) { '1' } else { '0' }
$processInfo.Environment['LOCAL_ACP_ENABLE_BB_MCP'] = if ($EnableBbMcp) { '1' } else { '0' }
$process = [Diagnostics.Process]::Start($processInfo)
try {
    [pscustomobject]@{ ProcessId = $process.Id; PipeName = $PipeName; ProfileRoot = $profile }
} finally {
    $process.Dispose()
}
