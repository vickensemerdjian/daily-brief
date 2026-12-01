import AppKit
import Foundation
import QuartzCore
import WebKit

@MainActor
final class WebWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    enum Role: String {
        case brief
        case settings
        case inspector

        var path: String {
            switch self {
            case .brief: return "/src/newtab/newtab.html"
            case .settings: return "/src/options/options.html"
            case .inspector: return "/src/debug/debug.html"
            }
        }

        var defaultTitle: String {
            switch self {
            case .brief: return "Morning Brief"
            case .settings: return "Morning Brief — Settings"
            case .inspector: return "Morning Brief — Data Inspector"
            }
        }

        var defaultSize: NSSize {
            switch self {
            case .brief: return NSSize(width: 1160, height: 840)
            case .settings: return NSSize(width: 760, height: 780)
            case .inspector: return NSSize(width: 960, height: 740)
            }
        }

        var minSize: NSSize {
            switch self {
            case .brief: return NSSize(width: 760, height: 560)
            case .settings: return NSSize(width: 580, height: 520)
            case .inspector: return NSSize(width: 680, height: 480)
            }
        }

        var autosaveName: String {
            switch self {
            case .brief: return "MorningBriefMainWindow"
            case .settings: return "MorningBriefSettingsWindow"
            case .inspector: return "MorningBriefInspectorWindow"
            }
        }
    }

    let role: Role
    private let runtimeConfig: WebRuntimeConfig
    let webView: WKWebView
    var onRouteRequest: ((Role) -> Void)?
    var onError: ((String) -> Void)?
    var onDidClose: ((Role) -> Void)?
    var onFirstPresent: (() -> Void)?

    private(set) var isLoaded = false
    private var loadContinuations: [CheckedContinuation<Void, Error>] = []
    private var hasPresentedOnce = false
    private var pendingFirstShow = false
    private var hiddenAt: Date?

    // Host engine state (used by the single .brief WKWebView)
    private(set) var isBackgroundReady = false
    private(set) var backgroundErrors: [String] = []
    private var backgroundFatalError: String?
    private var backgroundReadyContinuations: [CheckedContinuation<Void, Error>] = []

    init(role: Role, runtimeConfig: WebRuntimeConfig) throws {
        self.role = role
        self.runtimeConfig = runtimeConfig

        let isHostEngine = (role == .brief)
        let wvConfig = try runtimeConfig.makeWebViewConfiguration(
            isHostEngine: isHostEngine,
            windowRole: role.rawValue
        )
        let wv = WKWebView(frame: NSRect(origin: .zero, size: role.defaultSize), configuration: wvConfig)
        if #available(macOS 13.3, *) {
            wv.isInspectable = true
        }
        if wv.responds(to: NSSelectorFromString("setDrawsBackground:")) {
            wv.setValue(false, forKey: "drawsBackground")
        }
        self.webView = wv

        let seamlessChrome = (role == .brief || role == .settings)
        let styleMask: NSWindow.StyleMask = seamlessChrome
            ? [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
            : [.titled, .closable, .miniaturizable, .resizable]

        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: role.defaultSize),
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )
        win.title = role.defaultTitle
        win.minSize = role.minSize
        if seamlessChrome {
            win.titlebarAppearsTransparent = true
            win.titleVisibility = .hidden
        }
        win.isReleasedWhenClosed = false
        if seamlessChrome {
            let container = NSView(frame: NSRect(origin: .zero, size: role.defaultSize))
            wv.translatesAutoresizingMaskIntoConstraints = false
            let dragStrip = TitlebarDragView()
            dragStrip.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(wv)
            container.addSubview(dragStrip)
            NSLayoutConstraint.activate([
                wv.topAnchor.constraint(equalTo: container.topAnchor),
                wv.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                wv.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                wv.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                dragStrip.topAnchor.constraint(equalTo: container.topAnchor),
                dragStrip.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                dragStrip.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                dragStrip.heightAnchor.constraint(equalToConstant: 36),
            ])
            win.contentView = container
        } else {
            win.contentView = wv
        }
        win.center()
        win.setFrameAutosaveName(role.autosaveName)
        if role == .brief {
            win.alphaValue = 0.0
        }

        super.init(window: win)
        win.delegate = self
        wv.navigationDelegate = self
        wv.uiDelegate = self

        applyTheme(runtimeConfig.initialTheme, followSystem: runtimeConfig.followSystemTheme)
    }

    private final class TitlebarDragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func hitTest(_ point: NSPoint) -> NSView? {
            let local = convert(point, from: superview)
            return bounds.contains(local) ? self : nil
        }

        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func loadInitialPage() {
        isLoaded = false
        if role == .brief {
            isBackgroundReady = false
            backgroundFatalError = nil
        }
        let url = URL(string: "\(runtimeConfig.appOrigin)\(role.path)")!
        webView.load(URLRequest(url: url))
    }

    func showAndFocus() {
        if webView.url == nil {
            loadInitialPage()
        }
        guard role == .brief else {
            showWindow(nil)
            window?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        if !hasPresentedOnce {
            if isLoaded {
                revealFirstPresentation()
            } else {
                pendingFirstShow = true
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    guard let self, self.pendingFirstShow, !self.hasPresentedOnce else { return }
                    self.revealFirstPresentation()
                }
            }
            return
        }

        if !(window?.isVisible ?? false) {
            presentGradually(duration: 0.45)
            triggerIntro()
            if let hiddenAt, Date().timeIntervalSince(hiddenAt) > 60 {
                onFirstPresent?()
            }
            hiddenAt = nil
            return
        }

        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func revealFirstPresentation() {
        pendingFirstShow = false
        hasPresentedOnce = true
        presentGradually(duration: 0.65)
        triggerIntro()
        onFirstPresent?()
    }

    func triggerIntro() {
        webView.evaluateJavaScript("window.__mbPlayIntro?.()", completionHandler: nil)
    }

    func presentGradually(duration: TimeInterval = 0.55) {
        guard let win = window else { return }
        win.alphaValue = 0.0
        showWindow(nil)
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = duration
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            win.animator().alphaValue = 1.0
        }
    }

    func reloadPage() {
        isLoaded = false
        if role == .brief {
            isBackgroundReady = false
            backgroundFatalError = nil
        }
        if webView.url == nil {
            loadInitialPage()
        } else {
            webView.reload()
        }
    }

    func refreshInPlace() async {
        guard webView.url != nil else { return }
        _ = try? await evaluateAsync("""
            window.dispatchEvent(new CustomEvent("morningbrief:refresh"));
            return true;
        """)
    }

    func syncThemeInPlace() async {
        guard webView.url != nil else { return }
        _ = try? await evaluateAsync("""
            window.dispatchEvent(new CustomEvent("morningbrief:theme"));
            return true;
        """)
    }

    func zoomIn() {
        webView.pageZoom = min(2.0, webView.pageZoom + 0.1)
    }

    func zoomOut() {
        webView.pageZoom = max(0.6, webView.pageZoom - 0.1)
    }

    func resetZoom() {
        webView.pageZoom = 1.0
    }

    func applyTheme(_ theme: String, followSystem: Bool = false) {
        guard let win = window else { return }
        let darkBg = role == .brief
            ? NSColor(srgbRed: 0x14 / 255.0, green: 0x13 / 255.0, blue: 0x12 / 255.0, alpha: 1.0)
            : NSColor(srgbRed: 0x13 / 255.0, green: 0x13 / 255.0, blue: 0x15 / 255.0, alpha: 1.0)
        let lightBg = NSColor(srgbRed: 0xf9 / 255.0, green: 0xf8 / 255.0, blue: 0xf6 / 255.0, alpha: 1.0)

        let bgColor: NSColor
        if followSystem {
            win.appearance = nil
            bgColor = NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? darkBg : lightBg
            }
        } else if theme == "dark" {
            win.appearance = NSAppearance(named: .darkAqua)
            bgColor = darkBg
        } else if theme == "light" {
            win.appearance = NSAppearance(named: .aqua)
            bgColor = lightBg
        } else {
            win.appearance = nil
            bgColor = NSColor.windowBackgroundColor
        }
        win.backgroundColor = bgColor
        if #available(macOS 12.0, *) {
            webView.underPageBackgroundColor = bgColor
        }
    }

    func cleanup() {
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeAllScriptMessageHandlers(from: .page)
        failLoad(with: CancellationError())
    }

    func waitUntilLoaded(timeoutSeconds: Double = 15.0) async throws {
        if isLoaded { return }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            loadContinuations.append(continuation)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                guard let self, !self.isLoaded, !self.loadContinuations.isEmpty else { return }
                let pending = self.loadContinuations
                self.loadContinuations.removeAll()
                let err = NSError(domain: "MorningBriefUI", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "Timed out waiting for \(self.role.path) to load."
                ])
                for cont in pending {
                    cont.resume(throwing: err)
                }
            }
        }
    }

    // MARK: - Host Background Engine Methods

    func markBackgroundReady() {
        isBackgroundReady = true
        let pending = backgroundReadyContinuations
        backgroundReadyContinuations.removeAll()
        for cont in pending {
            cont.resume()
        }
    }

    func recordBackgroundError(message: String, fatal: Bool) {
        backgroundErrors.append(message)
        fputs("[MorningBrief Background Error] \(message)\n", stderr)
        if fatal && !isBackgroundReady {
            backgroundFatalError = message
            let err = NSError(domain: "MorningBriefBackground", code: 1, userInfo: [
                NSLocalizedDescriptionKey: message
            ])
            let pending = backgroundReadyContinuations
            backgroundReadyContinuations.removeAll()
            for cont in pending {
                cont.resume(throwing: err)
            }
        }
    }

    func waitUntilBackgroundReady(timeoutSeconds: Double = 15.0) async throws {
        if isBackgroundReady { return }
        if let backgroundFatalError {
            throw NSError(domain: "MorningBriefBackground", code: 1, userInfo: [
                NSLocalizedDescriptionKey: backgroundFatalError
            ])
        }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            backgroundReadyContinuations.append(continuation)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                guard let self, !self.isBackgroundReady, !self.backgroundReadyContinuations.isEmpty else { return }
                let pending = self.backgroundReadyContinuations
                self.backgroundReadyContinuations.removeAll()
                let err = NSError(domain: "MorningBriefBackground", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "Background engine timed out waiting to become ready."
                ])
                for cont in pending {
                    cont.resume(throwing: err)
                }
            }
        }
    }

    func dispatchMessage(json: String) async throws -> String {
        try await waitUntilBackgroundReady()

        let needsActivity = json.contains("\"brief:rebuild\"") || json.contains("\"sync:run\"")
        let activity = needsActivity
            ? ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep,
                reason: "Morning Brief sync and brief generation"
            )
            : nil
        defer {
            if let activity { ProcessInfo.processInfo.endActivity(activity) }
        }

        let res = try await webView.callAsyncJavaScript(
            "return await window.__mbDispatchMessage(msgJson);",
            arguments: ["msgJson": json],
            in: nil,
            contentWorld: .page
        )
        return (res as? String) ?? "null"
    }

    func dispatchAlarm(_ alarm: AlarmEntry) async {
        do {
            try await waitUntilBackgroundReady()
            let data = try JSONEncoder().encode(alarm)
            let alarmJson = String(data: data, encoding: .utf8) ?? "{}"
            let activity = ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep,
                reason: "Morning Brief scheduled alarm"
            )
            defer { ProcessInfo.processInfo.endActivity(activity) }
            _ = try await webView.callAsyncJavaScript(
                "await window.__mbDispatchAlarm(alarmJson);",
                arguments: ["alarmJson": alarmJson],
                in: nil,
                contentWorld: .page
            )
        } catch {
            recordBackgroundError(message: "Alarm dispatch failed (\(alarm.name)): \(error.localizedDescription)", fatal: false)
        }
    }

    func dispatchLifecycle(_ kind: String, payloadJson: String = "") async {
        do {
            try await waitUntilBackgroundReady()
            let activity = ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep,
                reason: "Morning Brief startup initialization"
            )
            defer { ProcessInfo.processInfo.endActivity(activity) }
            _ = try await webView.callAsyncJavaScript(
                "await window.__mbDispatchLifecycle(kind, payloadJson);",
                arguments: ["kind": kind, "payloadJson": payloadJson],
                in: nil,
                contentWorld: .page
            )
        } catch {
            recordBackgroundError(message: "Lifecycle dispatch failed (\(kind)): \(error.localizedDescription)", fatal: false)
        }
    }

    func evaluateAsync(_ script: String, arguments: [String: Any] = [:]) async throws -> Any? {
        try await waitUntilLoaded()
        return try await webView.callAsyncJavaScript(script, arguments: arguments, in: nil, contentWorld: .page)
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        if role == .brief {
            hiddenAt = Date()
        } else {
            cleanup()
            onDidClose?(role)
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        let pending = loadContinuations
        loadContinuations.removeAll()
        for cont in pending {
            cont.resume()
        }
        if role == .brief && pendingFirstShow && !hasPresentedOnce {
            revealFirstPresentation()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        onError?("Navigation error (\(role.rawValue)): \(error.localizedDescription)")
        failLoad(with: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        onError?("Provisional navigation error (\(role.rawValue)): \(error.localizedDescription)")
        failLoad(with: error)
    }

    private func failLoad(with error: Error) {
        let pending = loadContinuations
        loadContinuations.removeAll()
        for cont in pending {
            cont.resume(throwing: error)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        if let routed = internalRole(for: url) {
            if routed == role {
                decisionHandler(.allow)
            } else {
                onRouteRequest?(routed)
                decisionHandler(.cancel)
            }
            return
        }

        if isAppURL(url) {
            decisionHandler(.allow)
            return
        }

        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if let routed = internalRole(for: url) {
                onRouteRequest?(routed)
            } else {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Morning Brief"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        if let win = window, win.isVisible {
            alert.beginSheetModal(for: win) { _ in completionHandler() }
        } else {
            alert.runModal()
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Morning Brief"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        if let win = window, win.isVisible {
            alert.beginSheetModal(for: win) { resp in
                completionHandler(resp == .alertFirstButtonReturn)
            }
        } else {
            let resp = alert.runModal()
            completionHandler(resp == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Morning Brief"
        alert.informativeText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        if let win = window, win.isVisible {
            alert.beginSheetModal(for: win) { resp in
                completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
            }
        } else {
            let resp = alert.runModal()
            completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    @available(macOS 27.0, *)
    func webView(
        _ webView: WKWebView,
        requestGeolocationPermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(origin.host == "127.0.0.1" ? .grant : .deny)
    }

    private func isAppURL(_ url: URL) -> Bool {
        guard let appURL = URL(string: runtimeConfig.appOrigin) else { return false }
        return url.scheme == appURL.scheme && url.host == appURL.host && url.port == appURL.port
    }

    private func internalRole(for url: URL) -> Role? {
        guard isAppURL(url) else { return nil }
        switch url.path {
        case Role.brief.path: return .brief
        case Role.settings.path: return .settings
        case Role.inspector.path: return .inspector
        default: return nil
        }
    }
}

@MainActor
final class CanvasAuthWindowController: NSWindowController, NSWindowDelegate {
    private let webView: WKWebView
    private var continuation: CheckedContinuation<Void, Never>?

    init(originURL: URL) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let wv = WKWebView(frame: .zero, configuration: config)
        if #available(macOS 13.3, *) {
            wv.isInspectable = true
        }
        self.webView = wv

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 720),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = "Sign in to Canvas"
        win.minSize = NSSize(width: 640, height: 480)
        win.isReleasedWhenClosed = false
        win.center()

        super.init(window: win)
        win.delegate = self

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 960, height: 720))
        let header = NSView()
        header.translatesAutoresizingMaskIntoConstraints = false
        wv.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: "Sign in to Canvas below, then click Done when your dashboard finishes loading.")
        label.font = NSFont.systemFont(ofSize: 13)
        label.textColor = .secondaryLabelColor
        label.lineBreakMode = .byTruncatingTail
        label.translatesAutoresizingMaskIntoConstraints = false

        let doneButton = NSButton(title: "Done", target: nil, action: nil)
        doneButton.bezelStyle = .rounded
        doneButton.keyEquivalent = "\r"
        doneButton.translatesAutoresizingMaskIntoConstraints = false

        let divider = NSBox()
        divider.boxType = .separator
        divider.translatesAutoresizingMaskIntoConstraints = false

        header.addSubview(label)
        header.addSubview(doneButton)
        container.addSubview(header)
        container.addSubview(divider)
        container.addSubview(wv)

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: container.topAnchor),
            header.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            header.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            header.heightAnchor.constraint(equalToConstant: 44),

            label.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 16),
            label.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            label.trailingAnchor.constraint(lessThanOrEqualTo: doneButton.leadingAnchor, constant: -12),

            doneButton.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -16),
            doneButton.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            divider.topAnchor.constraint(equalTo: header.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: container.trailingAnchor),

            wv.topAnchor.constraint(equalTo: divider.bottomAnchor),
            wv.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            wv.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])

        doneButton.target = self
        doneButton.action = #selector(doneClicked)

        win.contentView = container
        wv.load(URLRequest(url: originURL))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func waitForCompletion() async {
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            self.continuation = cont
        }
    }

    @objc private func doneClicked() {
        window?.close()
    }

    func windowWillClose(_ notification: Notification) {
        let cont = continuation
        continuation = nil
        cont?.resume()
    }
}
