# Real-desktop input and capture for the Windows CI tour (windows-chrome-tour.mjs): finds the Cairn main window,
# moves and clicks the real cursor, sends keys, asks the window under a point what it is (WM_NCHITTEST), and
# captures the whole screen. Every action prints one JSON line.
param(
  [Parameter(Mandatory = $true)][string]$Action,
  [int]$ProcessId = 0,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$DX = 0,
  [int]$DY = 0,
  [int]$W = 0,
  [int]$H = 0,
  [string]$Out = '',
  [string]$Keys = ''
)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public static class CairnDesk {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

  public static IntPtr MainWindow(uint pid) {
    IntPtr found = IntPtr.Zero;
    long area = 0;
    EnumWindows((hwnd, l) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != pid) return true;
      var title = new StringBuilder(256);
      GetWindowText(hwnd, title, 256);
      if (title.ToString() != "Cairn") return true;
      RECT r;
      GetWindowRect(hwnd, out r);
      long a = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
      if (a > area) { area = a; found = hwnd; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static string ClassOf(IntPtr hwnd) {
    var sb = new StringBuilder(256);
    GetClassName(hwnd, sb, 256);
    return sb.ToString();
  }

  public static int HitTest(IntPtr hwnd, int x, int y) {
    int l = (y << 16) | (x & 0xFFFF);
    return (int)SendMessage(hwnd, 0x0084, IntPtr.Zero, (IntPtr)l);
  }

  public static void Down() { mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); }
  public static void Up() { mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }

  public static void Chord(byte[] keys) {
    foreach (var k in keys) { keybd_event(k, 0, 0, UIntPtr.Zero); Thread.Sleep(30); }
    for (int i = keys.Length - 1; i >= 0; i--) { keybd_event(keys[i], 0, 2, UIntPtr.Zero); Thread.Sleep(30); }
  }
}
'@

function Emit($value) { $value | ConvertTo-Json -Compress -Depth 6 | Write-Output }

function Resolve-Window {
  if ($ProcessId -le 0) { throw 'missing -ProcessId' }
  $hwnd = [CairnDesk]::MainWindow([uint32]$ProcessId)
  if ($hwnd -eq [IntPtr]::Zero) { throw "no Cairn window for process $ProcessId" }
  return $hwnd
}

function Window-Info($hwnd) {
  $r = New-Object CairnDesk+RECT
  [void][CairnDesk]::GetWindowRect($hwnd, [ref]$r)
  $c = New-Object CairnDesk+RECT
  [void][CairnDesk]::GetClientRect($hwnd, [ref]$c)
  $p = New-Object CairnDesk+POINT
  [void][CairnDesk]::ClientToScreen($hwnd, [ref]$p)
  $style = [CairnDesk]::GetWindowLong($hwnd, -16)
  return [ordered]@{
    hwnd = $hwnd.ToInt64()
    rect = @{ left = $r.Left; top = $r.Top; right = $r.Right; bottom = $r.Bottom }
    client = @{ x = $p.X; y = $p.Y; width = $c.Right; height = $c.Bottom }
    visible = [CairnDesk]::IsWindowVisible($hwnd)
    zoomed = [CairnDesk]::IsZoomed($hwnd)
    iconic = [CairnDesk]::IsIconic($hwnd)
    hasMenu = ([CairnDesk]::GetMenu($hwnd) -ne [IntPtr]::Zero)
    # A frameless Tauri window keeps WS_CAPTION (Windows needs it for snapping and the shadow), so a visible caption
    # is a client area that starts below the window's top edge.
    captionHeight = ($p.Y - $r.Top)
    hasCaption = (($p.Y - $r.Top) -gt 8)
    hasSizeFrame = (($style -band 0x00040000) -ne 0)
    dpi = [CairnDesk]::GetDpiForWindow($hwnd)
    screen = @{ width = [CairnDesk]::GetSystemMetrics(0); height = [CairnDesk]::GetSystemMetrics(1) }
  }
}

$vk = @{ win = 0x5B; alt = 0x12; ctrl = 0x11; shift = 0x10; up = 0x26; down = 0x28; left = 0x25; right = 0x27; f4 = 0x73 }

switch ($Action) {
  'info' {
    Emit (Window-Info (Resolve-Window))
  }
  'place' {
    $hwnd = Resolve-Window
    [void][CairnDesk]::ShowWindow($hwnd, 9)
    [void][CairnDesk]::SetWindowPos($hwnd, [IntPtr]::Zero, $X, $Y, $W, $H, 0x0004)
    [void][CairnDesk]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 400
    Emit (Window-Info $hwnd)
  }
  'focus' {
    $hwnd = Resolve-Window
    [void][CairnDesk]::SetForegroundWindow($hwnd)
    Emit @{ ok = $true }
  }
  'move' {
    [void][CairnDesk]::SetCursorPos($X, $Y)
    Emit @{ ok = $true; x = $X; y = $Y }
  }
  'click' {
    [void][CairnDesk]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 120
    [CairnDesk]::Down(); Start-Sleep -Milliseconds 60; [CairnDesk]::Up()
    Emit @{ ok = $true; x = $X; y = $Y }
  }
  'dblclick' {
    [void][CairnDesk]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 120
    [CairnDesk]::Down(); Start-Sleep -Milliseconds 40; [CairnDesk]::Up()
    Start-Sleep -Milliseconds 90
    [CairnDesk]::Down(); Start-Sleep -Milliseconds 40; [CairnDesk]::Up()
    Emit @{ ok = $true; x = $X; y = $Y }
  }
  'drag' {
    [void][CairnDesk]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 150
    [CairnDesk]::Down()
    Start-Sleep -Milliseconds 150
    $steps = 12
    for ($i = 1; $i -le $steps; $i++) {
      [void][CairnDesk]::SetCursorPos($X + [int]($DX * $i / $steps), $Y + [int]($DY * $i / $steps))
      Start-Sleep -Milliseconds 30
    }
    Start-Sleep -Milliseconds 150
    [CairnDesk]::Up()
    Start-Sleep -Milliseconds 400
    Emit @{ ok = $true }
  }
  'keys' {
    $codes = @($Keys.Split('+') | ForEach-Object { [byte]$vk[$_.Trim().ToLower()] })
    [CairnDesk]::Chord($codes)
    Start-Sleep -Milliseconds 600
    Emit @{ ok = $true; keys = $Keys }
  }
  'hittest' {
    $p = New-Object CairnDesk+POINT
    $p.X = $X; $p.Y = $Y
    $hwnd = [CairnDesk]::WindowFromPoint($p)
    $root = [CairnDesk]::GetAncestor($hwnd, 2)
    Emit @{
      x = $X; y = $Y
      hwnd = $hwnd.ToInt64()
      class = [CairnDesk]::ClassOf($hwnd)
      root = $root.ToInt64()
      code = [CairnDesk]::HitTest($hwnd, $X, $Y)
      rootCode = [CairnDesk]::HitTest($root, $X, $Y)
    }
  }
  'shot' {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $gfx.Dispose(); $bmp.Dispose()
    Emit @{ ok = $true; out = $Out; width = $bounds.Width; height = $bounds.Height }
  }
  'resolution' {
    $result = 'unchanged'
    try {
      Set-DisplayResolution -Width $W -Height $H -Force -ErrorAction Stop | Out-Null
      $result = 'set'
    } catch {
      $result = "failed: $($_.Exception.Message)"
    }
    Start-Sleep -Milliseconds 800
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    Emit @{ result = $result; width = $bounds.Width; height = $bounds.Height }
  }
  default { throw "unknown action $Action" }
}
