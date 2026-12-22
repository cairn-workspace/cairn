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
}
'@
[Win]::SetProcessDPIAware() | Out-Null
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
