# Codex Companion - desktop advance (foreground message send)
# Brings the Codex/ChatGPT desktop conversation to the front, types an advance
# prompt into its own composer, and presses its own Send button. This is the
# ONLY way to resume a conversation after an account switch restarts the
# desktop client: the client reopens holding the thread write lock, so a
# background "continue" can never get in. Sending in the foreground makes the
# client itself continue, with a clean context (one normal user message).
#
# Everything that could break PS 5.1 encoding is avoided: this file is ASCII
# only; all Chinese text (prompt, UI labels) comes from a UTF-8 prompt file or
# is built from char codes. No emoji, no inline Chinese literals.
#
# Output protocol (one JSON object per line on stdout):
#   {"type":"ready"}
#   {"type":"waiting","stage":"window|composer|target"}
#   {"type":"stage","stage":"...","detail":"..."}
#   {"type":"result","success":true,"window":"...","title":"...","verified":"sent","method":"invoke|mouse","sentAt":"..."}
#   {"type":"error","message":"..."}
param(
  [Parameter(Mandatory=$true)][string]$PromptFile = '',
  [string]$TargetTitle = '',
  [string]$WakeThreadId = '',
  [string]$ProcessPattern = 'codex|chatgpt|openai',
  [int]$WaitSeconds = 90,
  [string]$Mode = 'advance'   # 'advance' = type + send; 'probe' = report state only
)

$ErrorActionPreference = 'SilentlyContinue'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
} catch { }

[void][System.Reflection.Assembly]::LoadWithPartialName('UIAutomationClient')
[void][System.Reflection.Assembly]::LoadWithPartialName('UIAutomationTypes')

Add-Type -Namespace Companion -Name WinAdv -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
'@

$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$VP = [System.Windows.Automation.ValuePattern]
$IP = [System.Windows.Automation.InvokePattern]

# UI labels built from char codes (keep file ASCII).
$sendName = [string][char]0x53D1 + [char]0x9001          # send
$thinkingText = [string][char]0x6B63 + [char]0x5728 + [char]0x601D + [char]0x8003  # thinking

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Get-Handle($window) {
  try { $v = [int64]$window.Current.NativeWindowHandle; if ($v -gt 0) { return [IntPtr]$v } } catch { }
  return [IntPtr]::Zero
}

function Set-Foreground($window) {
  $h = Get-Handle -window $window
  if ($h -eq [IntPtr]::Zero) { return $false }
  try {
    if ([Companion.WinAdv]::IsIconic($h)) { [Companion.WinAdv]::ShowWindow($h, 9) | Out-Null }
    $tid = [uint32]0
    [void][Companion.WinAdv]::GetWindowThreadProcessId($h, [ref]$tid)
    $cur = [Companion.WinAdv]::GetCurrentThreadId()
    $attached = $false
    if ($tid -and $tid -ne $cur) { $attached = [Companion.WinAdv]::AttachThreadInput($cur, $tid, $true) }
    [Companion.WinAdv]::BringWindowToTop($h) | Out-Null
    [Companion.WinAdv]::SetForegroundWindow($h) | Out-Null
    if ($attached) { [Companion.WinAdv]::AttachThreadInput($cur, $tid, $false) | Out-Null }
    return ([Companion.WinAdv]::GetForegroundWindow() -eq $h)
  } catch { return $false }
}

function Scroll-Bottom($window) {
  $moved = 0
  try {
    $c = New-Object System.Windows.Automation.PropertyCondition($AE::IsScrollPatternAvailableProperty, $true)
    $all = $window.FindAll($TS::Descendants, $c)
    foreach ($s in $all) {
      try {
        $p = $s.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
        if ($p -and $p.Current.VerticallyScrollable) { $p.SetScrollPercent(-2, 100); $moved++ }
      } catch { }
    }
  } catch { }
  return $moved
}

$prompt = ''
if ($PromptFile -and (Test-Path -LiteralPath $PromptFile)) {
  $prompt = [IO.File]::ReadAllText($PromptFile, [System.Text.Encoding]::UTF8).Trim()
}

Emit @{ type = 'ready'; mode = $Mode; promptLen = $prompt.Length; target = $TargetTitle; wakeThread = $WakeThreadId }

if ($Mode -eq 'advance' -and -not $prompt) {
  Emit @{ type = 'error'; message = 'empty prompt' }
  exit 2
}

# Wake the exact conversation via the desktop client's own deep link before
# looking for its window. The client keeps only one top-level window whose
# title is "ChatGPT" (it does not follow the active conversation), so matching
# by title is unreliable. codex://threads/<id> makes the client itself bring
# that thread to the front. When waking, we intentionally skip title matching
# below: the deep link already selected the target conversation.
if ($WakeThreadId -match '^[0-9a-fA-F-]{8,}$') {
  try {
    Start-Process "codex://threads/$WakeThreadId"
    Emit @{ type = 'stage'; stage = 'wake'; thread = $WakeThreadId }
    Start-Sleep -Milliseconds 2500
  } catch {
    Emit @{ type = 'stage'; stage = 'wake-failed'; detail = $_.Exception.Message }
  }
}

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$root = $AE::RootElement
$lastStage = ''
$target = $null
$edit = $null
$vpObj = $null
$sendBtn = $null
$ipObj = $null
$staged = $false
$beforeText = ''

while ((Get-Date) -lt $deadline) {
  $windows = $null
  try { $windows = $root.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition) } catch { }

  $candidates = @()
  if ($windows) {
    foreach ($w in $windows) {
      try {
        $pn = (Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
        if (-not $pn -or $pn -notmatch $ProcessPattern) { continue }
        $ec = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Edit)
        $e = $w.FindFirst($TS::Descendants, $ec)
        if (-not $e -or -not $e.Current.IsEnabled) { continue }
        $v = $null
        if (-not $e.TryGetCurrentPattern($VP::Pattern, [ref]$v)) { continue }
        $candidates += [pscustomobject]@{ window = $w; edit = $e; vp = $v }
      } catch { }
    }
  }

  if (-not $candidates.Count) {
    if ($lastStage -ne 'window') { Emit @{ type = 'waiting'; stage = 'window' }; $lastStage = 'window' }
    Start-Sleep -Milliseconds 1500
    continue
  }

  # Prefer a window whose document/title matches the requested target.
  # Skipped when waking by deep link: the link already selected the thread.
  $chosen = $null
  if ($TargetTitle -and -not $WakeThreadId) {
    foreach ($c in $candidates) {
      try {
        $dc = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)
        $doc = $c.window.FindFirst($TS::Descendants, $dc)
        $name = ''
        if ($doc) { $name = [string]$doc.Current.Name }
        if (-not $name) { $name = [string]$c.window.Current.Name }
        if ($name -like "*$TargetTitle*" -or ([string]$c.window.Current.Name) -like "*$TargetTitle*") { $chosen = $c; break }
      } catch { }
    }
  }
  if (-not $chosen) {
    # Title match is a preference, not a gate. The desktop client uses one
    # window titled "ChatGPT" for all conversations, so a stale/polluted title
    # must never block a foreground send. Fall back to the single candidate.
    if ($TargetTitle -and -not $WakeThreadId -and $candidates.Count -gt 1) {
      Emit @{ type = 'error'; message = "target window not open: $TargetTitle" }
      exit 8
    }
    $chosen = $candidates[0]
  }
  $target = $chosen.window
  $edit = $chosen.edit
  $vpObj = $chosen.vp

  # Find the enabled Send button relative to the composer input - never by
  # absolute screen coordinates. The window can be at any Y (observed 560 and
  # 1290 on different runs), so hard-coded rows silently broke foreground send.
  # Strategy: anchor on the input's rectangle, look for a small button in the
  # same bottom row and to its right; prefer an exact name match ("Send").
  $bc = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Button)
  $btns = $target.FindAll($TS::Descendants, $bc)
  $er = $edit.Current.BoundingRectangle
  $rowTop = [double]$er.Y
  $rowBottom = [double]($er.Y + $er.Height + 24)
  $editRight = [double]($er.X + $er.Width)
  $best = $null; $bestX = -1
  foreach ($b in $btns) {
    try {
      if (-not $b.Current.IsEnabled) { continue }
      $r = $b.Current.BoundingRectangle
      if ($r.Width -lt 18 -or $r.Width -gt 56 -or $r.Height -lt 18 -or $r.Height -gt 56) { continue }
      # Same composer row as the input (with a small tolerance below it).
      if ($r.Y -lt ($rowTop - 16) -or $r.Y -gt $rowBottom) { continue }
      # To the right of the composer input, or overlapping its right edge.
      if ($r.X -lt ($editRight - 80)) { continue }
      $bn = [string]$b.Current.Name
      $isSend = ($bn -eq $sendName -or $bn -eq 'Send')
      if ($isSend) { $best = $b; $bestX = $r.X; break }
      if ($r.X -ge $bestX) { $best = $b; $bestX = $r.X }
    } catch { }
  }

  if ($Mode -eq 'probe') {
    $r = $edit.Current.BoundingRectangle
    Emit @{ type = 'result'; success = $true; window = [string]$target.Current.Name; editRect = "$([int]$r.X),$([int]$r.Y)"; sendFound = ($null -ne $best); sendX = $bestX }
    exit 0
  }

  # Newer Codex builds hide/disable the Send button while the composer is empty
  # (showing a voice button instead). Waiting for Send before typing therefore
  # times out forever. Stage the prompt once, then re-scan for Send on the next
  # iteration; remember the original composer text for rollback on timeout.
  if (-not $best -and $Mode -eq 'advance' -and -not $staged) {
    try { $beforeText = [string]$vpObj.Current.Value } catch { $beforeText = '' }
    try {
      $vpObj.SetValue($prompt)
      Start-Sleep -Milliseconds 400
      $staged = $true
      Emit @{ type = 'stage'; stage = 'staged-before-send'; len = $prompt.Length }
    } catch { }
    continue
  }

  if (-not $best) {
    if ($lastStage -ne 'composer') { Emit @{ type = 'waiting'; stage = 'composer' }; $lastStage = 'composer' }
    Start-Sleep -Milliseconds 1200
    continue
  }
  $sendBtn = $best
  $ipObj = $null
  $hasInvoke = $sendBtn.TryGetCurrentPattern($IP::Pattern, [ref]$ipObj)
  break
}

if (-not $target -or -not $edit -or -not $sendBtn) {
  if ($staged -and $vpObj) {
    try { $vpObj.SetValue($beforeText); Emit @{ type = 'stage'; stage = 'rolledback' } } catch { Emit @{ type = 'stage'; stage = 'rollback-failed' } }
  }
  Emit @{ type = 'error'; message = "timeout waiting for codex composer (target=$([bool]$target) edit=$([bool]$edit) send=$([bool]$sendBtn))" }
  exit 3
}

$fg = Set-Foreground -window $target
$scrolled = Scroll-Bottom -window $target
Emit @{ type = 'stage'; stage = 'foreground'; foreground = $fg; scrolled = $scrolled }

# Re-find the live edit/send after scrolling (layout may shift).
try { $vpObj.SetValue($prompt) } catch { Emit @{ type = 'error'; message = "SetValue failed: $($_.Exception.Message)" }; exit 4 }
Start-Sleep -Milliseconds 400
$landed = ''
try { $landed = $vpObj.Current.Value } catch { }
if ($landed -ne $prompt) {
  Emit @{ type = 'error'; message = "prompt mismatch after write (got '$($landed.Substring(0,[Math]::Min(40,$landed.Length)))')" }
  exit 5
}
Emit @{ type = 'stage'; stage = 'staged'; len = $landed.Length }

$method = 'invoke'
try {
  if ($ipObj) { $ipObj.Invoke() } else { throw 'no invoke' }
} catch {
  try {
    $legacy = $null
    if ($sendBtn.TryGetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern, [ref]$legacy)) {
      $legacy.DoDefaultAction()
      $method = 'legacy'
    } else { throw 'no legacy' }
  } catch {
    Emit @{ type = 'error'; message = 'send button could not be invoked' }
    exit 6
  }
}

# Verify: composer cleared and a new turn (thinking indicator or our text) appeared.
$verified = 'unknown'
Start-Sleep -Milliseconds 900
$after = ''
try { $after = $vpObj.Current.Value } catch { }
$cleared = ($after -eq '' -or $after -like '*Codex*' -or $after.Length -lt 3)
$tc = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Text)
$texts = $target.FindAll($TS::Descendants, $tc)
$joined = ''
foreach ($t in $texts) { try { $joined += [string]$t.Current.Name + ' ' } catch { } }
$hasThinking = ($joined -match [regex]::Escape($thinkingText))
$hasPrompt = ($prompt.Length -ge 4 -and $joined -like '*' + $prompt.Substring(0, [Math]::Min(6, $prompt.Length)) + '*')
if ($cleared -and ($hasThinking -or $hasPrompt)) { $verified = 'sent' }
elseif ($cleared) { $verified = 'cleared' }

# 2026-12-20 rollback: if the Send click was not accepted by Codex, the prompt
# stays in the composer. Only clear it when the composer still holds exactly our
# own prompt, so we never touch user/Codex content. Sent/cleared/changed = leave it.
if ($verified -eq 'unknown' -and $after -ceq $prompt) {
  try { $vpObj.SetValue(''); Emit @{ type = 'stage'; stage = 'rolledback' } } catch { Emit @{ type = 'stage'; stage = 'rollback-failed' } }
}

Emit @{ type = 'result'; success = $true; window = [string]$target.Current.Name; verified = $verified; method = $method; foreground = $fg; scrolled = $scrolled; sentAt = (Get-Date).ToUniversalTime().ToString('o') }
