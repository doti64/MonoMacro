# MonoMacro global input recorder.
# Installs low-level keyboard and mouse hooks and streams raw input events as
# JSON lines on stdout. Injected events (from SendInput) are ignored.
# The process exits when its stdin is closed or killed.
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class MonoRecorder
{
    delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int x; public int y; }
    [StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; public uint lPrivate; }

    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll", SetLastError = true)] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG lpMsg);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string lpModuleName);

    const int WH_KEYBOARD_LL = 13;
    const int WH_MOUSE_LL = 14;
    const uint WM_QUIT = 0x0012;
    const int WM_MOUSEMOVE = 0x0200;
    const int WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_MBUTTONDOWN = 0x0207, WM_MBUTTONUP = 0x0208, WM_MOUSEWHEEL = 0x020A;

    static readonly ConcurrentQueue<string> Queue = new ConcurrentQueue<string>();
    static volatile bool Running = true;
    static Stopwatch Clock;
    static HookProc kbProc;
    static HookProc mouseProc;
    static IntPtr kbHook = IntPtr.Zero;
    static IntPtr mouseHook = IntPtr.Zero;
    static uint hookThreadId = 0;
    static int lastMoveX = int.MinValue;
    static int lastMoveY = int.MinValue;
    static long lastMoveEmit = -1000;

    public static void Init()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch { try { SetProcessDPIAware(); } catch { } }
        Console.OutputEncoding = new System.Text.ASCIIEncoding();
    }

    static long Now() { return Clock.ElapsedMilliseconds; }

    static string Bool(bool b) { return b ? "true" : "false"; }

    static IntPtr KeyHook(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            bool injected = (k.flags & 0x10) != 0;
            if (!injected)
            {
                long wp = wParam.ToInt64();
                bool down = wp == 0x0100 || wp == 0x0104;
                bool ext = (k.flags & 0x01) != 0;
                Queue.Enqueue("{\"type\":\"key\",\"vk\":" + k.vkCode + ",\"extended\":" + Bool(ext) + ",\"down\":" + Bool(down) + ",\"time\":" + Now() + "}");
            }
        }
        return CallNextHookEx(kbHook, nCode, wParam, lParam);
    }

    static void EmitMove(MSLLHOOKSTRUCT m, long now)
    {
        lastMoveX = m.pt.x;
        lastMoveY = m.pt.y;
        lastMoveEmit = now;
        Queue.Enqueue("{\"type\":\"move\",\"x\":" + m.pt.x + ",\"y\":" + m.pt.y + ",\"time\":" + now + "}");
    }

    static IntPtr MouseHook(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            MSLLHOOKSTRUCT m = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            bool injected = (m.flags & 0x01) != 0;
            if (!injected)
            {
                int msg = wParam.ToInt32();
                long now = Now();
                if (msg == WM_MOUSEMOVE)
                {
                    // Throttle to one sample roughly every 8 ms unless the cursor moved at least 4 px.
                    bool movedFar = Math.Abs(m.pt.x - lastMoveX) >= 4 || Math.Abs(m.pt.y - lastMoveY) >= 4;
                    if ((m.pt.x != lastMoveX || m.pt.y != lastMoveY) && (now - lastMoveEmit >= 8 || movedFar))
                    {
                        EmitMove(m, now);
                    }
                }
                else if (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP || msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP || msg == WM_MBUTTONDOWN || msg == WM_MBUTTONUP)
                {
                    string btn = (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP) ? "left" : ((msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP) ? "right" : "middle");
                    bool down = msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN;
                    if (m.pt.x != lastMoveX || m.pt.y != lastMoveY) EmitMove(m, now);
                    Queue.Enqueue("{\"type\":\"button\",\"button\":\"" + btn + "\",\"down\":" + Bool(down) + ",\"x\":" + m.pt.x + ",\"y\":" + m.pt.y + ",\"time\":" + now + "}");
                }
                else if (msg == WM_MOUSEWHEEL)
                {
                    int delta = (short)((m.mouseData >> 16) & 0xFFFF);
                    Queue.Enqueue("{\"type\":\"wheel\",\"delta\":" + delta + ",\"x\":" + m.pt.x + ",\"y\":" + m.pt.y + ",\"time\":" + now + "}");
                }
            }
        }
        return CallNextHookEx(mouseHook, nCode, wParam, lParam);
    }

    static void WriterLoop()
    {
        TextWriter o = Console.Out;
        while (Running || !Queue.IsEmpty)
        {
            string s;
            if (Queue.TryDequeue(out s))
            {
                try { o.WriteLine(s); o.Flush(); } catch { }
            }
            else
            {
                Thread.Sleep(3);
            }
        }
    }

    public static int Run()
    {
        Clock = Stopwatch.StartNew();
        Thread writer = new Thread(new ThreadStart(WriterLoop));
        writer.IsBackground = true;
        writer.Start();

        hookThreadId = GetCurrentThreadId();
        IntPtr hMod = GetModuleHandle(null);
        kbProc = new HookProc(KeyHook);
        mouseProc = new HookProc(MouseHook);
        kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbProc, hMod, 0);
        if (kbHook == IntPtr.Zero)
        {
            Console.Out.WriteLine("{\"type\":\"error\",\"message\":\"Could not install the keyboard hook (Win32 error " + Marshal.GetLastWin32Error() + ").\"}");
            Console.Out.Flush();
            return 2;
        }
        mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, hMod, 0);
        if (mouseHook == IntPtr.Zero)
        {
            Console.Out.WriteLine("{\"type\":\"error\",\"message\":\"Could not install the mouse hook (Win32 error " + Marshal.GetLastWin32Error() + ").\"}");
            Console.Out.Flush();
            return 3;
        }
        Console.Out.WriteLine("{\"type\":\"ready\"}");
        Console.Out.Flush();

        // Quit when stdin is closed by the parent process.
        Thread watcher = new Thread(delegate()
        {
            try { Console.In.ReadLine(); } catch { }
            Running = false;
            if (hookThreadId != 0) PostThreadMessage(hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        });
        watcher.IsBackground = true;
        watcher.Start();

        MSG msg;
        while (Running && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        Running = false;
        if (kbHook != IntPtr.Zero) UnhookWindowsHookEx(kbHook);
        if (mouseHook != IntPtr.Zero) UnhookWindowsHookEx(mouseHook);
        Thread.Sleep(40);
        return 0;
    }
}
'@

[MonoRecorder]::Init()
exit ([MonoRecorder]::Run())
