// focus-guard for macOS: the native half of a lockdown. The Windows one is Guard.cs; both speak the
// same protocol to the Electron app (src/main/guard.ts).
//
// While locked it (1) swallows the keys that leave the session (Cmd+Tab, which instead cycles the
// allowed apps, and Spotlight's Cmd+Space), (2) hides every app outside the allowlist and hands the
// foreground back whenever one of them takes it, and (3) keeps the windows of allowed apps that are
// on show unhidden, never minimised, and inside their panes: the user may move and size them there,
// but not past the pane's edges.
//
// macOS has no way to hold another app's window above one's own, so the Electron app instead puts
// its window one level below ordinary windows for the length of the lock: every window that is not
// hidden is then in front of it. That is why other apps are hidden rather than merely covered.
//
// An app is known by its bundle identifier in lower case ("net.ankiweb.dtop"); the protocol calls
// that its "exe", the Windows word.
//
// It is driven over stdin, one tab-separated command per line, and it fails open: when stdin closes
// (the app quit or crashed) everything is undone and the process exits. Force Quit (Cmd+Option+Esc)
// is never touched, so there is always a way out.
//
// Moving windows and swallowing keys need the Accessibility permission, which macOS grants to the
// app that started Focus. Until it is given the guard reports "permission" and can only hide apps.

import AppKit
import ApplicationServices

// ---- accessibility helpers ----

func axCopy(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success ? value : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    return axCopy(el, attr) as? String
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool {
    return (axCopy(el, attr) as? Bool) ?? false
}

func axElement(_ el: AXUIElement, _ attr: String) -> AXUIElement? {
    guard let value = axCopy(el, attr), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func axSetBool(_ el: AXUIElement, _ attr: String, _ on: Bool) {
    AXUIElementSetAttributeValue(el, attr as CFString, on ? kCFBooleanTrue : kCFBooleanFalse)
}

/** Whether the element still names a window: a closed one, or one whose app has gone, does not answer. */
func axAlive(_ el: AXUIElement) -> Bool {
    return axCopy(el, kAXRoleAttribute as String) != nil
}

/** A window's rectangle on screen, in points from the top left of the main display. */
func axFrame(_ window: AXUIElement) -> CGRect? {
    guard let p = axCopy(window, kAXPositionAttribute as String), let s = axCopy(window, kAXSizeAttribute as String),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &origin)
    AXValueGetValue(s as! AXValue, .cgSize, &size)
    return CGRect(origin: origin, size: size)
}

func axSetFrame(_ window: AXUIElement, _ r: CGRect) {
    var origin = r.origin
    var size = r.size
    guard let p = AXValueCreate(.cgPoint, &origin), let s = AXValueCreate(.cgSize, &size) else { return }
    // Size, place, size: macOS will not grow a window past the screen edge it is still near.
    AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, s)
    AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, p)
    AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, s)
}

/** The ordinary windows of a process: documents and main windows, not sheets, panels or popovers. */
func axWindows(_ pid: pid_t) -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    // A program that has hung must not hang the guard with it.
    AXUIElementSetMessagingTimeout(app, 1.0)
    guard let all = axCopy(app, kAXWindowsAttribute as String) as? [AXUIElement] else { return [] }
    return all.filter { axString($0, kAXSubroleAttribute as String) == (kAXStandardWindowSubrole as String) }
}

func same(_ a: AXUIElement?, _ b: AXUIElement?) -> Bool {
    if let a = a, let b = b { return CFEqual(a, b) }
    return a == nil && b == nil
}

func near(_ a: CGRect, _ b: CGRect) -> Bool {
    return abs(a.minX - b.minX) <= 2 && abs(a.minY - b.minY) <= 2 && abs(a.maxX - b.maxX) <= 2 && abs(a.maxY - b.maxY) <= 2
}

/** What an app is known by: its bundle identifier, or the name of its executable when it has none. */
func ident(_ app: NSRunningApplication) -> String {
    return (app.bundleIdentifier ?? app.executableURL?.lastPathComponent ?? "").lowercased()
}

final class Docked {
    let exe: String
    /** Nil while the app has not opened a window for this dock yet. */
    var window: AXUIElement?
    /** Its pane, on screen. */
    var pane = CGRect.zero
    /** False while its tab is off show: the window is remembered but kept out of sight. */
    var shown = true
    /** The window rectangle last checked against the pane, so a still window is left alone. */
    var settled = CGRect.null
    /** The last correction reported, so a repeating one is not reported every tick. */
    var lastWhy = ""
    var lastWhyAt = 0.0

    init(exe: String) { self.exe = exe }
}

enum Kind: String { case home, system, app, blocked }

final class Guard {
    /** Report what would happen, change nothing. */
    let dry: Bool
    var trusted = false
    var locked = false
    /** The process that owns the focus window. */
    var homePid: pid_t = 0
    var allowed = Set<String>()
    /** The app windows held over panes of the focus window, by dock name (see exeOf). */
    var docks = [String: Docked]()
    /** Windows minimised to take them off the screen; put back when they are docked again or the lock ends. */
    var awayWindows = [AXUIElement]()
    /** Allowed apps hidden because none of their docked windows is on show. */
    var tabHidden = Set<pid_t>()
    /** Apps outside the allowlist, hidden for the length of the lock. */
    var blockHidden = Set<pid_t>()
    /** The last allowed app that had the foreground. */
    var lastGood: pid_t = 0
    var lastFront: pid_t = -1
    var lastFocused: AXUIElement?
    var lastBounced: pid_t = -1
    var lastBounceAt = 0.0
    var lastWindows: String?
    var tap: CFMachPort?

    /** Programs that may always take the foreground: the way out, the login window, and the system's own panels. */
    static let systemIds: Set<String> = [
        "com.apple.loginwindow", "com.apple.securityagent", "com.apple.activitymonitor", "com.apple.screensaver.engine",
        "com.apple.systemuiserver", "com.apple.controlcenter", "com.apple.notificationcenterui", "com.apple.dock",
        "com.apple.screencaptureui", "com.apple.usernotificationcenter", "com.apple.coreservices.uiagent",
        "com.apple.accessibility.universalaccessauthwarn", "com.apple.textinputmenuagent", "com.apple.textinputswitcher",
    ]

    init(dry: Bool) { self.dry = dry }

    static func now() -> Double { return ProcessInfo.processInfo.systemUptime }

    // ---- commands ----

    func handle(_ line: String) {
        let p = line.components(separatedBy: "\t")
        func num(_ i: Int) -> Double { return i < p.count ? (Double(p[i]) ?? 0) : 0 }
        func rect(_ i: Int) -> CGRect { return CGRect(x: num(i), y: num(i + 1), width: num(i + 2), height: num(i + 3)) }
        func arg(_ i: Int) -> String { return i < p.count ? p[i] : "" }
        switch p[0] {
        case "lock":
            homePid = pid_t(arg(1)) ?? 0
            locked = true
            lastGood = homePid
            lastFront = -1
            lastFocused = nil
            if !dry {
                hideOthers()
                checkLevel()
            }
            check()
        case "unlock":
            release()
        case "allow":
            allowed = Set(p.dropFirst().filter { !$0.isEmpty }.map { $0.lowercased() })
            // An app that was hidden as an outsider and is now allowed comes back.
            for pid in blockHidden {
                guard let app = NSRunningApplication(processIdentifier: pid), allowed.contains(ident(app)) else { continue }
                blockHidden.remove(pid)
                app.unhide()
            }
            reportWindows(force: true)
        case "probe":
            reportWindows(force: true)
        case "dock":
            dock(arg(1), rect(2), activate: arg(6) == "1")
        case "fit":
            fit(arg(1), rect(2))
        case "hide":
            hide(arg(1))
        case "close":
            close(arg(1))
        case "closeapp":
            closeApp(arg(1).lowercased())
        case "undock":
            if arg(1).isEmpty { undockAll() } else { undock(arg(1)) }
        case "home":
            if !dry && homePid != 0 { activate(homePid) }
        case "quit":
            quit()
        default:
            break
        }
    }

    /** Undo everything a lock changed. Safe to call more than once. */
    func release() {
        locked = false
        undockAll()
        for pid in blockHidden { NSRunningApplication(processIdentifier: pid)?.unhide() }
        blockHidden.removeAll()
    }

    func quit() -> Never {
        release()
        exit(0)
    }

    // ---- permission and keys ----

    func start() {
        if dry {
            trusted = AXIsProcessTrusted()
            emit("ready", "dry")
            return
        }
        let prompt = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        trusted = AXIsProcessTrustedWithOptions(prompt)
        if trusted {
            installTap()
            emit("ready", "live")
            return
        }
        emit("permission", "accessibility")
        Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { timer in
            guard AXIsProcessTrusted() else { return }
            timer.invalidate()
            self.trusted = true
            self.installTap()
            self.emit("ready", "live")
        }
    }

    func installTap() {
        let mask: CGEventMask = (1 << CGEventMask(CGEventType.keyDown.rawValue)) | (1 << CGEventMask(CGEventType.keyUp.rawValue))
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: tapCallback, userInfo: Unmanaged.passUnretained(self).toOpaque()) else {
            // Without the tap the keys that leave the session still work; start over rather than pretend.
            emit("error", "keys", "the key tap could not be created")
            exit(1)
        }
        tap = port
        CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0), .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
    }

    /** One key event, seen before any app sees it. True swallows it. */
    func key(_ type: CGEventType, _ event: CGEvent) -> Bool {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let port = tap { CGEvent.tapEnable(tap: port, enable: true) }
            return false
        }
        guard locked, type == .keyDown || type == .keyUp else { return false }
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        let flags = event.flags
        let cmd = flags.contains(.maskCommand), ctrl = flags.contains(.maskControl), alt = flags.contains(.maskAlternate)
        let down = type == .keyDown
        let first = down && event.getIntegerValueField(.keyboardEventAutorepeat) == 0
        if ctrl && alt && !cmd {
            switch code {
            // Ctrl+Option+arrow moves between panes from anywhere, a docked app included.
            case 123: if down { emit("nav", "left") }; return true
            case 124: if down { emit("nav", "right") }; return true
            case 125: if down { emit("nav", "down") }; return true
            case 126: if down { emit("nav", "up") }; return true
            // Ctrl+Option+Return fits the app windows to their panes, also from anywhere.
            case 36, 76: if first { emit("fit") }; return true
            // Ctrl+Option+Space shows or hides the chat, also from anywhere.
            case 49: if first { emit("chat") }; return true
            default: break
            }
        }
        // Cmd+Tab inside the lock steps through the focus window and the allowed apps.
        if cmd && code == 48 {
            if first { cycle(back: flags.contains(.maskShift)) }
            return true
        }
        // Spotlight, and Finder's search window. Ctrl+Cmd+Space (the character viewer) is left alone.
        if cmd && !ctrl && code == 49 { return true }
        return false
    }

    func cycle(back: Bool) {
        guard locked else { return }
        var list: [pid_t] = homePid != 0 ? [homePid] : []
        for app in NSWorkspace.shared.runningApplications where allowed.contains(ident(app)) && hasWindow(app) && !list.contains(app.processIdentifier) {
            list.append(app.processIdentifier)
        }
        guard list.count > 1 else { return }
        list.sort()
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let at = list.firstIndex(of: front)
        let next = at == nil ? 0 : (at! + (back ? list.count - 1 : 1)) % list.count
        activate(list[next])
    }

    // ---- foreground policy ----

    func tick() {
        check()
        adoptWaiting()
        verify()
        reportWindows(force: false)
        if locked && !dry { hideOthers() }
    }

    func classify(_ app: NSRunningApplication) -> Kind {
        if app.processIdentifier == homePid { return .home }
        // Every copy of the program that owns the focus window counts as home.
        if let home = NSRunningApplication(processIdentifier: homePid)?.bundleURL, app.bundleURL == home { return .home }
        let id = ident(app)
        if Guard.systemIds.contains(id) { return .system }
        if allowed.contains(id) { return .app }
        // Menu bar extras, input methods and the system's own agents are not programs one switches to.
        if app.activationPolicy != .regular { return .system }
        return .blocked
    }

    func check() {
        guard locked, let front = NSWorkspace.shared.frontmostApplication else { return }
        let pid = front.processIdentifier
        let kind = classify(front)
        let id = ident(front)
        if kind != .blocked {
            if kind != .system { lastGood = pid }
            let focused = kind == .app && trusted ? axElement(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as String) : nil
            if pid != lastFront || !same(focused, lastFocused) {
                lastFront = pid
                lastFocused = focused
                // The moment the user turns to the chat is the moment a docked window must still be showing.
                verify()
                // For a docked window, which dock it is: an app may have a window in each of two panes.
                var dock = ""
                if let f = focused { for (key, d) in docks where same(d.window, f) { dock = key } }
                emit("fg", kind.rawValue, id, dock)
            }
            return
        }
        let now = Guard.now()
        if pid != lastBounced || now - lastBounceAt > 3 {
            lastBounced = pid
            lastBounceAt = now
            emit("bounced", id.isEmpty ? "unknown" : id, front.localizedName ?? "")
        }
        lastFront = pid
        lastFocused = nil
        if dry { return }
        blockHidden.insert(pid)
        front.hide()
        if let good = NSRunningApplication(processIdentifier: lastGood), !good.isTerminated, !good.isHidden { activate(lastGood) } else { activate(homePid) }
    }

    /** Take every app outside the allowlist off the screen; the lock puts them back when it ends. */
    func hideOthers() {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        for app in NSWorkspace.shared.runningApplications {
            // The one in front is check()'s to send back, with a report.
            if app.activationPolicy != .regular || app.isHidden || app.processIdentifier == front || classify(app) != .blocked { continue }
            blockHidden.insert(app.processIdentifier)
            app.hide()
        }
    }

    /** The lock rests on the focus window lying below ordinary windows; say so if it does not. */
    func checkLevel() {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return }
        var best: (area: CGFloat, layer: Int)?
        for w in list where (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == homePid {
            guard let bounds = w[kCGWindowBounds as String] as? [String: Any], let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue else { continue }
            let area = ((bounds["Width"] as? NSNumber)?.doubleValue ?? 0) * ((bounds["Height"] as? NSNumber)?.doubleValue ?? 0)
            if best == nil || CGFloat(area) > best!.area { best = (CGFloat(area), layer) }
        }
        if let b = best, b.layer >= 0 { emit("error", "lock", "the focus window is not below app windows (layer \(b.layer)), so it can cover them") }
    }

    func activate(_ pid: pid_t) {
        guard pid != 0, let app = NSRunningApplication(processIdentifier: pid) else { return }
        if app.isHidden { app.unhide() }
        app.activate(options: [.activateIgnoringOtherApps])
        // macOS may decline an activation asked for from the background; this second way is not declined.
        if trusted { axSetBool(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as String, true) }
    }

    // ---- windows ----

    func running(_ exe: String) -> [NSRunningApplication] {
        return NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && ident($0) == exe }
    }

    /** The processes that have an ordinary window on screen, as the window server sees it; needs no permission. */
    func onScreenPids() -> Set<pid_t> {
        var pids = Set<pid_t>()
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return pids }
        for w in list where (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 {
            if let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value { pids.insert(pid) }
        }
        return pids
    }

    func hasWindow(_ app: NSRunningApplication, _ onScreen: Set<pid_t>? = nil) -> Bool {
        // Hidden and minimised windows count, which only the accessibility view shows.
        if trusted { return !axWindows(app.processIdentifier).isEmpty }
        return (onScreen ?? onScreenPids()).contains(app.processIdentifier)
    }

    func reportWindows(force: Bool) {
        var names = Set<String>()
        if !allowed.isEmpty {
            let onScreen = trusted ? nil : onScreenPids()
            for app in NSWorkspace.shared.runningApplications {
                let id = ident(app)
                if allowed.contains(id) && !names.contains(id) && hasWindow(app, onScreen) { names.insert(id) }
            }
        }
        let joined = names.sorted().joined(separator: "\t")
        if !force && joined == lastWindows { return }
        lastWindows = joined
        emit("windows", joined)
    }

    /** A dock is named by its app, plus "#n" for a second or later window of the same app. */
    func exeOf(_ key: String) -> String {
        return (key.components(separatedBy: "#").first ?? key).lowercased()
    }

    /**
     * Give a dock a pane. It holds on to the window it has; without one it takes the app's largest
     * window that no other dock holds, or waits for one to open.
     */
    func dock(_ key: String, _ pane: CGRect, activate wanted: Bool) {
        let d = docks[key] ?? Docked(exe: exeOf(key))
        docks[key] = d
        d.shown = true
        if let w = d.window, !axAlive(w) { d.window = nil }
        let moved = pane != d.pane
        // A window that filled its pane keeps filling it when the pane's edges move.
        var filled = false
        if moved, d.pane.width > 0, let w = d.window, !axBool(w, kAXMinimizedAttribute as String), let was = axFrame(w) { filled = near(was, d.pane) }
        if moved { d.settled = .null }
        d.pane = pane
        if d.window == nil && !adopt(d) {
            if !dry { reconcile(d.exe) }
            emit("docked", key, "0")
            return
        }
        if !dry {
            reconcile(d.exe)
            // A pane that changed is being changed by the user (a dragged edge), so the window follows at once.
            if filled { fill(d) } else { _ = clamp(d, force: moved) }
            if wanted { activateWindow(d) }
        }
        emit("docked", key, "1")
    }

    /** Find a window for a dock that has none. */
    func adopt(_ d: Docked) -> Bool {
        guard trusted else { return false }
        var best: AXUIElement?
        var bestArea: CGFloat = -1
        for app in running(d.exe) {
            for w in axWindows(app.processIdentifier) {
                if docks.values.contains(where: { same($0.window, w) }) { continue }
                let frame = axFrame(w) ?? .zero
                let area = axBool(w, kAXMinimizedAttribute as String) ? 0 : frame.width * frame.height
                if area > bestArea {
                    bestArea = area
                    best = w
                }
            }
        }
        guard let found = best else { return false }
        d.window = found
        d.settled = .null
        return true
    }

    /** Docks still waiting for a window take one as soon as their app opens it. */
    func adoptWaiting() {
        for (key, d) in docks where d.shown && d.window == nil {
            if !adopt(d) { continue }
            if !dry {
                reconcile(d.exe)
                _ = clamp(d, force: false)
            }
            emit("docked", key, "1")
        }
    }

    /**
     * Make what is on screen of one app match its docks. With a docked window on show the app is
     * unhidden, that window is out of the Dock, and the app's docked windows whose tabs are off show
     * are minimised. With none on show the whole app is hidden while the lock lasts, which is quicker
     * and quieter than minimising and takes its other windows along.
     */
    func reconcile(_ exe: String) {
        if dry { return }
        let mine = docks.values.filter { $0.exe == exe }
        let anyShown = mine.contains { $0.shown }
        for app in running(exe) {
            let pid = app.processIdentifier
            if anyShown {
                tabHidden.remove(pid)
                if app.isHidden { app.unhide() }
            } else if locked && !app.isHidden {
                let hadKeyboard = app.isActive
                tabHidden.insert(pid)
                app.hide()
                if hadKeyboard { activate(homePid) }
            }
        }
        guard anyShown else { return }
        for d in mine {
            guard let w = d.window else { continue }
            let minimised = axBool(w, kAXMinimizedAttribute as String)
            if d.shown {
                awayWindows.removeAll { same($0, w) }
                if minimised { axSetBool(w, kAXMinimizedAttribute as String, false) }
            } else if !minimised {
                axSetBool(w, kAXMinimizedAttribute as String, true)
                awayWindows.append(w)
            }
        }
    }

    /**
     * A docked window is the user's to move and size, but only inside its pane: one that is larger
     * than the pane is shrunk to it, and one that reaches outside is slid back in. A window taken
     * full screen is brought back out, since a full-screen window leaves the focus window behind.
     * True if the window was changed.
     */
    func clamp(_ d: Docked, force: Bool) -> Bool {
        guard let w = d.window, d.pane.width > 0, d.pane.height > 0, !axBool(w, kAXMinimizedAttribute as String) else { return false }
        // Not while the user is dragging it; the correction waits for the mouse button to come up.
        if !force && CGEventSource.buttonState(.combinedSessionState, button: .left) { return false }
        if axBool(w, "AXFullScreen") {
            axSetBool(w, "AXFullScreen", false)
            d.settled = .null
            return true
        }
        guard let r = axFrame(w) else { return false }
        // An app with a minimum size larger than the pane keeps it; asking again would change nothing.
        if r == d.settled { return false }
        let width = min(r.width, d.pane.width), height = min(r.height, d.pane.height)
        let x = max(d.pane.minX, min(r.minX, d.pane.maxX - width)), y = max(d.pane.minY, min(r.minY, d.pane.maxY - height))
        let target = CGRect(x: x, y: y, width: width, height: height)
        let change = abs(target.minX - r.minX) > 0.5 || abs(target.minY - r.minY) > 0.5 || abs(target.width - r.width) > 0.5 || abs(target.height - r.height) > 0.5
        if change { axSetFrame(w, target) }
        d.settled = axFrame(w) ?? .null
        return change
    }

    /** Size a docked window so that it covers its pane. */
    func fill(_ d: Docked) {
        guard let w = d.window else { return }
        // A minimised or full-screen window ignores a new size until it is brought back.
        if axBool(w, kAXMinimizedAttribute as String) { axSetBool(w, kAXMinimizedAttribute as String, false) }
        if axBool(w, "AXFullScreen") { axSetBool(w, "AXFullScreen", false) }
        axSetFrame(w, d.pane)
        d.settled = axFrame(w) ?? .null
    }

    /** On request: size a docked window to its pane. */
    func fit(_ key: String, _ pane: CGRect) {
        guard !dry, let d = docks[key], let w = d.window, axAlive(w) else { return }
        d.pane = pane
        fill(d)
    }

    /** Give a docked window the keyboard. */
    func activateWindow(_ d: Docked) {
        guard let w = d.window else { return }
        var pid: pid_t = 0
        guard AXUIElementGetPid(w, &pid) == .success else { return }
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        axSetBool(w, kAXMainAttribute as String, true)
        activate(pid)
    }

    /**
     * Docked windows stay on show and inside their panes: one whose app was hidden, or that was
     * minimised, taken full screen or moved outside its pane is brought back, and the reason is
     * reported so it lands in the log.
     */
    func verify() {
        if dry || docks.isEmpty { return }
        for (key, d) in docks {
            guard let w = d.window else { continue }
            // A closed window leaves its dock waiting for the next one.
            if !axAlive(w) {
                d.window = nil
                awayWindows.removeAll { same($0, w) }
                continue
            }
            if !d.shown { continue }
            var why = ""
            var pid: pid_t = 0
            if AXUIElementGetPid(w, &pid) == .success, let app = NSRunningApplication(processIdentifier: pid), app.isHidden {
                why += " hidden"
                tabHidden.remove(pid)
                app.unhide()
            }
            if axBool(w, kAXMinimizedAttribute as String) {
                why += " minimised"
                axSetBool(w, kAXMinimizedAttribute as String, false)
            }
            if clamp(d, force: false) { why += " outside-pane" }
            if why.isEmpty {
                d.lastWhy = ""
                continue
            }
            let now = Guard.now()
            if why != d.lastWhy || now - d.lastWhyAt > 30 {
                d.lastWhy = why
                d.lastWhyAt = now
                emit("redock", key, why.trimmingCharacters(in: .whitespaces))
            }
        }
    }

    /** Its tab went off show: the window leaves the screen, and the dock remembers it for when the tab returns. */
    func hide(_ key: String) {
        guard let d = docks[key] else { return }
        d.shown = false
        reconcile(d.exe)
        // Hiding takes a moment; look once it has had it.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            guard let now = self.docks[key], now === d, !d.shown else { return }
            self.emit("hidden", key, self.offScreen(d) ? "1" : "0")
        }
    }

    func offScreen(_ d: Docked) -> Bool {
        guard let w = d.window, axAlive(w) else { return true }
        if axBool(w, kAXMinimizedAttribute as String) { return true }
        var pid: pid_t = 0
        return AXUIElementGetPid(w, &pid) == .success && (NSRunningApplication(processIdentifier: pid)?.isHidden ?? true)
    }

    /** Ask a dock's window to close, as its own close button would: the program may still ask about unsaved work. */
    func close(_ key: String) {
        guard !dry, let d = docks[key], let w = d.window else { return }
        awayWindows.removeAll { same($0, w) }
        if let button = axElement(w, kAXCloseButtonAttribute as String) { AXUIElementPerformAction(button, kAXPressAction as CFString) }
        d.window = nil
    }

    /** Ask an allowed app to quit, as its own Quit command would: it may still ask about unsaved work. */
    func closeApp(_ exe: String) {
        if dry { return }
        for app in running(exe) {
            tabHidden.remove(app.processIdentifier)
            app.terminate()
        }
        for d in docks.values where d.exe == exe {
            if let w = d.window { awayWindows.removeAll { same($0, w) } }
            d.window = nil
        }
    }

    func undock(_ key: String) {
        guard let d = docks.removeValue(forKey: key) else { return }
        if dry || !locked { return }
        // No pane holds it any more: off the screen while the lock lasts.
        if let w = d.window, docks.values.contains(where: { $0.exe == d.exe && $0.shown }) {
            if !axBool(w, kAXMinimizedAttribute as String) {
                axSetBool(w, kAXMinimizedAttribute as String, true)
                awayWindows.append(w)
            }
        } else {
            reconcile(d.exe)
        }
    }

    func undockAll() {
        docks.removeAll()
        // Whatever was taken off the screen goes back the way it was.
        for w in awayWindows where axAlive(w) { axSetBool(w, kAXMinimizedAttribute as String, false) }
        awayWindows.removeAll()
        for pid in tabHidden { NSRunningApplication(processIdentifier: pid)?.unhide() }
        tabHidden.removeAll()
    }

    // ---- output ----

    func emit(_ fields: String...) {
        let keepTabs = fields[0] == "windows"
        let clean = fields.enumerated().map { (i, f) -> String in
            if i == 0 { return f }
            let s = f.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
            return keepTabs ? s : s.replacingOccurrences(of: "\t", with: " ")
        }
        fputs(clean.joined(separator: "\t") + "\n", stdout)
        fflush(stdout)
    }
}

func tapCallback(proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
    guard let refcon = refcon else { return Unmanaged.passUnretained(event) }
    let keeper = Unmanaged<Guard>.fromOpaque(refcon).takeUnretainedValue()
    return keeper.key(type, event) ? nil : Unmanaged.passUnretained(event)
}

// ---- main ----

// A closed pipe must end in a tidy exit, not a signal.
signal(SIGPIPE, SIG_IGN)
let keeper = Guard(dry: CommandLine.arguments.contains("--dry"))
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)

// Being asked to stop undoes the lock first, as a closed stdin does.
var signalSources = [DispatchSourceSignal]()
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler { keeper.quit() }
    source.resume()
    signalSources.append(source)
}

NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { _ in keeper.check() }
Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in keeper.tick() }

Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        DispatchQueue.main.async { keeper.handle(line) }
    }
    DispatchQueue.main.async { keeper.quit() }
}

keeper.start()
application.run()
