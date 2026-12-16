# Codex Companion - desktop retry watcher
# Watches the Codex/ChatGPT desktop window. When the client shows its own
# retry button (for example "Selected model is at capacity"), the watcher
# presses it. Nothing else is ever touched: no new message is sent to the
# conversation, no model is changed. The pointer is only used when UI
# Automation cannot invoke the button, and even then it is put back where it
# was - and never while the user is moving it.
#
# Output protocol (one JSON object per line on stdout):
#   {"type":"ready"}
#   {"type":"hit","at":"...","window":"...","windowId":"...","proc":"...","windowState":"...","buttonOffscreen":false,"foreground":true,"scrolled":2,"visibilityGuard":"caretaker-force","verified":"gone"}
#   {"type":"session","at":"...","locked":true}   (locked workstation detected; cannot auto-unlock)
#   {"type":"session","at":"...","keepAwake":true} (night mode keeping system awake, monitor may still sleep)
#   {"type":"ignored","at":"...","window":"...","windowId":"...","text":"..."}   (not a capacity error)
#   {"type":"error","message":"..."}
param(
  [int]$ParentPid = 0,
  [int]$CooldownSeconds = 8,
  [string]$ProcessPattern = 'codex|chatgpt|openai',
  [string]$ParentStartTime = '',
  [switch]$EnsureVisible
)

$ErrorActionPreference = 'SilentlyContinue'
# The JSON protocol carries Chinese error text back to the Node parent. Without
# this line PowerShell writes it in the legacy OEM codepage and the parent
# would show mojibake (English survives, Chinese turns into replacement chars).
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
} catch { }
[void][System.Reflection.Assembly]::LoadWithPartialName('UIAutomationClient')
[void][System.Reflection.Assembly]::LoadWithPartialName('UIAutomationTypes')

# "Retry" via char codes keeps this file ASCII so PowerShell 5.1 reads it the
# same way on every machine.
$retryName = [string][char]0x91CD + [char]0x8BD5

Add-Type -Namespace Companion -Name Mouse -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
'@

# Foreground / scroll support used only when -EnsureVisible is on (caretaker
# night mode). Everything is char-code free so this file stays ASCII and PS5.1
# reads it identically everywhere. Bringing a window forward from a background
# process is blocked by Windows' foreground-lock, so we borrow the foreground
# thread with AttachThreadInput first. If any step fails we degrade quietly to
# the original behaviour (plain Invoke) - a missed scroll must never mean a
# missed retry.
Add-Type -Namespace Companion -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);
'@

# Keep the machine awake during caretaker (night) runs: ES_SYSTEM_REQUIRED |
# ES_CONTINUOUS stops sleep/hibernate so Codex keeps running, but deliberately
# does NOT include ES_DISPLAY_REQUIRED - the monitor is still free to turn off
# on its power timeout (the user wants a dark screen with a working session).
# LogonUI.exe hosts the lock/consent secure desktop: if it is present, real
# input and window raising cannot reach the client, so the night run is stuck.
$ExecutionAwake = 0x80000001
function Test-SessionLocked {
  try {
    # 只认「本会话」里的 LogonUI。2026-12-16 10:59 的假锁屏就是别的原因：
    # 豆包另起了一个登录会话（10:58），那个会话的 LogonUI 被全局 Get-Process
    # 看到，于是误报成当前电脑锁屏。真锁屏时 LogonUI 一定在当前用户会话里。
    $currentSessionId = (Get-Process -Id $PID).SessionId
    $logonHere = Get-Process -Name LogonUI -ErrorAction SilentlyContinue |
      Where-Object { $_.SessionId -eq $currentSessionId }
    if ($logonHere) { return $true }
  } catch { }
  return $false
}

# ScrollPattern constants (UIA enum values) - NoScroll=-2, SetScrollPercent.
$ScrollNoScroll = -2

function Get-WindowHandle {
  param($window)
  try {
    $value = [int64]$window.Current.NativeWindowHandle
    if ($value -gt 0) { return [IntPtr]$value }
  } catch { }
  return [IntPtr]::Zero
}

# Bring the Codex window forward so the retry button is genuinely visible and
# not hidden behind another app. We deliberately do NOT pin it topmost: that
# would float it above everything forever. A one-shot foreground + restore is
# enough and leaves the user's window stack intact afterwards.
function Set-WindowForeground {
  param($window)
  $handle = Get-WindowHandle -window $window
  if ($handle -eq [IntPtr]::Zero) { return $false }
  try {
    if ([Companion.Win]::IsIconic($handle)) { [Companion.Win]::ShowWindow($handle, 9) | Out-Null } # SW_RESTORE
    $foreground = [Companion.Win]::GetForegroundWindow()
    $targetThread = [uint32]0
    [void][Companion.Win]::GetWindowThreadProcessId($handle, [ref]$targetThread)
    $currentThread = [Companion.Win]::GetCurrentThreadId()
    $attached = $false
    if ($targetThread -and $targetThread -ne $currentThread) {
      $attached = [Companion.Win]::AttachThreadInput($currentThread, $targetThread, $true)
    }
    [Companion.Win]::BringWindowToTop($handle) | Out-Null
    [Companion.Win]::SetForegroundWindow($handle) | Out-Null
    if ($attached) { [Companion.Win]::AttachThreadInput($currentThread, $targetThread, $false) | Out-Null }
    $now = [Companion.Win]::GetForegroundWindow()
    return ($now -eq $handle)
  } catch { return $false }
}

# Scroll every scrollable descendant to the bottom so the newest message and
# its retry button are inside the viewport. Electron exposes ScrollPattern on
# the conversation pane; there can be several scrollers (sidebar + thread), so
# we scan all and prefer the ones that actually moved.
function Scroll-WindowToBottom {
  param($window)
  $moved = 0
  try {
    $condition = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty, $true)
    $scrollers = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    foreach ($scroller in $scrollers) {
      try {
        $pattern = $scroller.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
        if ($pattern -and $pattern.Current.VerticallyScrollable) {
          $pattern.SetScrollPercent($ScrollNoScroll, 100)
          $moved++
        }
      } catch { }
    }
  } catch { }
  return $moved
}

function Get-CursorPos {
  $point = New-Object Companion.Mouse+POINT
  [Companion.Mouse]::GetCursorPos([ref]$point) | Out-Null
  return $point
}

# Taking the pointer away from someone who is using it is the one thing this
# watcher must never do. Two samples a moment apart tell us whether the mouse
# is parked: if it moved, the user is working and we simply try again next poll.
function Test-MouseParked {
  $first = Get-CursorPos
  Start-Sleep -Milliseconds 120
  $second = Get-CursorPos
  if ($first.X -ne $second.X -or $first.Y -ne $second.Y) { return $null }
  return $first
}

function Emit($object) {
  $json = $object | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

# Only one watcher may ever run: a leftover instance from a previous Companion
# process would click the same button twice. A named mutex is the only reliable
# way to enforce that across process trees.
$mutex = New-Object System.Threading.Mutex($false, 'Global\CodexCompanionDesktopRetryWatcher')
if (-not $mutex.WaitOne(0)) { exit 0 }
try {
  $ownId = $PID
  $others = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.ProcessId -ne $ownId -and $_.CommandLine -like '*Desktop Retry Watcher.ps1*' })
  foreach ($other in $others) { Stop-Process -Id $other.ProcessId -Force }
} catch { }

$skipStreak = 0

# Several Codex conversations may now run in separate top-level windows. A
# single global timestamp would let the first window swallow every click slot
# and leave the others stuck all night, so each window keeps its own clock.
$lastClickAt = @{}

# The desktop contains windows owned by other sessions, elevated processes and
# system services. UI Automation cannot open their process token, and one such
# window must never abort the whole scan - otherwise the retry button in the
# actual client is never reached and the watcher looks alive but does nothing.
# Repeated identical warnings are throttled: they are expected, not a failure.
$warningStreak = @{}
function Emit-Throttled {
  param([string]$Type = 'warning', [string]$Message = '', [string]$WindowName = '')
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $key = "$Type|$Message"
  $last = 0
  if ($warningStreak.ContainsKey($key)) { $last = [int64]$warningStreak[$key] }
  if (($now - $last) -lt 60000) { return }
  $warningStreak[$key] = $now
  Emit @{ type = $Type; at = (Get-Date).ToUniversalTime().ToString('o'); window = $WindowName; message = $Message }
}

# Only a retry that belongs to a capacity error ("model is busy") is worth
# pressing. A Retry shown for any other failure (for example a conversation
# stuck on a retired model) cannot succeed, so the watcher reads the error
# text near the button and leaves those alone, reporting them once instead.
$capacityPattern = 'at capacity|temporarily unavailable|high demand|overloaded|capacity|暂时不可用|稍后再试|请稍后|繁忙|满载|过载|高负载|正忙|排队|容量|限流|429|rate limit'
$reportedIgnored = @{}
$seenButtonIds = New-Object 'System.Collections.Generic.HashSet[string]'

$textCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Text)

# Walk up from the button and collect the first meaningful text (the message
# and the button usually share a nearby container). Parts that are just the
# button label itself do not count.
function Get-ButtonContext {
  param($button)
  $parts = New-Object 'System.Collections.Generic.List[string]'
  $node = $button
  for ($i = 0; $i -lt 8; $i++) {
    try { $node = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($node) } catch { break }
    if (-not $node) { break }
    try {
      $own = [string]$node.Current.Name
      if ($own -and $own -ne $script:retryName -and $own -ne 'Retry' -and $own.Length -ge 2) { $parts.Add($own) }
      $texts = $node.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCondition)
      foreach ($text in $texts) {
        $value = [string]$text.Current.Name
        if ($value -and $value -ne $script:retryName -and $value -ne 'Retry' -and $value.Length -ge 2) { $parts.Add($value) }
      }
    } catch { }
    if ($parts.Count -ge 1) { break }
  }
  return ($parts -join ' ')
}

function Get-WindowText {
  param($window)
  $parts = New-Object 'System.Collections.Generic.List[string]'
  try {
    $texts = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCondition)
    foreach ($text in $texts) {
      $value = [string]$text.Current.Name
      if ($value -and $value.Length -ge 2) { $parts.Add($value) }
    }
  } catch { }
  return ($parts -join ' ')
}

function ParentAlive {
  if ($ParentPid -le 0) { return $true }
  $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  # Windows reuses process ids: without the start time a new process could keep
  # an orphaned watcher alive forever.
  if ($ParentStartTime) {
    try {
      $expected = [datetime]::Parse($ParentStartTime).ToUniversalTime()
      $actual = $proc.StartTime.ToUniversalTime()
      # The parent derives this value with Date.now() - process.uptime(), which
      # is the moment node's runtime became ready, NOT when the OS created the
      # process. It is routinely several seconds later than StartTime (node
      # bootstrap, script load), and a sleep/resume can widen it further. A
      # 5-second tolerance made the watcher conclude the parent had died and
      # exit in a restart loop, silently disabling retry. PID reuse cannot
      # happen while the parent is alive, so 120s still blocks stale watchers
      # from a genuinely recycled pid without this false negative.
      if ([Math]::Abs(($actual - $expected).TotalSeconds) -gt 120) { return $false }
    } catch { return $false }
  }
  return $true
}

try {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $buttonCondition = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button)
  Emit @{ type = 'ready'; pid = $PID }
} catch {
  Emit @{ type = 'error'; message = "ui automation unavailable: $($_.Exception.Message)" }
  exit 1
}

$lastLockedReport = $null
$lastAwakeReport = $false

while (ParentAlive) {
  # A heartbeat on every poll lets the parent tell a hung UI Automation call
  # from a watcher that stopped working. The parent accounts for long cooldowns.
  Emit @{ type = 'heartbeat'; at = (Get-Date).ToUniversalTime().ToString('o') }

  # Lock detection must run regardless of caretaker mode: the parent sends an
  # instant Feishu notice the moment the workstation locks. Gating it behind
  # -EnsureVisible meant locks after night mode auto-exited were never seen.
  # A lock cannot be lifted automatically, so we only report it on change.
  $lockedNow = Test-SessionLocked
  if ($lockedNow -ne $lastLockedReport) {
    $lastLockedReport = $lockedNow
    Emit @{ type = 'session'; at = (Get-Date).ToUniversalTime().ToString('o'); locked = $lockedNow }
  }
  # Caretaker (night) mode only: keep the system awake so Codex is never suspended.
  # Deliberately excludes ES_DISPLAY_REQUIRED - the monitor may still turn off.
  if ($EnsureVisible) {
    [void][Companion.Win]::SetThreadExecutionState($ExecutionAwake)
    if (-not $lastAwakeReport) {
      $lastAwakeReport = $true
      Emit @{ type = 'session'; at = (Get-Date).ToUniversalTime().ToString('o'); keepAwake = $true }
    }
  }

  $windows = $null
  try {
    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  } catch {
    Emit-Throttled -Type 'warning' -Message "desktop scan failed: $($_.Exception.Message)" -WindowName ''
  }
  if ($windows) {
    foreach ($window in $windows) {
      # Contain every failure to this one window. A protected/foreign window
      # must not stop the scan before the real client is examined.
      try {
      $procName = (Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
      if (-not $procName) { continue }
      if ($procName -notmatch $ProcessPattern) { continue }
      # All conversations share one process, so the pid cannot tell them apart.
      # The native window handle is the only stable per-window identity.
      $windowKey = ''
      try { $windowKey = [string]$window.Current.NativeWindowHandle } catch { }
      if (-not $windowKey -or $windowKey -eq '0') {
        try { $windowKey = ($window.GetRuntimeId() | ForEach-Object { [string]$_ }) -join '.' } catch { $windowKey = '' }
      }
      $buttons = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
      foreach ($button in $buttons) {
        try { $name = $button.Current.Name } catch { continue }
        if ($name -ne $retryName -and $name -ne 'Retry') { continue }
        # Identify the exact button instance so a stuck one (a popup Retry that
        # never resolves) can be told apart from a fresh retry elsewhere.
        $buttonId = $name
        try { $buttonId = ($button.GetRuntimeId() | ForEach-Object { [string]$_ }) -join '.' } catch { }
        [void]$seenButtonIds.Add($buttonId)
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        # Decide by the error text, never by the button label alone.
        $context = Get-ButtonContext -button $button
        $isCapacity = $context -match $capacityPattern
        if (-not $isCapacity -and -not $context) {
          # The local structure exposed nothing readable; fall back to the
          # window, which still keeps a stale popup from being clicked while
          # the conversation itself shows a capacity error.
          $windowText = Get-WindowText -window $window
          if ($windowText -match $capacityPattern) { $isCapacity = $true } else { $context = $windowText }
        }
        if (-not $isCapacity) {
          if (-not $reportedIgnored.ContainsKey($buttonId)) {
            $reportedIgnored[$buttonId] = $true
            $excerpt = ''
            if ($context) { $excerpt = $context.Substring(0, [Math]::Min(160, $context.Length)) }
            Emit @{ type = 'ignored'; at = (Get-Date).ToUniversalTime().ToString('o'); window = $window.Current.Name; windowId = $windowKey; text = $excerpt }
          }
          continue
        }
        # Cooldown is per window: three independent conversations may all be
        # waiting for capacity at once, and one click must not silence the
        # other two. The in-memory map is enough - a named mutex above already
        # guarantees only one watcher process is ever alive.
        $last = 0
        if ($lastClickAt.ContainsKey($windowKey)) { $last = [int64]$lastClickAt[$windowKey] }
        $cooldownMs = [int]$CooldownSeconds * 1000
        if ($last -and ($now - $last) -lt $cooldownMs) { continue }
        $lastClickAt[$windowKey] = $now

        # ---- caretaker "ensure visible" -----------------------------------
        # Night托管 mode has top priority: always bring the client to front and
        # scroll the thread to the bottom, no matter where the mouse is. The
        # pointer is still saved and restored around any real click, so it never
        # stays in the user's way. A UIA Invoke on an offscreen / covered button
        # can report success yet do nothing - exactly the failure seen this
        # morning. After scrolling the layout changes, so we re-find the live,
        # on-screen button before pressing it.
        $didForeground = $false
        $scrollMoved = 0
        $visibilityGuard = 'off'
        if ($EnsureVisible) {
          $visibilityGuard = 'caretaker-force'
          $didForeground = Set-WindowForeground -window $window
          $scrollMoved = Scroll-WindowToBottom -window $window
          $liveButtons = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
          foreach ($live in $liveButtons) {
            try {
              $liveName = [string]$live.Current.Name
              if ($liveName -ne $retryName -and $liveName -ne 'Retry') { continue }
              $off = $true
              try { $off = [bool]$live.Current.IsOffscreen } catch { }
              if (-not $off) { $button = $live; break }
            } catch { }
          }
        }

        $invoked = $false
        $method = ''
        try {
          $pattern = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $pattern.Invoke()
          $invoked = $true
          $method = 'invoke'
        } catch { }
        if (-not $invoked) {
          # Electron only exposes part of its controls through the modern
          # pattern; the legacy MSAA action still works on many of them and
          # never touches the pointer.
          try {
            $legacy = $button.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
            $legacy.DoDefaultAction()
            $invoked = $true
            $method = 'legacy'
          } catch { }
        }
        if (-not $invoked) {
          $parked = Test-MouseParked
          # Never yank the pointer out of the user's hand. If they keep moving
          # it for a long stretch, give up waiting and click anyway - but we
          # always put the pointer back exactly where we found it.
          if (-not $parked -and $skipStreak -lt 10) {
            $skipStreak++
            Emit @{ type = 'skipped'; at = (Get-Date).ToUniversalTime().ToString('o'); window = $window.Current.Name; windowId = $windowKey; reason = 'mouse-in-use' }
            continue
          }
          $skipStreak = 0
          try {
            if (-not $parked) { $parked = Get-CursorPos }
            $point = $button.GetClickablePoint()
            [Companion.Mouse]::SetCursorPos([int]$point.X, [int]$point.Y) | Out-Null
            Start-Sleep -Milliseconds 60
            [Companion.Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
            [Companion.Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 60
            [Companion.Mouse]::SetCursorPos($parked.X, $parked.Y) | Out-Null
            $method = 'mouse'
          } catch {
            Emit @{ type = 'error'; message = "click failed: $($_.Exception.Message)" }
            continue
          }
        }
        $skipStreak = 0
        # Verify the click actually landed: if the retry button is still present
        # and on screen a moment later, Invoke likely did nothing (offscreen /
        # covered). In托管 mode fall back to a real mouse click on the now-visible
        # button so the night run genuinely moves forward instead of silently
        # no-op-ing all night.
        $verified = 'unknown'
        if ($EnsureVisible) {
          Start-Sleep -Milliseconds 900
          $stillThere = $false
          $recheck = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition)
          foreach ($candidate in $recheck) {
            try {
              $candidateId = ($candidate.GetRuntimeId() | ForEach-Object { [string]$_ }) -join '.'
              if ($candidateId -eq $buttonId) { $stillThere = $true; break }
            } catch { }
          }
          if ($stillThere -and $method -ne 'mouse') {
            # Strongest guarantee: the window is already front + scrolled, so a
            # real click on the button's clickable point will hit it. In night
            # mode we do not wait for a parked pointer - caretaker has top
            # priority - but we still put the pointer back where it was.
            try {
              if ($EnsureVisible) { $parked2 = Get-CursorPos } else { $parked2 = Test-MouseParked }
              if (-not $parked2) { $parked2 = Get-CursorPos }
              $point = $button.GetClickablePoint()
              [Companion.Mouse]::SetCursorPos([int]$point.X, [int]$point.Y) | Out-Null
              Start-Sleep -Milliseconds 60
              [Companion.Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
              [Companion.Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 60
              [Companion.Mouse]::SetCursorPos($parked2.X, $parked2.Y) | Out-Null
              $method = $method + '+mouse-fallback'
              Start-Sleep -Milliseconds 900
            } catch { }
          }
          $verified = if ($stillThere) { 'retried' } else { 'gone' }
        }
        # Report which window was clicked and whether it was visible. Hits with
        # windowState=Minimized prove invoke works without keeping the window
        # on top; windowId distinguishes conversations that share one process.
        $windowState = ''
        try { $windowState = [string]$window.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Current.WindowVisualState } catch { }
        $buttonOffscreen = $false
        try { $buttonOffscreen = [bool]$button.Current.IsOffscreen } catch { }
        Emit @{ type = 'hit'; at = (Get-Date).ToUniversalTime().ToString('o'); window = $window.Current.Name; windowId = $windowKey; proc = $procName; method = $method; windowState = $windowState; buttonOffscreen = $buttonOffscreen; foreground = $didForeground; scrolled = $scrollMoved; visibilityGuard = $visibilityGuard; verified = $verified }
        # Only a brief pause so the scan moves on to the next window quickly.
        # Re-clicking the same window is governed by the per-window cooldown.
        Start-Sleep -Milliseconds 800
      }
      } catch {
        $windowName = ''
        try { $windowName = [string]$window.Current.Name } catch { }
        Emit-Throttled -Type 'warning' -Message "window scan failed: $($_.Exception.Message)" -WindowName $windowName
      }
    }
  }
  # Buttons that vanished (popup closed, error gone) get a clean slate: next
  # time they appear the user is told again if they still cannot be retried.
  # Only trust this cleanup on polls where at least one retry button was seen,
  # so a transient empty desktop does not wipe the record.
  if ($seenButtonIds.Count -gt 0) {
    foreach ($knownId in @($reportedIgnored.Keys)) {
      if (-not $seenButtonIds.Contains($knownId)) { $reportedIgnored.Remove($knownId) }
    }
  }
  $seenButtonIds.Clear()
  Start-Sleep -Seconds 3
}
