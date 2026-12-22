param([string]$Exe, [string]$Out)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Runtime.InteropServices;
public class Win {
  public struct RECT { public int L, T, R, B; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
}
'@
[Win]::SetProcessDPIAware() | Out-Null
Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize EnableTransparency 1 -Type DWord
$A = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$proc = Start-Process $Exe -PassThru -RedirectStandardError "$Out/stderr.txt" -RedirectStandardOutput "$Out/stdout.txt"

function Windows {
  $c = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $proc.Id)
  @($A::RootElement.FindAll($Scope::Children, $c))
}
function Shot($name, $win) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $r = New-Object Win+RECT
  $r.L = $b.Left; $r.T = $b.Top; $r.R = $b.Right; $r.B = $b.Bottom
  if ($win) {
    $h = [IntPtr]$win.Current.NativeWindowHandle
    [Win]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 500
    [Win]::DwmGetWindowAttribute($h, 9, [ref]$r, 16) | Out-Null
  }
  $bmp = New-Object System.Drawing.Bitmap(($r.R - $r.L), ($r.B - $r.T))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
  $bmp.Save("$Out/$name.png")
}
function Tree($name, $win) {
  $win.FindAll($Scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { "$($_.Current.ControlType.ProgrammaticName) | $($_.Current.AutomationId) | $($_.Current.Name)" } |
    Set-Content "$Out/$name.txt"
}
function Press($win, $id) {
  $c = New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty, $id)
  $e = $win.FindFirst($Scope::Descendants, $c)
  if (-not $e) { Write-Host "missing $id"; return }
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke() }
  else { Write-Host "no invoke on $id" }
  Start-Sleep -Milliseconds 1200
}

$deadline = (Get-Date).AddSeconds(40)
do { Start-Sleep -Milliseconds 500; $wins = Windows } until ($wins.Count -gt 0 -or $proc.HasExited -or (Get-Date) -gt $deadline)
if ($wins.Count -eq 0) { Shot 'desktop' $null; Get-Content "$Out/stderr.txt"; throw "no window, exited=$($proc.HasExited)" }
Start-Sleep 6
$main = (Windows)[0]
Shot '00-desktop' $null
Shot '01-main' $main
Tree 'tree-main' $main
Press $main 'project-open-p1'
Shot '02-project' $main
Press $main 'nav-coordinator'
[System.Windows.Forms.SendKeys]::SendWait('^,')
Start-Sleep 3
$settings = Windows | Where-Object { $_.Current.NativeWindowHandle -ne $main.Current.NativeWindowHandle } | Select-Object -First 1
if ($settings) {
  Tree 'tree-settings' $settings
  foreach ($page in 'general', 'models', 'machines', 'usage') {
    Press $settings "settings-nav-$page"
    Shot "settings-$page" $settings
  }
} else { Write-Host 'settings did not open'; Shot 'settings-missing' $null }
function Click($e) {
  $r = $e.Current.BoundingRectangle
  [Win]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)) | Out-Null
  Start-Sleep -Milliseconds 300
  [Win]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero); [Win]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 1500
}
function Shell($match) {
  foreach ($root in $A::RootElement.FindAll($Scope::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
    if ($root.Current.ClassName -notmatch 'TrayWnd|Overflow') { continue }
    foreach ($e in $root.FindAll($Scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
      Add-Content "$Out/tree-tray.txt" "$($root.Current.ClassName) | $($e.Current.ClassName) | $($e.Current.AutomationId) | $($e.Current.Name)"
      if ($e.Current.ClassName -match 'SystemTray|Notify' -and $e.Current.Name -match $match) { return $e }
    }
  }
}
if ($settings) { $settings.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close(); Start-Sleep 1 }
$chevron = Shell 'Hidden'
if ($chevron) { Click $chevron; Shot '20-tray-overflow' $null }
$icon = Shell 'Cairn|防休眠|待你回答'
if ($icon) { Click $icon; Shot '21-tray-popup' $null; Windows | ForEach-Object { Write-Host "win $($_.Current.Name) $($_.Current.BoundingRectangle)" } }
else { Write-Host 'no Cairn tray icon'; Shot '21-tray-missing' $null }
Write-Host "windows: $((Windows).Count) exited: $($proc.HasExited)"
Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize AppsUseLightTheme 0
Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize SystemUsesLightTheme 0
Stop-Process -Id $proc.Id
Start-Sleep 1
$proc = Start-Process $Exe -PassThru
do { Start-Sleep -Milliseconds 500; $wins = Windows } until ($wins.Count -gt 0 -or $proc.HasExited)
Start-Sleep 6
$main = (Windows)[0]
Shot '10-dark-main' $main
Shot '11-dark-desktop' $null
Stop-Process -Id $proc.Id
