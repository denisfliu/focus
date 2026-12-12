// focus-guard: the native half of a lockdown.
//
// While locked it (1) swallows the keys that leave the session (Win, Alt+Tab, Alt+Esc, Ctrl+Esc),
// turning Alt+Tab into a cycle over the allowed windows, (2) hands the foreground back whenever a
// window outside the allowlist takes it, (3) hides the taskbar, and (4) keeps the windows of allowed
// apps that are on show in front of the focus window, never minimised, and inside their panes: the
// user may move and size them there, but not past the pane's edges.
//
// It is driven over stdin by the Electron app, one tab-separated command per line, and it fails
// open: when stdin closes (the app quit or crashed) everything is undone and the process exits.
// Ctrl+Alt+Del is never touched and Task Manager is always allowed, so there is always a way out.
//
// Built with the .NET Framework 4.8 compiler, so C# 5 syntax only.

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Guard
{
    // ---- state, touched only on the message-loop thread ----
    static bool dry;                 // report what would happen, change nothing
    static bool locked;
    static IntPtr home;              // the focus window
    static string homePath = "";     // its executable; every window of that program counts as home
    static HashSet<string> allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    // The app windows held topmost over panes of the focus window, by dock name (see ExeOf).
    static Dictionary<string, Docked> docks = new Dictionary<string, Docked>(StringComparer.OrdinalIgnoreCase);
    // Other windows of allowed apps (an editor, a dialog) raised so they can come in front of a docked window.
    static HashSet<IntPtr> floated = new HashSet<IntPtr>();
    // Windows minimised to take them off the screen (see Away); put back when they are docked again or the lock ends.
    static HashSet<IntPtr> away = new HashSet<IntPtr>();
    static IntPtr lastGood;          // last allowed window that had the foreground
    static IntPtr lastFg;
    static IntPtr lastBounced;
    static int lastBounceTick;
    static string lastWindows = null;

    class Docked
    {
        public string exe;
        public IntPtr hwnd;          // zero while the app has not opened a window for this dock yet
        public int x, y, w, h;       // its pane, on screen
        public bool shown = true;    // false while its tab is off show: the window is remembered but left alone
        public RECT settled;         // the window rectangle last checked against the pane, so a still window is left alone
        public string lastWhy = "";  // the last correction reported, so a repeating one is not reported every tick
        public int lastWhyTick;
    }

    static Control ui;
    static IntPtr kbHook;
    static HookProc kbProc;          // kept referenced so the delegates are not collected
    static WinEventProc fgProc;
    static StreamWriter stdout;
    static readonly object outLock = new object();

    /** Programs that may always take the foreground: the way out, the lock screen, and input helpers. */
    static readonly HashSet<string> SystemExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "taskmgr.exe", "lockapp.exe", "logonui.exe", "consent.exe", "credentialuibroker.exe",
        "textinputhost.exe", "ctfmon.exe", "screenclippinghost.exe", "snippingtool.exe", "focus-guard.exe",
    };

    [STAThread]
    static void Main(string[] args)
    {
        dry = Array.IndexOf(args, "--dry") >= 0;
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
        stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));

        ui = new Control();
        IntPtr handle = ui.Handle; // forces the window that BeginInvoke posts to
        GC.KeepAlive(handle);

        // A previous run that was killed mid-lock may have left the taskbar hidden.
        if (!dry) Taskbar(true);

        kbProc = KeyboardProc;
        if (!dry) kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbProc, GetModuleHandle(null), 0);
        fgProc = OnForeground;
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, fgProc, 0, 0, 0);

        var timer = new System.Windows.Forms.Timer();
        timer.Interval = 500;
        timer.Tick += delegate { Tick(); };
        timer.Start();

        AppDomain.CurrentDomain.ProcessExit += delegate { Release(); };

        var reader = new Thread(delegate ()
        {
            try
            {
                string line;
                while ((line = stdin.ReadLine()) != null)
                {
                    string captured = line;
                    ui.BeginInvoke((MethodInvoker)delegate { Handle(captured); });
                }
            }
            catch (Exception) { }
            ui.BeginInvoke((MethodInvoker)delegate { Application.ExitThread(); });
        });
        reader.IsBackground = true;
        reader.Start();

        Emit("ready", dry ? "dry" : "live");
        Application.Run();
        Release();
    }

    // ---- commands ----

    static void Handle(string line)
    {
        string[] p = line.Split('\t');
        try
        {
            switch (p[0])
            {
                case "lock":
                    home = new IntPtr(long.Parse(p[1]));
                    homePath = PathOf(home);
                    locked = true;
                    lastGood = home;
                    lastFg = IntPtr.Zero;
                    if (!dry) Taskbar(false);
                    Check();
                    break;
                case "unlock":
                    Release();
                    break;
                case "allow":
                    allowed.Clear();
                    for (int i = 1; i < p.Length; i++) if (p[i].Length > 0) allowed.Add(p[i]);
                    ReportWindows(true);
                    break;
                case "probe":
                    ReportWindows(true);
                    break;
                case "dock":
                    Dock(p[1], int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4]), int.Parse(p[5]), p[6] == "1");
                    break;
                case "fit":
                    Fit(p[1], int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4]), int.Parse(p[5]));
                    break;
                case "hide":
                    Hide(p[1]);
                    break;
                case "close":
                    Close(p[1]);
                    break;
                case "closeapp":
                    CloseApp(p[1]);
                    break;
                case "undock":
                    if (p.Length > 1 && p[1].Length > 0) Undock(p[1]);
                    else UndockAll();
                    break;
                case "home":
                    if (!dry && home != IntPtr.Zero) Activate(home);
                    break;
                case "quit":
                    Application.ExitThread();
                    break;
            }
        }
        catch (Exception e)
        {
            Emit("error", p[0], e.Message);
        }
    }

    /** Undo everything a lock changed. Safe to call more than once. */
    static void Release()
    {
        bool was = locked;
        locked = false;
        UndockAll();
        if (was && !dry) Taskbar(true);
    }

    // ---- foreground policy ----

    static void OnForeground(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        Check();
    }

    static void Tick()
    {
        Check();
        AdoptWaiting();
        Verify();
        ReportWindows(false);
        if (locked && !dry)
        {
            IntPtr tray = FindWindow("Shell_TrayWnd", null);
            if (tray != IntPtr.Zero && IsWindowVisible(tray)) Taskbar(false);
        }
    }

    const int HOME = 1, SYSTEM = 2, APP = 3, BLOCKED = 0;

    static int Classify(IntPtr hwnd, out string exe)
    {
        string path = PathOf(hwnd);
        exe = path.Length == 0 ? "" : Path.GetFileName(path).ToLowerInvariant();
        if (path.Length > 0 && string.Equals(path, homePath, StringComparison.OrdinalIgnoreCase)) return HOME;
        if (SystemExes.Contains(exe)) return SYSTEM;
        if (allowed.Contains(exe)) return APP;
        return BLOCKED;
    }

    static void Check()
    {
        if (!locked) return;
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return; // secure desktop, or a switch in progress
        string exe;
        int kind = Classify(fg, out exe);
        if (kind != BLOCKED)
        {
            if (kind != SYSTEM) lastGood = fg;
            if (fg != lastFg)
            {
                lastFg = fg;
                if (kind == APP) Float(fg);
                // The moment the user turns to the chat is the moment a docked window must still be showing.
                Verify();
                // For a docked window, which dock it is: an app may have a window in each of two panes.
                string dock = "";
                foreach (var pair in docks) if (pair.Value.hwnd == fg) dock = pair.Key;
                Emit("fg", kind == HOME ? "home" : kind == SYSTEM ? "system" : "app", exe, dock);
            }
            return;
        }
        int now = Environment.TickCount;
        if (fg != lastBounced || now - lastBounceTick > 3000)
        {
            lastBounced = fg;
            lastBounceTick = now;
            Emit("bounced", exe.Length == 0 ? "unknown" : exe, Title(fg));
        }
        lastFg = fg;
        if (dry) return;
        bool goodAlive = lastGood != IntPtr.Zero && IsWindow(lastGood) && IsWindowVisible(lastGood) && !IsIconic(lastGood);
        Activate(goodAlive ? lastGood : home);
    }

    // ---- keys ----

    static IntPtr KeyboardProc(int code, IntPtr wParam, IntPtr lParam)
    {
        if (code >= 0 && locked)
        {
            KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            bool injected = (k.flags & 0x10) != 0;
            if (!injected)
            {
                int msg = wParam.ToInt32();
                bool down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
                bool alt = (k.flags & 0x20) != 0;
                bool ctrl = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
                if (k.vkCode == VK_LWIN || k.vkCode == VK_RWIN) return (IntPtr)1;
                // Ctrl+Alt+arrow moves between panes from anywhere, a docked app included.
                if (alt && ctrl && k.vkCode >= VK_LEFT && k.vkCode <= VK_DOWN)
                {
                    if (down) Emit("nav", k.vkCode == VK_LEFT ? "left" : k.vkCode == VK_UP ? "up" : k.vkCode == VK_RIGHT ? "right" : "down");
                    return (IntPtr)1;
                }
                // Ctrl+Alt+Enter fits the app windows to their panes, also from anywhere.
                if (alt && ctrl && k.vkCode == VK_RETURN)
                {
                    if (down) Emit("fit");
                    return (IntPtr)1;
                }
                // Ctrl+Alt+Space shows or hides the chat, also from anywhere.
                if (alt && ctrl && k.vkCode == VK_SPACE)
                {
                    if (down) Emit("chat");
                    return (IntPtr)1;
                }
                if (k.vkCode == VK_TAB && alt)
                {
                    if (down)
                    {
                        MaskAlt();
                        bool back = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                        ui.BeginInvoke((MethodInvoker)delegate { Cycle(back); });
                    }
                    return (IntPtr)1;
                }
                // Alt+Esc, Ctrl+Esc and Ctrl+Shift+Esc; Task Manager stays reachable through Ctrl+Alt+Del.
                if (k.vkCode == VK_ESCAPE && (alt || ctrl)) return (IntPtr)1;
            }
        }
        return CallNextHookEx(kbHook, code, wParam, lParam);
    }

    /** Alt held with every other key swallowed reads as a lone Alt tap and opens the menu bar; an unassigned key prevents that. */
    static void MaskAlt()
    {
        keybd_event(0xE8, 0, 0, UIntPtr.Zero);
        keybd_event(0xE8, 0, 2, UIntPtr.Zero);
    }

    /** Alt+Tab inside the lock: step through the focus window and the allowed apps' windows. */
    static void Cycle(bool back)
    {
        if (!locked) return;
        var list = new List<long>();
        if (home != IntPtr.Zero) list.Add(home.ToInt64());
        foreach (var w in AllowedWindows()) if (!list.Contains(w.Key.ToInt64())) list.Add(w.Key.ToInt64());
        if (list.Count < 2) return;
        list.Sort();
        int at = list.IndexOf(GetForegroundWindow().ToInt64());
        int next = at < 0 ? 0 : (at + (back ? list.Count - 1 : 1)) % list.Count;
        Activate(new IntPtr(list[next]));
    }

    // ---- windows ----

    static bool Eligible(IntPtr hwnd)
    {
        if (!IsWindowVisible(hwnd)) return false;
        if (GetWindow(hwnd, GW_OWNER) != IntPtr.Zero) return false;
        if (GetWindowTextLength(hwnd) == 0) return false;
        if ((GetWindowLong(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) return false;
        int cloaked;
        if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return false;
        return true;
    }

    /** Every ordinary top-level window that belongs to an allowed app, with the app's executable name. */
    static List<KeyValuePair<IntPtr, string>> AllowedWindows()
    {
        var found = new List<KeyValuePair<IntPtr, string>>();
        if (allowed.Count == 0) return found;
        var byPid = new Dictionary<uint, string>();
        EnumWindows(delegate (IntPtr hwnd, IntPtr l)
        {
            if (!Eligible(hwnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            string exe;
            if (!byPid.TryGetValue(pid, out exe))
            {
                string path = PathOf(hwnd);
                exe = path.Length == 0 ? "" : Path.GetFileName(path).ToLowerInvariant();
                byPid[pid] = exe;
            }
            if (allowed.Contains(exe)) found.Add(new KeyValuePair<IntPtr, string>(hwnd, exe));
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static void ReportWindows(bool force)
    {
        var names = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var w in AllowedWindows()) names.Add(w.Value);
        string joined = string.Join("\t", names);
        if (!force && joined == lastWindows) return;
        lastWindows = joined;
        Emit("windows", joined);
    }

    /** A dock is named by its app's executable, plus "#n" for a second or later window of the same app. */
    static string ExeOf(string key)
    {
        int i = key.IndexOf('#');
        return i < 0 ? key : key.Substring(0, i);
    }

    /**
     * Give a dock a pane. It holds on to the window it has; without one it takes the app's largest
     * window that no other dock holds, or waits for one to open.
     */
    static void Dock(string key, int x, int y, int w, int h, bool activate)
    {
        Docked d;
        if (!docks.TryGetValue(key, out d))
        {
            d = new Docked();
            d.exe = ExeOf(key);
            docks[key] = d;
        }
        d.shown = true;
        if (d.hwnd != IntPtr.Zero && !(IsWindow(d.hwnd) && Eligible(d.hwnd))) d.hwnd = IntPtr.Zero;
        bool moved = d.x != x || d.y != y || d.w != w || d.h != h;
        // A window that filled its pane keeps filling it when the pane's edges move.
        RECT was;
        bool filled = moved && d.w > 0 && d.hwnd != IntPtr.Zero && !IsIconic(d.hwnd) && GetWindowRect(d.hwnd, out was)
            && Near(was.left, d.x) && Near(was.top, d.y) && Near(was.right, d.x + d.w) && Near(was.bottom, d.y + d.h);
        if (moved) d.settled = new RECT();
        d.x = x; d.y = y; d.w = w; d.h = h;
        if (d.hwnd == IntPtr.Zero && !Adopt(d)) { Emit("docked", key, "0"); return; }
        if (!dry)
        {
            Back(d.hwnd);
            Place(d);
            // A pane that changed is being changed by the user (a dragged edge), so the window follows at once.
            if (filled) Fill(d);
            else Clamp(d, moved);
            if (activate) Activate(d.hwnd);
        }
        Emit("docked", key, "1");
    }

    /** Find a window for a dock that has none. */
    static bool Adopt(Docked d)
    {
        IntPtr best = IntPtr.Zero;
        long bestArea = -1;
        foreach (var win in AllowedWindows())
        {
            if (!string.Equals(win.Value, d.exe, StringComparison.OrdinalIgnoreCase)) continue;
            bool taken = false;
            foreach (Docked other in docks.Values) if (other.hwnd == win.Key) taken = true;
            if (taken) continue;
            RECT r;
            GetWindowRect(win.Key, out r);
            long area = IsIconic(win.Key) ? 0 : (long)(r.right - r.left) * (r.bottom - r.top);
            if (area > bestArea) { bestArea = area; best = win.Key; }
        }
        if (best == IntPtr.Zero) return false;
        d.hwnd = best;
        d.settled = new RECT();
        floated.Remove(best);
        return true;
    }

    /** Docks still waiting for a window take one as soon as their app opens it. */
    static void AdoptWaiting()
    {
        foreach (string key in new List<string>(docks.Keys))
        {
            Docked d = docks[key];
            if (!d.shown || d.hwnd != IntPtr.Zero || !Adopt(d)) continue;
            if (!dry) { Back(d.hwnd); Place(d); Clamp(d, false); }
            Emit("docked", key, "1");
        }
    }

    /** Keep a docked window showing in front of the focus window, without giving it the keyboard. */
    static void Place(Docked d)
    {
        if (IsIconic(d.hwnd)) ShowWindow(d.hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(d.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    /**
     * A docked window is the user's to move and size, but only inside its pane: one that is larger
     * than the pane is shrunk to it, and one that reaches outside is slid back in. The whole window
     * counts, the resize borders Windows draws outside the visible frame included, so that those
     * never lie over the edge between two panes. A maximised window is taken to mean "fill the pane".
     * True if the window was changed.
     */
    static bool Clamp(Docked d, bool force)
    {
        if (d.w <= 0 || d.h <= 0 || IsIconic(d.hwnd)) return false;
        // Not while the user is dragging it; the correction waits for the mouse button to come up.
        if (!force && (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0) return false;
        if (IsZoomed(d.hwnd)) { Fill(d); return true; }
        RECT r;
        if (!GetWindowRect(d.hwnd, out r)) return false;
        // An app with a minimum size larger than the pane keeps it; asking again would change nothing.
        if (Same(r, d.settled)) return false;
        int w = Math.Min(r.right - r.left, d.w), h = Math.Min(r.bottom - r.top, d.h);
        int x = Math.Max(d.x, Math.Min(r.left, d.x + d.w - w)), y = Math.Max(d.y, Math.Min(r.top, d.y + d.h - h));
        bool change = x != r.left || y != r.top || w != r.right - r.left || h != r.bottom - r.top;
        if (change) SetWindowPos(d.hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE);
        GetWindowRect(d.hwnd, out d.settled);
        return change;
    }

    /** Size a docked window so that it covers its pane. */
    static void Fill(Docked d)
    {
        // A minimised or maximised window ignores a new size until it is restored.
        if (IsIconic(d.hwnd) || IsZoomed(d.hwnd)) ShowWindow(d.hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(d.hwnd, HWND_TOPMOST, d.x, d.y, d.w, d.h, SWP_NOACTIVATE);
        GetWindowRect(d.hwnd, out d.settled);
    }

    /** On request: size a docked window to its pane. */
    static void Fit(string key, int x, int y, int w, int h)
    {
        Docked d;
        if (dry || !docks.TryGetValue(key, out d) || d.hwnd == IntPtr.Zero || !IsWindow(d.hwnd)) return;
        d.x = x; d.y = y; d.w = w; d.h = h;
        Fill(d);
    }

    static bool Near(int a, int b)
    {
        return Math.Abs(a - b) <= 2;
    }

    static bool Same(RECT a, RECT b)
    {
        return a.left == b.left && a.top == b.top && a.right == b.right && a.bottom == b.bottom;
    }

    /**
     * Docked windows stay on show and inside their panes: one that was hidden, minimised, pushed
     * behind the focus window or taken outside its pane is brought back, and the reason is reported
     * so it lands in the log.
     */
    static void Verify()
    {
        if (dry || docks.Count == 0) return;
        foreach (string exe in new List<string>(docks.Keys))
        {
            Docked d = docks[exe];
            if (d.hwnd == IntPtr.Zero) continue;
            // A closed window leaves its dock waiting for the next one.
            if (!IsWindow(d.hwnd)) { d.hwnd = IntPtr.Zero; continue; }
            if (!d.shown) continue;
            string why = "";
            if (!IsWindowVisible(d.hwnd)) why += " hidden";
            if (IsIconic(d.hwnd)) why += " minimised";
            if ((GetWindowLong(d.hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0) why += " not-topmost";
            else if (home != IntPtr.Zero && IsWindow(home) && !Above(d.hwnd, home)) why += " behind";
            if (why.Length > 0) Place(d);
            if (Clamp(d, false)) why += " outside-pane";
            if (why.Length == 0) { d.lastWhy = ""; continue; }
            // Windows can decline to make a window topmost; say so, since everything else rests on it.
            if ((GetWindowLong(d.hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0) why += " topmost-refused";
            int tick = Environment.TickCount;
            if (why != d.lastWhy || tick - d.lastWhyTick > 30000)
            {
                d.lastWhy = why;
                d.lastWhyTick = tick;
                Emit("redock", exe, why.Trim());
            }
        }
    }

    /** Whether window a is in front of window b. */
    static bool Above(IntPtr a, IntPtr b)
    {
        for (IntPtr h = GetWindow(b, GW_HWNDPREV); h != IntPtr.Zero; h = GetWindow(h, GW_HWNDPREV))
            if (h == a) return true;
        return false;
    }

    /** Let another window of an allowed app come in front of the docked ones, which are topmost. */
    static void Float(IntPtr hwnd)
    {
        if (dry || docks.Count == 0) return;
        foreach (Docked d in docks.Values) if (d.hwnd == hwnd) return;
        if ((GetWindowLong(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) return;
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        floated.Add(hwnd);
    }

    static void Lower(IntPtr hwnd)
    {
        if (hwnd != IntPtr.Zero && IsWindow(hwnd) && !dry)
            SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    /**
     * Its tab went off show: the window is minimised, and the dock remembers it for when the tab
     * returns. Minimised and not merely sent behind the focus window, so that nothing about window
     * order can leave it on screen. Other windows of the app that were let in front go with it.
     */
    static void Hide(string key)
    {
        Docked d;
        if (!docks.TryGetValue(key, out d)) return;
        d.shown = false;
        Away(d.hwnd);
        foreach (IntPtr h in new List<IntPtr>(floated))
        {
            string path = IsWindow(h) ? PathOf(h) : "";
            bool wanted = false;
            foreach (Docked o in docks.Values)
                if (o.shown && path.Length > 0 && string.Equals(o.exe, Path.GetFileName(path), StringComparison.OrdinalIgnoreCase)) wanted = true;
            if (wanted) continue;
            floated.Remove(h);
            Away(h);
        }
        Emit("hidden", key, d.hwnd != IntPtr.Zero && IsWindow(d.hwnd) && !IsIconic(d.hwnd) ? "0" : "1");
    }

    /** Take a window off the screen by minimising it. If it had the keyboard, the focus window takes it. */
    static void Away(IntPtr hwnd)
    {
        if (dry || hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        bool hadKeyboard = GetForegroundWindow() == hwnd;
        Lower(hwnd);
        ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
        away.Add(hwnd);
        if (hadKeyboard && locked) Activate(home);
    }

    /** A window that Away minimised is on show again, the size it was. */
    static void Back(IntPtr hwnd)
    {
        if (away.Remove(hwnd) && IsWindow(hwnd) && IsIconic(hwnd)) ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }

    /** Ask a dock's window to close, as its own close button would: the program may still ask about unsaved work. */
    static void Close(string key)
    {
        Docked d;
        if (dry || !docks.TryGetValue(key, out d) || d.hwnd == IntPtr.Zero || !IsWindow(d.hwnd)) return;
        away.Remove(d.hwnd);
        PostMessage(d.hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        d.hwnd = IntPtr.Zero;
    }

    /** Ask every window of an allowed app to close. */
    static void CloseApp(string exe)
    {
        if (dry) return;
        foreach (var w in AllowedWindows())
        {
            if (!string.Equals(w.Value, exe, StringComparison.OrdinalIgnoreCase)) continue;
            away.Remove(w.Key);
            PostMessage(w.Key, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        }
        foreach (Docked d in docks.Values) if (string.Equals(d.exe, exe, StringComparison.OrdinalIgnoreCase)) d.hwnd = IntPtr.Zero;
    }

    static void Undock(string exe)
    {
        Docked d;
        if (!docks.TryGetValue(exe, out d)) return;
        docks.Remove(exe);
        // No pane holds it any more: off the screen while the lock lasts.
        if (locked) Away(d.hwnd);
        else Lower(d.hwnd);
        if (docks.Count == 0) Unfloat();
    }

    static void UndockAll()
    {
        foreach (Docked d in docks.Values) Lower(d.hwnd);
        docks.Clear();
        // Whatever was minimised to keep it off the screen goes back the way it was.
        foreach (IntPtr h in new List<IntPtr>(away)) Back(h);
        away.Clear();
        Unfloat();
    }

    static void Unfloat()
    {
        foreach (IntPtr h in floated) Lower(h);
        floated.Clear();
    }

    static void Activate(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return;
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
        // Windows lets a process set the foreground window only if it received the last input event;
        // an empty injected input makes that true.
        INPUT input = new INPUT();
        SendInput(1, ref input, Marshal.SizeOf(typeof(INPUT)));
        if (SetForegroundWindow(hwnd) && GetForegroundWindow() == hwnd) return;
        uint pid;
        uint target = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint self = GetCurrentThreadId();
        if (target != 0 && target != self && AttachThreadInput(self, target, true))
        {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            AttachThreadInput(self, target, false);
        }
    }

    static void Taskbar(bool show)
    {
        foreach (string cls in new[] { "Shell_TrayWnd", "Shell_SecondaryTrayWnd" })
        {
            IntPtr h = IntPtr.Zero;
            while ((h = FindWindowEx(IntPtr.Zero, h, cls, null)) != IntPtr.Zero)
                ShowWindow(h, show ? SW_SHOWNA : SW_HIDE);
        }
    }

    // ---- helpers ----

    static string PathOf(IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0) return "";
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return "";
        try
        {
            var sb = new StringBuilder(1024);
            int n = sb.Capacity;
            return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : "";
        }
        finally { CloseHandle(h); }
    }

    static string Title(IntPtr hwnd)
    {
        var sb = new StringBuilder(256);
        GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    static void Emit(params string[] fields)
    {
        for (int i = 0; i < fields.Length; i++) fields[i] = i == 0 ? fields[i] : Clean(fields[i], fields[0] == "windows");
        lock (outLock)
        {
            try { stdout.WriteLine(string.Join("\t", fields)); stdout.Flush(); }
            catch (Exception) { }
        }
    }

    static string Clean(string s, bool keepTabs)
    {
        s = s.Replace('\r', ' ').Replace('\n', ' ');
        return keepTabs ? s : s.Replace('\t', ' ');
    }

    // ---- Win32 ----

    const int WH_KEYBOARD_LL = 13, WM_KEYDOWN = 0x100, WM_SYSKEYDOWN = 0x104;
    const int VK_LBUTTON = 0x01, VK_RETURN = 0x0D, VK_SPACE = 0x20, VK_TAB = 0x09, VK_ESCAPE = 0x1B, VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_LWIN = 0x5B, VK_RWIN = 0x5C;
    const int VK_LEFT = 0x25, VK_DOWN = 0x28, VK_UP = 0x26, VK_RIGHT = 0x27;
    const uint EVENT_SYSTEM_FOREGROUND = 3;
    const uint GW_OWNER = 4, GW_HWNDPREV = 3;
    const int GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_TOPMOST = 0x8;
    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;
    const int SW_HIDE = 0, SW_SHOWNORMAL = 1, SW_SHOWNOACTIVATE = 4, SW_SHOWMINNOACTIVE = 7, SW_SHOWNA = 8, SW_RESTORE = 9;
    const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1), HWND_NOTOPMOST = new IntPtr(-2);

    delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
    delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    struct KBDLLHOOKSTRUCT { public int vkCode, scanCode, flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx, dy; public uint mouseData, flags, time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public MOUSEINPUT mi; }

    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam);
    const int WM_CLOSE = 0x0010;
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, ref INPUT input, int size);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr context);
}
