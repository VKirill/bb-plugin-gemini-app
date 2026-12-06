import Cocoa
import ApplicationServices
import Foundation

// gemini-app-cli: Native macOS Accessibility CLI for Gemini.app ("Ask" mode).
// Verified on macOS only (Apple Silicon + /Applications/Gemini.app).
// Never modifies Gemini.app, never reads credentials/tokens, never decrypts ChatInfo2.store.

let bundleId = "com.google.GeminiMacOS"
let cliVersion = "0.4.0"

// MARK: - AX Helpers

func axAttr<T>(_ el: AXUIElement, _ attr: String) -> T? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
          let val = ref as? T else { return nil }
    return val
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let arr = names as? [String] else { return [] }
    return arr
}

func axIsSettable(_ el: AXUIElement, _ attr: String) -> Bool {
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(el, attr as CFString, &settable) == .success else { return false }
    return settable.boolValue
}

func axPress(_ el: AXUIElement) -> Bool {
    AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
}

func axCancel(_ el: AXUIElement) {
    _ = AXUIElementPerformAction(el, kAXCancelAction as CFString)
}

func axSetString(_ el: AXUIElement, _ attr: String, _ value: String) -> Bool {
    AXUIElementSetAttributeValue(el, attr as CFString, value as CFTypeRef) == .success
}

func axSetBool(_ el: AXUIElement, _ attr: String, _ value: Bool) -> Bool {
    AXUIElementSetAttributeValue(el, attr as CFString, (value ? kCFBooleanTrue : kCFBooleanFalse)!) == .success
}

struct Node {
    let el: AXUIElement
    let role: String
    let id: String
    let desc: String

    var title: String { axAttr(el, kAXTitleAttribute) ?? "" }
    var val: String { axAttr(el, kAXValueAttribute) ?? "" }
    var acts: [String] { axActions(el) }
    var settable: Bool { axIsSettable(el, kAXValueAttribute) }
}

let walkAttrNames: CFArray = [
    kAXRoleAttribute as CFString,
    kAXIdentifierAttribute as CFString,
    kAXDescriptionAttribute as CFString,
    kAXChildrenAttribute as CFString
] as CFArray

func walk(_ el: AXUIElement, depth: Int = 0, maxDepth: Int = 20, skipMainSidebar: Bool = false, out: inout [Node]) {
    if depth > maxDepth { return }
    var valuesRef: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(el, walkAttrNames, AXCopyMultipleAttributeOptions(rawValue: 0), &valuesRef)
    guard err == .success, let arr = valuesRef as? [AnyObject], arr.count == 4 else { return }

    let role = (arr[0] as? String) ?? ""
    if role == "AXMenuBar" { return }
    let id = (arr[1] as? String) ?? ""
    let desc = (arr[2] as? String) ?? ""

    if skipMainSidebar && role == "AXOutline" && id != "gemini_search_view" {
        return
    }

    out.append(Node(el: el, role: role, id: id, desc: desc))

    if let kids = arr[3] as? [AXUIElement] {
        for k in kids {
            walk(k, depth: depth + 1, maxDepth: maxDepth, skipMainSidebar: skipMainSidebar, out: &out)
        }
    }
}

func nodesOf(_ root: AXUIElement, skipMainSidebar: Bool = false) -> [Node] {
    var out: [Node] = []
    walk(root, skipMainSidebar: skipMainSidebar, out: &out)
    return out
}

func fastNodesOf(_ root: AXUIElement) -> [Node] {
    nodesOf(root, skipMainSidebar: true)
}

func isMinimized(_ win: AXUIElement) -> Bool {
    (axAttr(win, kAXMinimizedAttribute) as NSNumber?)?.boolValue ?? false
}

func printJson(_ obj: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted])
    print(String(data: data, encoding: .utf8)!)
}

func failJson(_ code: String, _ message: String, jsonOut: Bool, exitCode: Int32 = 1) -> Never {
    if jsonOut {
        printJson(["ok": false, "error": ["code": code, "message": message]])
    } else {
        fputs("ERROR [\(code)]: \(message)\n", stderr)
    }
    exit(exitCode)
}

func runningGeminiApp() -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first
}

func launchGeminiAppIfInstalled() -> Bool {
    let candidates = [
        "/Applications/Gemini.app",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications/Gemini.app")
    ]
    guard let appPath = candidates.first(where: { FileManager.default.fileExists(atPath: $0) }) else {
        return false
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-g", "-a", appPath]
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        return proc.terminationStatus == 0
    } catch {
        return false
    }
}

func requireGeminiWindow(jsonOut: Bool, autoLaunch: Bool = true) -> (NSRunningApplication, AXUIElement, AXUIElement) {
    guard AXIsProcessTrusted() else {
        failJson("no_accessibility", "Accessibility permission is not granted for this process.", jsonOut: jsonOut, exitCode: 10)
    }
    if runningGeminiApp() == nil && autoLaunch {
        if launchGeminiAppIfInstalled() {
            let dl = Date().addingTimeInterval(15.0)
            while Date() < dl {
                Thread.sleep(forTimeInterval: 0.35)
                if let app = runningGeminiApp(), !app.isTerminated {
                    let axApp = AXUIElementCreateApplication(app.processIdentifier)
                    if let win = (axAttr(axApp, kAXWindowsAttribute) as [AXUIElement]?)?.first {
                        let nodes = fastNodesOf(win)
                        if nodes.contains(where: { $0.role == "AXTextArea" && $0.settable }) {
                            Thread.sleep(forTimeInterval: 0.6)
                            return (app, axApp, win)
                        }
                    }
                }
            }
        }
    }
    guard let app = runningGeminiApp() else {
        failJson("not_running", "Gemini.app (\(bundleId)) is not running.", jsonOut: jsonOut, exitCode: 11)
    }
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    let wins: [AXUIElement] = axAttr(axApp, kAXWindowsAttribute) ?? []
    guard let win = wins.first else {
        failJson("no_window", "Gemini.app is running but has no open window.", jsonOut: jsonOut, exitCode: 12)
    }
    return (app, axApp, win)
}

// MARK: - Model & Effort Selection

func matchModelDesc(_ desc: String, query: String) -> Bool {
    let d = desc.lowercased()
    switch query.lowercased() {
    case "auto", "gemini-auto", "авто":
        return d.contains("авто") || d.hasPrefix("auto")
    case "hydrogen", "4-hydrogen", "gemini-4-hydrogen":
        return d.contains("hydrogen")
    case "neon", "4-neon", "gemini-4-neon":
        return d.contains("neon")
    case "carbon", "4-carbon", "gemini-4-carbon":
        return d.contains("carbon")
    default:
        return d.contains(query.lowercased())
    }
}

func matchEffortDesc(_ desc: String, query: String) -> Bool {
    let d = desc.lowercased()
    switch query.lowercased() {
    case "low", "низкий":
        return d.contains("низкий") || d.hasPrefix("low")
    case "medium", "med", "средний":
        return d.contains("средний") || d.hasPrefix("medium")
    case "high", "высокий":
        return (d.contains("высокий") && !d.contains("очень")) || (d.hasPrefix("high") && !d.contains("extra"))
    case "xhigh", "max", "очень высокий", "макс":
        return d.contains("очень высокий") || d.contains("extra") || d.contains("max")
    default:
        return d.contains(query.lowercased())
    }
}

func appWindows(_ axApp: AXUIElement) -> [AXUIElement] {
    (axAttr(axApp, kAXWindowsAttribute) as [AXUIElement]?) ?? []
}

func fastNodesOfApp(_ axApp: AXUIElement, fallbackWin: AXUIElement? = nil) -> [Node] {
    var out: [Node] = []
    let wins = appWindows(axApp)
    if !wins.isEmpty {
        for w in wins {
            walk(w, skipMainSidebar: true, out: &out)
        }
    } else if let fw = fallbackWin {
        walk(fw, skipMainSidebar: true, out: &out)
    }
    return out
}

func closePopovers(_ axApp: AXUIElement) {
    for _ in 0..<3 {
        let pops = fastNodesOfApp(axApp).filter { $0.role == "AXPopover" }
        if pops.isEmpty { break }
        for p in pops { axCancel(p.el) }
        Thread.sleep(forTimeInterval: 0.12)
    }
}

func waitForPopover(_ axApp: AXUIElement, minCount: Int = 1, timeout: Double = 1.5) -> [Node] {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        let pops = fastNodesOfApp(axApp).filter { $0.role == "AXPopover" }
        if pops.count >= minCount { return pops }
        Thread.sleep(forTimeInterval: 0.1)
    }
    return fastNodesOfApp(axApp).filter { $0.role == "AXPopover" }
}

func openModelPopover(_ axApp: AXUIElement, _ win: AXUIElement) -> Node? {
    closePopovers(axApp)
    for attempt in 0..<3 {
        if attempt > 0, let app = runningGeminiApp() {
            app.activate(options: [])
            Thread.sleep(forTimeInterval: 0.35)
        }
        guard let sel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" }) else {
            Thread.sleep(forTimeInterval: 0.35)
            continue
        }
        _ = axPress(sel.el)
        if let pop = waitForPopover(axApp, minCount: 1, timeout: 1.5).first {
            return pop
        }
        Thread.sleep(forTimeInterval: 0.3)
    }
    return nil
}

func withPopoverReady<T>(_ win: AXUIElement, keepMinimized: Bool, _ body: () -> T) -> T {
    let prevApp = NSWorkspace.shared.frontmostApplication
    let wasMin = isMinimized(win)
    if wasMin {
        _ = axSetBool(win, kAXMinimizedAttribute, false)
        let deadline = Date().addingTimeInterval(1.5)
        while isMinimized(win) && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.08)
        }
        Thread.sleep(forTimeInterval: 0.35)
    }
    let result = body()
    if keepMinimized {
        _ = axSetBool(win, kAXMinimizedAttribute, true)
        Thread.sleep(forTimeInterval: 0.25)
    }
    if keepMinimized, let pa = prevApp, pa.bundleIdentifier != bundleId {
        pa.activate(options: [])
    }
    return result
}

func listModelsAndEfforts(_ axApp: AXUIElement, _ win: AXUIElement, keepMinimized: Bool) -> ([String], [String], String) {
    return withPopoverReady(win, keepMinimized: keepMinimized) {
        let current = fastNodesOf(win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
        guard let p1 = openModelPopover(axApp, win) else { return ([], [], current) }

        var models: [String] = []
        var efforts: [String] = []
        let p1Btns = nodesOf(p1.el).filter { $0.role == "AXButton" && !$0.desc.isEmpty }
        var effortTrigger: Node? = nil
        for b in p1Btns {
            let dl = b.desc.lowercased()
            if dl.contains("рассужд") || dl.contains("reason") || dl.contains("think") {
                effortTrigger = b
            } else {
                models.append(b.desc)
            }
        }
        if let et = effortTrigger {
            _ = axPress(et.el)
            let pops2 = waitForPopover(axApp, minCount: 2, timeout: 1.2)
            if pops2.count >= 2 {
                efforts = nodesOf(pops2[1].el).filter { $0.role == "AXButton" && !$0.desc.isEmpty }.map { $0.desc }
            } else if let pLast = pops2.last {
                let allBtns = nodesOf(pLast.el).filter { $0.role == "AXButton" && !$0.desc.isEmpty }.map { $0.desc }
                efforts = allBtns.filter { !models.contains($0) && $0 != et.desc }
            }
        }
        closePopovers(axApp)
        return (models, efforts, current)
    }
}

func selectModelAndEffort(_ axApp: AXUIElement, _ win: AXUIElement, model: String?, effort: String?, keepMinimized: Bool) -> (Bool, String, String?) {
    let initialSel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
    let isAuto = (model?.lowercased() == "auto" || model?.lowercased() == "gemini-auto")
    if !initialSel.isEmpty {
        let needModelChange = model != nil && !matchModelDesc(initialSel, query: model!)
        let needEffortChange = !isAuto && effort != nil && !matchEffortDesc(initialSel, query: effort!)
        if !needModelChange && !needEffortChange {
            return (true, initialSel, nil)
        }
    }

    return withPopoverReady(win, keepMinimized: keepMinimized) {
        // Wait up to 5s for tab_stop_model_selector to mount (e.g. right after an account switch)
        var liveSel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
        if liveSel.isEmpty {
            let dl = Date().addingTimeInterval(5.0)
            while Date() < dl {
                Thread.sleep(forTimeInterval: 0.25)
                liveSel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
                if !liveSel.isEmpty { break }
            }
        }
        let needModelChange = model != nil && !matchModelDesc(liveSel, query: model!)
        let needEffortChange = !isAuto && effort != nil && !matchEffortDesc(liveSel, query: effort!)
        if !liveSel.isEmpty && !needModelChange && !needEffortChange {
            return (true, liveSel, nil)
        }

        if let m = model, needModelChange {
            var matchedModelBtn: Node? = nil
            var seenButtons: [String] = []
            for attempt in 0..<4 {
                if attempt > 0, let app = runningGeminiApp() {
                    app.activate(options: [])
                    Thread.sleep(forTimeInterval: 0.4)
                }
                if let pop = openModelPopover(axApp, win) {
                    let btns = nodesOf(pop.el).filter { $0.role == "AXButton" && !$0.desc.isEmpty }
                    seenButtons = btns.map { $0.desc }
                    if let mBtn = btns.first(where: { matchModelDesc($0.desc, query: m) }) {
                        matchedModelBtn = mBtn
                        break
                    }
                    closePopovers(axApp)
                }
                if attempt < 3 { Thread.sleep(forTimeInterval: 0.7) }
            }
            guard let mBtn = matchedModelBtn else {
                closePopovers(axApp)
                let curSel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? "<missing>"
                let popsNow = fastNodesOfApp(axApp, fallbackWin: win).filter { $0.role == "AXPopover" }.count
                return (false, "", "Model '\(m)' not found in selector popover (seen: \(seenButtons.joined(separator: " | ")); sel=\(curSel); pops=\(popsNow); min=\(isMinimized(win))).")
            }
            _ = axPress(mBtn.el)
            Thread.sleep(forTimeInterval: 0.45)
            closePopovers(axApp)
        }

        let selAfterModel = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
        if !isAuto, let ef = effort, !matchEffortDesc(selAfterModel, query: ef) {
            var matchedEffortTrigger: Node? = nil
            for attempt in 0..<3 {
                if let pop1 = openModelPopover(axApp, win) {
                    if let et = nodesOf(pop1.el).first(where: {
                        $0.role == "AXButton" && ($0.desc.lowercased().contains("рассужд") || $0.desc.lowercased().contains("reason") || $0.desc.lowercased().contains("think"))
                    }) {
                        matchedEffortTrigger = et
                        break
                    }
                    closePopovers(axApp)
                }
                if attempt < 2 { Thread.sleep(forTimeInterval: 0.5) }
            }
            guard let effortTrigger = matchedEffortTrigger else {
                closePopovers(axApp)
                // Auto mode does not expose reasoning levels; treat as non-fatal if model is auto
                if matchModelDesc(selAfterModel, query: "auto") {
                    return (true, selAfterModel, nil)
                }
                return (false, "", "Reasoning level selector not found.")
            }
            _ = axPress(effortTrigger.el)
            let pops2 = waitForPopover(axApp, minCount: 2, timeout: 1.2)
            let searchPool = pops2.flatMap { nodesOf($0.el) }
            guard let efBtn = searchPool.first(where: { $0.role == "AXButton" && matchEffortDesc($0.desc, query: ef) }) else {
                closePopovers(axApp)
                return (false, "", "Reasoning level '\(ef)' not found.")
            }
            _ = axPress(efBtn.el)
            Thread.sleep(forTimeInterval: 0.35)
            closePopovers(axApp)
        }

        let cur = fastNodesOf(win).first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
        return (true, cur, nil)
    }
}

// MARK: - Copy, Diagnostic Log, SQLite Metadata (read-only)

func copyButtonText(_ btn: AXUIElement) -> String? {
    let pb = NSPasteboard.general
    let savedItems: [NSPasteboardItem] = (pb.pasteboardItems ?? []).compactMap { item in
        let copy = NSPasteboardItem()
        for t in item.types {
            if let data = item.data(forType: t) {
                copy.setData(data, forType: t)
            }
        }
        return copy
    }
    let before = pb.changeCount
    guard axPress(btn) else { return nil }
    var copied: String? = nil
    for _ in 0..<15 {
        Thread.sleep(forTimeInterval: 0.1)
        if pb.changeCount != before {
            copied = pb.string(forType: .string)
            break
        }
    }
    pb.clearContents()
    if !savedItems.isEmpty {
        pb.writeObjects(savedItems)
    }
    return copied
}

func latestDiagnosticLogPath() -> String? {
    let dir = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Caches/com.google.GeminiMacOS/Logs")
    guard let files = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return nil }
    let diag = files.filter { $0.hasPrefix("diagnostic") && $0.hasSuffix(".log") }.sorted()
    guard let last = diag.last else { return nil }
    return (dir as NSString).appendingPathComponent(last)
}

func fileSize(_ path: String?) -> UInt64 {
    guard let p = path,
          let attrs = try? FileManager.default.attributesOfItem(atPath: p),
          let sz = attrs[.size] as? UInt64 else { return 0 }
    return sz
}

func logHasCompletionSince(_ path: String?, offset: UInt64) -> Bool {
    guard let p = path, let fh = FileHandle(forReadingAtPath: p) else { return false }
    defer { try? fh.close() }
    do {
        try fh.seek(toOffset: offset)
        let data = fh.readDataToEndOfFile()
        if let str = String(data: data, encoding: .utf8) {
            return str.contains("Async response completed") && str.contains("isCompleted=true")
        }
    } catch {}
    return false
}

func axPoint(_ el: AXUIElement) -> CGPoint? {
    guard let v: AnyObject = axAttr(el, kAXPositionAttribute) else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func axSize(_ el: AXUIElement) -> CGSize? {
    guard let v: AnyObject = axAttr(el, kAXSizeAttribute) else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

func sendEscapeKey() {
    let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: true)?.post(tap: .cghidEventTap)
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: false)?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.15)
}

func activeUserSlot() -> String {
    let cfgPath = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/com.google.GeminiMacOS/account_config")
    if let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)) {
        // Protobuf field 4 (wire type 2 = 0x22) holds the active user slot string (e.g. "user1", "user2")
        let bytes = [UInt8](data)
        var i = 0
        while i + 2 < bytes.count {
            if bytes[i] == 0x22 {
                let len = Int(bytes[i + 1])
                if len > 0 && len <= 32 && i + 2 + len <= bytes.count {
                    if let s = String(bytes: bytes[(i + 2)..<(i + 2 + len)], encoding: .utf8),
                       s.hasPrefix("user") {
                        return s
                    }
                }
            }
            i += 1
        }
    }
    return "user1"
}

func allUserSlots() -> [String] {
    let base = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Caches/com.google.GeminiMacOS/Gemini")
    guard let entries = try? FileManager.default.contentsOfDirectory(atPath: base) else {
        return [activeUserSlot()]
    }
    let slots = entries.filter { $0.hasPrefix("user") }.sorted()
    let active = activeUserSlot()
    var ordered: [String] = []
    if slots.contains(active) { ordered.append(active) }
    for s in slots where s != active { ordered.append(s) }
    return ordered.isEmpty ? [active] : ordered
}

func dbPathForSlot(_ slot: String) -> String {
    (NSHomeDirectory() as NSString).appendingPathComponent("Library/Caches/com.google.GeminiMacOS/Gemini/\(slot)/ChatInfo2.store")
}

func runSqlite(_ sql: String, slot: String? = nil) -> String {
    let dbPath = dbPathForSlot(slot ?? activeUserSlot())
    guard FileManager.default.fileExists(atPath: dbPath) else { return "" }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/sqlite3")
    proc.arguments = ["file:\(dbPath)?mode=ro", sql]
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        return (String(data: data, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
        return ""
    }
}

func latestDbChatId() -> String? {
    let s = runSqlite("SELECT ZCHATUUID FROM ZCHATMESSAGESTOREDMODEL ORDER BY ZCREATEDTIME DESC LIMIT 1;")
    return s.isEmpty ? nil : s
}

func robinIdForChat(_ chatId: String) -> String? {
    let safe = chatId.replacingOccurrences(of: "'", with: "")
    for slot in allUserSlots() {
        let s = runSqlite("SELECT ZROBINCONVERSATIONID FROM ZCHATINFOSTOREDMODEL WHERE ZCHATUUID = '\(safe)' LIMIT 1;", slot: slot)
        if !s.isEmpty { return s }
    }
    return nil
}

func totalDbChatsCount() -> Int {
    Int(runSqlite("SELECT COUNT(*) FROM ZCHATINFOSTOREDMODEL WHERE ZROBINCONVERSATIONID IS NOT NULL AND ZROBINCONVERSATIONID != '';")) ?? 0
}

// MARK: - Multi-Account Discovery & Switching

func findAccountMenuButton(_ win: AXUIElement) -> Node? {
    let all = fastNodesOf(win)
    return all.first(where: {
        $0.role == "AXMenuButton" && (
            $0.desc.lowercased().contains("аккаунт") ||
            $0.desc.lowercased().contains("account")
        )
    })
}

func findOpenAccountMenu(_ root: AXUIElement, depth: Int = 0) -> AXUIElement? {
    if depth > 10 { return nil }
    let role: String = axAttr(root, kAXRoleAttribute) ?? ""
    if role == "AXMenuBar" { return nil }
    if role == "AXMenu" {
        let items: [AXUIElement] = axAttr(root, kAXChildrenAttribute) ?? []
        if items.contains(where: { ((axAttr($0, kAXTitleAttribute) as String?) ?? "").contains("@") }) {
            return root
        }
    }
    let kids: [AXUIElement] = axAttr(root, kAXChildrenAttribute) ?? []
    for k in kids {
        if let found = findOpenAccountMenu(k, depth: depth + 1) { return found }
    }
    return nil
}

func readAccountMenu(_ app: NSRunningApplication, _ axApp: AXUIElement, _ win: AXUIElement) -> (current: String, accounts: [String], itemByEmail: [String: AXUIElement])? {
    closePopovers(axApp)
    app.activate(options: [])
    Thread.sleep(forTimeInterval: 0.25)
    guard let btn = findAccountMenuButton(win),
          let pos = axPoint(btn.el),
          let sz = axSize(btn.el) else { return nil }

    let cx = pos.x + sz.width / 2
    let cy = pos.y + sz.height / 2
    let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: cx, y: cy), mouseButton: .left)?.post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: CGPoint(x: cx, y: cy), mouseButton: .left)?.post(tap: .cghidEventTap)

    var menu: AXUIElement? = nil
    let deadline = Date().addingTimeInterval(2.0)
    while Date() < deadline {
        Thread.sleep(forTimeInterval: 0.12)
        if let m = findOpenAccountMenu(win) {
            menu = m
            break
        }
        for w in appWindows(axApp) {
            if let m = findOpenAccountMenu(w) {
                menu = m
                break
            }
        }
        if menu != nil { break }
    }
    guard let m = menu else {
        sendEscapeKey()
        return nil
    }

    let items: [AXUIElement] = axAttr(m, kAXChildrenAttribute) ?? []
    var currentEmail = ""
    var accounts: [String] = []
    var itemByEmail: [String: AXUIElement] = [:]

    for item in items {
        let title: String = (axAttr(item, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if title.contains("@") {
            currentEmail = title
            let subMenus: [AXUIElement] = axAttr(item, kAXChildrenAttribute) ?? []
            if let sub = subMenus.first {
                let subItems: [AXUIElement] = axAttr(sub, kAXChildrenAttribute) ?? []
                for si in subItems {
                    let st: String = (axAttr(si, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if st.contains("@") {
                        accounts.append(st)
                        itemByEmail[st.lowercased()] = si
                    }
                }
            }
        }
    }
    if accounts.isEmpty && !currentEmail.isEmpty {
        accounts = [currentEmail]
    }
    return (currentEmail, accounts, itemByEmail)
}

func listGeminiAccounts(_ app: NSRunningApplication, _ axApp: AXUIElement, _ win: AXUIElement, keepMinimized: Bool) -> (Bool, String, [String], String, String?) {
    return withPopoverReady(win, keepMinimized: keepMinimized) {
        guard let info = readAccountMenu(app, axApp, win) else {
            return (false, "", [], activeUserSlot(), "Could not open Gemini.app account menu.")
        }
        sendEscapeKey()
        return (true, info.current, info.accounts, activeUserSlot(), nil)
    }
}

func switchGeminiAccount(_ app: NSRunningApplication, _ axApp: AXUIElement, _ win: AXUIElement, targetEmail: String, expectedSlot: String?, keepMinimized: Bool) -> (Bool, Bool, String, String, [String], String, String?) {
    let slotBefore = activeUserSlot()
    if let exp = expectedSlot, !exp.isEmpty, exp == slotBefore {
        return (true, false, targetEmail, targetEmail, [], slotBefore, nil)
    }

    let oldPid = app.processIdentifier
    return withPopoverReady(win, keepMinimized: keepMinimized) {
        guard let info = readAccountMenu(app, axApp, win) else {
            return (false, false, "", "", [], activeUserSlot(), "Could not open Gemini.app account menu.")
        }
        let targetKey = targetEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if info.current.lowercased() == targetKey {
            sendEscapeKey()
            return (true, false, info.current, info.current, info.accounts, activeUserSlot(), nil)
        }
        guard let targetItem = info.itemByEmail[targetKey] else {
            sendEscapeKey()
            return (false, false, info.current, info.current, info.accounts, activeUserSlot(), "Account '\(targetEmail)' not found in Gemini.app (available: \(info.accounts.joined(separator: ", "))).")
        }

        let ok = axPress(targetItem)
        guard ok else {
            sendEscapeKey()
            return (false, false, info.current, info.current, info.accounts, activeUserSlot(), "AXPress failed for account '\(targetEmail)'.")
        }

        // Gemini.app relaunches itself with a NEW PID when switching Google accounts!
        // Poll until the new process (or new slot) is up with a ready window, AXTextArea, and model selector.
        // If Gemini.app exits without self-relaunching, auto-relaunch it into the newly written account_config slot.
        let deadline = Date().addingTimeInterval(18.0)
        var sawNewPidOrSlot = false
        var absentTicks = 0
        var relaunchedOnce = false
        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.35)
            let curSlot = activeUserSlot()
            guard let liveApp = runningGeminiApp(), !liveApp.isTerminated else {
                absentTicks += 1
                if absentTicks >= 6 && !relaunchedOnce {
                    relaunchedOnce = true
                    _ = launchGeminiAppIfInstalled()
                }
                continue
            }
            absentTicks = 0
            if liveApp.processIdentifier != oldPid || curSlot != slotBefore {
                sawNewPidOrSlot = true
            }
            if !sawNewPidOrSlot { continue }

            let liveAx = AXUIElementCreateApplication(liveApp.processIdentifier)
            guard let liveWin = appWindows(liveAx).first else { continue }
            let curNodes = fastNodesOf(liveWin)
            let hasInput = curNodes.contains(where: { $0.role == "AXTextArea" && $0.settable })
            let hasSelector = curNodes.contains(where: { $0.id == "tab_stop_model_selector" && !$0.desc.isEmpty })
            if hasInput && hasSelector {
                Thread.sleep(forTimeInterval: 1.0)
                if keepMinimized {
                    _ = axSetBool(liveWin, kAXMinimizedAttribute, true)
                }
                return (true, true, info.current, targetEmail, info.accounts, activeUserSlot(), nil)
            }
        }
        return (true, true, info.current, targetEmail, info.accounts, activeUserSlot(), nil)
    }
}

func isRateLimitResponse(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.count > 650 { return false }
    let low = trimmed.lowercased()
    let patterns = [
        "you've reached your limit",
        "you have reached your limit",
        "reached the limit",
        "usage limit",
        "rate limit",
        "quota exceeded",
        "too many requests",
        "limit resets",
        "вы достигли лимита",
        "достигнут лимит",
        "превышен лимит",
        "исчерпан лимит",
        "лимит запросов",
        "лимит использования",
        "попробуйте снова позже",
        "try again later"
    ]
    return patterns.contains(where: { low.contains($0) })
}

// MARK: - Chat Switching (Direct -> O(1) Search -> Sidebar Scroll)

func closeSearchOverlay(_ axApp: AXUIElement) {
    if let closeBtn = fastNodesOfApp(axApp).first(where: { $0.id == "gemini_search_close_button" }) {
        _ = axPress(closeBtn.el)
        Thread.sleep(forTimeInterval: 0.25)
    }
}

func sidebarChatIds(_ win: AXUIElement) -> [String] {
    nodesOf(win)
        .filter { $0.id.hasPrefix("sidebar.conversation.") }
        .map { String($0.id.dropFirst("sidebar.conversation.".count)) }
}

func ensureSidebarVisible(_ axApp: AXUIElement, _ win: AXUIElement) {
    closeSearchOverlay(axApp)
    if !sidebarChatIds(win).isEmpty { return }
    if let toggle = fastNodesOf(win).first(where: { $0.id == "sidebar_toggle" }) {
        _ = axPress(toggle.el)
        Thread.sleep(forTimeInterval: 0.45)
    }
}

func findSidebarScrollArea(_ win: AXUIElement) -> AXUIElement? {
    for n in nodesOf(win) where n.role == "AXScrollArea" {
        if nodesOf(n.el).contains(where: { $0.role == "AXOutline" }) {
            return n.el
        }
    }
    return nil
}

func waitForChatLoaded(_ win: AXUIElement, titleBefore: String, expectedDesc: String) -> Bool {
    let deadline = Date().addingTimeInterval(3.5)
    while Date() < deadline {
        Thread.sleep(forTimeInterval: 0.15)
        let curTitle: String = axAttr(win, kAXTitleAttribute) ?? ""
        let curNodes = fastNodesOf(win)
        let hasCopies = curNodes.contains { $0.id == "copy-button" }
        if !expectedDesc.isEmpty && curTitle.contains(expectedDesc) {
            Thread.sleep(forTimeInterval: 0.25)
            return true
        }
        if curTitle != titleBefore && hasCopies {
            Thread.sleep(forTimeInterval: 0.25)
            return true
        }
    }
    Thread.sleep(forTimeInterval: 0.25)
    return false
}

func switchViaSearch(_ axApp: AXUIElement, _ win: AXUIElement, chatId: String, searchQuery: String?, keepMinimized: Bool = true) -> (Bool, String) {
    let robinId = robinIdForChat(chatId)
    let titleBefore: String = axAttr(win, kAXTitleAttribute) ?? ""

    return withPopoverReady(win, keepMinimized: keepMinimized) {
        var searchView = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "gemini_search_view" })
        if searchView == nil {
            guard let searchBtn = fastNodesOf(win).first(where: { $0.id == "sidebar_header_search" }) else {
                return (false, "sidebar_header_search not found")
            }
            _ = axPress(searchBtn.el)
            let openDl = Date().addingTimeInterval(2.0)
            while Date() < openDl {
                Thread.sleep(forTimeInterval: 0.12)
                if let sv = fastNodesOfApp(axApp, fallbackWin: win).first(where: { $0.id == "gemini_search_view" }) {
                    searchView = sv
                    break
                }
            }
        }

        guard let sv = searchView else {
            closeSearchOverlay(axApp)
            return (false, "gemini_search_view did not open under axApp")
        }

        let targetRowId = robinId != nil ? "gemini_search_row_\(robinId!)" : "gemini_search_row_\(chatId)"

        if let q = searchQuery, !q.isEmpty {
            if let tf = nodesOf(sv.el).first(where: { $0.id == "gemini_search_text_field" && $0.settable }) {
                _ = axSetString(tf.el, kAXValueAttribute, q)
                Thread.sleep(forTimeInterval: 0.7)
            }
        }

        let deadline = Date().addingTimeInterval(4.0)
        var matchedBtn: Node? = nil
        while Date() < deadline {
            let cur = nodesOf(sv.el)
            if let exact = cur.first(where: { $0.id == targetRowId }) {
                matchedBtn = exact
                break
            }
            if let q = searchQuery, !q.isEmpty,
               let byDesc = cur.first(where: { $0.id.hasPrefix("gemini_search_row_") && $0.desc.lowercased().contains(q.lowercased()) }) {
                matchedBtn = byDesc
                break
            }
            Thread.sleep(forTimeInterval: 0.15)
        }

        guard let row = matchedBtn else {
            closeSearchOverlay(axApp)
            return (false, "search row \(targetRowId) not found for query '\(searchQuery ?? "")'")
        }

        let expectedTitlePart = row.desc.components(separatedBy: ",").first?.trimmingCharacters(in: .whitespaces) ?? ""
        let pressErr = AXUIElementPerformAction(row.el, kAXPressAction as CFString)
        let loaded = waitForChatLoaded(win, titleBefore: titleBefore, expectedDesc: expectedTitlePart)
        closeSearchOverlay(axApp)
        if loaded || pressErr == .success {
            return (true, "switched via search (\(row.id), pressErr=\(pressErr.rawValue))")
        }
        return (false, "search row pressed (err=\(pressErr.rawValue)) but title stayed unchanged")
    }
}

func switchViaSidebarScroll(_ win: AXUIElement, targetId: String) -> (Bool, String) {
    guard let scrollArea = findSidebarScrollArea(win) else {
        return (false, "sidebar AXScrollArea not found")
    }
    let titleBefore: String = axAttr(win, kAXTitleAttribute) ?? ""
    var prevLastId = ""
    var stagnantPages = 0
    for page in 0..<40 {
        let visible = nodesOf(win)
        if let btn = visible.first(where: { $0.id == targetId }) {
            let expectedDesc = btn.desc
            let pressErr = AXUIElementPerformAction(btn.el, kAXPressAction as CFString)
            let loaded = waitForChatLoaded(win, titleBefore: titleBefore, expectedDesc: expectedDesc)
            if loaded || pressErr == .success {
                return (true, "switched via sidebar scroll (page \(page), pressErr=\(pressErr.rawValue))")
            }
            return (false, "found on page \(page) but press failed (err=\(pressErr.rawValue))")
        }
        let ids = visible.filter { $0.id.hasPrefix("sidebar.conversation.") }.map { $0.id }
        let lastId = ids.last ?? ""
        if lastId == prevLastId {
            stagnantPages += 1
            if stagnantPages >= 3 { break }
        } else {
            prevLastId = lastId
            stagnantPages = 0
        }
        _ = AXUIElementPerformAction(scrollArea, "AXScrollDownByPage" as CFString)
        Thread.sleep(forTimeInterval: 0.3)
    }
    return (false, "\(targetId) not found after scrolling sidebar")
}

func switchToChat(_ axApp: AXUIElement, _ win: AXUIElement, chatId: String, searchQuery: String? = nil, forceSearch: Bool = false, keepMinimized: Bool = true) -> (Bool, String) {
    ensureSidebarVisible(axApp, win)
    let cleanId = chatId.hasPrefix("sidebar.conversation.")
        ? String(chatId.dropFirst("sidebar.conversation.".count))
        : chatId
    let targetId = "sidebar.conversation.\(cleanId)"
    let titleBefore: String = axAttr(win, kAXTitleAttribute) ?? ""

    // Tier 1: Direct visible sidebar row
    if !forceSearch, let btn = nodesOf(win).first(where: { $0.id == targetId }) {
        let expectedDesc = btn.desc
        if !expectedDesc.isEmpty && titleBefore.contains(expectedDesc) {
            return (true, "already open (direct)")
        }
        let pressErr = AXUIElementPerformAction(btn.el, kAXPressAction as CFString)
        let loaded = waitForChatLoaded(win, titleBefore: titleBefore, expectedDesc: expectedDesc)
        if loaded || pressErr == .success {
            return (true, "switched via direct sidebar (pressErr=\(pressErr.rawValue))")
        }
    }

    // Tier 2: Instant O(1) jump via gemini_search_view (matches exact ZROBINCONVERSATIONID)
    if let q = searchQuery, !q.isEmpty {
        let (ok, msg) = switchViaSearch(axApp, win, chatId: cleanId, searchQuery: q, keepMinimized: keepMinimized)
        if ok { return (true, msg) }
    }

    // Tier 3: Paginated scroll through sidebar AXScrollArea
    let (scrollOk, scrollMsg) = switchViaSidebarScroll(win, targetId: targetId)
    if scrollOk { return (true, scrollMsg) }

    // Tier 4: Search overlay recent list without query
    let (recentOk, recentMsg) = switchViaSearch(axApp, win, chatId: cleanId, searchQuery: nil, keepMinimized: keepMinimized)
    if recentOk { return (true, recentMsg) }

    return (false, "all tiers failed (scroll: \(scrollMsg); search: \(recentMsg))")
}

// MARK: - False-refusal detection & wait loop

func isBoilerplateRefusal(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.count > 180 { return false }
    let low = trimmed.lowercased()
    let patterns = [
        "я просто языковая модель",
        "я всего лишь языковая модель",
        "я просто искусственный интеллект, работающий с текстом",
        "я всего лишь искусственный интеллект, работающий с текстом",
        "в моей программе нет таких возможностей",
        "я просто генерирую текст",
        "эта задача не для меня",
        "я не могу помочь вам с этим",
        "такие вопросы и задачи не для меня",
        "i'm just a language model",
        "i am just a language model",
        "as a language model, i can't",
        "sorry, something went wrong",
        "something went wrong. please try",
        "please try your request again"
    ]
    return patterns.contains(where: { low.contains($0) })
}

func isStopButton(_ n: Node) -> Bool {
    guard n.role == "AXButton" else { return false }
    if n.id == "stop_button" { return true }
    let d = n.desc.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return d == "остановить" || d == "stop" || d == "остановить ответ" || d == "stop response" || d == "stop generating"
}

enum TurnWaitResult {
    case completed
    case failedTurn(String)
    case timedOut
}

func waitForTurnCompletion(_ win: AXUIElement, prevCopies: Int, logPath: String?, logOffset: UInt64, timeoutSecs: Double) -> TurnWaitResult {
    let deadline = Date().addingTimeInterval(timeoutSecs)
    var lastText = ""
    var stableTicks = 0
    var failedTurnRetries = 0
    var sawErrorTicks = 0
    while Date() < deadline {
        Thread.sleep(forTimeInterval: 0.35)
        let cur = fastNodesOf(win)
        let curCopies = cur.filter { $0.id == "copy-button" }
        let curTexts = cur.filter { $0.role == "AXStaticText" && !$0.desc.isEmpty }
        let logDone = logHasCompletionSince(logPath, offset: logOffset)
        let hasStopBtn = cur.contains(where: isStopButton)

        if curCopies.count > prevCopies && !hasStopBtn {
            let latestDesc = curTexts.last?.desc ?? ""
            if logDone {
                return .completed
            }
            if !latestDesc.isEmpty && latestDesc == lastText {
                stableTicks += 1
                if stableTicks >= 3 { return .completed }
            } else {
                lastText = latestDesc
                stableTicks = 0
            }
            continue
        }

        // Detect Gemini.app native failed-turn banner ("Что-то пошло не так" / "Something went wrong")
        if !hasStopBtn {
            let errNodes = cur.filter { $0.id == "chat.failedTurnErrorView" }
            if !errNodes.isEmpty {
                sawErrorTicks += 1
                if sawErrorTicks >= 2 {
                    let errMsg = errNodes.first(where: { $0.role == "AXStaticText" })?.val ?? "Gemini failed to generate content"
                    if failedTurnRetries < 1, let retryBtn = errNodes.first(where: { $0.role == "AXButton" }) {
                        failedTurnRetries += 1
                        sawErrorTicks = 0
                        _ = axPress(retryBtn.el)
                        Thread.sleep(forTimeInterval: 1.0)
                        continue
                    }
                    return .failedTurn(errMsg)
                }
            } else {
                sawErrorTicks = 0
            }
        }
    }
    return .timedOut
}

func readLatestResponse(_ win: AXUIElement, prevTexts: Int, useCopy: Bool) -> (String, String, Int) {
    Thread.sleep(forTimeInterval: 0.2)
    let finalNodes = fastNodesOf(win)
    let finalCopies = finalNodes.filter { $0.id == "copy-button" }
    let finalTexts = finalNodes.filter { $0.role == "AXStaticText" && !$0.desc.isEmpty }

    if useCopy, let lastCopy = finalCopies.last, let copied = copyButtonText(lastCopy.el), !copied.isEmpty {
        return (copied, "copy-button", finalCopies.count)
    }
    if finalTexts.count > prevTexts, let lastT = finalTexts.last {
        return (lastT.desc, "ax", finalCopies.count)
    }
    if let lastT = finalTexts.last {
        return (lastT.desc, "ax", finalCopies.count)
    }
    return ("", "none", finalCopies.count)
}

// MARK: - CLI Config & Main

struct Config {
    var command = "status"
    var model: String? = nil
    var effort: String? = nil
    var account: String? = nil
    var expectedSlot: String? = nil
    var newChat = false
    var tempChat = false
    var chatId: String? = nil
    var searchHint: String? = nil
    var forceSearch = false
    var prompt: String? = nil
    var promptFile: String? = nil
    var timeoutSecs: Double = 240.0
    var refusalRetries = 1
    var keepMinimized = true
    var jsonOut = false
    var useCopy = true
}

func parseArgs() -> Config {
    var cfg = Config()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    if let first = args.first, !first.hasPrefix("-") {
        cfg.command = first
        i = 1
    }
    while i < args.count {
        let a = args[i]
        switch a {
        case "--version", "-V":
            print(cliVersion); exit(0)
        case "--model", "-m":
            i += 1; if i < args.count { cfg.model = args[i] }
        case "--effort", "-e":
            i += 1; if i < args.count { cfg.effort = args[i] }
        case "--account", "-a":
            i += 1; if i < args.count { cfg.account = args[i] }
        case "--expected-slot":
            i += 1; if i < args.count { cfg.expectedSlot = args[i] }
        case "--new-chat":
            cfg.newChat = true
        case "--temp-chat":
            cfg.tempChat = true
        case "--chat":
            i += 1; if i < args.count { cfg.chatId = args[i] }
        case "--search-hint":
            i += 1; if i < args.count { cfg.searchHint = args[i] }
        case "--force-search":
            cfg.forceSearch = true
        case "--prompt", "-p":
            i += 1; if i < args.count { cfg.prompt = args[i] }
        case "--prompt-file", "-f":
            i += 1; if i < args.count { cfg.promptFile = args[i] }
        case "--timeout":
            i += 1; if i < args.count { cfg.timeoutSecs = Double(args[i]) ?? 240.0 }
        case "--refusal-retries":
            i += 1; if i < args.count { cfg.refusalRetries = max(0, Int(args[i]) ?? 1) }
        case "--no-minimize":
            cfg.keepMinimized = false
        case "--json":
            cfg.jsonOut = true
        case "--no-copy":
            cfg.useCopy = false
        case "--help", "-h":
            print("""
            gemini-app-cli \(cliVersion) (macOS only)
            Usage: gemini-app-cli <command> [options]

            Commands:
              version  Print CLI version
              status   Check Accessibility, Gemini.app window, active model, and chat counts
              models   List available models and reasoning levels
              accounts List signed-in Google accounts in Gemini.app
              switch-account <email>  Switch active Google account in Gemini.app
              chats    Show visible sidebar chats vs total SQLite chats
              cancel   Press stop_button in Gemini.app if a response is generating
              send     Send a prompt in Gemini.app Ask mode and return the Markdown response

            Options:
              -m, --model <auto|hydrogen|neon|carbon>   Select model
              -e, --effort <low|medium|high>            Select reasoning effort
              -a, --account <email>                     Ensure this Google account is active before sending
              --expected-slot <userN>                   Skip UI menu check if active slot already matches
              --new-chat                                Start a new chat before sending
              --temp-chat                               Use temporary chat
              --chat <chat_uuid>                        Switch to existing chat by UUID
              --search-hint <text>                      Hint for O(1) search fallback
              --force-search                            Skip direct sidebar and test search jump
              -p, --prompt <text>                       Prompt text (use '-' for stdin)
              -f, --prompt-file <path>                  Read prompt from UTF-8 file
              --timeout <seconds>                       Max wait for answer (default: 240)
              --refusal-retries <N>                     Auto-regenerate boilerplate refusals (default: 1)
              --no-minimize                             Do not re-minimize window
              --no-copy                                 Read AXStaticText instead of copy-button
              --json                                    Output structured JSON
            """)
            exit(0)
        default:
            if cfg.prompt == nil && !a.hasPrefix("-") {
                cfg.prompt = a
            }
        }
        i += 1
    }
    return cfg
}

let cfg = parseArgs()

switch cfg.command {
case "version":
    if cfg.jsonOut { printJson(["ok": true, "version": cliVersion]) } else { print(cliVersion) }

case "status":
    let trusted = AXIsProcessTrusted()
    let app = runningGeminiApp()
    let dbTotal = totalDbChatsCount()
    if !trusted || app == nil {
        let payload: [String: Any] = [
            "ok": false,
            "version": cliVersion,
            "accessibility": trusted,
            "running": app != nil,
            "chatsTotal": dbTotal
        ]
        if cfg.jsonOut { printJson(payload) } else { print("accessibility=\(trusted) running=\(app != nil) chatsTotal=\(dbTotal)") }
        exit(trusted ? 11 : 10)
    }
    let axApp = AXUIElementCreateApplication(app!.processIdentifier)
    let wins: [AXUIElement] = axAttr(axApp, kAXWindowsAttribute) ?? []
    guard let win = wins.first else {
        if cfg.jsonOut {
            printJson(["ok": false, "version": cliVersion, "accessibility": true, "running": true, "hasWindow": false, "chatsTotal": dbTotal])
        } else {
            print("accessibility=true running=true hasWindow=false")
        }
        exit(12)
    }
    closeSearchOverlay(axApp)
    let n = fastNodesOf(win)
    let title: String = axAttr(win, kAXTitleAttribute) ?? ""
    let sel = n.first(where: { $0.id == "tab_stop_model_selector" })?.desc ?? ""
    let copies = n.filter { $0.id == "copy-button" }.count
    let visChats = sidebarChatIds(win).count
    let payload: [String: Any] = [
        "ok": true,
        "version": cliVersion,
        "accessibility": true,
        "running": true,
        "appActive": app!.isActive,
        "hidden": app!.isHidden,
        "minimized": isMinimized(win),
        "windowTitle": title,
        "selector": sel,
        "responses": copies,
        "chatsVisible": visChats,
        "chatsTotal": dbTotal,
        "userSlot": activeUserSlot(),
        "userSlots": allUserSlots()
    ]
    if cfg.jsonOut {
        printJson(payload)
    } else {
        print("active=\(app!.isActive) hidden=\(app!.isHidden) minimized=\(isMinimized(win)) title=\"\(title)\" selector=\"\(sel)\" responses=\(copies) chats=\(visChats)/\(dbTotal)")
    }

case "chats":
    let (_, axApp, win) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    ensureSidebarVisible(axApp, win)
    let visible = sidebarChatIds(win)
    let dbTotal = totalDbChatsCount()
    if cfg.jsonOut {
        printJson([
            "ok": true,
            "visibleSidebarCount": visible.count,
            "sqliteTotalCount": dbTotal,
            "firstVisible": visible.first ?? "",
            "lastVisible": visible.last ?? "",
            "visibleIds": visible
        ])
    } else {
        print("visibleSidebar=\(visible.count) | sqliteTotal=\(dbTotal)")
    }

case "cancel":
    let (_, axApp, win) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    closeSearchOverlay(axApp)
    let cur = fastNodesOf(win)
    if let stopBtn = cur.first(where: isStopButton) {
        let ok = axPress(stopBtn.el)
        if cfg.jsonOut { printJson(["ok": ok, "stopped": ok]) } else { print(ok ? "stopped" : "stop_failed") }
    } else {
        if cfg.jsonOut { printJson(["ok": true, "stopped": false]) } else { print("not_generating") }
    }

case "models":
    let (_, axApp, win) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    closeSearchOverlay(axApp)
    if let m = cfg.model {
        let (ok, _, errMsg) = selectModelAndEffort(axApp, win, model: m, effort: nil, keepMinimized: false)
        if !ok { failJson("model_select_failed", errMsg ?? "Failed to select model", jsonOut: cfg.jsonOut, exitCode: 2) }
    }
    let (models, efforts, cur) = listModelsAndEfforts(axApp, win, keepMinimized: cfg.keepMinimized)
    if cfg.jsonOut {
        printJson(["ok": true, "current": cur, "models": models, "efforts": efforts])
    } else {
        print("Current: \(cur)")
        print("Models:")
        for m in models { print("  - \(m)") }
        print("Reasoning levels:")
        for e in efforts { print("  - \(e)") }
    }

case "accounts":
    let (app, axApp, win) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    closeSearchOverlay(axApp)
    let (ok, current, accounts, slot, errMsg) = listGeminiAccounts(app, axApp, win, keepMinimized: cfg.keepMinimized)
    if !ok {
        failJson("accounts_failed", errMsg ?? "Failed to read accounts", jsonOut: cfg.jsonOut, exitCode: 2)
    }
    if cfg.jsonOut {
        printJson([
            "ok": true,
            "current": current,
            "accounts": accounts,
            "userSlot": slot,
            "userSlots": allUserSlots()
        ])
    } else {
        print("Current: \(current) (\(slot))")
        for a in accounts { print("  - \(a)") }
    }

case "switch-account":
    let (app, axApp, win) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    closeSearchOverlay(axApp)
    let target = cfg.account ?? cfg.prompt ?? ""
    if target.isEmpty {
        failJson("missing_account", "Provide an account email (switch-account <email> or --account <email>).", jsonOut: cfg.jsonOut, exitCode: 2)
    }
    let (ok, switched, previous, current, accounts, slot, errMsg) = switchGeminiAccount(
        app, axApp, win,
        targetEmail: target,
        expectedSlot: cfg.expectedSlot,
        keepMinimized: cfg.keepMinimized
    )
    if !ok {
        failJson("account_switch_failed", errMsg ?? "Failed to switch account", jsonOut: cfg.jsonOut, exitCode: 3)
    }
    if cfg.jsonOut {
        printJson([
            "ok": true,
            "switched": switched,
            "previous": previous,
            "current": current,
            "accounts": accounts,
            "userSlot": slot
        ])
    } else {
        print("switched=\(switched) previous=\(previous) current=\(current) slot=\(slot)")
    }

case "send":
    let (initialApp, initialAxApp, initialWin) = requireGeminiWindow(jsonOut: cfg.jsonOut)
    var app = initialApp
    var axApp = initialAxApp
    var win = initialWin
    closeSearchOverlay(axApp)

    var activeAccountEmail = cfg.account ?? ""
    var accountSwitched = false
    if let targetAcc = cfg.account, !targetAcc.isEmpty {
        let (accOk, switched, _, resolvedEmail, _, _, accErr) = switchGeminiAccount(
            app, axApp, win,
            targetEmail: targetAcc,
            expectedSlot: cfg.expectedSlot,
            keepMinimized: false
        )
        if !accOk {
            failJson("account_switch_failed", accErr ?? "Failed to switch to account \(targetAcc)", jsonOut: cfg.jsonOut, exitCode: 3)
        }
        activeAccountEmail = resolvedEmail.isEmpty ? targetAcc : resolvedEmail
        accountSwitched = switched
        if switched {
            // Re-acquire LIVE NSRunningApplication + AXUIElement after Gemini.app relaunches on account switch!
            let dl = Date().addingTimeInterval(8.0)
            while Date() < dl {
                if let freshApp = runningGeminiApp(), !freshApp.isTerminated {
                    let freshAx = AXUIElementCreateApplication(freshApp.processIdentifier)
                    if let freshWin = appWindows(freshAx).first {
                        let hasSel = fastNodesOf(freshWin).contains(where: { $0.id == "tab_stop_model_selector" && !$0.desc.isEmpty })
                        if hasSel {
                            app = freshApp
                            axApp = freshAx
                            win = freshWin
                            break
                        }
                    }
                }
                Thread.sleep(forTimeInterval: 0.25)
            }
        }
    }

    var promptText = ""
    if let pf = cfg.promptFile {
        guard let content = try? String(contentsOfFile: pf, encoding: .utf8) else {
            failJson("prompt_read_failed", "Cannot read prompt file: \(pf)", jsonOut: cfg.jsonOut, exitCode: 2)
        }
        promptText = content
    } else if cfg.prompt == "-" {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        promptText = String(data: data, encoding: .utf8) ?? ""
    } else if let p = cfg.prompt {
        promptText = p
    } else {
        failJson("missing_prompt", "Provide --prompt, --prompt-file, or -p -", jsonOut: cfg.jsonOut, exitCode: 2)
    }

    let t0 = Date()
    let sidebarBefore = Set(sidebarChatIds(win))
    var resolvedChatId: String? = nil
    var switchMethod = "current"

    // 1. Optional chat switch / new chat / temp chat
    if let cid = cfg.chatId {
        let cleanCid = cid.hasPrefix("sidebar.conversation.") ? String(cid.dropFirst("sidebar.conversation.".count)) : cid
        let (switched, switchMsg) = switchToChat(axApp, win, chatId: cleanCid, searchQuery: cfg.searchHint, forceSearch: cfg.forceSearch, keepMinimized: cfg.keepMinimized)
        guard switched else {
            failJson("chat_switch_failed", "Failed to switch to chat \(cleanCid): \(switchMsg)", jsonOut: cfg.jsonOut, exitCode: 3)
        }
        resolvedChatId = cleanCid
        switchMethod = switchMsg
    } else if cfg.newChat {
        if let btn = fastNodesOf(win).first(where: { $0.desc == "Новый чат" || $0.desc == "New chat" }) {
            _ = axPress(btn.el)
            // Wait up to 2s for old chat's copy-buttons to unmount so prevCopies starts cleanly at 0
            let clearDeadline = Date().addingTimeInterval(2.0)
            while Date() < clearDeadline {
                Thread.sleep(forTimeInterval: 0.15)
                if fastNodesOf(win).filter({ $0.id == "copy-button" }).isEmpty { break }
            }
        }
        switchMethod = "new-chat"
    }
    if cfg.tempChat {
        if let btn = fastNodesOf(win).first(where: { $0.id == "tempChat_button" }) {
            _ = axPress(btn.el)
            Thread.sleep(forTimeInterval: 0.35)
        }
        switchMethod = "temp-chat"
    }

    // 2. Select model & effort
    let (selOk, activeSelector, selErr) = selectModelAndEffort(axApp, win, model: cfg.model, effort: cfg.effort, keepMinimized: cfg.keepMinimized)
    if !selOk {
        if cfg.keepMinimized { _ = axSetBool(win, kAXMinimizedAttribute, true) }
        failJson("model_select_failed", selErr ?? "Model/effort selection failed", jsonOut: cfg.jsonOut, exitCode: 4)
    }
    if cfg.keepMinimized && !isMinimized(win) {
        _ = axSetBool(win, kAXMinimizedAttribute, true)
        Thread.sleep(forTimeInterval: 0.2)
    }

    // 3. Snapshot before sending
    let nodesBefore = fastNodesOf(win)
    let prevCopies = nodesBefore.filter { $0.id == "copy-button" }.count
    let prevTexts = nodesBefore.filter { $0.role == "AXStaticText" && !$0.desc.isEmpty }.count
    let logPath = latestDiagnosticLogPath()
    let logOffset = fileSize(logPath)

    guard let input = nodesBefore.first(where: { $0.role == "AXTextArea" && $0.settable }) else {
        failJson("input_missing", "Settable AXTextArea not found.", jsonOut: cfg.jsonOut, exitCode: 5)
    }
    guard axSetString(input.el, kAXValueAttribute, promptText) else {
        failJson("input_write_failed", "Failed to write prompt to AXValue.", jsonOut: cfg.jsonOut, exitCode: 6)
    }

    Thread.sleep(forTimeInterval: 0.3)
    let actualInputLen = (axAttr(input.el, kAXValueAttribute) as String? ?? "").count

    // 4. Press send_button
    let nodesAfterSet = fastNodesOf(win)
    guard let sendBtn = nodesAfterSet.first(where: { $0.id == "send_button" && $0.acts.contains(kAXPressAction) }) else {
        failJson("send_button_missing", "send_button not found after setting prompt (inputLen=\(actualInputLen)).", jsonOut: cfg.jsonOut, exitCode: 7)
    }
    guard axPress(sendBtn.el) else {
        failJson("send_press_failed", "AXPress on send_button failed.", jsonOut: cfg.jsonOut, exitCode: 8)
    }

    // 5. Wait for completion
    switch waitForTurnCompletion(win, prevCopies: prevCopies, logPath: logPath, logOffset: logOffset, timeoutSecs: cfg.timeoutSecs) {
    case .completed:
        break
    case .failedTurn(let msg):
        failJson("failed_turn", "Gemini.app returned a failed-turn error after retry: \(msg)", jsonOut: cfg.jsonOut, exitCode: 13)
    case .timedOut:
        failJson("timeout", "Timed out waiting for Gemini response after \(Int(cfg.timeoutSecs))s.", jsonOut: cfg.jsonOut, exitCode: 9)
    }

    var (responseText, readMethod, turnIndex) = readLatestResponse(win, prevTexts: prevTexts, useCopy: cfg.useCopy)
    var retriesUsed = 0

    // 6. Auto-regenerate if consumer Gemini returned a boilerplate false refusal
    while retriesUsed < cfg.refusalRetries && isBoilerplateRefusal(responseText) {
        let curNodes = fastNodesOf(win)
        let regenBtns = curNodes.filter {
            $0.role == "AXButton" && ($0.desc.lowercased().contains("сгенерировать повторно") || $0.desc.lowercased().contains("regenerate"))
        }
        guard let regen = regenBtns.last else { break }
        retriesUsed += 1
        let retryLogOffset = fileSize(logPath)
        _ = axPress(regen.el)
        Thread.sleep(forTimeInterval: 0.8)
        // Wait for stop_button to finish and copy-button to settle again
        if case .completed = waitForTurnCompletion(win, prevCopies: max(0, turnIndex - 1), logPath: logPath, logOffset: retryLogOffset, timeoutSecs: cfg.timeoutSecs) {
            let (newText, newMethod, newTurn) = readLatestResponse(win, prevTexts: prevTexts, useCopy: cfg.useCopy)
            if !newText.isEmpty {
                responseText = newText
                readMethod = newMethod
                turnIndex = newTurn
            }
        }
    }

    let elapsedMs = Int(Date().timeIntervalSince(t0) * 1000)
    let winTitle: String = axAttr(win, kAXTitleAttribute) ?? ""

    if resolvedChatId == nil && !cfg.tempChat {
        let sidebarAfter = sidebarChatIds(win)
        if let added = sidebarAfter.first(where: { !sidebarBefore.contains($0) }) {
            resolvedChatId = added
        } else if let dbId = latestDbChatId() {
            resolvedChatId = dbId
        } else {
            resolvedChatId = sidebarAfter.first
        }
    }
    let resolvedRobinId = resolvedChatId != nil ? (robinIdForChat(resolvedChatId!) ?? "") : ""

    if cfg.jsonOut {
        printJson([
            "ok": true,
            "account": activeAccountEmail,
            "accountSwitched": accountSwitched,
            "userSlot": activeUserSlot(),
            "rateLimited": isRateLimitResponse(responseText),
            "chatId": resolvedChatId ?? "",
            "robinId": resolvedRobinId,
            "switchMethod": switchMethod,
            "turnIndex": turnIndex,
            "retriesUsed": retriesUsed,
            "promptChars": promptText.count,
            "inputAcceptedChars": actualInputLen,
            "responseChars": responseText.count,
            "readMethod": readMethod,
            "selector": activeSelector,
            "windowTitle": winTitle,
            "minimized": isMinimized(win),
            "appActive": app.isActive,
            "durationMs": elapsedMs,
            "text": responseText
        ])
    } else {
        fputs("[ok] chatId=\(resolvedChatId ?? "temp") robinId=\(resolvedRobinId) switch=\(switchMethod) turn=\(turnIndex) retries=\(retriesUsed) | prompt=\(promptText.count) (accepted=\(actualInputLen)) | resp=\(responseText.count) chars via \(readMethod) | \(elapsedMs)ms | selector=\"\(activeSelector)\" | min=\(isMinimized(win)) active=\(app.isActive)\n", stderr)
        print(responseText)
    }

default:
    failJson("unknown_command", "Unknown command: \(cfg.command). Run with --help.", jsonOut: cfg.jsonOut, exitCode: 1)
}
