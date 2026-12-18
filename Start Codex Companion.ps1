param([switch]$NoBrowser,[switch]$Resume)

$ErrorActionPreference = 'Continue'
$InformationPreference = 'Continue'

$root = $PSScriptRoot
$roamingRoot = [Environment]::GetFolderPath('ApplicationData')
$companionDataRoot = [IO.Path]::GetFullPath((Join-Path $roamingRoot 'CodexCompanion'))
$env:APPDATA = [IO.Path]::GetFullPath($roamingRoot)
$env:CODEX_COMPANION_DATA_DIR = $companionDataRoot
$powerShellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $powerShellExe)) { $powerShellExe = 'powershell.exe' }
$bundledNode = Join-Path $root 'runtime\node.exe'
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$node = if (Test-Path -LiteralPath $bundledNode) { $bundledNode } elseif ($nodeCommand) { $nodeCommand.Source } else { '' }
$port = 17841
$statusUrl = "http://127.0.0.1:$port/api/status"
$healthUrl = "http://127.0.0.1:$port/api/health"
$logFile = Join-Path $root 'launcher.log'
$manualStopFlag = Join-Path $companionDataRoot 'manual-stop.flag'
$serverOut = Join-Path $root 'server.stdout.log'
$serverErr = Join-Path $root 'server.stderr.log'

function Write-Log($msg) {
    $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    try { $line | Out-File -FilePath $logFile -Append -Encoding utf8 } catch {}
}

# A manual exit from the widget menu must stay exited. The flag lives in the
# roaming data dir (not the install dir) so every launch path sees it.
function Test-ManualStop {
    return (Test-Path -LiteralPath $manualStopFlag)
}

function Clear-ManualStop {
    try { Remove-Item -LiteralPath $manualStopFlag -Force -ErrorAction Stop } catch {}
}

function Show-ErrorBox($msg) {
    try {
        Add-Type -AssemblyName System.Windows.Forms | Out-Null
        [System.Windows.Forms.MessageBox]::Show($msg, 'Codex Companion', 'OK', 'Error') | Out-Null
    } catch {
        Write-Log ("MessageBox failed: " + $_.Exception.Message)
    }
}

# TCP connect never goes through an HTTP proxy => reliable localhost readiness check
function Test-PortOpen($hostName, $p) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $c.SendTimeout = 1000
        $c.ReceiveTimeout = 1000
        $c.Connect($hostName, $p)
        $c.Close()
        return $true
    } catch {
        return $false
    }
}

function Test-HttpReady($url) {
    try {
        $request = [System.Net.WebRequest]::Create($url)
        $request.Proxy = $null
        $request.Timeout = 2000
        $response = $request.GetResponse()
        try {
            $code = [int]$response.StatusCode
            return ($code -ge 200 -and $code -lt 300)
        } finally {
            $response.Dispose()
        }
    } catch {
        return $false
    }
}

# A healthy backend does not guarantee the floating widget is alive. Both the
# 5-minute scheduled task and the desktop shortcut land here, so check the
# widget whenever the backend is already up and relaunch only the missing half.
# Build the match string at runtime so this launcher can never match itself.
function Test-WidgetRunning {
    $needle = 'Quota' + ' Widget'
    $self = $PID
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ProcessId -ne $self -and $_.CommandLine -and $_.CommandLine -like ('*CodexCompanion*' + $needle + '*') }
        return @($procs).Count -gt 0
    } catch {
        return $false
    }
}

function Start-WidgetProcess {
    $widgetPath = Join-Path $root 'Quota Widget WPF.ps1'
    $widgetLauncher = Join-Path $root 'Start Quota Widget.ps1'
    if ((Test-Path $widgetPath) -and (Test-Path $widgetLauncher)) {
        Write-Log "Starting widget"
        try {
            Start-Process -FilePath $powerShellExe -ArgumentList @('-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $widgetLauncher + '"')) -WindowStyle Hidden
        } catch {
            Write-Log ("ERROR starting widget: " + $_.Exception.Message)
            Show-ErrorBox ("浮窗启动失败：`n" + $_.Exception.Message +
                           "`n`n服务器仍在运行，可手动打开 http://127.0.0.1:$port/ 查看控制台。")
        }
    } else {
        Write-Log "WARNING: widget script not found at $widgetPath"
    }
}

$version = 'unknown'
try { $version = (Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json).version } catch {}
Write-Log "=== Launcher starting (v$version) ==="
Write-Log "Data directory: $companionDataRoot"

# Manual exit wins over every automatic launch path: the 5-minute self-heal,
# the desktop shortcut, and post-update restart all go through here. Only an
# explicit -Resume (the "restart Companion" shortcut) clears the flag.
if (Test-ManualStop) {
    if ($Resume) {
        Clear-ManualStop
        Write-Log 'Manual stop flag cleared by explicit resume.'
    } else {
        Write-Log 'Manual stop in effect (user exited from widget menu); not starting backend or widget.'
        exit 0
    }
}

# Some tools leave both HTTP_PROXY and http_proxy in the environment block.
# .NET cannot build the child-process dictionary from that (duplicate key),
# and Start-Process then throws. Normalize: keep one entry per variable name.
foreach ($proxyName in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY')) {
    $proxyValue = $null
    try { $proxyValue = [Environment]::GetEnvironmentVariable($proxyName) } catch {}
    $removed = $false
    foreach ($spelling in @($proxyName, $proxyName.ToLower())) {
        try {
            Remove-Item -Path ("Env:" + $spelling) -ErrorAction Stop
            $removed = $true
        } catch {}
        if ($removed) { break }
    }
    if ($removed) {
        # remove the other casing too, then restore a single canonical entry
        try { Remove-Item -Path ("Env:" + $proxyName.ToLower()) -ErrorAction SilentlyContinue } catch {}
        try { Remove-Item -Path ("Env:" + $proxyName) -ErrorAction SilentlyContinue } catch {}
        if (-not [string]::IsNullOrWhiteSpace($proxyValue)) {
            [Environment]::SetEnvironmentVariable($proxyName, $proxyValue)
        }
        Write-Log ("Normalized duplicate proxy env var: " + $proxyName)
    }
}

# Backend already up: the old code exited here and left a dead widget unhealed
# forever (the 5-minute task and the shortcut both take this path). Now repair
# whichever half is missing without touching the healthy backend.
if (Test-HttpReady $healthUrl) {
    if (Test-WidgetRunning) {
        Write-Log 'Backend already healthy; widget running; nothing to do.'
        exit 0
    }
    Write-Log 'Backend healthy but widget missing; relaunching widget only.'
    Start-WidgetProcess
    exit 0
}

if (-not $node -or -not (Test-Path -LiteralPath $node)) {
    Write-Log 'ERROR: node.exe was not found in PATH'
    Show-ErrorBox '没有找到 Node.js。请先安装 Node.js LTS，再重新启动 Codex Companion。'
    exit 1
}

# 1. Clean up any leftover server/widget from previous runs
$existingServer = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*CodexCompanion*server.mjs*' }
foreach ($p in $existingServer) {
    Write-Log "Stopping leftover server PID=$($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
$existingWidget = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*CodexCompanion*Quota Widget*' }
foreach ($p in $existingWidget) {
    Write-Log "Stopping leftover widget PID=$($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
# give the OS time to release the port before the new server binds
Start-Sleep -Milliseconds 1500

# 2. Start server with its output captured (so we can see why it fails)
$serverPath = Join-Path $root 'server.mjs'
if (-not (Test-Path $serverPath)) {
    Write-Log "ERROR: server.mjs not found at $serverPath"
    Show-ErrorBox "找不到 server.mjs：`n$serverPath"
    exit 1
}

# Windows Defender may hold a newly updated embedded node.exe briefly on its first launch.
# Retry once without showing an error dialog; a cold scan should not look like a broken install.
$ready = $false
$serverProc = $null
for ($attempt = 1; $attempt -le 2 -and -not $ready; $attempt++) {
    Write-Log "Starting server attempt $attempt/2 (capturing output to server.stdout.log / server.stderr.log)"
    try {
        $serverProc = Start-Process -FilePath $node -ArgumentList "`"$serverPath`"" `
            -WorkingDirectory $root -WindowStyle Hidden `
            -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -PassThru
        Write-Log "Server attempt $attempt started PID=$($serverProc.Id)"
    } catch {
        Write-Log ("Server attempt $attempt could not start: " + $_.Exception.Message)
        $serverProc = $null
    }

    # TCP never goes through a proxy. Allow enough time for a first-run antivirus scan.
    $deadline = (Get-Date).AddSeconds(45)
    while ($null -ne $serverProc -and (Get-Date) -lt $deadline) {
        if ($serverProc.HasExited) {
            Write-Log ("Server attempt $attempt exited early (code=$($serverProc.ExitCode))")
            break
        }
        if (Test-PortOpen '127.0.0.1' $port -and (Test-HttpReady $healthUrl)) {
            $ready = $true
            Write-Log "Server health ready (HTTP) on attempt $attempt"
            break
        }
        Start-Sleep -Milliseconds 500
    }

    if (-not $ready) {
        try { if ($null -ne $serverProc -and -not $serverProc.HasExited) { Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
        if ($attempt -lt 2) {
            Write-Log 'First startup attempt did not become ready; retrying once.'
            Start-Sleep -Milliseconds 1500
        }
    }
}

if (-not $ready) {
    $errTail = ''
    try { $errTail = (Get-Content $serverErr -Tail 15 -ErrorAction SilentlyContinue) -join "`n" } catch {}
    if (-not $errTail) {
        try { $errTail = (Get-Content $serverOut -Tail 15 -ErrorAction SilentlyContinue) -join "`n" } catch {}
    }
    Write-Log ("ERROR: server not ready. Stderr tail:`n$errTail")
    try { if ($null -ne $serverProc -and -not $serverProc.HasExited) { Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
    $msg = "Codex Companion 启动失败。`n`n后台已自动尝试两次，但端口 $port 仍未就绪。"
    if (-not [string]::IsNullOrWhiteSpace($errTail)) {
        $msg += "`n`n服务器日志尾部：`n$errTail"
    }
    $msg += "`n`n可查看 launcher.log / server.stderr.log 了解详情。"
    Show-ErrorBox $msg
    exit 1
}

# 4. Start widget through the UTF-8-safe PowerShell launcher
Start-WidgetProcess

# 5. Optionally open dashboard
if (-not $NoBrowser) {
    Write-Log "Opening dashboard"
    Start-Process "http://127.0.0.1:$port/"
}

Write-Log "Launcher finished"
exit 0
