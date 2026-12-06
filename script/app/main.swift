// ZCode 轨迹查看器 · 原生 App 外壳（由 script/build-app.sh 用 swiftc 编译成 Contents/MacOS/ztrace-viewer）。
//
// 职责：把本地服务（Resources/script/serve.py）作为 python3 子进程拉起来，等它打印出「打开：<地址>」，
// 用 WKWebView 加载这个地址；关掉最后一个窗口就退出 App 并结束服务。
// 服务感知本程序退出靠接在它标准输入上的那根管道（写端只有本程序持有，本程序一死内核就关掉写端）。
//
// 自检模式（给界面测试用）：ztrace-viewer --script <页面内脚本> --out <输出目录> [--dir 轨迹目录] [--zcode-dir ZCode 数据目录] [--dark] [--size 宽x高]

import AppKit
import WebKit

// ---------- 工具 ----------

/// 把字符串包成 JSON 字符串字面量（自检模式的单行 JSON 输出用）。
func jsonString(_ value: String) -> String {
    var out = "\""
    for scalar in value.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out += String(scalar)
            }
        }
    }
    return out + "\""
}

/// 解析 --size 的「宽x高」。
func parseSize(_ text: String) -> NSSize? {
    let parts = text.lowercased().split(whereSeparator: { $0 == "x" || $0 == "×" })
    guard parts.count == 2, let width = Int(parts[0]), let height = Int(parts[1]), width > 0, height > 0 else {
        return nil
    }
    return NSSize(width: width, height: height)
}

// ---------- 本地服务子进程 ----------

/// 管理 python3 子进程。正常退出路径是 AppDelegate.applicationWillTerminate / 自检完成时调用 stop()；
/// 本程序若是被强杀，服务靠标准输入上的管道自己退出。
final class ServiceController {
    private let process = Process()
    /// 必须一直强引用：绝不关闭写端、绝不往里写，服务靠这根管道感知本程序退出。
    private let stdinPipe = Pipe()
    private let stdoutPipe = Pipe()
    private let stderrPipe = Pipe()
    private let lock = NSLock()
    private var pendingLine = [UInt8]()
    private var allOutput = ""
    private var logHandle: FileHandle?
    private var settled = false
    private var launched = false
    private(set) var logPath = ""
    /// 就绪回调（主线程，最多一次）；onFailure 同理，先到先得。
    var onReady: ((String) -> Void)?
    var onFailure: ((_ message: String, _ detail: String) -> Void)?

    /// 启动服务。servePy 是 Resources/script/serve.py 的路径；zcodeDir 为 nil 时服务用自己的默认值（~/.zcode/cli）。
    func start(servePy: String, extraDirs: [String], zcodeDir: String? = nil) {
        guard let python = python3Path() else {
            fail("没有找到 python3，无法启动本地服务。",
                 "请确认系统里有 python3（可用 xcode-select --install 装命令行工具自带的一份）。")
            return
        }

        // 日志：每次启动清空重建，权限 0600，目录不存在就建
        let support = NSHomeDirectory() + "/Library/Application Support/ZCodeTraceViewer"
        try? FileManager.default.createDirectory(atPath: support, withIntermediateDirectories: true)
        logPath = support + "/server.log"
        try? FileManager.default.removeItem(atPath: logPath) // 先删再建：每次都是全新的日志，权限也一定是 0600
        FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600])
        logHandle = FileHandle(forWritingAtPath: logPath)

        process.executableURL = URL(fileURLWithPath: python)
        var arguments = ["-B", servePy, "--no-open", "--exit-with-parent"]
        for dir in extraDirs {
            arguments += ["--dir", dir]
        }
        if let zcodeDir {
            arguments += ["--zcode-dir", zcodeDir]
        }
        process.arguments = arguments
        var environment = ProcessInfo.processInfo.environment
        environment["PYTHONIOENCODING"] = "utf-8"
        process.environment = environment
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe

        for pipe in [stdoutPipe, stderrPipe] {
            pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                if data.isEmpty {
                    // 写端已关（服务退出了），不置 nil 会一直空转
                    handle.readabilityHandler = nil
                    return
                }
                self?.consume(data)
            }
        }

        process.terminationHandler = { [weak self] terminated in
            guard let self else { return }
            self.stdoutPipe.fileHandleForReading.readabilityHandler = nil
            self.stderrPipe.fileHandleForReading.readabilityHandler = nil
            self.closeLog()
            guard self.settle() else { return }
            self.dispatchFailure("本地服务没有打印访问地址就退出了（退出码 \(terminated.terminationStatus)）。")
        }

        do {
            try process.run()
        } catch {
            fail("没能启动 python3（\(python)）：\(error.localizedDescription)", "")
            return
        }
        launched = true

        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            guard let self, self.settle() else { return }
            self.dispatchFailure("本地服务 20 秒内没有就绪。")
        }
    }

    /// 结束服务：先 terminate，最多等 2 秒，还不退就 SIGKILL。
    func stop() {
        guard launched else { return }
        if process.isRunning {
            process.terminate()
            let deadline = Date().addingTimeInterval(2)
            while process.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if process.isRunning {
                kill(process.processIdentifier, SIGKILL)
            }
        }
        process.waitUntilExit()
        stdoutPipe.fileHandleForReading.readabilityHandler = nil
        stderrPipe.fileHandleForReading.readabilityHandler = nil
        closeLog()
    }

    // MARK: 私有

    /// python3：按 PATH 找可执行的；找不到退回 /usr/bin/python3（从访达启动时 PATH 里没有命令行工具目录）。
    private func python3Path() -> String? {
        let path = ProcessInfo.processInfo.environment["PATH"] ?? ""
        for directory in path.split(separator: ":") {
            let candidate = String(directory) + "/python3"
            if FileManager.default.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        let fallback = "/usr/bin/python3"
        if FileManager.default.isExecutableFile(atPath: fallback) {
            return fallback
        }
        return nil
    }

    /// 收一份服务输出：写日志、累计到内存、按行找「打开：<地址>」。
    /// 只认带换行的整行——地址被拆在多块输出里也能等齐。
    private func consume(_ data: Data) {
        lock.lock()
        logHandle?.write(data)
        allOutput += String(decoding: data, as: UTF8.self)
        pendingLine.append(contentsOf: data)
        var readyURL: String?
        while let newline = pendingLine.firstIndex(of: UInt8(ascii: "\n")) {
            let line = String(decoding: pendingLine[..<newline], as: UTF8.self)
            pendingLine.removeFirst(newline + 1)
            if readyURL == nil, line.hasPrefix("打开：") {
                let candidate = line.dropFirst("打开：".count).trimmingCharacters(in: .whitespacesAndNewlines)
                if !candidate.isEmpty {
                    readyURL = candidate
                }
            }
        }
        lock.unlock()
        if let readyURL, settle() {
            DispatchQueue.main.async { [weak self] in
                self?.onReady?(readyURL)
            }
        }
    }

    /// 只让第一个到达的结果生效。
    private func settle() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if settled {
            return false
        }
        settled = true
        return true
    }

    /// 在锁内取服务输出末尾约 2000 字（失败提示用）。
    private func outputTail() -> String {
        lock.lock()
        defer { lock.unlock() }
        return String(allOutput.suffix(2000))
    }

    private func closeLog() {
        lock.lock()
        logHandle?.closeFile()
        logHandle = nil
        lock.unlock()
    }

    /// 失败（后台线程入口）：拼上输出末尾和日志路径，主线程回调。
    private func fail(_ message: String, _ extra: String) {
        guard settle() else { return }
        dispatchFailure(message, extra: extra)
    }

    private func dispatchFailure(_ message: String, extra: String? = nil) {
        var detail = extra ?? "服务输出末尾：\n\(outputTail())\n\n日志文件：\(logPath)"
        if detail.isEmpty {
            detail = "日志文件：\(logPath)"
        }
        DispatchQueue.main.async { [weak self] in
            self?.onFailure?(message, detail)
        }
    }
}

// ---------- App ----------

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let extraDirs: [String]
    let zcodeDir: String?
    let dark: Bool
    let windowSize: NSSize
    let selfTestScriptPath: String?
    let selfTestOutDir: String?

    var window: NSWindow?
    var webView: WKWebView?
    var service: ServiceController?
    var servicePort = 0
    var selfTestTimer: Timer?
    var selfTestStarted = false

    var isSelfTest: Bool { selfTestScriptPath != nil }

    init(extraDirs: [String], zcodeDir: String?, dark: Bool, windowSize: NSSize,
         selfTestScriptPath: String?, selfTestOutDir: String?) {
        self.extraDirs = extraDirs
        self.zcodeDir = zcodeDir
        self.dark = dark
        self.windowSize = windowSize
        self.selfTestScriptPath = selfTestScriptPath
        self.selfTestOutDir = selfTestOutDir
    }

    // MARK: 生命周期

    func applicationWillFinishLaunching(_ notification: Notification) {
        buildMenus()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        makeWindow()
        startService()
    }

    /// 关掉最后一个窗口即退出。
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        service?.stop()
    }

    // MARK: 窗口与内容

    private func makeWindow() {
        let firstRun = !isSelfTest && UserDefaults.standard.object(forKey: "NSWindow Frame MainWindow") == nil
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: windowSize.width, height: windowSize.height),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "ZCode 轨迹查看器"
        if isSelfTest {
            // 自检窗口不能被别的窗口挡住（挡住会让页面停止渲染），也不用记住位置
            window.level = .floating
            if dark {
                window.appearance = NSAppearance(named: .darkAqua)
            }
        } else {
            window.contentMinSize = NSSize(width: 800, height: 500)
            if firstRun {
                window.center()
            }
            window.setFrameAutosaveName("MainWindow")
        }

        let configuration = WKWebViewConfiguration()
        if isSelfTest {
            // 自检不落盘：主题、展开态这些页面设置存在数据区里，自检不能改动用户平时的那份
            configuration.websiteDataStore = .nonPersistent()
            configuration.userContentController.addUserScript(
                WKUserScript(source: Self.shellIssuesScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            configuration.userContentController.add(self, name: "shell")
        }
        let webView = WKWebView(frame: NSRect(origin: .zero, size: windowSize), configuration: configuration)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.underPageBackgroundColor = .windowBackgroundColor
        if #available(macOS 14.0, *) {
            webView.isInspectable = true
        }
        window.contentView = webView
        self.window = window
        self.webView = webView

        if isSelfTest {
            window.orderFrontRegardless()
        } else {
            window.makeKeyAndOrderFront(nil)
        }
    }

    private func startService() {
        guard let servePy = Bundle.main.path(forResource: "serve", ofType: "py", inDirectory: "script") else {
            reportFailure("程序包不完整：找不到 Resources/script/serve.py。", detail: "")
            return
        }
        let controller = ServiceController()
        service = controller
        controller.onReady = { [weak self] urlString in
            guard let self else { return }
            guard let url = URL(string: urlString),
                  let port = URLComponents(url: url, resolvingAgainstBaseURL: false)?.port else {
                self.reportFailure("服务打印的地址无法解析：\(urlString)", detail: "")
                return
            }
            self.servicePort = port
            self.webView?.load(URLRequest(url: url))
        }
        controller.onFailure = { [weak self] message, detail in
            self?.reportFailure(message, detail: detail)
        }
        controller.start(servePy: servePy, extraDirs: extraDirs, zcodeDir: zcodeDir)
    }

    // MARK: 菜单

    /// 页面里的 ⌘C/⌘V/⌘A/⌘X/⌘Z 是经菜单分发到页面的，没有「编辑」菜单就不起作用。
    private func buildMenus() {
        let main = NSMenu()

        // 应用菜单
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu(title: "ZCode 轨迹查看器")
        appItem.submenu = appMenu
        appMenu.addItem(withTitle: "关于 ZCode 轨迹查看器",
                        action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 ZCode 轨迹查看器",
                        action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他",
                                         action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "显示全部",
                        action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 ZCode 轨迹查看器",
                        action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // 编辑菜单：动作走响应者链（target 为 nil），落到页面里的输入框
        let editItem = NSMenuItem()
        main.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editItem.submenu = editMenu
        editMenu.addItem(withTitle: "撤销", action: NSSelectorFromString("undo:"), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "重做", action: NSSelectorFromString("redo:"), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: NSSelectorFromString("cut:"), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: NSSelectorFromString("copy:"), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: NSSelectorFromString("paste:"), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: NSSelectorFromString("selectAll:"), keyEquivalent: "a")

        // 显示菜单
        let viewItem = NSMenuItem()
        main.addItem(viewItem)
        let viewMenu = NSMenu(title: "显示")
        viewItem.submenu = viewMenu
        let reload = viewMenu.addItem(withTitle: "重新载入页面",
                                      action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reload.target = self

        // 窗口菜单
        let windowItem = NSMenuItem()
        main.addItem(windowItem)
        let windowMenu = NSMenu(title: "窗口")
        windowItem.submenu = windowMenu
        windowMenu.addItem(withTitle: "最小化",
                           action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放",
                           action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
    }

    @objc func reloadPage(_ sender: Any?) {
        webView?.reload()
    }

    // MARK: 导航策略

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        // 新窗口（targetFrame 为空，比如 target=_blank）一律交给默认浏览器
        if navigationAction.targetFrame == nil {
            decisionHandler(.cancel)
            if let url {
                NSWorkspace.shared.open(url)
            }
            return
        }
        // 只允许本服务的地址
        if let url, url.scheme?.lowercased() == "http",
           url.host == "127.0.0.1", url.port == servicePort {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: 失败

    /// 正常模式弹窗（点「好」后退出）；自检模式只打印一行 JSON 并退出。
    private func reportFailure(_ message: String, detail: String) {
        if isSelfTest {
            var text = message
            if !detail.isEmpty {
                text += "\n" + detail
            }
            print("{\"ok\":false,\"error\":" + jsonString(text) + "}")
            fflush(stdout)
            service?.stop()
            exit(1)
        }
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = message
        alert.informativeText = detail
        alert.addButton(withTitle: "好")
        alert.runModal()
        service?.stop()
        exit(1)
    }

    private func selfTestFail(_ message: String) -> Never {
        print("{\"ok\":false,\"error\":" + jsonString(message) + "}")
        fflush(stdout)
        service?.stop()
        exit(1)
    }

    // MARK: 自检模式

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // 只执行一次：页面再次导航完成（比如重新载入）时不重跑
        guard let scriptPath = selfTestScriptPath, !selfTestStarted else { return }
        selfTestStarted = true
        guard let source = try? String(contentsOfFile: scriptPath, encoding: .utf8) else {
            selfTestFail("读不到自检脚本：" + scriptPath)
        }
        // callAsyncJavaScript 会把函数体包成 async 函数并等待 Promise：
        // 本机 SDK 里 evaluateJavaScript 的 completionHandler 变体不再解析 Promise（返回值类型不受支持）。
        let body = "const run = async () => {\n" + source
            + "\n}; try { return JSON.stringify({ok:true, value: await run()}); }"
            + " catch (error) { return JSON.stringify({ok:false, error: String((error && error.stack) || error)}); }"
        selfTestTimer = Timer.scheduledTimer(withTimeInterval: 240, repeats: false) { [weak self] _ in
            print("{\"ok\":false,\"error\":\"自检脚本 4 分钟没有跑完\"}")
            fflush(stdout)
            self?.service?.stop()
            exit(3)
        }
        webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { [weak self] result in
            switch result {
            case .success(let value):
                let output = (value as? String) ?? "{\"ok\":false,\"error\":\"页面没有返回字符串\"}"
                print(output)
                fflush(stdout)
                self?.service?.stop()
                exit(0)
            case .failure(let error):
                self?.selfTestFail("执行自检脚本失败：" + String(describing: error))
            }
        }
    }

    /// 页面调 webkit.messageHandlers.shell.postMessage({snapshot: 名字})：把当前视口存成 <outDir>/<名字>.png。
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "shell", let outDir = selfTestOutDir else { return }
        let requested: String?
        if let dict = message.body as? [String: Any] {
            requested = dict["snapshot"] as? String
        } else if let single = message.body as? String {
            requested = single
        } else {
            requested = nil
        }
        guard let requested, !requested.isEmpty else {
            selfTestFail("页面要求截图但没有给名字。")
        }
        let configuration = WKSnapshotConfiguration()
        configuration.snapshotWidth = NSNumber(value: 1100)
        webView?.takeSnapshot(with: configuration) { [weak self] image, error in
            guard let self else { return }
            guard let image else {
                self.selfTestFail("截图失败：" + (error.map { String(describing: $0) } ?? "未知原因"))
            }
            guard let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else {
                self.selfTestFail("截图转 PNG 失败。")
            }
            let safeName = requested.replacingOccurrences(of: "/", with: "_")
            do {
                try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
                try png.write(to: URL(fileURLWithPath: outDir + "/" + safeName + ".png"))
            } catch {
                self.selfTestFail("截图写盘失败：" + error.localizedDescription)
            }
        }
    }

    /// 收集页面报错：console.error/warning/assert、window 的 error 与 unhandledrejection → window.__shellIssues。
    static let shellIssuesScript = """
    (function () {
      if (window.__shellIssues) { return; }
      window.__shellIssues = [];
      var push = function (text) {
        text = String(text);
        if (text.length > 400) { text = text.slice(0, 400); }
        window.__shellIssues.push(text);
      };
      ['error', 'warning', 'assert'].forEach(function (level) {
        var original = console[level];
        if (typeof original !== 'function') { return; }
        console[level] = function () {
          var parts = [];
          for (var i = 0; i < arguments.length; i++) { parts.push(String(arguments[i])); }
          push(level + ': ' + parts.join(' '));
          return original.apply(console, arguments);
        };
      });
      window.addEventListener('error', function (event) {
        push('window.error: ' + ((event && event.message) ? event.message : event));
      });
      window.addEventListener('unhandledrejection', function (event) {
        var reason = event && event.reason;
        push('unhandledrejection: ' + (reason ? (reason.stack || reason) : event));
      });
    })();
    """
}

// ---------- 顶层：解析参数并启动 ----------

let arguments = Array(CommandLine.arguments.dropFirst())
var scriptPath: String?
var outDir: String?
var extraDirs: [String] = []
var zcodeDir: String?
var dark = false
var sizeText: String?
var badArgument: String?

var index = 0
while index < arguments.count, badArgument == nil {
    let flag = arguments[index]
    switch flag {
    case "--script", "--out", "--dir", "--zcode-dir", "--size":
        index += 1
        if index >= arguments.count {
            badArgument = "\(flag) 缺少参数"
        } else {
            switch flag {
            case "--script": scriptPath = arguments[index]
            case "--out": outDir = arguments[index]
            case "--dir": extraDirs.append(arguments[index])
            case "--zcode-dir": zcodeDir = arguments[index]
            case "--size": sizeText = arguments[index]
            default: break
            }
        }
    case "--dark":
        dark = true
    default:
        badArgument = "无法识别的参数：\(flag)"
    }
    index += 1
}

var windowSize = NSSize(width: 1320, height: 860)
if scriptPath != nil {
    // 自检模式：任何启动失败只打印一行 JSON，退出码 1
    func failArguments(_ message: String) -> Never {
        print("{\"ok\":false,\"error\":" + jsonString(message) + "}")
        exit(1)
    }
    if let bad = badArgument {
        failArguments(bad)
    }
    guard let scriptPath else {
        failArguments("自检模式需要 --script 参数")
    }
    guard outDir != nil else {
        failArguments("自检模式需要 --out 参数")
    }
    guard FileManager.default.fileExists(atPath: scriptPath) else {
        failArguments("自检脚本不存在：\(scriptPath)")
    }
    if let sizeText {
        guard let parsed = parseSize(sizeText) else {
            failArguments("--size 参数无法解析：\(sizeText)")
        }
        windowSize = parsed
    }
} else {
    if let bad = badArgument {
        FileHandle.standardError.write((bad + "\n").data(using: .utf8)!)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate(
    extraDirs: extraDirs, zcodeDir: zcodeDir, dark: dark, windowSize: windowSize,
    selfTestScriptPath: scriptPath, selfTestOutDir: outDir)
app.delegate = delegate
app.run()
