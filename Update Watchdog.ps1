param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [Parameter(Mandatory = $true)][string]$TargetVersion,
    [int]$Port = 17841,
    [string]$Launcher = '',
    [string]$TaskName = 'Codex Companion'
)

# Runs outside the app right after an in-place update. Two jobs:
#   1. start the new version through the normal launcher (the same way the
#      5-minute self-heal task does),
#   2. if the new version never answers /api/health, restore _update-backup and
#      start again, so a bad patch can never leave the machine without a backend.
#
# v1.0.110 ROOT-CAUSE FIX: this script used to call Stop-ScheduledTask before
# restarting. On a managed company PC the matching Start-ScheduledTask failed,
# which stopped the permanent 5-minute self-heal task for good AND killed the
# old backend. Result: patch applied, no service, no self-heal, dead app.
# New rule: NEVER touch the scheduled task. Only kill processes, then launch
# the launcher directly (headless). The 5-minute task stays armed as a second,
# independent safety net that can always bring the service back.
$ErrorActionPreference = 'SilentlyContinue'
$install = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if (-not $Launcher) { $Launcher = Join-Path $install 'Start Codex Companion.ps1' }
$backup = Join-Path $install '_update-backup'
$stateFile = Join-Path $install 'update-state.json'
$log = Join-Path $env:TEMP 'CodexCompanion-update-watchdog.log'

function Write-Log([string]$message) {
    try { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding UTF8 } catch {}
}

function Stop-App {
    # Kill only processes, NEVER the scheduled task. Stopping the task here is
    # what disabled the 5-minute self-heal on the affected machine.
    Get-CimInstance Win32_Process | Where-Object {
        $_.ProcessId -ne $PID -and
        $_.Name -in @('node.exe', 'powershell.exe', 'wscript.exe', 'codex.exe') -and
        $_.CommandLine -and
        $_.CommandLine.IndexOf($install, [StringComparison]::OrdinalIgnoreCase) -ge 0
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 900
}

function Start-App {
    # Launch the normal launcher through the headless console host. This is the
    # exact path the scheduled task uses, but does not depend on the task state
    # (the task uses MultipleInstances=IgnoreNew, which can swallow a restart).
    if (-not (Test-Path -LiteralPath $Launcher)) {
        Write-Log "launcher missing: $Launcher"
        return $false
    }
    $psExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
    $conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
    $launchArgs = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $Launcher + '" -NoBrowser'
    try {
        if (Test-Path -LiteralPath $conhost) {
            Start-Process -FilePath $conhost -WindowStyle Hidden -ArgumentList @('--headless', ('"' + $psExe + '"'), $launchArgs)
        } else {
            Start-Process -FilePath $psExe -WindowStyle Hidden -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $Launcher + '"'), '-NoBrowser')
        }
        Write-Log 'launcher started'
        return $true
    } catch {
        Write-Log ("launcher start failed: " + $_.Exception.Message)
        return $false
    }
}

function Wait-Healthy([string]$expectVersion, [int]$seconds = 90) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        try {
            $health = Invoke-RestMethod ("http://127.0.0.1:$Port/api/health") -TimeoutSec 3
            if (-not $expectVersion) { if ($health.ok) { return $true } }
            elseif ([string]$health.version -eq $expectVersion) { return $true }
        } catch {}
    }
    return $false
}

function Restore-Backup {
    if (-not (Test-Path -LiteralPath $backup)) { Write-Log 'no backup to restore'; return }
    Get-ChildItem -LiteralPath $backup -Recurse -File | ForEach-Object {
        $relative = $_.FullName.Substring($backup.Length).TrimStart('\')
        $target = Join-Path $install $relative
        $parent = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        Copy-Item -LiteralPath $_.FullName -Destination $target -Force
    }
    Write-Log 'backup restored'
}

Write-Log "=== watchdog start target=$TargetVersion install=$install port=$Port ==="
try {
    $taskState = 'n/a'
    try { $taskState = [string](Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop).State } catch { $taskState = 'missing' }
    Write-Log "scheduled task state (informational only, never modified): $taskState"

    Stop-App
    Write-Log 'old processes stopped'
    $started = Start-App
    Write-Log "start attempt 1: $started"

    if (-not (Wait-Healthy $TargetVersion)) {
        Write-Log 'first health check failed, retrying once'
        Stop-App
        $started = Start-App
        Write-Log "start attempt 2: $started"
    }

    if (Wait-Healthy $TargetVersion 20) {
        Write-Log "SUCCESS new version $TargetVersion is healthy"
        # Only clean up the rollback material once the new version is confirmed.
        Remove-Item -LiteralPath $stateFile -Force
        Remove-Item -LiteralPath $backup -Recurse -Force
        Write-Log 'rollback material cleared'
        exit 0
    }

    Write-Log 'FAILED new version never healthy; rolling back'
    Stop-App
    Restore-Backup
    # Keep update-state.json and _update-backup on a failed rollback: the next
    # server boot runs recoverUpdateState() and can finish the rollback itself.
    $started = Start-App
    Write-Log "rollback start: $started"
    if (Wait-Healthy '' 60) {
        Write-Log 'rolled back service is healthy'
    } else {
        Write-Log 'rollback service still not healthy; state kept for next boot'
    }
} catch {
    Write-Log ("watchdog error: " + $_.Exception.Message)
}
