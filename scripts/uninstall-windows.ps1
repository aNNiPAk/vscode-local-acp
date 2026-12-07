#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param([string]$BbPath)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/bb-settings.ps1"
$bb = Get-BbInvocation $BbPath
$root = Split-Path -Parent $PSScriptRoot
$cli = [IO.Path]::GetFullPath((Join-Path $root 'dist/acp-agent/cli.js'))
$current = @(Read-BbAgents $bb)
$installed = @($current | Where-Object { $_.id -ceq 'vscode-local' -and @($_.args)[0] -ieq $cli })
if (!$installed.Count) { return }
$remaining = @($current | Where-Object { $_ -notin $installed })
if ($PSCmdlet.ShouldProcess('BB provider-acp', 'Remove the Local ACP agent for this workspace')) {
    $payload = ConvertTo-Json -InputObject $remaining -Compress -Depth 100
    $null = Invoke-BbSettings $bb @('set','customAgents',$payload)
}
