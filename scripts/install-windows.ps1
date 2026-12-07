#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param([string]$BbPath, [string]$PipeName, [string]$RelayPath, [switch]$DiagnosticLogging)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/bb-settings.ps1"
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$cli = (Resolve-Path -LiteralPath (Join-Path $root 'dist/acp-agent/cli.js')).Path
$relay = (Resolve-Path -LiteralPath $(if ($RelayPath) { $RelayPath } else {
    $published = Join-Path $root 'packages/windows-pipe/publish/WindowsPipe.exe'
    if (Test-Path -LiteralPath $published -PathType Leaf) { $published }
    else { Join-Path $root 'packages/windows-pipe/bin/Debug/net10.0-windows/WindowsPipe.exe' }
})).Path
$bb = Get-BbInvocation $BbPath
$current = @(Read-BbAgents $bb)
$existing = @($current | Where-Object { $_.id -ceq 'vscode-local' })
if ($existing.Count -gt 1 -or ($existing.Count -eq 1 -and @($existing[0].args)[0] -ine $cli)) {
    throw 'The vscode-local ID is already in use by another BB agent.'
}
if (!$PipeName) {
    $PipeName = if ($existing.Count -eq 1 -and @($existing[0].args).Count -ge 3) {
        $existing[0].args[2]
    } else {
        'vscode-local-acp-' + [guid]::NewGuid().ToString('N')
    }
}
if ($PipeName -cnotmatch '^vscode-local-acp-[a-f0-9]{32}$') { throw 'Invalid Local ACP pipe name.' }
$agent = @{
    id = 'vscode-local'
    displayName = 'VS Code Local Harness'
    command = $node
    args = @($cli, $relay, $PipeName)
    env = @{ VSCODE_LOCAL_ACP_STRICT_RESUME = '1' }
    modelCli = @{ listArgs = @($cli, '--list-models'); primaryModels = @('vscode-local') }
}
if ($DiagnosticLogging) { $agent.args += '--debug' }
$merged = @($current | Where-Object { $_.id -cne $agent.id }) + @($agent)
if ($PSCmdlet.ShouldProcess('BB provider-acp', 'Set the vscode-local custom agent')) {
    $payload = ConvertTo-Json -InputObject $merged -Compress -Depth 100
    $null = Invoke-BbSettings $bb @('set','customAgents',$payload)
}
[pscustomobject]@{ ProviderId = 'acp-vscode-local'; PipeName = $PipeName }
