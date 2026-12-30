# MonoMacro Windows input helper.
# A persistent JSON-lines worker: read one request object per line on stdin,
# answer with one JSON line on stdout. Uses SendInput for real mouse/keyboard
# input and GDI for pixel reads. Run with Windows PowerShell 5.1:
#   powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File windowsInput.ps1
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class MonoInput
{
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr hdc, int nXPos, int nYPos);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint uCode, uint uMapType);

    const uint INPUT_MOUSE = 0;
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const uint KEYEVENTF_SCANCODE = 0x0008;
    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint MOUSEEVENTF_WHEEL = 0x0800;

    public static void Init()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch { try { SetProcessDPIAware(); } catch { } }
    }

    static void Send(INPUT input)
    {
        INPUT[] arr = new INPUT[] { input };
        uint sent = SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
        if (sent == 0)
        {
            int err = Marshal.GetLastWin32Error();
            throw new InvalidOperationException("SendInput failed (Win32 error " + err + "). If the target app runs as administrator, run MonoMacro as administrator too.");
        }
    }

    public static void MouseMove(int x, int y)
    {
        int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        if (vw < 2) vw = 2;
        if (vh < 2) vh = 2;
        long nx = ((long)(x - vx) * 65535) / (vw - 1);
        long ny = ((long)(y - vy) * 65535) / (vh - 1);
        if (nx < 0) nx = 0;
        if (nx > 65535) nx = 65535;
        if (ny < 0) ny = 0;
        if (ny > 65535) ny = 65535;
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.mi.dx = (int)nx;
        inp.mi.dy = (int)ny;
        inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        Send(inp);
    }

    public static void MouseButton(string button, bool down)
    {
        uint flag;
        if (button == "right") flag = down ? 0x0008u : 0x0010u;
        else if (button == "middle") flag = down ? 0x0020u : 0x0040u;
        else flag = down ? 0x0002u : 0x0004u;
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.mi.dwFlags = flag;
        Send(inp);
    }

    public static void Wheel(int delta)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.mi.mouseData = unchecked((uint)delta);
        inp.mi.dwFlags = MOUSEEVENTF_WHEEL;
        Send(inp);
    }

    public static void Key(int vk, bool down, bool extended)
    {
        ushort scan = (ushort)(MapVirtualKey((uint)vk, 0) & 0xFF);
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.ki.wVk = scan != 0 ? (ushort)0 : (ushort)vk;
        inp.ki.wScan = scan;
        uint flags = 0;
        if (scan != 0) flags |= KEYEVENTF_SCANCODE;
        if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
        if (!down) flags |= KEYEVENTF_KEYUP;
        inp.ki.dwFlags = flags;
        Send(inp);
    }

    static void Tap(uint vk)
    {
        INPUT d = new INPUT();
        d.type = INPUT_KEYBOARD;
        d.ki.wVk = (ushort)vk;
        d.ki.wScan = (ushort)(MapVirtualKey(vk, 0) & 0xFF);
        d.ki.dwFlags = d.ki.wScan != 0 ? KEYEVENTF_SCANCODE : 0;
        Send(d);
        d.ki.dwFlags = d.ki.dwFlags | KEYEVENTF_KEYUP;
        Send(d);
    }

    public static void TypeText(string text, int intervalMs)
    {
        if (text == null) return;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch == '\r') continue;
            if (ch == '\n') { Tap(0x0D); }
            else if (ch == '\t') { Tap(0x09); }
            else
            {
                INPUT d = new INPUT();
                d.type = INPUT_KEYBOARD;
                d.ki.wScan = ch;
                d.ki.dwFlags = KEYEVENTF_UNICODE;
                Send(d);
                INPUT u = new INPUT();
                u.type = INPUT_KEYBOARD;
                u.ki.wScan = ch;
                u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                Send(u);
                if (char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) i++;
            }
            if (intervalMs > 0 && i < text.Length - 1) Thread.Sleep(intervalMs);
        }
    }

    public static int[] Cursor()
    {
        POINT p;
        if (!GetCursorPos(out p)) throw new InvalidOperationException("GetCursorPos failed.");
        return new int[] { p.X, p.Y };
    }

    public static int[] Pixel(int x, int y)
    {
        IntPtr hdc = GetDC(IntPtr.Zero);
        if (hdc == IntPtr.Zero) throw new InvalidOperationException("Could not access the screen device context.");
        try
        {
            uint c = GetPixel(hdc, x, y);
            if (c == 0xFFFFFFFF) throw new InvalidOperationException("Pixel (" + x + ", " + y + ") is outside the screen.");
            return new int[] { (int)(c & 0xFF), (int)((c >> 8) & 0xFF), (int)((c >> 16) & 0xFF) };
        }
        finally
        {
            ReleaseDC(IntPtr.Zero, hdc);
        }
    }

    public static int[] ScreenSize()
    {
        int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        if (vw <= 0 || vh <= 0) { vw = GetSystemMetrics(0); vh = GetSystemMetrics(1); }
        return new int[] { vw, vh };
    }
}
'@

[MonoInput]::Init()

$stdin = [Console]::In
$stdout = [Console]::Out
$stdout.WriteLine('{"ready":true}')
$stdout.Flush()

while ($true) {
  $line = $stdin.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $resp = @{ id = $id; ok = $true }
    switch ([string]$req.cmd) {
      'move'   { [MonoInput]::MouseMove([int]$req.x, [int]$req.y) }
      'button' { [MonoInput]::MouseButton([string]$req.button, [bool]$req.down) }
      'wheel'  { [MonoInput]::Wheel([int]$req.delta) }
      'key'    { [MonoInput]::Key([int]$req.vk, [bool]$req.down, [bool]$req.extended) }
      'type'   { [MonoInput]::TypeText([string]$req.text, [int]$req.intervalMs) }
      'cursor' { $p = [MonoInput]::Cursor(); $resp.x = [int]$p[0]; $resp.y = [int]$p[1] }
      'pixel'  { $c = [MonoInput]::Pixel([int]$req.x, [int]$req.y); $resp.r = [int]$c[0]; $resp.g = [int]$c[1]; $resp.b = [int]$c[2] }
      'size'   { $s = [MonoInput]::ScreenSize(); $resp.width = [int]$s[0]; $resp.height = [int]$s[1] }
      'ping'   { $resp.pong = $true }
      default  { throw "Unknown command: $($req.cmd)" }
    }
  } catch {
    $msg = $_.Exception.Message
    if ($_.Exception.InnerException) { $msg = $_.Exception.InnerException.Message }
    $resp = @{ id = $id; ok = $false; error = $msg }
  }
  try {
    $stdout.WriteLine(($resp | ConvertTo-Json -Compress))
    $stdout.Flush()
  } catch { }
}
