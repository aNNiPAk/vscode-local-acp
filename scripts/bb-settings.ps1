#requires -Version 7.0
function Get-BbInvocation([string]$BbPath) {
    if (!$BbPath) {
        $BbPath = (Get-Command bb -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1).Source
        if (!$BbPath) { $BbPath = Join-Path $env:USERPROFILE '.bb/bin/bb.cmd' }
    }
    $resolved = (Resolve-Path -LiteralPath $BbPath -ErrorAction Stop).Path
    if ([IO.Path]::GetExtension($resolved) -ieq '.exe') {
        return @{ Exe = $resolved; Prefix = @(); Electron = $false }
    }
    if ([IO.Path]::GetExtension($resolved) -ine '.cmd') { throw 'Expected a BB executable or its Windows desktop shim.' }
    $shim = Get-Content -LiteralPath $resolved -Raw
    $launch = [regex]::Matches($shim, '(?m)^"([^"\r\n]+)" "([^"\r\n]+[/\\]bb\.js)" %\*\r?$')
    if ($launch.Count -ne 1) { throw 'Unrecognized BB desktop shim. Supply the native BB CLI executable.' }
    $data = [regex]::Match($shim, '(?m)^if not defined BB_DATA_DIR set "BB_DATA_DIR=([^"\r\n]+)"\r?$')
    return @{
        Exe = (Resolve-Path -LiteralPath $launch[0].Groups[1].Value).Path
        Prefix = @((Resolve-Path -LiteralPath $launch[0].Groups[2].Value).Path)
        Electron = $true
        DataDir = if ($data.Success) { $data.Groups[1].Value }
    }
}

function Invoke-BbSettings($Invocation, [string[]]$Arguments) {
    $processInfo = [Diagnostics.ProcessStartInfo]::new($Invocation.Exe)
    $processInfo.UseShellExecute = $false
    $processInfo.RedirectStandardOutput = $true
    $processInfo.RedirectStandardError = $true
    $processInfo.CreateNoWindow = $true
    foreach ($argument in ($Invocation.Prefix + @('plugin','config','provider-acp','--json') + $Arguments)) {
        $processInfo.ArgumentList.Add($argument)
    }
    if ($Invocation.Electron) { $processInfo.Environment['ELECTRON_RUN_AS_NODE'] = '1' }
    if ($Invocation.DataDir -and !$processInfo.Environment.ContainsKey('BB_DATA_DIR')) {
        $processInfo.Environment['BB_DATA_DIR'] = $Invocation.DataDir
    }
    $process = [Diagnostics.Process]::Start($processInfo)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $diagnostics = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(20000)) {
            $process.Kill($true)
            throw 'BB settings request timed out. Check that the BB server is running.'
        }
        $null = $diagnostics.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw 'BB settings request failed. Check the running BB server and provider-acp.' }
        $result = $output.GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable -ErrorAction Stop
        if (!$result.ok -or !$result.schema.Contains('customAgents') -or $result.schema.customAgents.secret) {
            throw 'BB did not provide a compatible customAgents setting.'
        }
        return $result
    } finally {
        $process.Dispose()
    }
}

function Read-BbAgents($Invocation) {
    $value = (Invoke-BbSettings $Invocation @()).values.customAgents
    if ($null -eq $value -or $value -eq '') { return }
    if ($value -is [string]) {
        $value = ConvertFrom-Json -AsHashtable -NoEnumerate -InputObject $value -ErrorAction Stop
    }
    if ($value -isnot [array] -or @($value | Where-Object { !$_.id }).Count) {
        throw 'Existing BB customAgents is not a valid agent array.'
    }
    $value
}
