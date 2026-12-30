param([int]$Port = 17841,[switch]$SelfTest)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms
Add-Type 'using System; using System.Runtime.InteropServices; public static class CompanionMouse { [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags); [DllImport("user32.dll", EntryPoint="GetWindowLongW")] public static extern int GetWindowLong(IntPtr hwnd, int index); [DllImport("user32.dll", EntryPoint="SetWindowLongW")] public static extern int SetWindowLong(IntPtr hwnd, int index, int value); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }'
$script:Port=$Port; $script:AppVersion='1.0.153'; $script:Status=$null; $script:Detail=$null; $script:DetailClosedAt=[DateTime]::MinValue; $script:SwitchableCardsBuilt=0; $script:SwitchGestureCardsBuilt=0; $script:SwitchButtonCardsBuilt=0; $script:SwitchButtonInvocations=0; $script:LoginExpiredCardsBuilt=0; $script:SwitchInProgress=$false; $script:WarmupInProgress=$false; $script:ModalInProgress=$false; $script:WarmupJob=$null; $script:WarmupPollTimer=$null; $script:UpdateInfo=$null; $script:Updating=$false; $script:UpdateCardsBuilt=0; $script:UpdateButtonInvocations=0; $script:QuotaRefreshInFlight=$false; $script:QuotaRefreshStartedAt=0; $script:QuotaRefreshDeadline=[DateTime]::UtcNow; $script:QuotaPollTimer=$null; $script:RefreshMenuItem=$null; $script:DetailGuardUntil=[DateTime]::UtcNow; $script:DetailPendingRefresh=$false; $script:DetailRefreshTimer=$null; $script:DetailRefreshLabel=$null; $script:LastAutoRefreshAt=0; $script:LastSeenQuotaRefreshAt=0; $script:TimeMode='remaining'; $script:TimeChipLabel=$null; $script:TestTimeChip=$null; $script:StatusSync=$null; $script:StatusPollerPs=$null; $script:StatusPollAsync=$null; $script:StatusParsed=$null; $script:StatusParsedRaw=''; $script:StatusRenderedSeq=-1; $script:StatusReupdateTimer=$null; $script:StatusReupdateTicks=0; $script:TestTimeChipHandler=$null
# 手动退出标记：写进 %APPDATA%\CodexCompanion，启动器和 5 分钟自愈都看它。
# 用户主动关掉的东西就不该自己回来；只有显式重新启动（-Resume）才清除。
$script:DataRoot=Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'CodexCompanion'
function Set-ManualStopFlag($reason){
 if($SelfTest){return}
 try{
  $flag=Join-Path $script:DataRoot 'manual-stop.flag'
  if(-not(Test-Path -LiteralPath $script:DataRoot)){New-Item -ItemType Directory -Force -Path $script:DataRoot|Out-Null}
  ([pscustomobject]@{at=[DateTime]::UtcNow.ToString('o');reason=[string]$reason}|ConvertTo-Json -Compress)|Set-Content -LiteralPath $flag -Encoding UTF8 -Force
 }catch{}
}
$mutexName=if($SelfTest){'Global\CodexCompanionQuotaWidget_v5_selftest'}else{'Global\CodexCompanionQuotaWidget_v5'}
$script:Mutex=New-Object System.Threading.Mutex($false,$mutexName); if(-not $script:Mutex.WaitOne(0,$false)){exit}
$Transparent=[Windows.Media.Brushes]::Transparent
$Disc=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(31,39,54))
$CardBrush=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(42,52,70))
$Track=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(63,30,40))
$Muted=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(176,188,205))
$Green=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(57,218,137))
$Yellow=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(246,190,65))
$Red=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(255,105,105))
$White=[Windows.Media.Brushes]::White
$PlusBadgeBg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(48,58,92))
$PlusBadgeFg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(196,207,255))
$UpdateBadgeBg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(47,107,222))
$UpdateBadgeFg=[Windows.Media.Brushes]::White
# 托管中标识（2026-12-17）：不再用左上角小角标，托管时圆环中间直接显示一个机器人🤖。
# 这个紫色同时用作详情面板里托管态的强调色。
$CaretakerBadgeBg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(124,77,196))
$CaretakerRobot=[string]::Concat([char]0xD83E,[char]0xDD16) # 🤖 机器人；emoji 是 UTF-16 代理对，必须用两个 char 拼，单 [char]0x1F916 会抛异常
$FreeBadgeBg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(41,75,71))
$FreeBadgeFg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(169,243,221))
$ProBadgeBg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(77,57,24))
$ProBadgeFg=New-Object Windows.Media.SolidColorBrush([Windows.Media.Color]::FromRgb(255,211,112))
function Trace-WidgetSwitch($stage,$accountName,$detail=''){
 if($SelfTest){return}
 try{
  $payload=@{stage=$stage;account=[string]$accountName;detail=[string]$detail}|ConvertTo-Json -Compress
  Invoke-RestMethod "http://127.0.0.1:$script:Port/api/widget/switch-trace" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 3|Out-Null
 }catch{}
}
# 2026-12-30 v1.0.153：状态轮询搬到后台线程，UI 线程只读缓存，绝不再同步等 HTTP。
# 以前 UI 线程每 3 秒同步请求一次 /api/status；后端一被同步动作堵住（如读大日志、解析大图片请求体），
# 浮窗点击/拖动就跟着冻结几百毫秒。现在后台每 ~0.4 秒取一次放进 StatusSync，UI 只做本地解析（约 1ms）。
function Start-StatusPoller{
 if($SelfTest){return}
 if($null-ne$script:StatusPollerPs){return}
 $sync=[hashtable]::Synchronized(@{Raw='';At=0;Error='';Seq=0;Poke=0;LastPoke=0;Stop=$false})
 $script:StatusSync=$sync
 try{
  $ps=[powershell]::Create()
  [void]$ps.AddScript({
   param($sync,$url)
   $ErrorActionPreference='SilentlyContinue'
   while(-not $sync.Stop){
    $now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $due=(($now-[double]$sync.At)-ge 400)-or($sync.Poke-gt $sync.LastPoke)
    if($due){
     $sync.LastPoke=$sync.Poke
     $resp=$null
     try{
      $req=[System.Net.HttpWebRequest]::Create($url)
      $req.Proxy=$null; $req.Timeout=4000; $req.ReadWriteTimeout=4000; $req.KeepAlive=$false
      $resp=$req.GetResponse()
      $reader=New-Object System.IO.StreamReader($resp.GetResponseStream(),[Text.Encoding]::UTF8)
      $raw=$reader.ReadToEnd(); $reader.Close()
      if($raw){$sync.Raw=$raw; $sync.At=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $sync.Error=''; $sync.Seq=[int]$sync.Seq+1}
     }catch{$sync.Error=[string]$_.Exception.Message}
     finally{if($null-ne$resp){try{$resp.Close()}catch{}}}
    }
    Start-Sleep -Milliseconds 60
   }
  }).AddArgument($sync).AddArgument("http://127.0.0.1:$script:Port/api/status")
  $script:StatusPollerPs=$ps
  $script:StatusPollAsync=$ps.BeginInvoke()
 }catch{$script:StatusPollerPs=$null; $script:StatusSync=$null}
}
# 用户点完某个操作后让后台立刻再取一次，并安排一次界面重绘（不阻塞 UI）。
function Arm-StatusReupdate{
 if($SelfTest-or$null-eq$script:StatusSync){return}
 $now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
 $script:StatusSync.Poke=$now
 $script:StatusReupdateTicks=0
 if($null-ne$script:StatusReupdateTimer-and-not$script:StatusReupdateTimer.IsEnabled){$script:StatusReupdateTimer.Start()}
}
function Get-Status{
 if($SelfTest){
  $reset=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()+7200
  # 可证伪数据：激活账号排在输入最后、且重置时间最晚。
  # 旧算法（按最早重置时间）会把它排到中间；新算法必须把它提到第一，其余保持输入顺序。
  return [pscustomobject]@{accounts=@(
   [pscustomobject]@{id='test-other';name='测试备用账号';is_active=$false;plan_type='free';usage=[pscustomobject]@{primary_used_percent=10;primary_resets_at=$reset}},
   [pscustomobject]@{id='test-expired';name='测试失效账号';is_active=$false;plan_type='pro';usage=[pscustomobject]@{error='登录已失效，请重新登录'}},
   [pscustomobject]@{id='test-active';name='测试当前账号';is_active=$true;plan_type='plus';usage=[pscustomobject]@{primary_used_percent=20;primary_resets_at=$reset+7200}}
  );tasks=[pscustomobject]@{};taskActivity=[pscustomobject]@{rows=@()}}
 }
 $sync=$script:StatusSync
 if($null-ne$sync){
  $raw=[string]$sync.Raw
  if($raw){
   if($raw-ne$script:StatusParsedRaw){
    try{$parsed=$raw|ConvertFrom-Json; if($null-ne$parsed){$script:StatusParsed=$parsed; $script:StatusParsedRaw=$raw}}catch{}
   }
   if($null-ne$script:StatusParsed){return $script:StatusParsed}
  }
  # 后台线程已经在跑了但还没拿到第一份数据：先返回空，由启动预热定时器稍后重试，别退回同步请求。
  if([double]$sync.At-gt 0){return $null}
 }
 # 只有后台轮询器还没启动（自检/异常）才退回同步请求；后端忙时最多等 2 秒。
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/status" -TimeoutSec 2}catch{$null}
}
function Get-ApiErrorMessage($record){
 try{
  $raw=[string]$record.ErrorDetails.Message
  if(-not[string]::IsNullOrWhiteSpace($raw)){
   $parsed=$raw|ConvertFrom-Json
   if(-not[string]::IsNullOrWhiteSpace([string]$parsed.error)){return [string]$parsed.error}
  }
 }catch{}
 $message=[string]$record.Exception.Message
 if([string]::IsNullOrWhiteSpace($message)){return '操作没有完成，请重试。'}
 return $message
}
function Get-RunningTasks($status){
 $rows=@()
 if($null-ne$status.tasks){$rows+=@($status.tasks.psobject.Properties|ForEach-Object{$_.Value}|Where-Object{$_.status -in @('starting','running','waiting_confirmation','retry_waiting')})}
 if($null-ne$status.taskActivity -and $null-ne$status.taskActivity.rows){$rows+=@($status.taskActivity.rows|Where-Object{$_.source -in @('desktop','takeover','companion')})}
 $seen=@{};return @($rows|Where-Object{$id=[string]$_.id;if($seen.ContainsKey($id)){return $false};$seen[$id]=$true;return $true})
}
function Get-Remaining($a,$prefix){
 if($null-eq$a-or$null-eq$a.usage){return $null}
 # 后端算好的事实层优先，保证浮窗 / 网页 / 客户端用同一套四舍五入。
 try{$f=$a.quotaFacts.$prefix;if($null-ne$f-and$null-ne$f.remaining){return [int]$f.remaining}}catch{}
 $used=$a.usage.($prefix+'_used_percent');if($null-eq$used){return $null}
 [Math]::Max(0,[Math]::Min(100,[int][Math]::Round(100-[double]$used)))
}
function Get-QuotaCaption($a,$prefix){
 # 一次只显示一种时间：默认「还剩多久」，点顶部小标签整体切到「具体几点重置」。
 # 标签本身常驻当前模式，扫一眼就知道看到的是哪一种，不用猜。
 try{$f=$a.quotaFacts.$prefix;if($null-ne$f-and$f.resetText){
  if($script:TimeMode-eq'absolute'){return [string]$f.resetText}
  if($f.countdown-and$f.countdown-ne'已重置'){return "剩 $($f.countdown)"}
  return [string]$f.resetText
 }}catch{}
 return Get-Countdown $a $prefix
}
function Test-LoginExpired($a){
 if($null-eq$a-or$null-eq$a.usage){return $false}
 $message=[string]$a.usage.error
 return (-not[string]::IsNullOrWhiteSpace($message))-and($message-match'登录.*失效|重新登录|invalid refresh token|refresh token|token.{0,30}(expired|revoked)|token_expired|token_revoked|unauthorized|401')
}
function Get-FriendlyUsageError($message,$networkLabel){
 $text=[string]$message
 if([string]::IsNullOrWhiteSpace($text)){return ''}
 if($text-match'登录.*失效|重新登录|invalid refresh token|refresh token|token.{0,30}(expired|revoked)|token_expired|token_revoked|unauthorized|401'){return '登录已失效，请在网页重新登录这个账号。'}
 $label=[string]$networkLabel
 if(-not[string]::IsNullOrWhiteSpace($label)){return $label}
 if($text-match'网络|fetch failed|ECONNREFUSED|超时|timeout'){return '暂时无法读取额度，请检查网络或稍后刷新。'}
 return '额度读取失败，请打开网页查看后台详情。'
}
function Get-Countdown($a,$prefix){try{$seconds=[int64]$a.usage.($prefix+'_resets_at')-[DateTimeOffset]::UtcNow.ToUnixTimeSeconds();if($seconds-le 0){return '已重置'};$d=[Math]::Floor($seconds/86400);$h=[Math]::Floor(($seconds%86400)/3600);$m=[Math]::Floor(($seconds%3600)/60);if($d-gt 0){return "${d}天${h}小时"};if($h-gt 0){return "${h}小时${m}分"};return "${m}分"}catch{'--'}}
function Get-Expiry($a){try{$raw=$a.reset_credits_expires_at;if(-not $raw){return '--'};$seconds=[DateTimeOffset]::Parse([string]$raw).ToUnixTimeSeconds()-[DateTimeOffset]::UtcNow.ToUnixTimeSeconds();if($seconds-le 0){return '已到期'};('{0}天{1}小时'-f [Math]::Floor($seconds/86400),[Math]::Floor(($seconds%86400)/3600))}catch{'--'}}
function Get-PlanExpiryText($a){try{$raw=$a.subscription_expires_at;if(-not $raw){return ''};$plan=([string]$a.plan_type).ToLower();$expiry=[DateTimeOffset]::Parse([string]$raw);$seconds=$expiry.ToUnixTimeSeconds()-[DateTimeOffset]::UtcNow.ToUnixTimeSeconds();if($seconds-le 0){if($plan-in @('plus','pro','team','enterprise')){return ''};return ' · 会员已到期'};if($seconds-gt 7*86400){return ''};return ' · 会员 {0} 到期'-f $expiry.ToLocalTime().ToString('M/d HH:mm')}catch{''}}
function Get-Color($r){if($r-le 15){$Red}elseif($r-le 35){$Yellow}else{$Green}}
function New-Text($text,$size,$color,[switch]$bold){$t=New-Object Windows.Controls.TextBlock;$t.Text=[string]$text;$t.FontFamily='Microsoft YaHei UI';$t.FontSize=$size;$t.Foreground=$color;if($bold){$t.FontWeight='Bold'};$t}
function New-PlanBadge($plan){
 $isPro=([string]$plan).ToLowerInvariant()-eq'pro'
 $isFree=([string]$plan).ToLowerInvariant()-eq'free'
 $badgeText=if($isPro){'Pro'}elseif($isFree){'Free'}else{'Plus'}
 $badgeBackground=if($isPro){$ProBadgeBg}elseif($isFree){$FreeBadgeBg}else{$PlusBadgeBg}
 $badgeForeground=if($isPro){$ProBadgeFg}elseif($isFree){$FreeBadgeFg}else{$PlusBadgeFg}
 $badge=New-Object Windows.Controls.Border
 $badge.Width=44;$badge.Height=20;$badge.CornerRadius=10;$badge.Margin='0,0,8,0'
 $badge.Background=$badgeBackground
 $label=New-Text $badgeText 12 $badgeForeground -bold
 $label.FontFamily='Segoe UI'
 $label.HorizontalAlignment='Center';$label.VerticalAlignment='Center'
 $badge.Child=$label
 return $badge
}
function New-QuotaIcon($kind){
 $canvas=New-Object Windows.Controls.Canvas
 $canvas.Width=14;$canvas.Height=14;$canvas.Margin='0,0,5,0';$canvas.VerticalAlignment='Center'
 if($kind-eq'5h'){
  $face=New-Object Windows.Shapes.Ellipse;$face.Width=12;$face.Height=12;$face.Stroke=$Muted;$face.StrokeThickness=1.4
  [Windows.Controls.Canvas]::SetLeft($face,1);[Windows.Controls.Canvas]::SetTop($face,1);$canvas.Children.Add($face)|Out-Null
  $hour=New-Object Windows.Shapes.Line;$hour.X1=7;$hour.Y1=7;$hour.X2=7;$hour.Y2=3.5;$hour.Stroke=$Muted;$hour.StrokeThickness=1.4;$hour.StrokeStartLineCap='Round';$hour.StrokeEndLineCap='Round';$canvas.Children.Add($hour)|Out-Null
  $minute=New-Object Windows.Shapes.Line;$minute.X1=7;$minute.Y1=7;$minute.X2=10;$minute.Y2=8.5;$minute.Stroke=$Muted;$minute.StrokeThickness=1.4;$minute.StrokeStartLineCap='Round';$minute.StrokeEndLineCap='Round';$canvas.Children.Add($minute)|Out-Null
 }elseif($kind-eq'7d'){
  $body=New-Object Windows.Controls.Border;$body.Width=12;$body.Height=11;$body.BorderBrush=$Muted;$body.BorderThickness=1.2;$body.CornerRadius=1
  [Windows.Controls.Canvas]::SetLeft($body,1);[Windows.Controls.Canvas]::SetTop($body,2);$canvas.Children.Add($body)|Out-Null
  $bar=New-Object Windows.Shapes.Line;$bar.X1=2;$bar.Y1=5;$bar.X2=12;$bar.Y2=5;$bar.Stroke=$Muted;$bar.StrokeThickness=1.2;$canvas.Children.Add($bar)|Out-Null
  foreach($x in @(4,10)){$pin=New-Object Windows.Shapes.Line;$pin.X1=$x;$pin.Y1=1;$pin.X2=$x;$pin.Y2=4;$pin.Stroke=$Muted;$pin.StrokeThickness=1.4;$pin.StrokeStartLineCap='Round';$pin.StrokeEndLineCap='Round';$canvas.Children.Add($pin)|Out-Null}
 }else{
  $symbol=New-Text '↻' 14 $Muted -bold;$symbol.FontFamily='Segoe UI Symbol';$symbol.Margin='0,-4,0,0';$canvas.Children.Add($symbol)|Out-Null
 }
 return $canvas
}
function Get-DisplayAccounts($status){
 # 账号卡片顺序必须稳定：当前激活的账号永远排第一，其余保持账号库给出的原始顺序。
 # 旧版按"最早重置时间"排序，而重置时间每分钟都在变，同一个账号就会上下乱跳。
 $all=@($status.accounts)
 $active=@($all|Where-Object{$_.is_active})
 $rest=@($all|Where-Object{-not $_.is_active})
 return @($active+$rest)
}
function New-Quota($tag,$remaining,$countdown,$width){
 $box=New-Object Windows.Controls.StackPanel
 $box.Width=$width
 # 固定宽度在 195 的列里默认会居中，不显式靠左会比标题/到期行右缩 3~4 像素。
 $box.HorizontalAlignment='Left'
 $box.Margin='0,4,0,0'
 $line=New-Object Windows.Controls.StackPanel;$line.Orientation='Horizontal'
 $line.Children.Add((New-QuotaIcon $tag))|Out-Null
 $line.Children.Add((New-Text "$remaining%  ·  $countdown" 10 $Muted))|Out-Null
 $box.Children.Add($line)|Out-Null
 $bar=New-Object Windows.Controls.Grid
 $bar.Width=$width
 $bar.Height=6
 $bar.Margin='0,3,0,0'
 $base=New-Object Windows.Controls.Border
 $base.Background=$Track
 $base.CornerRadius='3'
 $bar.Children.Add($base)|Out-Null
 $fill=New-Object Windows.Controls.Border
 $fill.HorizontalAlignment='Left'
 $fill.Width=[Math]::Max(0,$width*$remaining/100)
 $fill.Background=Get-Color $remaining
 $fill.CornerRadius='3'
 $bar.Children.Add($fill)|Out-Null
 $box.Children.Add($bar)|Out-Null
 return $box
}
$script:MenuOpen=$false
$Window=New-Object Windows.Window;$Window.Width=72;$Window.Height=72;$Window.WindowStyle='None';$Window.ResizeMode='NoResize';$Window.AllowsTransparency=$true;$Window.Background=$Transparent;$Window.Topmost=$true;$Window.ShowInTaskbar=$false;$Window.UseLayoutRounding=$true;$Window.SnapsToDevicePixels=$true
function Ensure-WidgetTopmost{
 if($script:MenuOpen -or $script:SwitchInProgress -or $script:ModalInProgress){return}
 foreach($floatingWindow in @($Window,$script:Detail)){
  if($null-eq$floatingWindow-or-not$floatingWindow.IsVisible){continue}
  $handle=(New-Object Windows.Interop.WindowInteropHelper($floatingWindow)).Handle
  if($handle-ne[IntPtr]::Zero){
   # Reassert native Z-order without activation, movement or resizing (0x13).
   # WPF Topmost can stay true even after native windows reorder the window.
   [CompanionMouse]::SetWindowPos($handle,[IntPtr]::new(-1),0,0,0,0,0x13)|Out-Null
  }
 }
}
$Window.Add_Deactivated({Ensure-WidgetTopmost})
$Root=New-Object Windows.Controls.Grid;$Window.Content=$Root
$Back=New-Object Windows.Shapes.Ellipse;$Back.Margin=5;$Back.Fill=$Disc;$Back.Stroke=$Muted;$Back.StrokeThickness=6;$Root.Children.Add($Back)|Out-Null
$Arc=New-Object Windows.Shapes.Path;$Arc.Stroke=$Green;$Arc.StrokeThickness=6;$Arc.StrokeStartLineCap='Round';$Arc.StrokeEndLineCap='Round';$Root.Children.Add($Arc)|Out-Null
$Number=New-Text '--' 22 $Green -bold;$Number.HorizontalAlignment='Center';$Number.VerticalAlignment='Center';$Root.Children.Add($Number)|Out-Null
# 有新版本时，圆环右上角出现一个蓝色 ↑ 小圆标：点一下就是“更新并重启”，
# 不需要开网页、不需要找菜单。没新版本时它完全不存在，不占地方。
$script:UpdateBadge=New-Object Windows.Controls.Border
$script:UpdateBadge.Width=8;$script:UpdateBadge.Height=8;$script:UpdateBadge.CornerRadius=4
$script:UpdateBadge.Background=$UpdateBadgeBg;$script:UpdateBadge.BorderBrush=$Disc;$script:UpdateBadge.BorderThickness=1.5
$script:UpdateBadge.HorizontalAlignment='Right';$script:UpdateBadge.VerticalAlignment='Top';$script:UpdateBadge.Margin='0,3,3,0'
$script:UpdateBadge.Cursor=[Windows.Input.Cursors]::Hand;$script:UpdateBadge.Visibility='Collapsed'
$script:UpdateBadge.Child=$null
$updateBadgeHandler={param($sender,$eventArgs)$eventArgs.Handled=$true;Update-Companion}
$script:UpdateBadge.Add_PreviewMouseLeftButtonDown($updateBadgeHandler)
if($SelfTest){$script:TestUpdateHandler=$updateBadgeHandler}
$Root.Children.Add($script:UpdateBadge)|Out-Null
# 托管中标识（2026-12-17）：用户要看的是「托管生效了没有」，不是此时的额度数字。
# 所以托管时圆环中间直接换成一个机器人🤖，原来的左上角小角标彻底去掉。
# 关闭托管后必须把字号/字体/颜色恢复，否则数字会一直是机器人的样式。
function Update-CaretakerIndicator($status){
 $active=$false
 if($null-ne$status -and $null-ne$status.config -and $status.config.PSObject.Properties['caretakerActive']){$active=[bool]$status.config.caretakerActive}
 if($active){
  $Number.Text=$CaretakerRobot;$Number.FontSize=30;$Number.FontFamily='Segoe UI Emoji';$Number.Foreground=$CaretakerBadgeBg
  $Arc.Stroke=$CaretakerBadgeBg;$Arc.Data=$null
  $Number.ToolTip='托管生效中：会自动推进任务、用尽额度时接力切号，期间可能抢鼠标/置顶 Codex。手动开=立即全天；到点自动开的才是夜间托管。'
 }else{
  $Number.FontSize=22;$Number.FontFamily='Microsoft YaHei UI';$Number.ToolTip=$null
 }
 return $active
}
function Set-Arc($r){if($r-le 0){$Arc.Data=$null;return};$c=36;$radius=28;$start=-90;$end=$start+(3.599*[Math]::Min(99.9,$r));$a1=$start*[Math]::PI/180;$a2=$end*[Math]::PI/180;$p1=New-Object Windows.Point -ArgumentList ($c+$radius*[Math]::Cos($a1)),($c+$radius*[Math]::Sin($a1));$p2=New-Object Windows.Point -ArgumentList ($c+$radius*[Math]::Cos($a2)),($c+$radius*[Math]::Sin($a2));$g=New-Object Windows.Media.StreamGeometry;$ctx=$g.Open();$ctx.BeginFigure($p1,$false,$false);$ctx.ArcTo($p2,(New-Object Windows.Size -ArgumentList $radius,$radius),0,(($end-$start)-gt 180),[Windows.Media.SweepDirection]::Clockwise,$true,$false);$ctx.Close();$g.Freeze();$Arc.Data=$g}
function Restore-UpdateBadge{
 # 点更新失败后不能把小圆点藏起来：留着它，用户才知道还能再试。
 if($null-ne$script:UpdateBadge -and $null-ne$script:UpdateInfo -and [bool]$script:UpdateInfo.available){$script:UpdateBadge.Visibility='Visible'}
}
function Update-UpdateBadge($status){
 $script:UpdateInfo=if($null-ne$status-and$null-ne$status.update){$status.update}else{$null}
 if($null-ne$status-and$status.PSObject.Properties['version']-and$status.version){$script:AppVersion=[string]$status.version}
 # 更新重启期间后台会短暂断开；等它带着新版本回来（或不再报新版本）就解除“更新中”。
 if($script:Updating -and ($null-eq$script:UpdateInfo -or -not[bool]$script:UpdateInfo.available)){$script:Updating=$false}
 $visible=(-not$script:Updating)-and($null-ne$script:UpdateInfo)-and[bool]$script:UpdateInfo.available
 if($null-ne$script:UpdateBadge){
  $script:UpdateBadge.Visibility=if($visible){'Visible'}else{'Collapsed'}
  if($visible){
   $fail=''
   if($null-ne$script:UpdateInfo.lastError){$fail="`n上次更新没成功：$([string]$script:UpdateInfo.lastError.message)（会自动重试）"}
   $script:UpdateBadge.ToolTip=if($script:UpdateInfo.canApply){"有新版本 v$($script:UpdateInfo.latest)（当前 v$script:AppVersion）· 点一下更新并重启$fail"}else{"有新版本 v$($script:UpdateInfo.latest)· 点一下打开下载页$fail"}
  }
 }
 if($null-ne$script:VersionItem){$script:VersionItem.Header="Codex Companion v$script:AppVersion"}
}
function Get-DeepSeekView($status){
 if($null-eq$status-or$null-eq$status.PSObject.Properties['deepseek']){return $null}
 $ds=$status.deepseek
 if($null-eq$ds){return $null}
 $bal=if($null-ne$ds.PSObject.Properties['balance']){$ds.balance}else{$null}
 $spend=if($null-ne$ds.PSObject.Properties['spend']){$ds.spend}else{$null}
 $usage=if($null-ne$ds.PSObject.Properties['usage']){$ds.usage}else{$null}
 $err=if($null-ne$ds.PSObject.Properties['error']-and$ds.error){[string]$ds.error}else{''}
 $configured=($null-ne$ds.PSObject.Properties['configured'])-and[bool]$ds.configured
 if($null-eq$bal-and''-eq$err-and(-not$configured)){return $null}
 $total=$null;$tone='muted'
 if($null-ne$bal-and$null-ne$bal.PSObject.Properties['totalBalance']){$total=[double]$bal.totalBalance;$tone=[string]$bal.tone}
 $today=0.0;$currency='CNY'
 if($null-ne$spend){$today=[double]$spend.spentToday;$currency=[string]$spend.currency}
 $tokens=0
 if($null-ne$usage-and$null-ne$usage.PSObject.Properties['total']-and$null-ne$usage.total.PSObject.Properties['total']){$tokens=[long]$usage.total.total}
 $lastAt=0;$lastTokens=0
 if($null-ne$usage-and$null-ne$usage.PSObject.Properties['lastTurn']-and$null-ne$usage.lastTurn){
  if($null-ne$usage.lastTurn.PSObject.Properties['at']){$lastAt=[long]$usage.lastTurn.at}
  if($null-ne$usage.lastTurn.PSObject.Properties['total']){$lastTokens=[long]$usage.lastTurn.total}
 }
 $active=($null-ne$ds.PSObject.Properties['active'])-and[bool]$ds.active
 return [pscustomobject]@{HasBalance=($null-ne$total);Total=$total;Currency=$currency;Today=$today;Tokens=$tokens;Error=$err;Tone=$tone;Model=[string]$ds.model;Provider=[string]$ds.provider;Label=[string]$ds.label;Active=$active;Configured=$configured;LastAt=$lastAt;LastTokens=$lastTokens}
}
function Format-TokenShort([long]$n){if($n-ge 100000000){return ('{0:0.0}亿' -f ($n/100000000))};if($n-ge 10000){return ('{0:0.0}万' -f ($n/10000))};return [string]$n}
function Format-LastUsed([long]$ms){if($ms-le 0){return ''};return [DateTimeOffset]::FromUnixTimeMilliseconds($ms).ToLocalTime().ToString('MM/dd HH:mm')}
function Show-DeepSeekRing($dsView){
 if($dsView.HasBalance){
  $dsColor=if($dsView.Tone-eq'red'){$Red}elseif($dsView.Tone-eq'yellow'){$Yellow}else{if($dsView.Tone-eq'green'){$Green}else{$Muted}}
  $Number.Text=('¥{0:0.#}' -f $dsView.Total);$Number.FontSize=15;$Number.Foreground=$dsColor;$Arc.Stroke=$dsColor;$Arc.Data=$null
  $lastLine=if($dsView.LastAt-gt 0){"`n上次使用 $(Format-LastUsed $dsView.LastAt)（$(Format-TokenShort $dsView.LastTokens) tokens）"}else{''}
  $Number.ToolTip="DeepSeek 余额 ¥$($dsView.Total.ToString('0.00'))`n今日花费 ¥$($dsView.Today.ToString('0.00'))$lastLine`n近 7 天本机用量 $(Format-TokenShort $dsView.Tokens) tokens`n当前模型：$($dsView.Model)`n按量计费，官方额度刷新与托管照常运行"
 }else{
  $Number.Text='¥--';$Number.FontSize=15;$Number.Foreground=$Yellow;$Arc.Data=$null
  $Number.ToolTip=if($dsView.Error){"DeepSeek 余额读取失败：$($dsView.Error)"}else{'DeepSeek 余额暂未取到（点这里重试）'}
 }
}
function Update-Widget{
 param([switch]$NoPoke)
 $script:Status=Get-Status
 Update-UpdateBadge $script:Status
 if(-not$NoPoke){Arm-StatusReupdate}
 if($null-ne$script:StatusSync){$script:StatusRenderedSeq=[int]$script:StatusSync.Seq}
 $caretakerActive=Update-CaretakerIndicator $script:Status
 $runningCount=@(Get-RunningTasks $script:Status).Count
 $dsView=Get-DeepSeekView $script:Status
 $tip="Codex Companion`n运行中对话：$runningCount（含自动接管）"
 if($null-ne$dsView){
  if($dsView.HasBalance){$tip+="`n💰 DeepSeek 余额 ¥$($dsView.Total.ToString('0.00'))（今日花费 ¥$($dsView.Today.ToString('0.00'))）"}
  elseif($dsView.Error){$tip+="`n⚠ DeepSeek 余额读取失败：$($dsView.Error)"}
  else{$tip+="`n⚠ DeepSeek 余额暂未取到"}
  if($dsView.Active){$tip+="`n当前用 DeepSeek 按量计费（官方额度刷新与托管照常运行）"}
 }
 if($caretakerActive){$tip+="`n🟣 托管生效中（手动立即 / 夜间定时）"}
 $waitCount=0
 if($null-ne$script:Status-and$null-ne$script:Status.quotaResumePending-and$script:Status.quotaResumePending.PSObject.Properties['count']){$waitCount=[int]$script:Status.quotaResumePending.count}
 if($waitCount-gt 0){$tip+="`n⏳ 等额度恢复自动继续：$waitCount 个对话（右键「托管」可取消）"}
 if($null-ne$script:UpdateInfo-and$script:UpdateInfo.available){$tip+="`n有新版本 v$($script:UpdateInfo.latest)，点右上角 ↑ 更新"}
 $Window.ToolTip=$tip
 # 托管时中间只显示大号「托」，不再覆盖额度数字。
 if($caretakerActive){return}
 # 当前真的在用 DeepSeek 时圆环才改显示余额；官方模式下只在面板/悬停里展示，圆环仍是官方额度。
 if($null-ne$dsView-and$dsView.Active){Show-DeepSeekRing $dsView;return}
 $a=$script:Status.accounts|Where-Object{$_.is_active}|Select-Object -First 1
 if(Test-LoginExpired $a){$Number.Text='!';$Number.FontSize=22;$Number.Foreground=$Red;$Arc.Data=$null;return}
 $r=Get-Remaining $a 'primary';if($null-eq$r){$r=Get-Remaining $a 'secondary'}
 if($null-eq$r){$Number.Text='--';$Number.FontSize=22;$Arc.Data=$null;return}
 $color=Get-Color $r;$Number.Text=[string]$r;$Number.FontSize=22;$Number.Foreground=$color;$Arc.Stroke=$color;Set-Arc $r
}
function Close-Detail([switch]$Force){if($script:SwitchInProgress -and -not$Force){return};if($null-ne$script:Detail){$d=$script:Detail;$script:Detail=$null;$script:DetailClosedAt=[DateTime]::UtcNow;try{$d.Close()}catch{}}}
# 点一下就拿最新额度：通知后台强制刷新（请求秒回），界面每 1.5 秒看一次进度。
# 刷新完成只原地换面板里的内容，不再关闭/重开窗口：那样会闪一下、抢焦点，还会把双击切换拆成两次单击。
function Request-QuotaRefresh([switch]$Auto){
 if($SelfTest){return}
 if($script:QuotaRefreshInFlight){return}
 # 点圆环打开面板属于"顺手刷一下"，连着开关面板不该每次都拉一遍账号。
 if($Auto){
  $nowMs=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if($nowMs-$script:LastAutoRefreshAt-lt 45000){return}
  $script:LastAutoRefreshAt=$nowMs
 }
 try{
  $r=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/accounts/refresh" -Method Post -ContentType 'application/json' -Body '{"quick":true}' -TimeoutSec 5
  if(-not$r.started){if($Auto){$script:LastAutoRefreshAt=0};return}
  $script:QuotaRefreshInFlight=$true
  $script:QuotaRefreshStartedAt=[double]$r.startedAt
  $script:QuotaRefreshDeadline=[DateTime]::UtcNow.AddSeconds(75)
  if($null-ne$script:RefreshMenuItem){$script:RefreshMenuItem.Header='正在刷新额度…';$script:RefreshMenuItem.IsEnabled=$false}
  if($null-ne$script:DetailRefreshLabel){$script:DetailRefreshLabel.Text='↻ 刷新中…';$script:DetailRefreshLabel.Foreground=$Yellow}
  $Window.ToolTip="Codex Companion`n正在获取最新额度…"
  if($null-ne$script:QuotaPollTimer){$script:QuotaPollTimer.Start()}
 }catch{
  $script:QuotaRefreshInFlight=$false
  if($Auto){$script:LastAutoRefreshAt=0}
  if($null-ne$script:RefreshMenuItem){$script:RefreshMenuItem.Header='立即刷新额度';$script:RefreshMenuItem.IsEnabled=$true}
  if($null-ne$script:DetailRefreshLabel){$script:DetailRefreshLabel.Text='↻';$script:DetailRefreshLabel.Foreground=$Muted}
 }
}
function Complete-QuotaRefresh{
 $script:QuotaRefreshInFlight=$false
 if($null-ne$script:RefreshMenuItem){$script:RefreshMenuItem.Header='立即刷新额度';$script:RefreshMenuItem.IsEnabled=$true}
 if($null-ne$script:DetailRefreshLabel){$script:DetailRefreshLabel.Text='↻';$script:DetailRefreshLabel.Foreground=$Muted}
 Update-Widget
 Request-DetailRefresh
}
function Poll-QuotaRefresh{
 $st=Get-Status
 $qr=if($null-ne$st){$st.quotaRefresh}else{$null}
 $fin=if($null-ne$qr){[double]$qr.finishedAt}else{0}
 # 后端在任务结束时会自己触发一次强制额度刷新。看到完成时间戳变新就立刻重绘，
 # 不等 45 秒自动刷新 / 60 秒面板定时器；首次启动只记基线，避免凭空重绘一次。
 if($fin-gt$script:LastSeenQuotaRefreshAt){
  $hadBaseline=$script:LastSeenQuotaRefreshAt-gt 0
  $script:LastSeenQuotaRefreshAt=$fin
  if($hadBaseline){Complete-QuotaRefresh;return}
 }
 if(-not$script:QuotaRefreshInFlight){return}
 if([DateTime]::UtcNow-gt$script:QuotaRefreshDeadline){Complete-QuotaRefresh;return}
 if($null-ne$qr-and-not$qr.running-and[double]$qr.finishedAt-ge$script:QuotaRefreshStartedAt){Complete-QuotaRefresh}
}
# 用户刚点过面板（尤其是正在双击切换账号）时，刷新结果先排队，等手停下来再更新。
function Request-DetailRefresh{
 if($null-eq$script:Detail){return}
 if($script:SwitchInProgress -or $script:MenuOpen -or [DateTime]::UtcNow-lt$script:DetailGuardUntil){$script:DetailPendingRefresh=$true;Start-DetailRefreshRetry;return}
 $script:DetailPendingRefresh=$false
 Refresh-Detail
}
function Start-DetailRefreshRetry{
 if($null-eq$script:DetailRefreshTimer){return}
 if(-not$script:DetailRefreshTimer.IsEnabled){$script:DetailRefreshTimer.Start()}
}
function Refresh-Detail{
 if($null-eq$script:Detail){return}
 $st=Get-Status
 if($null-eq$st){return}
 $script:Status=$st
 $body=New-DetailBody $st
 $d=$script:Detail
 $d.Content=$body.Outer
 # 只换内容、不关窗不重开：焦点、位置、窗口层级都不变，看起来不会"跳一下"。
 $newHeight=[Math]::Max(80,$body.Height)
 if([Math]::Abs($newHeight-$d.Height)-gt 12){
  $d.Height=$newHeight
  $work=Get-WidgetMonitorWorkArea
  if(($d.Top+$newHeight)-gt$work.Bottom){$d.Top=[Math]::Max($work.Top+4,$work.Bottom-$newHeight-4)}
 }
}
function Test-ScreenPointInsideWindow($floatingWindow,$cursor){
 if($null-eq$floatingWindow -or -not$floatingWindow.IsVisible){return $false}
 try{
  # Cursor.Position is in screen pixels; convert to this window's WPF units.
  # Adding ActualWidth (DIPs) to PointToScreen (pixels) fails at non-100% DPI.
  $local=$floatingWindow.PointFromScreen([Windows.Point]::new([double]$cursor.X,[double]$cursor.Y))
  return $local.X-ge 0 -and $local.X-le$floatingWindow.ActualWidth -and $local.Y-ge 0 -and $local.Y-le$floatingWindow.ActualHeight
 }catch{return $false}
}
function Handle-OutsidePointerDown($cursor){
 if($null-eq$script:Detail -or $script:SwitchInProgress -or $script:MenuOpen -or $script:ModalInProgress){return}
 if($Window.IsMouseOver -or $script:Detail.IsMouseOver){return}
 $insideMain=Test-ScreenPointInsideWindow $Window $cursor
 $insideDetail=Test-ScreenPointInsideWindow $script:Detail $cursor
 if(-not$insideMain -and -not$insideDetail){
  Trace-WidgetSwitch 'panel_closed_outside' '' ("widget=$script:AppVersion pid=$PID")
  Close-Detail
 }
}
function Get-WidgetMonitorWorkArea{
 try{
  $center=$Window.PointToScreen([Windows.Point]::new(([double]$Window.ActualWidth/2.0),([double]$Window.ActualHeight/2.0)))
  $screen=[System.Windows.Forms.Screen]::FromPoint((New-Object Drawing.Point([int]$center.X,[int]$center.Y)))
  $source=[Windows.PresentationSource]::FromVisual($Window)
  if($null-ne$source-and$null-ne$source.CompositionTarget){
   $toDip=$source.CompositionTarget.TransformFromDevice
   $topLeft=$toDip.Transform((New-Object Windows.Point($screen.WorkingArea.Left,$screen.WorkingArea.Top)))
   $bottomRight=$toDip.Transform((New-Object Windows.Point($screen.WorkingArea.Right,$screen.WorkingArea.Bottom)))
   return [pscustomobject]@{Left=$topLeft.X;Top=$topLeft.Y;Right=$bottomRight.X;Bottom=$bottomRight.Y}
  }
 }catch{}
 $fallback=[Windows.SystemParameters]::WorkArea
 return [pscustomobject]@{Left=$fallback.Left;Top=$fallback.Top;Right=$fallback.Right;Bottom=$fallback.Bottom}
}
function Close-WidgetNotice{
 if($null-ne$script:NoticeTimer){$script:NoticeTimer.Stop();$script:NoticeTimer=$null}
 if($null-ne$script:NoticeWindow){$script:NoticeWindow.Close();$script:NoticeWindow=$null}
}
function Hide-FromTaskSwitcher($w){try{if($null-eq$w){return};$h=(New-Object Windows.Interop.WindowInteropHelper($w)).Handle;if($h-eq[IntPtr]::Zero){return};$ex=[CompanionMouse]::GetWindowLong($h,-20);[CompanionMouse]::SetWindowLong($h,-20,($ex -bor 0x80))|Out-Null}catch{}}
function Show-WidgetNotice([string]$message,[double]$seconds=5,[string]$titleText='Codex Companion · 账号切换成功',[string]$accent='green'){
 Close-WidgetNotice
 $accentBrush=if($accent-eq'red'){$Red}elseif($accent-eq'yellow'){$Yellow}elseif($accent-eq'purple'){$CaretakerBadgeBg}else{$Green}
 $toast=New-Object Windows.Window
 $toast.WindowStyle='None';$toast.ResizeMode='NoResize';$toast.AllowsTransparency=$true
 $toast.Background=$Transparent;$toast.ShowInTaskbar=$false;$toast.ShowActivated=$false
 $toast.Topmost=$true;$toast.Width=360;$toast.SizeToContent='Height'
 $border=New-Object Windows.Controls.Border
 $border.Background=$Disc;$border.BorderBrush=$accentBrush;$border.BorderThickness=1;$border.CornerRadius=12;$border.Padding=16
 $stack=New-Object Windows.Controls.StackPanel
 $title=New-Object Windows.Controls.TextBlock
 $title.Text=$titleText;$title.Foreground=$accentBrush;$title.FontWeight='SemiBold';$title.FontSize=14
 $body=New-Object Windows.Controls.TextBlock
 $body.Text=$message;$body.Foreground=$White;$body.FontSize=13;$body.TextWrapping='Wrap';$body.Margin='0,8,0,0'
 $stack.Children.Add($title)|Out-Null;$stack.Children.Add($body)|Out-Null
 $border.Child=$stack;$toast.Content=$border
 $script:NoticeWindow=$toast
 if($SelfTest){$toast.Opacity=0}
 $toast.Show();$toast.UpdateLayout();Hide-FromTaskSwitcher $toast
 $area=Get-WidgetMonitorWorkArea
 $toast.Left=[Math]::Max($area.Left,$area.Right-$toast.ActualWidth-16)
 $toast.Top=[Math]::Max($area.Top,$area.Bottom-$toast.ActualHeight-16)
 $script:NoticeTimer=New-Object Windows.Threading.DispatcherTimer
 $script:NoticeTimer.Interval=[TimeSpan]::FromSeconds([Math]::Max(0.1,$seconds))
 $script:NoticeTimer.Add_Tick({Close-WidgetNotice});$script:NoticeTimer.Start()
}
# 同款右下角卡片式确认框（2026-12-15）：替代系统 MessageBox，延续底色/点缀色。
# 自测里不弹窗、直接返回 true，避免自动化被模态卡住。
function Show-WidgetConfirm([string]$message,[string]$titleText='Codex Companion',[string]$okText='确定',[string]$accent='green'){
 if($SelfTest){$script:WidgetConfirmResult=$true;return $true}
 $accentBrush=if($accent-eq'red'){$Red}elseif($accent-eq'yellow'){$Yellow}elseif($accent-eq'purple'){$CaretakerBadgeBg}else{$Green}
 $dlg=New-Object Windows.Window
 $dlg.WindowStyle='None';$dlg.ResizeMode='NoResize';$dlg.AllowsTransparency=$true
 $dlg.Background=$Transparent;$dlg.ShowInTaskbar=$false;$dlg.ShowActivated=$false
 $dlg.Topmost=$true;$dlg.Width=380;$dlg.SizeToContent='Height';$dlg.WindowStartupLocation='Manual'
 $border=New-Object Windows.Controls.Border
 $border.Background=$Disc;$border.BorderBrush=$accentBrush;$border.BorderThickness=1;$border.CornerRadius=12;$border.Padding=16
 $stack=New-Object Windows.Controls.StackPanel
 $title=New-Object Windows.Controls.TextBlock
 $title.Text=$titleText;$title.Foreground=$accentBrush;$title.FontWeight='SemiBold';$title.FontSize=14
 $body=New-Object Windows.Controls.TextBlock
 $body.Text=$message;$body.Foreground=$White;$body.FontSize=13;$body.TextWrapping='Wrap';$body.Margin='0,8,0,0'
 $row=New-Object Windows.Controls.StackPanel;$row.Orientation='Horizontal';$row.HorizontalAlignment='Right';$row.Margin='0,14,0,0'
 $btnOk=New-Object Windows.Controls.Button
 $btnOk.Content=$okText;$btnOk.Background=$accentBrush;$btnOk.Foreground=$Disc;$btnOk.FontWeight='SemiBold'
 $btnOk.Padding='14,6';$btnOk.Margin='0,0,8,0';$btnOk.BorderThickness=0;$btnOk.Cursor='Hand'
 $btnCancel=New-Object Windows.Controls.Button
 $btnCancel.Content='取消';$btnCancel.Background=$CardBrush;$btnCancel.Foreground=$White
 $btnCancel.Padding='14,6';$btnCancel.BorderThickness=0;$btnCancel.Cursor='Hand'
 $script:WidgetConfirmResult=$false
 $script:WidgetConfirmWindow=$dlg
 $btnOk.Add_Click({$script:WidgetConfirmResult=$true;$script:WidgetConfirmWindow.Close()})
 $btnCancel.Add_Click({$script:WidgetConfirmResult=$false;$script:WidgetConfirmWindow.Close()})
 $row.Children.Add($btnOk)|Out-Null;$row.Children.Add($btnCancel)|Out-Null
 $stack.Children.Add($title)|Out-Null;$stack.Children.Add($body)|Out-Null;$stack.Children.Add($row)|Out-Null
 $border.Child=$stack;$dlg.Content=$border
 $dlg.Add_Loaded({
  try{
   $area=Get-WidgetMonitorWorkArea
   $script:WidgetConfirmWindow.Left=[Math]::Max($area.Left,$area.Right-$script:WidgetConfirmWindow.ActualWidth-16)
   $script:WidgetConfirmWindow.Top=[Math]::Max($area.Top,$area.Bottom-$script:WidgetConfirmWindow.ActualHeight-16)
   Hide-FromTaskSwitcher $script:WidgetConfirmWindow
  }catch{}
 })
  $dlg.ShowDialog()|Out-Null
  return $script:WidgetConfirmResult
}
# 右键直接填数字的小输入框（2026-12-26）：用于「本次托管时长 / 到几点」和「保留额度百分比」，不用进完整页面。
function Show-WidgetInput([string]$message,[string]$defaultValue='',[string]$titleText='Codex Companion',[string]$hint=''){
 if($SelfTest){return $defaultValue}
 $dlg=New-Object Windows.Window
 $dlg.WindowStyle='None';$dlg.ResizeMode='NoResize';$dlg.AllowsTransparency=$true
 $dlg.Background=$Transparent;$dlg.ShowInTaskbar=$false;$dlg.ShowActivated=$false
 $dlg.Topmost=$true;$dlg.Width=380;$dlg.SizeToContent='Height';$dlg.WindowStartupLocation='Manual'
 $border=New-Object Windows.Controls.Border
 $border.Background=$Disc;$border.BorderBrush=$CaretakerBadgeBg;$border.BorderThickness=1;$border.CornerRadius=12;$border.Padding=16
 $stack=New-Object Windows.Controls.StackPanel
 $title=New-Object Windows.Controls.TextBlock
 $title.Text=$titleText;$title.Foreground=$CaretakerBadgeBg;$title.FontWeight='SemiBold';$title.FontSize=14
 $body=New-Object Windows.Controls.TextBlock
 $body.Text=$message;$body.Foreground=$White;$body.FontSize=13;$body.TextWrapping='Wrap';$body.Margin='0,8,0,0'
 $input=New-Object Windows.Controls.TextBox
 $input.Text=$defaultValue;$input.Foreground=$White;$input.Background=$CardBrush;$input.FontSize=14
 $input.Padding='8,6';$input.Margin='0,10,0,0';$input.BorderThickness=0
 if(-not[string]::IsNullOrWhiteSpace($hint)){
  $hintText=New-Object Windows.Controls.TextBlock
  $hintText.Text=$hint;$hintText.Foreground=$Muted;$hintText.FontSize=11;$hintText.TextWrapping='Wrap';$hintText.Margin='0,6,0,0'
  $stack.Children.Add($hintText)|Out-Null
 }
 $row=New-Object Windows.Controls.StackPanel;$row.Orientation='Horizontal';$row.HorizontalAlignment='Right';$row.Margin='0,14,0,0'
 $btnOk=New-Object Windows.Controls.Button
 $btnOk.Content='确定';$btnOk.Background=$CaretakerBadgeBg;$btnOk.Foreground=$Disc;$btnOk.FontWeight='SemiBold'
 $btnOk.Padding='14,6';$btnOk.Margin='0,0,8,0';$btnOk.BorderThickness=0;$btnOk.Cursor='Hand'
 $btnCancel=New-Object Windows.Controls.Button
 $btnCancel.Content='取消';$btnCancel.Background=$CardBrush;$btnCancel.Foreground=$White
 $btnCancel.Padding='14,6';$btnCancel.BorderThickness=0;$btnCancel.Cursor='Hand'
 $script:WidgetInputResult=$null
 $script:WidgetInputWindow=$dlg
 $btnOk.Add_Click({$script:WidgetInputResult=$input.Text;$script:WidgetInputWindow.Close()})
 $btnCancel.Add_Click({$script:WidgetInputResult=$null;$script:WidgetInputWindow.Close()})
 $input.Add_KeyDown({param($s,$e)if($e.Key-eq'Enter'){$script:WidgetInputResult=$input.Text;$script:WidgetInputWindow.Close()}elseif($e.Key-eq'Escape'){$script:WidgetInputResult=$null;$script:WidgetInputWindow.Close()}})
 $row.Children.Add($btnOk)|Out-Null;$row.Children.Add($btnCancel)|Out-Null
 $stack.Children.Add($title)|Out-Null;$stack.Children.Add($body)|Out-Null;$stack.Children.Add($input)|Out-Null;$stack.Children.Add($row)|Out-Null
 $border.Child=$stack;$dlg.Content=$border
 $dlg.Add_Loaded({
  try{
   $area=Get-WidgetMonitorWorkArea
   $script:WidgetInputWindow.Left=[Math]::Max($area.Left,$area.Right-$script:WidgetInputWindow.ActualWidth-16)
   $script:WidgetInputWindow.Top=[Math]::Max($area.Top,$area.Bottom-$script:WidgetInputWindow.ActualHeight-16)
   Hide-FromTaskSwitcher $script:WidgetInputWindow
   $input.Focus()|Out-Null;$input.SelectAll()
  }catch{}
 })
 $dlg.ShowDialog()|Out-Null
 return $script:WidgetInputResult
}
function Format-SessionLimitLabel($cfg){
 if($null-eq$cfg){return '不限制（全天）'}
 $min=0;$until=''
 if($cfg.PSObject.Properties['caretakerSessionLimitMinutes']){$min=[int]$cfg.caretakerSessionLimitMinutes}
 if($cfg.PSObject.Properties['caretakerSessionUntil']){$until=[string]$cfg.caretakerSessionUntil}
 if($min-gt 0){
  if($min%60-eq 0){return "$($min/60) 小时"}
  return "$min 分钟"
 }
 if(-not[string]::IsNullOrWhiteSpace($until)){return "到 $until"}
 return '不限制（全天）'
}
function Format-CaretakerRemaining([long]$endsAt){
 if($endsAt-le 0){return '全天'}
 $rem=[int][Math]::Ceiling(($endsAt-[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())/60000.0)
 if($rem-le 0){return '即将退出'}
 $h=[int][Math]::Floor($rem/60);$m=$rem%60
 if($h-gt 0){if($m-gt 0){return "还剩 ${h}小时${m}分"};return "还剩 ${h}小时"}
 return "还剩 ${m} 分"
}
function Update-Companion([switch]$Confirmed){
 if($script:Updating){
  # 后台正在更新时静默忽略；但如果上一次卡住超过 3 分钟，自动解锁，别让点击永远没反应。
  if($null-ne$script:UpdatingSince-and([DateTime]::UtcNow-$script:UpdatingSince).TotalMinutes-ge 3){$script:Updating=$false}else{return}
 }
 $info=$script:UpdateInfo
 if($null-eq$info-or-not$info.available){[Windows.MessageBox]::Show('当前已经是最新版本。','Codex Companion','OK','Information')|Out-Null;return}
 if($SelfTest){$script:UpdateButtonInvocations++;return}
 if(-not$info.canApply){
  [Windows.MessageBox]::Show("这次更新需要下载完整安装包。`n`n点确定打开下载页；装好后账号和设置都还在。",'Codex Companion','OK','Information')|Out-Null
  Start-Process 'https://github.com/Match-cj/codex-companion/releases/latest'
  return
 }
 $running=@(Get-RunningTasks $script:Status).Count
 $choice=[Windows.MessageBoxResult]::OK
 if(-not$Confirmed){
  $question=if($running-gt 0){"现在有 $running 个对话在运行，更新会重启软件并中断它们。`n`n确定现在更新到 v$($info.latest) 吗？"}else{"现在更新到 v$($info.latest) 吗？`n`n补丁只有几百 KB；更新时浮窗会短暂消失，装完自动回来。`n具体快慢取决于下载速度，网络慢时可能要几分钟。`n账号和设置都不受影响。"}
  $choice=[Windows.MessageBox]::Show($question,'更新 Codex Companion',[Windows.MessageBoxButton]::OKCancel,[Windows.MessageBoxImage]::Question)
 }
 if($choice-ne[Windows.MessageBoxResult]::OK){return}
 $script:Updating=$true;$script:UpdatingSince=[DateTime]::UtcNow
 if($null-ne$script:UpdateBadge){$script:UpdateBadge.Visibility='Collapsed'}
 try{
  Close-Detail -Force
  Show-WidgetNotice "正在更新到 v$($info.latest)，装完会自动回来（网络慢时可能要几分钟）…" 25
  Invoke-RestMethod "http://127.0.0.1:$script:Port/api/update/apply" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 180|Out-Null
 }catch{
  $script:Updating=$false
  $reason=Get-ApiErrorMessage $_
  $logPath=[IO.Path]::Combine($env:APPDATA,'CodexCompanion','update.log')
  Restore-UpdateBadge
  [Windows.MessageBox]::Show("更新没有完成：`n$reason`n`n当前版本仍可正常使用，软件会自动重试；也可以点右上角小圆点再试。`n`n更新日志：$logPath",'Codex Companion','OK','Error')|Out-Null
 }
}
function Switch-WidgetAccount($accountId,$accountName){
 if($SelfTest){$script:SwitchButtonInvocations++;return}
 Trace-WidgetSwitch 'gesture_received' $accountName ("widget=$script:AppVersion pid=$PID")
 if($script:SwitchInProgress){Trace-WidgetSwitch 'ignored_busy' $accountName;return}
 $script:SwitchInProgress=$true
 try{
  $ErrorActionPreference='Stop'
  $state=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/codex/status" -TimeoutSec 8
  $desktopText=if($state.running){'检测到 ChatGPT/Codex 正在运行；确认后会先将它关闭，切换成功再自动重新打开。'}else{'确认后会切换账号，并自动打开 ChatGPT/Codex。'}
  Trace-WidgetSwitch 'confirmation_shown' $accountName
  $choice=$false
  $script:ModalInProgress=$true
  try{
   $choice=Show-WidgetConfirm "确定切换到【${accountName}】吗？`n`n$desktopText`n`n点「确认切换」继续，点「取消」不会切换。" '确认切换账号' '确认切换' 'yellow'
   Trace-WidgetSwitch 'confirmation_result' $accountName ("result=$choice value=$([int]$choice) type=$($choice.GetType().FullName) widget=$script:AppVersion pid=$PID")
  }finally{$script:ModalInProgress=$false}
  if(-not $choice){Trace-WidgetSwitch 'confirmation_cancelled' $accountName ([string]$choice);return}
  Trace-WidgetSwitch 'request_started' $accountName
  [Windows.Input.Mouse]::OverrideCursor=[Windows.Input.Cursors]::Wait
  $payload=@{id=$accountId;closeCodex=$true;source='widget'}|ConvertTo-Json -Compress
  $result=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/accounts/switch" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 90
  Trace-WidgetSwitch 'request_response' $accountName ([string]$result.message)
  if($result.ok -ne $true){throw '后台没有确认账号切换成功。'}
  if([string]$result.activeAccountId -ne [string]$accountId){throw "切换后校验失败：当前账号没有改变。请打开网页查看详细状态。"}
  Trace-WidgetSwitch 'validation_success' $accountName
  Close-Detail -Force
  Update-Widget
  Show-WidgetNotice ([string]$result.message)
 }catch{
  Trace-WidgetSwitch 'failed' $accountName (Get-ApiErrorMessage $_)
  $script:ModalInProgress=$true
  try{Show-WidgetNotice "账号切换失败：`n$(Get-ApiErrorMessage $_)" 12 'Codex Companion' 'red'}finally{$script:ModalInProgress=$false}
 }finally{$script:SwitchInProgress=$false;[Windows.Input.Mouse]::OverrideCursor=$null;Ensure-WidgetTopmost}
}
function Format-WindowClock($seconds){try{[DateTimeOffset]::FromUnixTimeSeconds([int64]$seconds).ToLocalTime().ToString('HH:mm')}catch{''}}
function Get-WindowTooltip($a,$prefix){
 try{
  # 事实层含带日期的起止时间、机制说明，以及 0% 时的一句人话。
  $f=$a.quotaFacts.$prefix;if($null-ne$f-and$f.windowText){return [string]$f.windowText}
  $reset=[int64]$a.usage.($prefix+'_resets_at');if($reset-le 0){return ''}
  $mins=if($prefix-eq'primary'){300}else{10080}
  $raw=$a.usage.($prefix+'_window_minutes');if($null-ne$raw-and[int]$raw-gt 0){$mins=[int]$raw}
  $start=$reset-$mins*60
  $label=if($prefix-eq'primary'){'5 小时'}else{'周'}
  return "$label窗口 $(Format-WindowClock $start) 开始 · $(Format-WindowClock $reset) 重置`n固定窗口：期间的请求不会改变重置时间`n窗口空闲时不倒计时，第一次请求才开始计时"
 }catch{return ''}
}
# 5 小时窗口由「第一次请求」开启：窗口空闲时压根没有倒计时在跑，用一次才开始
# 倒数 5 小时；窗口一旦开始，期间再发多少请求也不会提前/推迟重置，此时预热只会白耗额度。
function Get-WarmupAdvice($a){
 $advice=[pscustomobject]@{Skip=$false;Text='';Menu='预热 5 小时额度'}
 if($null-eq$a){return $advice}
 try{
  $now=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $reset=[int64]0;if($null-ne$a.usage.primary_resets_at){$reset=[int64]$a.usage.primary_resets_at}
  $mins=300;$rawMins=$a.usage.primary_window_minutes;if($null-ne$rawMins-and[int]$rawMins-gt 0){$mins=[int]$rawMins}
  $start=$reset-$mins*60
  $used=-1;if($null-ne$a.usage.primary_used_percent){$used=[int]$a.usage.primary_used_percent}
  $week=-1;if($null-ne$a.usage.secondary_used_percent){$week=[int]$a.usage.secondary_used_percent}
  if($week-ge 100){$advice.Skip=$true;$advice.Text='周额度已用完，预热已跳过（没消耗额度）。';$advice.Menu='周额度已用完 · 无法预热';return $advice}
  if(-not[string]::IsNullOrWhiteSpace([string]$a.usage.error)){$advice.Skip=$true;$advice.Text='额度暂时读不到，预热已跳过；请先刷新额度再试。';$advice.Menu='额度读不到 · 请刷新';return $advice}
  if($reset-gt$now){
   # 额度满格却还显示一个将来的重置时间＝上个窗口留下的旧值。空账号本来不倒计时，
   # 这种情况绝不能置灰跳过，否则用户点预热就像「没生效」（2026-11-11 08:40 实测）。
   if($used-le 0){
    $advice.Skip=$false
    $advice.Text="额度是满的，但界面上还留着一个旧的窗口时间（$(Format-WindowClock $reset) 重置）。`n空账号本来不倒计时；点预热会真的发一次最小请求，并核对窗口有没有从现在开始。"
    $advice.Menu='额度满格 · 点预热核对窗口'
    return $advice
   }
   $advice.Skip=$true
   $advice.Text="5 小时窗口 $(Format-WindowClock $start) 开始 · $(Format-WindowClock $reset) 重置。`n预热不能提前重置，已跳过（没消耗额度）。"
   $advice.Menu="5 小时窗口 $(Format-WindowClock $reset) 重置 · 无需预热"
   if($used-ge 100){$advice.Text="5 小时额度已用完，$(Format-WindowClock $reset) 重置。`n预热发不出去，已跳过（没消耗额度）。"}
   return $advice
  }
 }catch{}
 # 窗口空闲：不置灰，并把「预热到底会做什么」写在菜单上，让人一眼看懂。
 $advice.Menu='现在没有计时窗口 · 点预热开始 5 小时'
 $advice.Text='这个账号现在没有在计时的 5 小时窗口；不用就一直不开始，点预热会用一次额度并从现在开始倒数 5 小时。'
 return $advice
}
function Warmup-WidgetAccount($accountId,$accountName){
 $tag=[string]$accountName
 if($script:WarmupInProgress){Trace-WidgetSwitch 'warmup_ignored_busy' $tag;return}
 if($SelfTest){return}
 Trace-WidgetSwitch 'warmup_menu_clicked' $tag ("widget=$script:AppVersion pid=$PID")
 $status=$script:Status;if($null-eq$status){$status=Get-Status}
 $target=$null
 if($null-ne$status){$target=@($status.accounts|Where-Object{[string]$_.id-eq[string]$accountId})|Select-Object -First 1}
 $advice=Get-WarmupAdvice $target
 if($advice.Skip){
  Trace-WidgetSwitch 'warmup_skipped_by_advice' $tag ([string]$advice.Text)
  $script:ModalInProgress=$true
  try{Show-WidgetNotice ([string]$advice.Text) 8 '预热已跳过' 'yellow'}
  finally{$script:ModalInProgress=$false}
  return
 }
 $script:WarmupInProgress=$true
 try{
  Trace-WidgetSwitch 'warmup_confirm_shown' $tag ("menu=$($advice.Menu)")
  # 模态期间必须挡住全局鼠标钩子：否则在确认框上点「是」会被 OutsideTimer 当成面板外点击，
  # 触发 Close-Detail 连带把 MessageBox 打成 No（2026-12-05 16:02 实测，trace 同秒留痕）。
  $script:ModalInProgress=$true
  $choice=Show-WidgetConfirm "确定预热【${accountName}】吗？`n`n$($advice.Text)`n`n会消耗极少量额度；预热后会核对 5 小时窗口有没有真的从现在开始，不会假装成功。" '确认预热额度' '开始预热' 'green'
  Trace-WidgetSwitch 'warmup_confirm_result' $tag ("result=$choice value=$([int]$choice) type=$($choice.GetType().FullName)")
  $script:ModalInProgress=$false
  if(-not $choice){Trace-WidgetSwitch 'warmup_cancelled' $tag ([string]$choice);return}
  [Windows.Input.Mouse]::OverrideCursor=[Windows.Input.Cursors]::Wait
  $payload=@{id=$accountId;confirm=$true}|ConvertTo-Json -Compress
  # 后台最长要等 Codex 210 秒。旧版在 UI 线程同步等，实测 14 秒把窗口卡成「未响应」。
  # 改成后台 runspace 发请求，UI 线程只用 DispatcherTimer 轮询，全程保持响应。
  Trace-WidgetSwitch 'warmup_request_started' $tag ([string]$payload)
  $ps=[powershell]::Create()
  [void]$ps.AddScript({
   param($port,$body)
   $ErrorActionPreference='Stop'
   Invoke-RestMethod "http://127.0.0.1:$port/api/accounts/warmup" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 240
  }).AddArgument([int]$script:Port).AddArgument([string]$payload)
  $script:WarmupJob=@{PowerShell=$ps;Async=$ps.BeginInvoke();Tag=$tag}
  Trace-WidgetSwitch 'warmup_async_started' $tag 'ui_thread_free'
  if($null-eq$script:WarmupPollTimer){
   $script:WarmupPollTimer=New-Object Windows.Threading.DispatcherTimer
   $script:WarmupPollTimer.Interval=[TimeSpan]::FromMilliseconds(250)
   $script:WarmupPollTimer.Add_Tick({Complete-WarmupJob})
  }
  $script:WarmupPollTimer.Start()
 }catch{
  $err=Get-ApiErrorMessage $_
  Trace-WidgetSwitch 'warmup_failed' $tag $err
  $log='';if($null-ne$script:Status-and$script:Status.PSObject.Properties['warmupLogPath']){$log=[string]$script:Status.warmupLogPath}
  $extra=if($log){"`n`n日志：$log"}else{''}
  $script:ModalInProgress=$true
  Show-WidgetNotice "额度预热失败：`n$err$extra" 12 'Codex Companion' 'red'
 }finally{
  # 异步已发起时由 Complete-WarmupJob 负责解锁；只有同步失败才在这里收尾。
  if($null-eq$script:WarmupJob){$script:WarmupInProgress=$false}
  $script:ModalInProgress=$false
  [Windows.Input.Mouse]::OverrideCursor=$null
 }
}
function Complete-WarmupJob{
 $job=$script:WarmupJob
 if($null-eq$job){if($null-ne$script:WarmupPollTimer){$script:WarmupPollTimer.Stop()};return}
 if(-not $job.Async.IsCompleted){return}
 $script:WarmupPollTimer.Stop()
 $script:WarmupJob=$null
 $result=$null;$err=''
 try{
  $out=$job.PowerShell.EndInvoke($job.Async)
  if($job.PowerShell.Streams.Error.Count-gt0){$err=($job.PowerShell.Streams.Error|ForEach-Object{[string]$_.Exception.Message}) -join '; '}
  if($out -and $out.Count-gt0){$result=$out[0]}
 }catch{$err=$_.Exception.Message}
 finally{$job.PowerShell.Dispose()}
 try{
  if($result-and-not $err){
   Trace-WidgetSwitch 'warmup_request_response' $job.Tag ("ok=$($result.ok) skipped=$($result.skipped) started=$($result.started) reason=$($result.reason) msg=$($result.message)")
   Update-Widget
   $msg=[string]$result.message
   if($null-ne$result.logPath-and$result.ok-ne$true){$msg="$msg`n`n日志：$($result.logPath)"}
   $script:ModalInProgress=$true
   if($result.ok-eq$false){Show-WidgetNotice $msg 12 '预热没有成功' 'red'}
   elseif($result.skipped-eq$true){Show-WidgetNotice $msg 10 '预热已跳过' 'yellow'}
   else{Show-WidgetNotice $msg 10 '预热成功' 'green'}
  }else{
   if(-not $err){$err='预热请求没有返回结果'}
   Trace-WidgetSwitch 'warmup_failed' $job.Tag $err
   $log='';if($null-ne$script:Status-and$script:Status.PSObject.Properties['warmupLogPath']){$log=[string]$script:Status.warmupLogPath}
   $extra=if($log){"`n`n日志：$log"}else{''}
   $script:ModalInProgress=$true
   Show-WidgetNotice "额度预热失败：`n$err$extra" 12 'Codex Companion' 'red'
  }
 }finally{$script:ModalInProgress=$false;$script:WarmupInProgress=$false;[Windows.Input.Mouse]::OverrideCursor=$null}
}
function New-DetailBody($status){
 $accounts=Get-DisplayAccounts $status
 $outer=New-Object Windows.Controls.Border;$outer.Background=$Disc;$outer.CornerRadius=12;$outer.Padding=9;$stack=New-Object Windows.Controls.StackPanel;$outer.Child=$stack
 $topRow=New-Object Windows.Controls.Grid;$topRow.Margin='2,0,0,7'
 $col1=New-Object Windows.Controls.ColumnDefinition;$col1.Width='*'
 $col2=New-Object Windows.Controls.ColumnDefinition;$col2.Width='Auto'
 $col3=New-Object Windows.Controls.ColumnDefinition;$col3.Width='Auto'
 $topRow.ColumnDefinitions.Add($col1);$topRow.ColumnDefinitions.Add($col2);$topRow.ColumnDefinitions.Add($col3)
 $runningCount=@(Get-RunningTasks $status).Count
 $runningColor=if($runningCount-gt 0){$Green}else{$Muted};$runningText=New-Text "运行中对话：$runningCount（含自动接管）" 11 $runningColor -bold
 [Windows.Controls.Grid]::SetColumn($runningText,0);$topRow.Children.Add($runningText)|Out-Null
 $refreshing=($null-ne$status.quotaRefresh)-and[bool]$status.quotaRefresh.running
 $refreshCaption=if($refreshing){'↻ 刷新中…'}else{'↻'}
 $refreshBrush=if($refreshing){$Yellow}else{$Muted}
 $timeCaption=if($script:TimeMode-eq'absolute'){'时刻 ▾'}else{'剩余 ▾'}
 $timeLabel=New-Text $timeCaption 10 $Muted
 $timeLabel.VerticalAlignment='Center';$timeLabel.Margin='8,0,0,0'
 $timeLabel.Cursor=[Windows.Input.Cursors]::Hand;$timeLabel.ToolTip='点一下切换：还剩多久 / 具体几点重置'
 [Windows.Controls.Grid]::SetColumn($timeLabel,1);$topRow.Children.Add($timeLabel)|Out-Null
 $script:TimeChipLabel=$timeLabel
 $toggleTimeHandler={param($sender,$eventArgs)
  $eventArgs.Handled=$true
  $script:TimeMode=if($script:TimeMode-eq'absolute'){'remaining'}else{'absolute'}
  # 只换内容不关窗；锁 2 秒，别让定时刷新把刚点过的标签立刻换掉。
  $script:DetailGuardUntil=[DateTime]::UtcNow.AddSeconds(2)
  Refresh-Detail
 }
 $timeLabel.Add_PreviewMouseLeftButtonDown($toggleTimeHandler)
 if($SelfTest){$script:TestTimeChip=$timeLabel;$script:TestTimeChipHandler=$toggleTimeHandler}
 $refreshLabel=New-Text $refreshCaption 12 $refreshBrush -bold
 $refreshLabel.HorizontalAlignment='Right';$refreshLabel.VerticalAlignment='Center';$refreshLabel.Margin='8,0,2,0'
 $refreshLabel.Cursor=[Windows.Input.Cursors]::Hand;$refreshLabel.ToolTip='点一下获取最新额度'
 [Windows.Controls.Grid]::SetColumn($refreshLabel,2);$topRow.Children.Add($refreshLabel)|Out-Null
 $script:DetailRefreshLabel=$refreshLabel
 $refreshLabel.Add_PreviewMouseLeftButtonDown({param($sender,$eventArgs)$eventArgs.Handled=$true;$script:DetailGuardUntil=[DateTime]::UtcNow.AddSeconds(2);$sender.Text='↻ 刷新中…';Request-QuotaRefresh})
 $stack.Children.Add($topRow)|Out-Null
 if($null-ne$script:UpdateInfo-and[bool]$script:UpdateInfo.available){
  $updateCard=New-Object Windows.Controls.Border;$updateCard.Background=$CardBrush;$updateCard.CornerRadius=7;$updateCard.Padding='10,7';$updateCard.Margin='0,0,0,7'
  $updateCard.BorderBrush=$UpdateBadgeBg;$updateCard.BorderThickness=1;$updateCard.Cursor=[Windows.Input.Cursors]::Hand;$updateCard.ToolTip='点这里更新并重启'
  $updateText=New-Text ("● 有新版本 v$($script:UpdateInfo.latest)（当前 v$script:AppVersion）· 点这里更新") 12 $UpdateBadgeFg -bold
  $updateText.TextWrapping='Wrap'
  $updateCard.Child=$updateText
  $updateCard.Add_PreviewMouseLeftButtonDown({param($sender,$eventArgs)$eventArgs.Handled=$true;Update-Companion})
  $stack.Children.Add($updateCard)|Out-Null;$script:UpdateCardsBuilt++
 }
 $dsCardView=Get-DeepSeekView $status
 if($null-ne$dsCardView){
  $dsCard=New-Object Windows.Controls.Border;$dsCard.Background=$CardBrush;$dsCard.CornerRadius=7;$dsCard.Padding='10,7';$dsCard.Margin='0,0,0,7'
  $dsStack=New-Object Windows.Controls.StackPanel;$dsCard.Child=$dsStack
  $dsHead=New-Object Windows.Controls.Grid
  $dsHeadCol1=New-Object Windows.Controls.ColumnDefinition;$dsHeadCol1.Width=[Windows.GridLength]::Auto
  $dsHeadCol2=New-Object Windows.Controls.ColumnDefinition;$dsHeadCol2.Width=[Windows.GridLength]::Star
  $dsHead.ColumnDefinitions.Add($dsHeadCol1);$dsHead.ColumnDefinitions.Add($dsHeadCol2)
  $dsLeft=New-Object Windows.Controls.StackPanel;$dsLeft.Orientation='Horizontal'
  $dsDotColor=if($dsCardView.Active){$Green}else{$Muted}
  $dsDot=New-Text '●' 10 $dsDotColor;$dsDot.VerticalAlignment='Center';$dsDot.Margin='0,0,4,0'
  $dsTitle=New-Text 'DeepSeek' 12 $White -bold;$dsTitle.VerticalAlignment='Center'
  $dsLeft.Children.Add($dsDot)|Out-Null;$dsLeft.Children.Add($dsTitle)|Out-Null
  [Windows.Controls.Grid]::SetColumn($dsLeft,0);$dsHead.Children.Add($dsLeft)|Out-Null
  if($dsCardView.Active){
   $dsFlag=New-Text '● 按量计费' 10 $Green;$dsFlag.HorizontalAlignment='Right';$dsFlag.VerticalAlignment='Center'
   $dsFlag.ToolTip='当前用 DeepSeek 按量计费：官方双号额度不会被消耗，官方额度刷新与托管照常运行。'
   [Windows.Controls.Grid]::SetColumn($dsFlag,1);$dsHead.Children.Add($dsFlag)|Out-Null
  }
  $dsStack.Children.Add($dsHead)|Out-Null
  if($dsCardView.HasBalance){
   $dsColor=if($dsCardView.Tone-eq'red'){$Red}elseif($dsCardView.Tone-eq'yellow'){$Yellow}else{if($dsCardView.Tone-eq'green'){$Green}else{$White}}
   $dsRow=New-Object Windows.Controls.Grid
   $dsRowCol1=New-Object Windows.Controls.ColumnDefinition;$dsRowCol1.Width=[Windows.GridLength]::Auto
   $dsRowCol2=New-Object Windows.Controls.ColumnDefinition;$dsRowCol2.Width=[Windows.GridLength]::Star
   $dsRow.ColumnDefinitions.Add($dsRowCol1);$dsRow.ColumnDefinitions.Add($dsRowCol2)
   $dsBalance=New-Text ('¥{0:0.00}' -f $dsCardView.Total) 18 $dsColor -bold
   $dsBalance.VerticalAlignment='Center';[Windows.Controls.Grid]::SetColumn($dsBalance,0);$dsRow.Children.Add($dsBalance)|Out-Null
   $dsTodayText=if($dsCardView.Today-gt 0){'今日 -¥'+$dsCardView.Today.ToString('0.00')}else{'今日 ¥0.00'}
   $dsToday=New-Text $dsTodayText 10 $Muted
   $dsToday.HorizontalAlignment='Right';$dsToday.VerticalAlignment='Center';$dsToday.ToolTip='今天的 DeepSeek 实际花费（按余额变动估算，充值不计入）'
   [Windows.Controls.Grid]::SetColumn($dsToday,1);$dsRow.Children.Add($dsToday)|Out-Null
   $dsRow.Margin='0,4,0,0';$dsStack.Children.Add($dsRow)|Out-Null
   if($dsCardView.LastAt-gt 0){
    $dsLast=New-Text ('⏱ '+(Format-LastUsed $dsCardView.LastAt)+' · '+(Format-TokenShort $dsCardView.LastTokens)+' tok') 10 $Muted
   }else{
    $dsLast=New-Text '⏱ 暂无使用记录' 10 $Muted
   }
   $dsLast.Margin='0,3,0,0';$dsLast.ToolTip='上次使用 DeepSeek 的时间 · 那一次消耗的 tokens';$dsStack.Children.Add($dsLast)|Out-Null
   if($dsCardView.Error){
    $dsWarn=New-Text '⚠ 余额刷新失败' 10 $Yellow;$dsWarn.Margin='0,3,0,0';$dsWarn.ToolTip="余额刷新失败：$($dsCardView.Error)（显示上次读到的余额）"
    $dsStack.Children.Add($dsWarn)|Out-Null
   }
  }else{
   $dsErrText=if($dsCardView.Error){'⚠ 余额读取失败'}else{'⚠ 余额暂未取到，稍后自动重试'}
   $dsErr=New-Text $dsErrText 10 $Yellow;$dsErr.Margin='0,4,0,0'
   if($dsCardView.Error){$dsErr.ToolTip=[string]$dsCardView.Error}
   $dsStack.Children.Add($dsErr)|Out-Null
  }
  $dsTipNote=if($dsCardView.Active){'DeepSeek 按量计费中：官方双号额度没被消耗，官方额度驱动的自动切号/预热/额度恢复续跑已暂停；切回官方模型后自动恢复。'}else{'当前用官方账号；官方额度用尽时可以切到 DeepSeek API（余额独立、按量计费）。'}
  if($dsCardView.HasBalance){
   $dsCard.ToolTip=("DeepSeek 余额 ¥$($dsCardView.Total.ToString('0.00')) · 今日花费 ¥$($dsCardView.Today.ToString('0.00'))`n近 7 天本机用量 $(Format-TokenShort $dsCardView.Tokens) tokens`n$dsTipNote")
  }else{$dsCard.ToolTip=$dsTipNote}
  $stack.Children.Add($dsCard)|Out-Null
 }
 foreach($a in $accounts){
  $card=New-Object Windows.Controls.Border;$card.Background=$CardBrush;$card.CornerRadius=7;$card.Padding='10,7';$card.Margin='0,0,0,7'
  $content=New-Object Windows.Controls.StackPanel;$card.Child=$content
  $head=New-Object Windows.Controls.StackPanel;$head.Orientation='Horizontal'
  $badge=New-PlanBadge $a.plan_type;$head.Children.Add($badge)|Out-Null
  $shownName=if([string]::IsNullOrWhiteSpace([string]$a.display_name)){[string]$a.name}else{[string]$a.display_name}
  $nc=if($a.is_active){$Green}else{$White};$prefix=if($a.is_active){'● '}else{''};$name=New-Text ($prefix+$shownName) 12 $nc -bold;if(-not[string]::IsNullOrWhiteSpace([string]$a.alias)){$name.ToolTip=[string]$a.name};$head.Children.Add($name)|Out-Null;$content.Children.Add($head)|Out-Null
  $loginExpired=Test-LoginExpired $a
  if($loginExpired){$warning=New-Text '登录已失效 · 请在网页重新登录' 11 $Red -bold;$warning.Margin='0,5,0,2';$content.Children.Add($warning)|Out-Null;$script:LoginExpiredCardsBuilt++}
  elseif(-not[string]::IsNullOrWhiteSpace([string]$a.usage.error)){$netLabel='';if($null-ne$status-and$null-ne$status.networkHealth){$netLabel=[string]$status.networkHealth.label};$warning=New-Text (Get-FriendlyUsageError $a.usage.error $netLabel) 11 $Red -bold;$warning.Margin='0,5,0,2';$warning.TextWrapping='Wrap';$content.Children.Add($warning)|Out-Null}
  $five=if($loginExpired){$null}else{Get-Remaining $a 'primary'};$week=if($loginExpired){$null}else{Get-Remaining $a 'secondary'}
  $quotaGrid=New-Object Windows.Controls.Grid;$quotaGrid.Width=390;$quotaGrid.Margin='0,2,0,0'
  $col1=New-Object Windows.Controls.ColumnDefinition;$col1.Width=195
  $col2=New-Object Windows.Controls.ColumnDefinition;$col2.Width=195
  $quotaGrid.ColumnDefinitions.Add($col1);$quotaGrid.ColumnDefinitions.Add($col2)
  if($null-ne$five-and$null-ne$week){
   $fiveBox=New-Quota '5h' $five (Get-QuotaCaption $a 'primary') 188
   $weekBox=New-Quota '7d' $week (Get-QuotaCaption $a 'secondary') 188
   $fiveBox.ToolTip=Get-WindowTooltip $a 'primary';$weekBox.ToolTip=Get-WindowTooltip $a 'secondary'
   [Windows.Controls.Grid]::SetColumn($fiveBox,0);[Windows.Controls.Grid]::SetColumn($weekBox,1)
   $quotaGrid.Children.Add($fiveBox)|Out-Null;$quotaGrid.Children.Add($weekBox)|Out-Null
  }elseif($null-ne$five){
   $fiveBox=New-Quota '5h' $five (Get-QuotaCaption $a 'primary') 390
   $fiveBox.ToolTip=Get-WindowTooltip $a 'primary'
   [Windows.Controls.Grid]::SetColumnSpan($fiveBox,2);$quotaGrid.Children.Add($fiveBox)|Out-Null
  }elseif($null-ne$week){
   $weekBox=New-Quota '7d' $week (Get-QuotaCaption $a 'secondary') 390
   $weekBox.ToolTip=Get-WindowTooltip $a 'secondary'
   [Windows.Controls.Grid]::SetColumnSpan($weekBox,2);$quotaGrid.Children.Add($weekBox)|Out-Null
  }
  if($null-ne$five-or$null-ne$week){$content.Children.Add($quotaGrid)|Out-Null}
  # 只在 0% 时补一句客观说明；不比较两个重置点、不提醒、不建议、不加颜色。
  $factLines=@()
  try{
   $note=[string]$a.quotaFacts.primary.zeroNote
   if([string]::IsNullOrWhiteSpace($note)){$note=[string]$a.quotaFacts.secondary.zeroNote}
   if(-not[string]::IsNullOrWhiteSpace($note)){$factLines+=$note}
  }catch{}
  if($factLines.Count-gt 0){
   $fact=New-Text ($factLines -join "`n") 10 $Muted
   $fact.Margin='0,4,0,0';$fact.MaxWidth=390;$fact.TextWrapping='Wrap'
   $content.Children.Add($fact)|Out-Null
  }
  $count=if($null-ne$a.reset_count){$a.reset_count}else{'--'}
  $reset=New-Object Windows.Controls.StackPanel;$reset.Orientation='Horizontal';$reset.Margin='0,5,0,0'
  $reset.Children.Add((New-QuotaIcon 'reset'))|Out-Null
  $reset.Children.Add((New-Text "$count  ·  到期 $(Get-Expiry $a)$(Get-PlanExpiryText $a)" 10 $Muted))|Out-Null
  if(-not$loginExpired){$content.Children.Add($reset)|Out-Null}
  $cardMenu=New-Object Windows.Controls.ContextMenu
  $warmItem=New-Object Windows.Controls.MenuItem;$warmItem.Header='预热 5 小时额度';$warmItem.Tag=@{Id=[string]$a.id;Name=[string]$shownName}
  if($loginExpired){$warmItem.IsEnabled=$false;$warmItem.Header='登录已失效，请先在网页重新登录'}
  else{
   $advice=Get-WarmupAdvice $a
   if($advice.Skip){$warmItem.IsEnabled=$false;$warmItem.Header=$advice.Menu;$warmItem.ToolTip=$advice.Text}else{$warmItem.Header=$advice.Menu;$warmItem.ToolTip=$advice.Text}
  }
  $warmItem.Add_Click({param($sender,$eventArgs) Warmup-WidgetAccount ([string]$sender.Tag.Id) ([string]$sender.Tag.Name)})
  $cardMenu.Items.Add($warmItem)|Out-Null;$cardMenu.Add_Opened({$script:MenuOpen=$true});$cardMenu.Add_Closed({$script:MenuOpen=$false});$card.ContextMenu=$cardMenu
  if((-not$a.is_active)-and(-not$loginExpired)){
    $card.Cursor=[Windows.Input.Cursors]::Hand;$card.ToolTip="双击切换到 $shownName"
    $card.Tag=@{Id=[string]$a.id;Name=[string]$shownName}
   $switchHandler={param($sender,$eventArgs)
    # 第一下就把面板锁住：刷新结果在这几秒内不能换内容，否则第二次点击会落到新卡片上、双击永远凑不齐。
    $script:DetailGuardUntil=[DateTime]::UtcNow.AddSeconds(3)
    Trace-WidgetSwitch ("mouse_down_"+[string]$eventArgs.ClickCount) ([string]$sender.Tag.Name)
    if($eventArgs.ClickCount-lt 2){return}
    $eventArgs.Handled=$true
    Switch-WidgetAccount ([string]$sender.Tag.Id) ([string]$sender.Tag.Name)
   }
   $card.Add_PreviewMouseLeftButtonDown($switchHandler)
   if($SelfTest){$script:TestSwitchCard=$card;$script:TestSwitchHandler=$switchHandler}
   $script:SwitchableCardsBuilt++
   $script:SwitchGestureCardsBuilt++
  }
  $stack.Children.Add($card)|Out-Null
 }
 $stack.Measure([Windows.Size]::new(402,[double]::PositiveInfinity))
 return [pscustomobject]@{Outer=$outer;Height=$stack.DesiredSize.Height+18}
}
function Show-Detail{
 if($null-ne$script:Detail){Close-Detail;return};if(([DateTime]::UtcNow-$script:DetailClosedAt).TotalMilliseconds-lt 250){return};$script:Status=Get-Status
 $d=New-Object Windows.Window;$script:Detail=$d;$d.Width=430;$d.WindowStyle='None';$d.ResizeMode='NoResize';$d.AllowsTransparency=$true;$d.Background=$Transparent;$d.Topmost=$true;$d.ShowInTaskbar=$false;$d.ShowActivated=$true;$d.UseLayoutRounding=$true;$d.SnapsToDevicePixels=$true
 $body=New-DetailBody $script:Status;$d.Content=$body.Outer
 # 面板内任意一次点击都锁住 2 秒：刷新完成不能在这期间换内容，双击切换才不会被拆散。
 $d.Add_PreviewMouseLeftButtonDown({$script:DetailGuardUntil=[DateTime]::UtcNow.AddSeconds(2)})
 $d.Add_Closed({if($script:Detail-eq$d){$script:Detail=$null;$script:DetailRefreshLabel=$null;$script:DetailClosedAt=[DateTime]::UtcNow}})
 $d.Height=[Math]::Max(80,$body.Height)
 $work=Get-WidgetMonitorWorkArea;$left=$Window.Left+(($Window.ActualWidth-$d.Width)/2);$left=[Math]::Max($work.Left+4,[Math]::Min($left,$work.Right-$d.Width-4));$below=$Window.Top+$Window.ActualHeight+6;$top=if(($below+$d.Height)-le$work.Bottom){$below}else{$Window.Top-$d.Height-6};$d.Left=$left;$d.Top=[Math]::Max($work.Top+4,[Math]::Min($top,$work.Bottom-$d.Height-4));if($SelfTest){$d.Opacity=0};$d.Show();Hide-FromTaskSwitcher $d
}
$Window.Add_Closed({Close-WidgetNotice})
if($SelfTest){
 $Error.Clear()
 $Window.Opacity=0;$Window.Show();$Window.UpdateLayout();Hide-FromTaskSwitcher $Window
 $testHandle=(New-Object Windows.Interop.WindowInteropHelper($Window)).Handle
 [CompanionMouse]::SetWindowPos($testHandle,[IntPtr]::new(-2),0,0,0,0,0x13)|Out-Null
 $foregroundBefore=[CompanionMouse]::GetForegroundWindow()
 Ensure-WidgetTopmost
 $topmostRestored=([CompanionMouse]::GetWindowLong($testHandle,-20)-band 8)-ne 0
 $noFocusSteal=$foregroundBefore-eq[CompanionMouse]::GetForegroundWindow()
 Update-Widget
 $badgeHiddenWithoutUpdate=($script:UpdateBadge.Visibility-eq'Collapsed')
 Update-UpdateBadge ([pscustomobject]@{version=$script:AppVersion;update=[pscustomobject]@{available=$true;latest='99.0.0';canApply=$true;mode='auto'}})
 $badgeShownWithUpdate=($script:UpdateBadge.Visibility-eq'Visible')
 if($null-ne$script:TestUpdateHandler){& $script:TestUpdateHandler $script:UpdateBadge ([pscustomobject]@{Handled=$false})}
 $badgeClickInvocations=$script:UpdateButtonInvocations
 # 托管中（2026-12-17）：中间数字换成机器人🤖；关掉后必须恢复成数字和原字号/字体。
 $numberBeforeCaretaker=[string]$Number.Text
 Update-CaretakerIndicator ([pscustomobject]@{config=[pscustomobject]@{caretakerActive=$true}})
 $caretakerCenterShown=($Number.Text-eq[string]$CaretakerRobot-and$Number.FontSize-ge 28)
 # 用真实刷新路径恢复：自检状态里没有 caretakerActive，Update-Widget 必须把数字和字号都还原。
 Update-Widget
 $caretakerCenterRestored=($Number.Text-eq$numberBeforeCaretaker-and$Number.FontSize-eq 22)
 # 第三方模型（DeepSeek）：圆环显示余额、不画百分比弧、悬停含余额与今日花费；恢复后回到原样。
 $fakeDeepSeekStatus=[pscustomobject]@{deepseek=[pscustomobject]@{officialCaretakerPaused=$true;provider='deepseek';model='deepseek-flash';balance=[pscustomobject]@{totalBalance=96.59;tone='green'};spend=[pscustomobject]@{spentToday=2.4;currency='CNY'};usage=[pscustomobject]@{total=[pscustomobject]@{total=42715076}};error=''}}
 $dsViewForTest=Get-DeepSeekView $fakeDeepSeekStatus
 $deepSeekViewPass=($null-ne$dsViewForTest)-and[bool]$dsViewForTest.HasBalance-and([Math]::Abs([double]$dsViewForTest.Total-96.59)-lt 0.001)
 $fakeIdleStatus=[pscustomobject]@{deepseek=[pscustomobject]@{active=$false;configured=$true;officialCaretakerPaused=$false;provider='chatgpt-http';model='gpt-6.2-sol';balance=[pscustomobject]@{totalBalance=96.59;tone='green'};spend=[pscustomobject]@{spentToday=2.4;currency='CNY'};usage=[pscustomobject]@{total=[pscustomobject]@{total=42715076};lastTurn=[pscustomobject]@{at=1798250000000;total=1200}};error=''}}
 $dsIdleView=Get-DeepSeekView $fakeIdleStatus
 $deepSeekIdleViewPass=($null-ne$dsIdleView)-and(-not[bool]$dsIdleView.Active)-and[bool]$dsIdleView.HasBalance-and($dsIdleView.LastAt-gt 0)
 Show-DeepSeekRing $dsViewForTest
 $deepSeekRingShown=((([string]$Number.Text)-like'¥*')-and($null-eq$Arc.Data)-and(([string]$Number.ToolTip)-like'*DeepSeek 余额*'))
 Update-Widget
 $deepSeekRingRestored=([string]$Number.Text-eq$numberBeforeCaretaker)
 Show-Detail
 $stackForTest=$script:Detail.Content.Child
 # 模拟一次"刷新完成"：只该替换窗口里的内容，窗口本身不能关闭重开（否则会抢焦点、拆散双击）。
 $detailWindowBefore=$script:Detail
 $detailHandleBefore=(New-Object Windows.Interop.WindowInteropHelper($detailWindowBefore)).Handle
 $cardsBefore=$stackForTest.Children.Count
 Refresh-Detail
 $refreshKeptWindow=($script:Detail -eq $detailWindowBefore)-and((New-Object Windows.Interop.WindowInteropHelper($script:Detail)).Handle -eq $detailHandleBefore)
 $refreshKeptCards=($script:Detail.Content.Child.Children.Count -eq $cardsBefore)
 $stackForTest=$script:Detail.Content.Child
 # 可证伪：输入里激活账号排最后且重置最晚，显示时必须置顶、其余保持输入顺序；刷新后也一样。
 $orderedIds=@(Get-DisplayAccounts $script:Status|ForEach-Object{$_.id})-join','
 $accountOrderPass=($orderedIds-eq'test-active,test-other,test-expired')
 # 递归收集每张账号卡片里的名字文本（卡片层次：Border > StackPanel > head StackPanel > TextBlock）。
 $visibleNames=@()
 foreach($card in $stackForTest.Children){
  if($card -is [Windows.Controls.Border]-and $null-ne$card.Child){
   $cardNames=@()
   foreach($tb in $card.Child.Children){
    if($tb -is [Windows.Controls.StackPanel]){
     foreach($node in $tb.Children){if($node -is [Windows.Controls.TextBlock]){$cardNames+=[string]$node.Text}}
    }
   }
   $hit=@($cardNames|Where-Object{$_-match'测试'})|Select-Object -First 1
   if($hit){$visibleNames+=$hit}
  }
 }
 $visibleOrderPass=(@($visibleNames)-join'|')-eq'● 测试当前账号|测试备用账号|测试失效账号'
 # 卡片计数只按首次构建统计，避免自测里模拟刷新把数字翻倍。
 $script:UpdateCardsBuilt=1;$script:SwitchableCardsBuilt=1;$script:SwitchGestureCardsBuilt=1;$script:SwitchButtonCardsBuilt=0;$script:LoginExpiredCardsBuilt=1
 $scaledBoundsPass=$true
 foreach($scale in @(1.0,1.25,1.5,2.0)){
  $fakeWindow=[pscustomobject]@{IsVisible=$true;ActualWidth=430.0;ActualHeight=279.0;Scale=$scale;Left=-1900.0;Top=120.0}
  $fakeWindow|Add-Member -MemberType ScriptMethod -Name PointFromScreen -Value {param($point) [Windows.Point]::new(($point.X-$this.Left)/$this.Scale,($point.Y-$this.Top)/$this.Scale)}
  $insideScaled=[Windows.Point]::new($fakeWindow.Left+429*$scale,$fakeWindow.Top+278*$scale)
  $outsideScaled=[Windows.Point]::new($fakeWindow.Left+431*$scale,$fakeWindow.Top+280*$scale)
  if(-not(Test-ScreenPointInsideWindow $fakeWindow $insideScaled) -or (Test-ScreenPointInsideWindow $fakeWindow $outsideScaled)){$scaledBoundsPass=$false}
 }
 if(-not$scaledBoundsPass){throw 'Scaled screen-coordinate regression'}
 $script:Detail.UpdateLayout()
 $insidePoint=$script:Detail.PointToScreen([Windows.Point]::new($script:Detail.ActualWidth-2,$script:Detail.ActualHeight-2))
 Handle-OutsidePointerDown $insidePoint
 $insideClickKeepsPanel=$null-ne$script:Detail
 if(-not$insideClickKeepsPanel){throw 'Panel disappeared after an inside edge click'}
 $singleClickKeepsPanel=$false;$doubleClickInvokesSwitch=$false
 if($null-ne$script:TestSwitchHandler){
  & $script:TestSwitchHandler $script:TestSwitchCard ([pscustomobject]@{ClickCount=1;Handled=$false})
  $singleClickKeepsPanel=$null-ne$script:Detail -and $script:SwitchButtonInvocations-eq 0
  & $script:TestSwitchHandler $script:TestSwitchCard ([pscustomobject]@{ClickCount=2;Handled=$false})
  $doubleClickInvokesSwitch=$script:SwitchButtonInvocations-eq 1
 }
 # 时间标签点一下就整体切换，且刷新后仍记得当前模式（不能出现"不知道看的是哪个时间"）。
 $timeModeTogglePass=$false
 if($null-ne$script:TestTimeChipHandler){
  & $script:TestTimeChipHandler $script:TestTimeChip ([pscustomobject]@{Handled=$false})
  $timeModeTogglePass=($script:TimeMode-eq'absolute')-and([string]$script:TimeChipLabel.Text-eq'时刻 ▾')
  & $script:TestTimeChipHandler $script:TimeChipLabel ([pscustomobject]@{Handled=$false})
  $timeModeTogglePass=$timeModeTogglePass-and($script:TimeMode-eq'remaining')-and([string]$script:TimeChipLabel.Text-eq'剩余 ▾')
  # 这两次切换会重建面板；卡片计数仍按"首次构建"统计，别让自测动作把自己的断言带偏。
  $script:UpdateCardsBuilt=1;$script:SwitchableCardsBuilt=1;$script:SwitchGestureCardsBuilt=1;$script:LoginExpiredCardsBuilt=1
 }
 # 可证伪：预热请求必须在后台 runspace 发起，UI 线程不能有同步 210 秒等待（否则窗口卡成「未响应」）。
 $warmupSrc=[string]${function:Warmup-WidgetAccount}
 $completeSrc=[string]${function:Complete-WarmupJob}
  $warmupAsyncPass=($warmupSrc-match'BeginInvoke')-and($warmupSrc-notmatch'Invoke-RestMethod\s+"http://127\.0\.0\.1:\$script:Port/api/accounts/warmup"')-and($completeSrc-match'EndInvoke')-and($completeSrc-match'IsCompleted')
  # 本次托管时长 / 保留额度百分比（2026-12-26）：右键直接改并能在菜单上看见剩余时间。
  $fakeCaretakerCfg=[pscustomobject]@{caretakerSessionLimitMinutes=240;caretakerSessionUntil='';caretakerSessionLimitEndsAt=([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()+200*60000);caretakerWeeklyReserveEnabled=$true;caretakerWeeklyReservePerWorkday=15}
  $sessionLimitLabelPass=((Format-SessionLimitLabel $fakeCaretakerCfg)-eq'4 小时')-and((Format-SessionLimitLabel ([pscustomobject]@{caretakerSessionLimitMinutes=0;caretakerSessionUntil='23:30'}))-eq'到 23:30')-and((Format-SessionLimitLabel ([pscustomobject]@{caretakerSessionLimitMinutes=0;caretakerSessionUntil=''}))-eq'不限制（全天）')
  $sessionRemainingLabelPass=((Format-CaretakerRemaining ([long]$fakeCaretakerCfg.caretakerSessionLimitEndsAt))-like'还剩 3小时*')
  $sessionMenuPass=((Show-WidgetInput 'self-test' '10')-eq'10')
  [pscustomobject]@{ScaledBoundsPass=$scaledBoundsPass;SessionLimitLabelPass=$sessionLimitLabelPass;SessionRemainingLabelPass=$sessionRemainingLabelPass;SessionMenuPass=$sessionMenuPass;InsideEdgeClickKeepsPanel=$insideClickKeepsPanel;SingleClickKeepsPanel=$singleClickKeepsPanel;DoubleClickInvokesSwitch=$doubleClickInvokesSwitch;WarmupAsyncPass=$warmupAsyncPass;DpiScale=[Windows.PresentationSource]::FromVisual($script:Detail).CompositionTarget.TransformToDevice.M11}|ConvertTo-Json -Compress
[pscustomobject]@{AccountsFromApi=@($script:Status.accounts).Count;CardsBuilt=@($stackForTest.Children).Count;RefreshKeptWindow=$refreshKeptWindow;RefreshKeptCards=$refreshKeptCards;LoginExpiredCards=$script:LoginExpiredCardsBuilt;SwitchableCards=$script:SwitchableCardsBuilt;SwitchGestureCards=$script:SwitchGestureCardsBuilt;SwitchButtonCards=$script:SwitchButtonCardsBuilt;SwitchButtonInvocations=$script:SwitchButtonInvocations;UpdateBadgeHidden=$badgeHiddenWithoutUpdate;UpdateBadgeShown=$badgeShownWithUpdate;UpdateBadgeClicks=$badgeClickInvocations;CaretakerCenterShown=$caretakerCenterShown;CaretakerCenterRestored=$caretakerCenterRestored;DeepSeekViewPass=$deepSeekViewPass;DeepSeekIdleViewPass=$deepSeekIdleViewPass;DeepSeekRingShown=$deepSeekRingShown;DeepSeekRingRestored=$deepSeekRingRestored;SessionLimitLabelPass=$sessionLimitLabelPass;SessionRemainingLabelPass=$sessionRemainingLabelPass;SessionMenuPass=$sessionMenuPass;UpdateCards=$script:UpdateCardsBuilt;PanelHeight=[Math]::Round($script:Detail.Height,1);TimeModeToggle=$timeModeTogglePass;AccountOrderIds=$orderedIds;AccountOrderPass=$accountOrderPass;VisibleOrderPass=$visibleOrderPass;VisibleNames=(@($visibleNames)-join'|');WarmupAsyncPass=$warmupAsyncPass;TopmostRestored=$topmostRestored;NoFocusSteal=$noFocusSteal;RuntimeErrors=$Error.Count;Errors=@($Error|ForEach-Object{$_.InvocationInfo.PositionMessage+' :: '+$_.Exception.Message})}|ConvertTo-Json -Compress -Depth 3
Close-Detail
$Window.Close()
try{$script:Mutex.ReleaseMutex()}catch{}
if($Error.Count -gt 0 -or -not$refreshKeptWindow -or -not$refreshKeptCards -or -not$insideClickKeepsPanel -or -not$singleClickKeepsPanel -or -not$doubleClickInvokesSwitch -or -not$timeModeTogglePass -or -not$accountOrderPass -or -not$visibleOrderPass -or -not$warmupAsyncPass -or -not$topmostRestored -or -not$noFocusSteal -or -not$badgeHiddenWithoutUpdate -or -not$badgeShownWithUpdate -or $badgeClickInvocations -ne 1 -or $script:UpdateCardsBuilt -ne 1 -or -not$deepSeekViewPass -or -not$deepSeekIdleViewPass -or -not$deepSeekRingShown -or -not$deepSeekRingRestored){throw 'Widget self-test failed'}
 exit
}
$TopmostTimer=New-Object Windows.Threading.DispatcherTimer
$TopmostTimer.Interval=[TimeSpan]::FromSeconds(2)
$TopmostTimer.Add_Tick({Ensure-WidgetTopmost})
$TopmostTimer.Start()
$Window.Add_Closed({$TopmostTimer.Stop()})
$Window.Add_ContentRendered({Ensure-WidgetTopmost})
$Window.Add_MouseLeftButtonDown({$hadDetail=$null-ne$script:Detail;if($hadDetail){Close-Detail};$start=[System.Windows.Forms.Cursor]::Position;try{$Window.DragMove()}catch{};$end=[System.Windows.Forms.Cursor]::Position;$distance=[Math]::Abs($end.X-$start.X)+[Math]::Abs($end.Y-$start.Y);if($distance-le 3-and-not$hadDetail){Show-Detail;Request-QuotaRefresh -Auto}})
$Menu=New-Object Windows.Controls.ContextMenu;$Menu.Placement='Right';$Menu.PlacementTarget=$Window;$Menu.HorizontalOffset=8;$Refresh=New-Object Windows.Controls.MenuItem;$Refresh.Header='立即刷新额度';$script:RefreshMenuItem=$Refresh;$Refresh.Add_Click({Request-QuotaRefresh});$Menu.Items.Add($Refresh)|Out-Null;$CheckUpdate=New-Object Windows.Controls.MenuItem;$CheckUpdate.Header='检查更新…';$CheckUpdate.Add_Click({try{$st=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/update/status?force=1" -TimeoutSec 60;if($st.available){$script:UpdateInfo=$st;Update-UpdateBadge ([pscustomobject]@{version=$script:AppVersion;update=$st});$choice=[Windows.MessageBox]::Show("发现新版本 v$($st.latest)（当前 v$($st.current)）。`n`n现在更新并重启吗？",'检查更新','OKCancel','Question');if($choice-eq[Windows.MessageBoxResult]::OK){Update-Companion -Confirmed}}else{[Windows.MessageBox]::Show("已经是最新版本（v$script:AppVersion）。",'检查更新','OK','Information')|Out-Null}}catch{[Windows.MessageBox]::Show("检查更新失败：`n$(Get-ApiErrorMessage $_)",'Codex Companion','OK','Error')|Out-Null}});$Menu.Items.Add($CheckUpdate)|Out-Null;$WarmCurrent=New-Object Windows.Controls.MenuItem;$WarmCurrent.Header='预热当前账号';$WarmCurrent.Add_Click({$script:Status=Get-Status;$active=@($script:Status.accounts|Where-Object{$_.is_active})|Select-Object -First 1;if($null-ne$active){$shown=if([string]::IsNullOrWhiteSpace([string]$active.display_name)){[string]$active.name}else{[string]$active.display_name};Warmup-WidgetAccount ([string]$active.id) $shown}else{[Windows.MessageBox]::Show('没有找到当前账号。','Codex Companion','OK','Warning')|Out-Null}});$Menu.Items.Add($WarmCurrent)|Out-Null;$Open=New-Object Windows.Controls.MenuItem;$Open.Header='打开完整页面';$Open.Add_Click({Start-Process "http://127.0.0.1:$script:Port/"});$Menu.Items.Add($Open)|Out-Null;$Version=New-Object Windows.Controls.MenuItem;$Version.Header="Codex Companion v$script:AppVersion";$Version.IsEnabled=$false;$script:VersionItem=$Version;$Menu.Items.Add((New-Object Windows.Controls.Separator))|Out-Null;$Menu.Items.Add($Version)|Out-Null;$Exit=New-Object Windows.Controls.MenuItem;$Exit.Header='退出浮窗';$Exit.Add_Click({Set-ManualStopFlag 'widget-exit';$Window.Close()});$Menu.Items.Add($Exit)|Out-Null;$Menu.Add_Opened({$script:MenuOpen=$true});$Menu.Add_Closed({$script:MenuOpen=$false});$Window.ContextMenu=$Menu
$script:RetryItem=$null;$script:RetryToggleBusy=$false
function Update-RetryMenuItem($cachedStatus=$null){
 if($null-eq$script:RetryItem){return}
 $script:RetryToggleBusy=$true
 try{
  $on=$false
  $st=if($null-ne$cachedStatus){$cachedStatus}else{Get-Status}
  if($null-ne$st-and$null-ne$st.desktopRetry){$on=[bool]$st.desktopRetry.enabled}
  $script:RetryItem.IsChecked=$on
  $script:RetryItem.Header="桌面端自动重试：$(if($on){'已开启'}else{'已关闭'})"
  if($null-ne$st-and$st.PSObject.Properties['version']-and$st.version){$script:AppVersion=[string]$st.version;$Version.Header="Codex Companion v$script:AppVersion"}
 }catch{}
 $script:RetryToggleBusy=$false
}
$script:RetryItem=New-Object Windows.Controls.MenuItem;$script:RetryItem.IsCheckable=$true;$script:RetryItem.Header='桌面端自动重试';$script:RetryItem.Add_Click({if($script:RetryToggleBusy){return};$script:RetryToggleBusy=$true;$want=[bool]$script:RetryItem.IsChecked;$body=if($want){'{"desktopRetryAutoClick":true}'}else{'{"desktopRetryAutoClick":false}'};try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/config" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "自动重试已$(if($want){'开启'}else{'关闭'})。" 6 '桌面端自动重试' 'green'}catch{Show-WidgetNotice "切换失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:RetryToggleBusy=$false}});if($Menu.Items.Count-ge 2){$Menu.Items.Insert(2,$script:RetryItem)|Out-Null}else{$Menu.Items.Add($script:RetryItem)|Out-Null};Update-RetryMenuItem
# 通知子菜单（2026-12-21）：9 项高频通知开关 + 全部设置入口；与完整页面读写同一份 notificationTypes，勾哪边都同步。
# 托管子菜单（2026-12-26 精简）：第一项点一下立即开/关；「托管时间」「保留额度」各自把开关和数值收进一个子菜单。
$script:CaretakerMenu=$null;$script:CaretakerToggleBusy=$false;$script:CaretakerItems=@{}
function Update-CaretakerMenuItem($cachedStatus=$null){
 if($null-eq$script:CaretakerMenu){return}
 $script:CaretakerToggleBusy=$true
 try{
  $st=if($null-ne$cachedStatus){$cachedStatus}else{Get-Status}
  $cfg=if($null-ne$st-and$null-ne$st.config){$st.config}else{$null}
   $total=$false;$advance=$false;$quota=$false;$resume=$false;$proactive=$false;$schedule=$false;$reserve=$false
   $endsAt=0;$reservePct=10;$limitLabel='不限制（全天）';$startAt='22:00';$endAt='08:00'
   if($null-ne$cfg){
    if($cfg.PSObject.Properties['caretakerEnabled']){$total=[bool]$cfg.caretakerEnabled}
    if($cfg.PSObject.Properties['caretakerNightPilotEnabled']){$advance=[bool]$cfg.caretakerNightPilotEnabled}
    if($cfg.PSObject.Properties['caretakerQuotaEnabled']){$quota=[bool]$cfg.caretakerQuotaEnabled}
    if($cfg.PSObject.Properties['caretakerQuotaResumeEnabled']){$resume=[bool]$cfg.caretakerQuotaResumeEnabled}
    if($cfg.PSObject.Properties['caretakerProactiveSwitch']){$proactive=[bool]$cfg.caretakerProactiveSwitch}
    if($cfg.PSObject.Properties['caretakerAutoSchedule']){$schedule=[bool]$cfg.caretakerAutoSchedule}
    if($cfg.PSObject.Properties['caretakerWeeklyReserveEnabled']){$reserve=[bool]$cfg.caretakerWeeklyReserveEnabled}
    if($cfg.PSObject.Properties['caretakerWeeklyReservePerWorkday']){$reservePct=[int]$cfg.caretakerWeeklyReservePerWorkday}
    if($cfg.PSObject.Properties['caretakerSessionLimitEndsAt']){$endsAt=[long]$cfg.caretakerSessionLimitEndsAt}
    if($cfg.PSObject.Properties['caretakerStart']){$startAt=[string]$cfg.caretakerStart}
    if($cfg.PSObject.Properties['caretakerEnd']){$endAt=[string]$cfg.caretakerEnd}
    $limitLabel=Format-SessionLimitLabel $cfg
   }
   $totalText=if($total){'结束托管（'+(Format-CaretakerRemaining $endsAt)+'）'}else{'立即开始托管（'+$limitLabel+'）'}
   $reserveText=if($reserve){"每工作日留 $reservePct%"}else{'不保留'}
   if($null-ne$script:CaretakerItems['total']){$script:CaretakerItems['total'].Header=$totalText;$script:CaretakerItems['total'].Tag=[bool]$total}
   if($null-ne$script:CaretakerItems['sessionLimit']){$script:CaretakerItems['sessionLimit'].Header="托管时间：本次 $limitLabel"}
   if($null-ne$script:CaretakerItems['advance']){$script:CaretakerItems['advance'].IsChecked=$advance;$script:CaretakerItems['advance'].Header="任务完成自动推进：$(if($advance){'已开启'}else{'已关闭'})"}
   if($null-ne$script:CaretakerItems['quota']){$script:CaretakerItems['quota'].IsChecked=$quota;$script:CaretakerItems['quota'].Header="额度用完自动切号：$(if($quota){'已开启'}else{'已关闭'})"}
   if($null-ne$script:CaretakerItems['resume']){$script:CaretakerItems['resume'].IsChecked=$resume;$script:CaretakerItems['resume'].Header="额度恢复续跑：$(if($resume){'已开启'}else{'已关闭'})"}
   $waitCount=0
   if($null-ne$st-and$null-ne$st.quotaResumePending-and$st.quotaResumePending.PSObject.Properties['count']){$waitCount=[int]$st.quotaResumePending.count}
   if($null-ne$script:CaretakerItems['resumeWait']){
    $script:CaretakerItems['resumeWait'].IsEnabled=($waitCount-gt 0)
    $script:CaretakerItems['resumeWait'].Header=if($waitCount-gt 0){"等待额度恢复：$waitCount 个对话（点此取消）"}else{'等待额度恢复：暂无'}
   }
   if($null-ne$script:CaretakerItems['proactive']){$script:CaretakerItems['proactive'].IsChecked=$proactive;$script:CaretakerItems['proactive'].Header="主动切号省额度：$(if($proactive){'已开启'}else{'已关闭'})"}
   if($null-ne$script:CaretakerItems['schedule']){$script:CaretakerItems['schedule'].IsChecked=$schedule;$script:CaretakerItems['schedule'].Header="每天定时托管：$(if($schedule){'已开启'}else{'已关闭'})"}
   if($null-ne$script:CaretakerItems['scheduleWindow']){$script:CaretakerItems['scheduleWindow'].Header="每天定时时段：$startAt–$endAt…"}
   if($null-ne$script:CaretakerItems['reserve']){$script:CaretakerItems['reserve'].Header="保留额度：$reserveText";$script:CaretakerItems['reserve'].Tag=[int]$reservePct}
   if($null-ne$script:CaretakerItems['reserveOpts']){
    foreach($o in $script:CaretakerItems['reserveOpts']){$o.IsChecked=(($o.Tag-eq-1-and-not$reserve)-or($o.Tag-gt 0-and$reserve-and[int]$o.Tag-eq$reservePct))}
   }
   if($null-ne$script:CaretakerItems['reserveEdit']){$script:CaretakerItems['reserveEdit'].Header="自定义百分比…（当前 $reservePct%）"}
  }catch{}
  $script:CaretakerToggleBusy=$false
 }
function Set-CaretakerSwitch($key,$want,$notice){
 if($script:CaretakerToggleBusy){return}
 $script:CaretakerToggleBusy=$true
 $val=if($want){'true'}else{'false'}
 $body='{"'+$key+'":'+$val+'}'
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "$notice$(if($want){'已开启。'}else{'已关闭。'})" 7 '托管' 'purple'}catch{Show-WidgetNotice "切换失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:CaretakerToggleBusy=$false}
}
$script:CaretakerMenu=New-Object Windows.Controls.MenuItem;$script:CaretakerMenu.Header='托管'
# 立即开/关：点一下就生效，时长沿用「托管时间」里记住的设置。
$totalItem=New-Object Windows.Controls.MenuItem;$totalItem.ToolTip='点一下立即进入托管（按「托管时间」里选的时长跑），再点一下立即退出，不用进完整页面。';$totalItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=-not[bool]$script:CaretakerItems['total'].Tag;Set-CaretakerSwitch 'caretakerEnabled' $want '托管'});$script:CaretakerItems['total']=$totalItem;$script:CaretakerMenu.Items.Add($totalItem)|Out-Null
# 托管时间（2026-12-26）：本次时长、托管到几点、每天定时托管与时段，全部归到这一组。
function Set-CaretakerSessionLimit([int]$minutes,[string]$until,[string]$notice){
 if($script:CaretakerToggleBusy){return}
 $script:CaretakerToggleBusy=$true
 $body='{"caretakerSessionLimitMinutes":'+$minutes+',"caretakerSessionUntil":"'+$until+'"}'
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "$notice$(Format-SessionLimitLabel @{caretakerSessionLimitMinutes=$minutes;caretakerSessionUntil=$until})。已在托管中则从现在重新计时。" 7 '托管时间' 'purple'}catch{Show-WidgetNotice "设置失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:CaretakerToggleBusy=$false}
}
$sessionLimitMenu=New-Object Windows.Controls.MenuItem;$sessionLimitMenu.Header='托管时间：本次 不限制（全天）';$sessionLimitMenu.ToolTip='本次手动托管跑多久（选一次就记住）；下面还能设每天到点自动托管的时段。'
$script:CaretakerItems['sessionLimit']=$sessionLimitMenu
foreach($opt in @(@(0,'不限制（全天）'),@(60,'1 小时'),@(120,'2 小时'),@(240,'4 小时'),@(480,'8 小时'))){
 $mi=New-Object Windows.Controls.MenuItem;$mi.Header=$opt[1];$mi.Tag=[int]$opt[0]
 $mi.Add_Click({param($s,$e)Set-CaretakerSessionLimit ([int]$s.Tag) '' '本次托管已设为 '})
 $sessionLimitMenu.Items.Add($mi)|Out-Null
}
$untilItem=New-Object Windows.Controls.MenuItem;$untilItem.Header='托管到几点…'
$untilItem.Add_Click({
 if($script:CaretakerToggleBusy){return}
 $raw=Show-WidgetInput '托管到几点自动退出？（北京时间）' '23:30' '托管到几点' '填 HH:MM，例如 23:30；若该时刻已过，按明天的这个时间算。'
 if($null-eq$raw){return}
 $t=([string]$raw).Trim()
 if($t -notmatch '^(\d{1,2}):(\d{2})$' -or [int]$Matches[1] -gt 23 -or [int]$Matches[2] -gt 59){Show-WidgetNotice '时间格式不对，请填 HH:MM，例如 23:30。' 8 '托管时间' 'red';return}
 Set-CaretakerSessionLimit 0 $t '本次托管已设为 '
})
$sessionLimitMenu.Items.Add($untilItem)|Out-Null
$customHoursItem=New-Object Windows.Controls.MenuItem;$customHoursItem.Header='自定义小时数…'
$customHoursItem.Add_Click({
 if($script:CaretakerToggleBusy){return}
 $raw=Show-WidgetInput '本次托管几个小时？' '4' '托管时长' '可填小数，例如 1.5；范围 0.1～24 小时。'
 if($null-eq$raw){return}
 $h=0.0
 if(-not[double]::TryParse(([string]$raw).Trim(),[Globalization.NumberStyles]::Float,[Globalization.CultureInfo]::InvariantCulture,[ref]$h) -or $h-le 0 -or $h-gt 24){Show-WidgetNotice '请填 0.1～24 之间的小时数，例如 1.5。' 8 '托管时间' 'red';return}
 $mins=[int][Math]::Round($h*60);if($mins-lt 1){$mins=1}
 Set-CaretakerSessionLimit $mins '' '本次托管已设为 '
})
$sessionLimitMenu.Items.Add($customHoursItem)|Out-Null
$sessionLimitMenu.Items.Add((New-Object Windows.Controls.Separator))|Out-Null
$scheduleItem=New-Object Windows.Controls.MenuItem;$scheduleItem.IsCheckable=$true;$scheduleItem.Header='每天定时托管：已关闭';$scheduleItem.ToolTip='勾选后每天到下面设定时段自动进入托管、过了时段自动退出；你手动开的这次不受它关。';$scheduleItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=[bool]$script:CaretakerItems['schedule'].IsChecked;Set-CaretakerSwitch 'caretakerAutoSchedule' $want '每天定时托管'});$script:CaretakerItems['schedule']=$scheduleItem;$sessionLimitMenu.Items.Add($scheduleItem)|Out-Null
$scheduleWindowItem=New-Object Windows.Controls.MenuItem;$scheduleWindowItem.Header='每天定时时段：22:00–08:00…';$scheduleWindowItem.ToolTip='每天定时托管自动开/关的起止时间（北京时间，支持跨午夜），不用进完整页面。';$scheduleWindowItem.Add_Click({
 if($script:CaretakerToggleBusy){return}
 $raw=Show-WidgetInput '每天定时托管的起止时间？（北京时间，用短横线隔开）' '22:00-08:00' '每天定时时段' '例如 22:00-08:00，支持跨午夜；保存后自动生效（需勾选「每天定时托管」）。'
 if($null-eq$raw){return}
 $t=([string]$raw).Trim()
 if($t -notmatch '^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$' -or [int]$Matches[1] -gt 23 -or [int]$Matches[2] -gt 59 -or [int]$Matches[3] -gt 23 -or [int]$Matches[4] -gt 59){Show-WidgetNotice '格式不对，请填 22:00-08:00 这种起止时间。' 8 '托管时间' 'red';return}
 $a='{0:D2}:{1:D2}' -f [int]$Matches[1],[int]$Matches[2]
 $b='{0:D2}:{1:D2}' -f [int]$Matches[3],[int]$Matches[4]
 $script:CaretakerToggleBusy=$true
 $body='{"caretakerStart":"'+$a+'","caretakerEnd":"'+$b+'"}'
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "每天定时时段已设为 $a–$b。" 7 '托管时间' 'purple'}catch{Show-WidgetNotice "设置失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:CaretakerToggleBusy=$false}
})
$script:CaretakerItems['scheduleWindow']=$scheduleWindowItem;$sessionLimitMenu.Items.Add($scheduleWindowItem)|Out-Null
$script:CaretakerMenu.Items.Add($sessionLimitMenu)|Out-Null
$advanceItem=New-Object Windows.Controls.MenuItem;$advanceItem.IsCheckable=$true;$advanceItem.ToolTip='做完一句自动发下一句往下推。默认关＝做完就停，等你测试完再给命令；额度还有很多、来不及用时打开它。';$advanceItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=[bool]$script:CaretakerItems['advance'].IsChecked;Set-CaretakerSwitch 'caretakerNightPilotEnabled' $want '任务完成自动推进'});$script:CaretakerItems['advance']=$advanceItem;$script:CaretakerMenu.Items.Add($advanceItem)|Out-Null
$quotaItem=New-Object Windows.Controls.MenuItem;$quotaItem.IsCheckable=$true;$quotaItem.ToolTip='5 小时额度用完时自动切到还有额度的号接着跑。默认开；想让它用完就停、自己手动切号时关掉。';$quotaItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=[bool]$script:CaretakerItems['quota'].IsChecked;Set-CaretakerSwitch 'caretakerQuotaEnabled' $want '额度用完自动切号'});$script:CaretakerItems['quota']=$quotaItem;$script:CaretakerMenu.Items.Add($quotaItem)|Out-Null
$resumeItem=New-Object Windows.Controls.MenuItem;$resumeItem.IsCheckable=$true;$resumeItem.ToolTip='额度用尽中断的对话，等额度恢复后自动接着跑；默认开。这是接着同一件事跑完，不是开新一轮。';$resumeItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=[bool]$script:CaretakerItems['resume'].IsChecked;Set-CaretakerSwitch 'caretakerQuotaResumeEnabled' $want '额度恢复续跑'});$script:CaretakerItems['resume']=$resumeItem;$script:CaretakerMenu.Items.Add($resumeItem)|Out-Null
$resumeWaitItem=New-Object Windows.Controls.MenuItem;$resumeWaitItem.IsEnabled=$false;$resumeWaitItem.ToolTip='没额度时点进托管，会自动记下刚才那个因额度用尽停住的对话，等额度恢复后自动继续；手动发消息或退出托管会自动撤销，也可以点这里取消。';$resumeWaitItem.Add_Click({if($script:CaretakerToggleBusy){return};$choice=Show-WidgetConfirm '取消「等额度恢复自动继续」吗？取消后额度恢复也不会自动发话术，需要你在 Codex 里手动继续。' '取消等待恢复' '取消等待' 'purple';if(-not$choice){return};$script:CaretakerToggleBusy=$true;try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/caretaker/quota-resume/cancel" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice '已取消等待额度恢复。' 6 '等待恢复' 'purple'}catch{Show-WidgetNotice "取消失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:CaretakerToggleBusy=$false}});$script:CaretakerItems['resumeWait']=$resumeWaitItem;$script:CaretakerMenu.Items.Add($resumeWaitItem)|Out-Null
$proactiveItem=New-Object Windows.Controls.MenuItem;$proactiveItem.IsCheckable=$true;$proactiveItem.ToolTip='当前号还够用、但另一个号快到重置时间时，提前切过去把快过期的额度用掉，别浪费；默认开。跟「额度用完自动切号」不同：那个是没额度了被迫切，这个是趁额度没过期主动切。';$proactiveItem.Add_Click({if($script:CaretakerToggleBusy){return};$want=[bool]$script:CaretakerItems['proactive'].IsChecked;Set-CaretakerSwitch 'caretakerProactiveSwitch' $want '主动切号省额度'});$script:CaretakerItems['proactive']=$proactiveItem;$script:CaretakerMenu.Items.Add($proactiveItem)|Out-Null
# 保留额度（2026-12-26）：开关和百分比合成一个单选组，点「不保留」或某个百分比一步到位。
function Get-CaretakerReservePercent{
 if($null-ne$script:CaretakerItems['reserve']-and$null-ne$script:CaretakerItems['reserve'].Tag){return [int]$script:CaretakerItems['reserve'].Tag}
 try{$st=Get-Status;if($null-ne$st-and$null-ne$st.config-and$st.config.PSObject.Properties['caretakerWeeklyReservePerWorkday']){return [int]$st.config.caretakerWeeklyReservePerWorkday}}catch{}
 return 10
}
function Set-CaretakerReserve([bool]$enabled,[int]$percent,[string]$notice){
 if($script:CaretakerToggleBusy){return}
 $script:CaretakerToggleBusy=$true
 $body=if($enabled){'{"caretakerWeeklyReserveEnabled":true,"caretakerWeeklyReservePerWorkday":'+$percent+'}'}else{'{"caretakerWeeklyReserveEnabled":false}'}
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice $notice 7 '保留额度' 'purple'}catch{Show-WidgetNotice "设置失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:CaretakerToggleBusy=$false}
}
function Invoke-ReservePercentPrompt{
 if($script:CaretakerToggleBusy){return}
 $defPct=Get-CaretakerReservePercent
 $raw=Show-WidgetInput '切号时给目标号保留多少周额度？' "$defPct" '保留额度' '按每个工作日计算，填 0～100 的整数，例如 10 表示每工作日留 10%。填 0 等于不预留。'
 if($null-eq$raw){return}
 $p=0
 if(-not[int]::TryParse(([string]$raw).Trim(),[ref]$p) -or $p-lt 0 -or $p-gt 100){Show-WidgetNotice '请填 0～100 的整数百分比。' 8 '保留额度' 'red';return}
 if($p-eq 0){Set-CaretakerReserve $false 0 '保留额度已关闭（不保留）。';return}
 Set-CaretakerReserve $true $p "保留额度已设为每工作日 $p%（已开启）。"
}
$reserveMenu=New-Object Windows.Controls.MenuItem;$reserveMenu.Header='保留额度：不保留';$reserveMenu.ToolTip='切号时给目标号留多少周额度。选「不保留」直接关，选百分比即开启并记住，不用进完整页面。'
$script:CaretakerItems['reserve']=$reserveMenu;$script:CaretakerItems['reserveOpts']=@()
$noReserveItem=New-Object Windows.Controls.MenuItem;$noReserveItem.IsCheckable=$true;$noReserveItem.Header='不保留额度';$noReserveItem.Tag=-1;$noReserveItem.Add_Click({if($script:CaretakerToggleBusy){return};Set-CaretakerReserve $false 0 '保留额度已关闭（不保留）。'});$script:CaretakerItems['reserveOpts']+=$noReserveItem;$reserveMenu.Items.Add($noReserveItem)|Out-Null
foreach($pct in @(10,20,30)){
 $mi=New-Object Windows.Controls.MenuItem;$mi.IsCheckable=$true;$mi.Header="每工作日留 $pct%";$mi.Tag=[int]$pct
 $mi.Add_Click({param($s,$e)if($script:CaretakerToggleBusy){return};$p=[int]$s.Tag;Set-CaretakerReserve $true $p "保留额度已设为每工作日 $p%（已开启）。"})
 $script:CaretakerItems['reserveOpts']+=$mi;$reserveMenu.Items.Add($mi)|Out-Null
}
$reserveEditItem=New-Object Windows.Controls.MenuItem;$reserveEditItem.Header='自定义百分比…（当前 10%）';$reserveEditItem.ToolTip='填 0～100 的整数百分比；填 0 等于不保留。';$reserveEditItem.Add_Click({Invoke-ReservePercentPrompt});$script:CaretakerItems['reserveEdit']=$reserveEditItem;$reserveMenu.Items.Add($reserveEditItem)|Out-Null
$script:CaretakerMenu.Items.Add($reserveMenu)|Out-Null
$script:CaretakerMenu.Add_SubmenuOpened({$script:MenuOpen=$true;Update-CaretakerMenuItem})
if($Menu.Items.Count-ge 3){$Menu.Items.Insert(3,$script:CaretakerMenu)|Out-Null}else{$Menu.Items.Add($script:CaretakerMenu)|Out-Null}
Update-CaretakerMenuItem
# 自动预热开关（2026-12-15）：默认关；只预热确实空闲的号，不碰桌面窗口。
$script:AutoWarmItem=$null;$script:AutoWarmToggleBusy=$false
function Update-AutoWarmMenuItem($cachedStatus=$null){
 if($null-eq$script:AutoWarmItem){return}
 $script:AutoWarmToggleBusy=$true
 try{
  $st=if($null-ne$cachedStatus){$cachedStatus}else{Get-Status};$on=$false
  if($null-ne$st-and$null-ne$st.config-and$st.config.PSObject.Properties['autoWarmupEnabled']){$on=[bool]$st.config.autoWarmupEnabled}
  $script:AutoWarmItem.IsChecked=$on
  $script:AutoWarmItem.Header="自动预热：$(if($on){'已开启'}else{'已关闭'})"
 }catch{}
 $script:AutoWarmToggleBusy=$false
}
$script:AutoWarmItem=New-Object Windows.Controls.MenuItem;$script:AutoWarmItem.IsCheckable=$true;$script:AutoWarmItem.Header='自动预热';$script:AutoWarmItem.ToolTip='只对窗口确实空闲的号发一次最小预热，提前开好 5 小时窗口；窗口计时中、正在用的号会跳过。不会关你的 Codex，也不会让额度重置更快。检查间隔可在完整页面改。';$script:AutoWarmItem.Add_Click({if($script:AutoWarmToggleBusy){return};$script:AutoWarmToggleBusy=$true;$want=[bool]$script:AutoWarmItem.IsChecked;$body=if($want){'{"autoWarmupEnabled":true}'}else{'{"autoWarmupEnabled":false}'};try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "自动预热已$(if($want){'开启'}else{'关闭'})。" 7 '自动预热' 'green'}catch{Show-WidgetNotice "切换失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:AutoWarmToggleBusy=$false}});if($Menu.Items.Count-ge 4){$Menu.Items.Insert(4,$script:AutoWarmItem)|Out-Null}else{$Menu.Items.Add($script:AutoWarmItem)|Out-Null}
# 通知子菜单（2026-12-21）：9 项高频通知开关 + 全部设置入口；与完整页面读写同一份 notificationTypes，勾哪边都同步。
$script:NotifyMenu=$null;$script:NotifyToggleBusy=$false;$script:NotifyItems=@{};$script:NotifyLabels=@{}
function Update-NotifyMenuItem{
 if($null-eq$script:NotifyMenu){return}
 $script:NotifyToggleBusy=$true
 try{
  $st=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -TimeoutSec 2
  $map=@{}
  if($null-ne$st-and$null-ne$st.rules){foreach($r in $st.rules){$map[[string]$r.id]=[bool]$r.enabled}}
  foreach($k in @($script:NotifyItems.Keys)){
   $item=$script:NotifyItems[$k];$on=$false;if($map.ContainsKey($k)){$on=$map[$k]}
   $item.IsChecked=$on;$item.Header="$($script:NotifyLabels[$k])：$(if($on){'开'}else{'关'})"
  }
 }catch{}
 $script:NotifyToggleBusy=$false
}
function Set-NotifySwitch($id,$want){
 if($script:NotifyToggleBusy){return}
 $script:NotifyToggleBusy=$true
 $val=if($want){'true'}else{'false'}
 $body='{"notificationTypes":{"'+$id+'":'+$val+'}}'
 $label=[string]$script:NotifyLabels[$id]
 try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/notifications/settings" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10|Out-Null;Update-Widget;Show-WidgetNotice "$label 通知$(if($want){'已开启。'}else{'已关闭。'})" 6 '通知' 'green'}catch{Show-WidgetNotice "切换失败：`n$(Get-ApiErrorMessage $_)" 10 'Codex Companion' 'red'}finally{$script:NotifyToggleBusy=$false}
}
$script:NotifyMenu=New-Object Windows.Controls.MenuItem;$script:NotifyMenu.Header='通知'
$notifyDefs=@(
 @{id='quota_early';label='额度提前恢复';tip='额度比原计划时间更早恢复满格时提醒你。默认开。'},
 @{id='quota_reset_soon';label='额度即将重置';tip='快到重置时间了提醒你；提前多久提醒在完整页面设。默认开。'},
 @{id='quota_exhausted';label='额度用尽';tip='额度用到 100% 时提醒你。默认开。'},
 @{id='quota_waste';label='防浪费提醒';tip='5 小时额度快重置了还剩很多，提醒你别浪费。默认开。'},
 @{id='auto_warmup';label='自动预热';tip='自动预热真正发出请求并启动额度窗口后提醒你；关闭后仍会自动预热，只是不发这条通知。默认开。'},
 @{id='quota_expiry';label='重置次数到期';tip='重置次数快到期（7 天内）时提醒你。默认开。'},
 @{id='task_completed';label='主对话完成';tip='主对话做完或中止时提醒你；只报结果不报过程。默认开。'},
 @{id='task_approval';label='等待我确认';tip='后台任务要你拍板或补信息时提醒你。默认开。'},
 @{id='task_stalled';label='长时间没进展';tip='后台任务一直没动静时提醒你；多久算停滞在完整页面设。默认开。'}
)
foreach($def in $notifyDefs){
 $id=[string]$def.id
 $it=New-Object Windows.Controls.MenuItem;$it.IsCheckable=$true;$it.Tag=$id;$it.Header=[string]$def.label;$it.ToolTip=[string]$def.tip
 $it.Add_Click({param($sender,$eventArgs)if($script:NotifyToggleBusy){return};$key=[string]$sender.Tag;$want=[bool]$sender.IsChecked;Set-NotifySwitch $key $want})
 $script:NotifyLabels[$id]=[string]$def.label;$script:NotifyItems[$id]=$it;$script:NotifyMenu.Items.Add($it)|Out-Null
}
$script:NotifyMenu.Items.Add((New-Object Windows.Controls.Separator))|Out-Null
$notifyAll=New-Object Windows.Controls.MenuItem;$notifyAll.Header='全部通知设置…（共 20 项，在完整页面）';$notifyAll.ToolTip='打开完整网页，开关全部通知类型、改提醒时间和免打扰时段。';$notifyAll.Add_Click({Start-Process "http://127.0.0.1:$script:Port/"});$script:NotifyMenu.Items.Add($notifyAll)|Out-Null
$script:NotifyMenu.Add_SubmenuOpened({$script:MenuOpen=$true;Update-NotifyMenuItem})
if($Menu.Items.Count-ge 4){$Menu.Items.Insert(4,$script:NotifyMenu)|Out-Null}else{$Menu.Items.Add($script:NotifyMenu)|Out-Null}
$Menu.Add_Opened({$script:MenuOpen=$true;$st=Get-Status;Update-RetryMenuItem $st;Update-CaretakerMenuItem $st;Update-AutoWarmMenuItem $st;Update-RouterMenuItem $st});$st=Get-Status;Update-RetryMenuItem $st;Update-CaretakerMenuItem $st;Update-AutoWarmMenuItem $st;Update-RouterMenuItem $st
# 混合模型路由（2026-12-27 v1.0.150）：右键里直接启用/恢复，不用去找 bat 脚本；新电脑第一次启用时可在这里填 DeepSeek Key。
$script:RouterMenu=New-Object Windows.Controls.MenuItem;$script:RouterMenu.Header='混合模型路由：未启用';$script:RouterMenu.ToolTip='同一个 Codex 模型选择器里同时显示官方 GPT 和 DeepSeek，点哪个走哪个。只支持官方订阅 + DeepSeek API。'
$script:RouterToggleBusy=$false
function Update-RouterMenuItem($cachedStatus=$null){
 if($null-eq$script:RouterMenu){return}
 try{
  $st=if($null-ne$cachedStatus){$cachedStatus}else{Get-Status}
  $r=$null;if($null-ne$st-and$st.PSObject.Properties['codexRouter']){$r=$st.codexRouter}
  $enabled=$false;$hasKey=$false;$running=$false
  if($null-ne$r){
   if($r.PSObject.Properties['setupEnabled']){$enabled=[bool]$r.setupEnabled}
   if($r.PSObject.Properties['deepseekKeyConfigured']){$hasKey=[bool]$r.deepseekKeyConfigured}
   if($r.PSObject.Properties['running']){$running=[bool]$r.running}
  }
  $script:RouterMenu.Header="混合模型路由：$(if($enabled){'已启用'}else{'未启用'})"
  if($enabled){
   $script:RouterToggleItem.Header='恢复官方直连（关闭混合模型）'
   $script:RouterToggleItem.ToolTip='把 Codex 配置还原为官方直连；关掉后请彻底退出并重新打开 Codex。'
  }else{
   $script:RouterToggleItem.Header='启用混合模型（官方 + DeepSeek）'
   $script:RouterToggleItem.ToolTip='在同一个模型选择器里同时显示官方 GPT 和 DeepSeek，点哪个走哪个；不改登录方式。'
  }
  $stateText=if($enabled){if($running){'已启用 · 本机网关运行中'}else{'已启用 · 本机网关未运行（重启 Companion 可恢复）'}}else{'当前状态：未启用，官方直连'}
  $keyText=if($hasKey){'Key 已配置'}else{'Key 未配置'}
  $script:RouterStatusItem.Header="$stateText · $keyText"
 }catch{}
}
$script:RouterToggleItem=New-Object Windows.Controls.MenuItem;$script:RouterToggleItem.Header='启用混合模型（官方 + DeepSeek）';$script:RouterToggleItem.Add_Click({
 if($script:RouterToggleBusy){return}
 $script:RouterToggleBusy=$true
 try{
  $st=Get-Status;$r=$null;if($null-ne$st-and$st.PSObject.Properties['codexRouter']){$r=$st.codexRouter}
  $enabled=$false;$hasKey=$false
  if($null-ne$r){if($r.PSObject.Properties['setupEnabled']){$enabled=[bool]$r.setupEnabled};if($r.PSObject.Properties['deepseekKeyConfigured']){$hasKey=[bool]$r.deepseekKeyConfigured}}
  if($enabled){
   $ok=Show-WidgetConfirm '关闭混合模型并恢复官方直连吗？需要彻底退出并重新打开 Codex 才会生效。' '混合模型路由' '恢复官方直连' 'purple'
   if(-not$ok){return}
   $res=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/codex-router/disable" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 20
   Show-WidgetNotice ([string]$res.message) 9 '混合模型路由' 'green'
  }else{
   if(-not$hasKey){
    $key=Show-WidgetInput 'DeepSeek API Key（sk- 开头）。只写进本机 Codex 配置，不上传。' '' 'DeepSeek API Key' '在 platform.deepseek.com 创建；配一次以后不用再填。'
    if($null-eq$key){return}
    $key=([string]$key).Trim();if([string]::IsNullOrWhiteSpace($key)){return}
    $body=@{apiKey=$key}|ConvertTo-Json -Compress
    Invoke-RestMethod "http://127.0.0.1:$script:Port/api/codex-router/deepseek-key" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 15|Out-Null
   }
   $res=Invoke-RestMethod "http://127.0.0.1:$script:Port/api/codex-router/enable" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 20
   Show-WidgetNotice ([string]$res.message) 11 '混合模型路由' 'green'
  }
  Update-Widget
 }catch{Show-WidgetNotice "操作失败：`n$(Get-ApiErrorMessage $_)" 11 '混合模型路由' 'red'}finally{$script:RouterToggleBusy=$false;try{Update-RouterMenuItem}catch{}}
})
$script:RouterKeyItem=New-Object Windows.Controls.MenuItem;$script:RouterKeyItem.Header='设置 DeepSeek API Key…';$script:RouterKeyItem.ToolTip='填或换 DeepSeek 的 API Key（sk- 开头），只保存在本机 Codex 配置文件。';$script:RouterKeyItem.Add_Click({
 $key=Show-WidgetInput 'DeepSeek API Key（sk- 开头）。会覆盖原来的 Key，只保存在本机。' '' 'DeepSeek API Key' '在 platform.deepseek.com 的 API keys 页面创建。'
 if($null-eq$key){return}
 $key=([string]$key).Trim();if([string]::IsNullOrWhiteSpace($key)){return}
 try{
  $body=@{apiKey=$key}|ConvertTo-Json -Compress
  Invoke-RestMethod "http://127.0.0.1:$script:Port/api/codex-router/deepseek-key" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 15|Out-Null
  Show-WidgetNotice 'DeepSeek Key 已保存（只显示尾号，不回显）。' 7 '混合模型路由' 'green';Update-Widget
 }catch{Show-WidgetNotice "保存失败：`n$(Get-ApiErrorMessage $_)" 10 '混合模型路由' 'red'}
})
$script:RouterStatusItem=New-Object Windows.Controls.MenuItem;$script:RouterStatusItem.Header='当前状态：未启用，官方直连';$script:RouterStatusItem.IsEnabled=$false
$script:RouterMenu.Items.Add($script:RouterToggleItem)|Out-Null
$script:RouterMenu.Items.Add($script:RouterKeyItem)|Out-Null
$script:RouterMenu.Items.Add((New-Object Windows.Controls.Separator))|Out-Null
$script:RouterMenu.Items.Add($script:RouterStatusItem)|Out-Null
$script:RouterMenu.Add_SubmenuOpened({$script:MenuOpen=$true;Update-RouterMenuItem})
$Menu.Items.Add($script:RouterMenu)|Out-Null
$StopMenu=New-Object Windows.Controls.MenuItem;$StopMenu.Header='中止运行中的对话';$StopMenu.Add_SubmenuOpened({$StopMenu.Items.Clear();$status=Get-Status;$running=@(Get-RunningTasks $status);if($running.Count-eq 0){$empty=New-Object Windows.Controls.MenuItem;$empty.Header='当前没有后台运行中的对话';$empty.IsEnabled=$false;$StopMenu.Items.Add($empty)|Out-Null}else{foreach($task in $running){$item=New-Object Windows.Controls.MenuItem;$item.Header="中止：$([string]$task.prompt)";$item.Tag=[string]$task.id;$item.Add_Click({param($sender,$eventArgs)try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/task/$([uri]::EscapeDataString([string]$sender.Tag))/stop" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 15|Out-Null;[Windows.MessageBox]::Show('已请求中止这个对话。','Codex Companion','OK','Information')|Out-Null}catch{[Windows.MessageBox]::Show("中止失败：`n$(Get-ApiErrorMessage $_)",'Codex Companion','OK','Error')|Out-Null}});$StopMenu.Items.Add($item)|Out-Null}}});$Menu.Items.Add($StopMenu)|Out-Null
$Shutdown=New-Object Windows.Controls.MenuItem;$Shutdown.Header='退出 Companion（后台与浮窗）';$Shutdown.Add_Click({$choice=[Windows.MessageBox]::Show('确定退出 Companion 后台和浮窗吗？正在运行的后台任务可能中断。`n`n退出后不会再被自动拉起；要重新打开，双击桌面上的「Codex 助手」图标即可。','退出 Companion','YesNo','Warning');if($choice-ne[Windows.MessageBoxResult]::Yes){return};Set-ManualStopFlag 'companion-exit';try{Invoke-RestMethod "http://127.0.0.1:$script:Port/api/shutdown" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 5|Out-Null}catch{};$Window.Close()});$Menu.Items.Add($Shutdown)|Out-Null
$OutsideTimer=New-Object Windows.Threading.DispatcherTimer;$OutsideTimer.Interval=[TimeSpan]::FromMilliseconds(60);$script:MouseWasDown=$false;$OutsideTimer.Add_Tick({$isDown=(([CompanionMouse]::GetAsyncKeyState(1)-band 0x8000)-ne 0);if($isDown-and-not$script:MouseWasDown){Handle-OutsidePointerDown ([System.Windows.Forms.Cursor]::Position)};$script:MouseWasDown=$isDown});$OutsideTimer.Start()
$script:QuotaPollTimer=New-Object Windows.Threading.DispatcherTimer;$script:QuotaPollTimer.Interval=[TimeSpan]::FromMilliseconds(3000);$script:QuotaPollTimer.Add_Tick({Poll-QuotaRefresh});$script:QuotaPollTimer.Start()
# 操作后后台会立刻再取一次状态；这里等新快照到了再把界面重绘一遍（不阻塞 UI，最多等 3 秒）。
$script:StatusReupdateTimer=New-Object Windows.Threading.DispatcherTimer;$script:StatusReupdateTimer.Interval=[TimeSpan]::FromMilliseconds(250);$script:StatusReupdateTimer.Add_Tick({$sync=$script:StatusSync;if($null-eq$sync){$script:StatusReupdateTimer.Stop();return};if([int]$sync.Seq-ne$script:StatusRenderedSeq){$script:StatusReupdateTimer.Stop();$script:StatusReupdateTicks=0;Update-Widget -NoPoke;return};$script:StatusReupdateTicks++;if($script:StatusReupdateTicks-ge 12){$script:StatusReupdateTimer.Stop();$script:StatusReupdateTicks=0}})
if(-not$SelfTest){Start-StatusPoller}
# 刷新结果若赶上用户在点面板，先排队，等手停下来 1.2 秒后再补一次更新。
$script:DetailRefreshTimer=New-Object Windows.Threading.DispatcherTimer;$script:DetailRefreshTimer.Interval=[TimeSpan]::FromMilliseconds(1200);$script:DetailRefreshTimer.Add_Tick({if(-not$script:DetailPendingRefresh-or$null-eq$script:Detail){$script:DetailRefreshTimer.Stop();return};if($script:SwitchInProgress-or$script:MenuOpen-or[DateTime]::UtcNow-lt$script:DetailGuardUntil){return};$script:DetailRefreshTimer.Stop();Refresh-Detail})
$Timer=New-Object Windows.Threading.DispatcherTimer;$Timer.Interval=[TimeSpan]::FromSeconds(60);$Timer.Add_Tick({Update-Widget});$Timer.Start();$Warm=New-Object Windows.Threading.DispatcherTimer;$Warm.Interval=[TimeSpan]::FromMilliseconds(800);$script:WarmCount=0;$Warm.Add_Tick({$script:WarmCount++;if($null-ne$script:Status){$Warm.Stop();return};Update-Widget;if(@($script:Status.accounts).Count-gt 0-or$script:WarmCount-ge 6){$Warm.Stop()}});$Warm.Start();$Window.Add_Closed({Close-Detail;$Timer.Stop();$Warm.Stop();$OutsideTimer.Stop();if($null-ne$script:QuotaPollTimer){$script:QuotaPollTimer.Stop()};if($null-ne$script:DetailRefreshTimer){$script:DetailRefreshTimer.Stop()};if($null-ne$script:StatusReupdateTimer){$script:StatusReupdateTimer.Stop()};if($null-ne$script:StatusSync){$script:StatusSync.Stop=$true};try{$script:Mutex.ReleaseMutex()}catch{};[Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvokeShutdown('Normal')});Update-Widget;$Window.Show();Hide-FromTaskSwitcher $Window;[Windows.Threading.Dispatcher]::Run()
