import AppKit
import Foundation
import ServiceManagement
import WebKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NativeBridgeDelegate {
    let storageManager: StorageManager
    let alarmManager: AlarmManager
    let staticServer: StaticHTTPServer
    let oauthServer: OAuthLoopbackServer
    let runtimeConfig: WebRuntimeConfig
    let briefController: WebWindowController
    let ambientSound = AmbientSound()
    private var bridge: NativeBridge!

    private var settingsController: WebWindowController?
    private var inspectorController: WebWindowController?
    private var canvasController: CanvasAuthWindowController?
    private var launchAtLoginMenuItem: NSMenuItem?
    private var syncObserver: NSObjectProtocol?
    private var lastKnownTheme: String

    private(set) var uiErrors: [String] = []

    init(dataDirectoryURL: URL? = nil) throws {
        self.storageManager = try StorageManager(directoryURL: dataDirectoryURL)
        self.alarmManager = AlarmManager(directoryURL: self.storageManager.directoryURL)

        let webRootURL = Self.resolveWebRootURL()
        self.staticServer = StaticHTTPServer(webRootURL: webRootURL)
        try self.staticServer.start(preferredPort: 48123)

        self.oauthServer = OAuthLoopbackServer()
        try self.oauthServer.start(preferredPort: 48124)

        let manifestURL = webRootURL.appendingPathComponent("manifest.json")
        let manifestData = try Data(contentsOf: manifestURL)
        let manifest = try JSONSerialization.jsonObject(with: manifestData)

        let shimURL = webRootURL.appendingPathComponent("macos/web/browser-shim.js")
        let shimSource = try String(contentsOf: shimURL, encoding: .utf8)

        let initialTheme = Self.resolveInitialTheme(from: self.storageManager)
        self.lastKnownTheme = initialTheme

        let dummyDelegate = DummyBridgeDelegate()
        let tempBridge = NativeBridge(delegate: dummyDelegate)
        self.bridge = tempBridge
        self.runtimeConfig = WebRuntimeConfig(
            appOrigin: self.staticServer.origin,
            oauthLoopbackUrl: self.oauthServer.loopbackCallbackURL,
            oauthLocalhostUrl: self.oauthServer.localhostCallbackURL,
            manifest: manifest,
            shimSource: shimSource,
            initialTheme: initialTheme,
            bridge: tempBridge
        )
        self.briefController = try WebWindowController(role: .brief, runtimeConfig: self.runtimeConfig)

        super.init()
        self.bridge.delegate = self
        self.briefController.onRouteRequest = { [weak self] target in
            self?.routeWindow(target)
        }
        self.briefController.onError = { [weak self] msg in
            self?.recordUIError(msg)
        }
        self.briefController.onFirstPresent = { [weak self] in
            guard let self, self.isSoundEnabled() else { return }
            self.ambientSound.play(.open)
        }
        self.alarmManager.onFire = { [weak self] entry in
            Task { @MainActor [weak self] in
                await self?.briefController.dispatchAlarm(entry)
            }
        }
    }

    static func resolveWebRootURL() -> URL {
        if let resURL = Bundle.main.resourceURL {
            let bundled = resURL.appendingPathComponent("web", isDirectory: true)
            if FileManager.default.fileExists(atPath: bundled.appendingPathComponent("manifest.json").path) {
                return bundled
            }
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
    }

    private static func resolveInitialTheme(from storage: StorageManager) -> String {
        if let raw = try? storage.get(keysJson: "[\"lastResolvedTheme\",\"settings\"]"),
           let data = raw.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let last = parsed["lastResolvedTheme"] as? String, last == "dark" || last == "light" {
                return last
            }
            if let settings = parsed["settings"] as? [String: Any],
               let mode = settings["themeMode"] as? String,
               mode == "dark" || mode == "light" {
                return mode
            }
        }
        let isDark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        return isDark ? "dark" : "light"
    }

    // MARK: - NSApplicationDelegate

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let launcherPath = Bundle.main.resourceURL?.appendingPathComponent("morning-brief-native-host").path {
            NativeHost.installManifests(launcherPath: launcherPath)
        }
        syncObserver = DistributedNotificationCenter.default().addObserver(
            forName: NativeHost.syncNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.handleExtensionSync()
            }
        }

        buildMainMenu()
        alarmManager.start()
        briefController.loadInitialPage()
        briefController.showAndFocus()

        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = await NativeHost.importCanvasCookies(
                    from: self.storageManager.directoryURL,
                    into: WKWebsiteDataStore.default().httpCookieStore
                )
                try await self.briefController.waitUntilBackgroundReady()
                if self.storageManager.isFirstRun {
                    await self.briefController.dispatchLifecycle("installed", payloadJson: "{\"reason\":\"install\"}")
                } else {
                    await self.briefController.dispatchLifecycle("startup")
                }
                self.alarmManager.checkDueAlarms()
            } catch {
                self.showAlert(title: "Morning Brief failed to start", message: error.localizedDescription)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let syncObserver {
            DistributedNotificationCenter.default().removeObserver(syncObserver)
            self.syncObserver = nil
        }
        alarmManager.stop()
        oauthServer.stop()
        staticServer.stop()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openBriefWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    private func handleExtensionSync() async {
        storageManager.reloadFromDisk()
        _ = await NativeHost.importCanvasCookies(
            from: storageManager.directoryURL,
            into: WKWebsiteDataStore.default().httpCookieStore
        )
        await briefController.dispatchLifecycle("extensionSync")
        await briefController.refreshInPlace()
        if settingsController?.window?.isVisible == true {
            settingsController?.reloadPage()
        }
    }

    // MARK: - NativeBridgeDelegate

    func openBriefWindow() {
        briefController.showAndFocus()
    }

    func openSettingsWindow() {
        do {
            let ctrl = try ensureSecondaryController(for: .settings)
            ctrl.showAndFocus()
        } catch {
            showAlert(title: "Could not open Settings", message: error.localizedDescription)
        }
    }

    func openInspectorWindow() {
        do {
            let ctrl = try ensureSecondaryController(for: .inspector)
            ctrl.showAndFocus()
        } catch {
            showAlert(title: "Could not open Data Inspector", message: error.localizedDescription)
        }
    }

    func openExternalOrInternal(urlString: String) {
        guard let url = URL(string: urlString) else { return }
        if let appURL = URL(string: staticServer.origin),
           url.scheme == appURL.scheme && url.host == appURL.host && url.port == appURL.port {
            switch url.path {
            case WebWindowController.Role.brief.path:
                openBriefWindow()
                return
            case WebWindowController.Role.settings.path:
                openSettingsWindow()
                return
            case WebWindowController.Role.inspector.path:
                openInspectorWindow()
                return
            default:
                break
            }
        }
        NSWorkspace.shared.open(url)
    }

    func openCanvasLogin(origin: String) async throws {
        guard let url = URL(string: origin), url.scheme == "https" || url.scheme == "http" else {
            throw NSError(domain: "MorningBriefCanvas", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Enter a valid Canvas URL first."
            ])
        }
        let ctrl = CanvasAuthWindowController(originURL: url)
        self.canvasController = ctrl
        await ctrl.waitForCompletion()
        if self.canvasController === ctrl {
            self.canvasController = nil
        }
    }

    func updateDockBadge(text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        NSApp.dockTile.badgeLabel = trimmed.isEmpty ? nil : trimmed
    }

    func updateTheme(_ theme: String) {
        guard theme == "dark" || theme == "light" else { return }
        briefController.applyTheme(theme)
        if lastKnownTheme != theme {
            lastKnownTheme = theme
            if let data = try? JSONSerialization.data(withJSONObject: ["lastResolvedTheme": theme]),
               let json = String(data: data, encoding: .utf8) {
                try? storageManager.set(itemsJson: json)
            }
        }
    }

    func playSound(_ name: String, force: Bool) {
        guard force || isSoundEnabled() else { return }
        guard let cue = AmbientSound.Cue(rawValue: name) else { return }
        ambientSound.play(cue)
    }

    private func isSoundEnabled() -> Bool {
        if let raw = try? storageManager.get(keysJson: "[\"settings\"]"),
           let data = raw.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let settings = parsed["settings"] as? [String: Any],
           let enabled = settings["soundEnabled"] as? Bool {
            return enabled
        }
        return true
    }

    func recordUIError(_ message: String) {
        uiErrors.append(message)
        fputs("[MorningBrief UI Error] \(message)\n", stderr)
    }

    func dispatchBackgroundMessage(json: String) async throws -> String {
        try await briefController.dispatchMessage(json: json)
    }

    func markBackgroundReady() {
        briefController.markBackgroundReady()
    }

    func recordBackgroundError(message: String, fatal: Bool) {
        briefController.recordBackgroundError(message: message, fatal: fatal)
    }

    private func routeWindow(_ target: WebWindowController.Role) {
        switch target {
        case .brief: openBriefWindow()
        case .settings: openSettingsWindow()
        case .inspector: openInspectorWindow()
        }
    }

    private func ensureSecondaryController(for role: WebWindowController.Role) throws -> WebWindowController {
        switch role {
        case .brief:
            return briefController
        case .settings:
            if let existing = settingsController { return existing }
            let ctrl = try makeSecondaryController(role: .settings)
            settingsController = ctrl
            return ctrl
        case .inspector:
            if let existing = inspectorController { return existing }
            let ctrl = try makeSecondaryController(role: .inspector)
            inspectorController = ctrl
            return ctrl
        }
    }

    private func makeSecondaryController(role: WebWindowController.Role) throws -> WebWindowController {
        let ctrl = try WebWindowController(role: role, runtimeConfig: runtimeConfig)
        ctrl.onRouteRequest = { [weak self] target in
            self?.routeWindow(target)
        }
        ctrl.onError = { [weak self] msg in
            self?.recordUIError(msg)
        }
        ctrl.onDidClose = { [weak self] closedRole in
            switch closedRole {
            case .settings: self?.settingsController = nil
            case .inspector: self?.inspectorController = nil
            case .brief: break
            }
        }
        ctrl.loadInitialPage()
        return ctrl
    }

    // MARK: - Main Menu & Actions

    private func buildMainMenu() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Morning Brief")
        appMenu.delegate = self
        appMenu.addItem(withTitle: "About Morning Brief", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Settings…", action: #selector(menuOpenSettings), keyEquivalent: ",")
        let loginItem = NSMenuItem(title: "Launch at Login", action: #selector(menuToggleLaunchAtLogin), keyEquivalent: "")
        appMenu.addItem(loginItem)
        self.launchAtLoginMenuItem = loginItem
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Morning Brief", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Morning Brief", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // File Menu
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "File")
        fileMenu.addItem(withTitle: "Show Brief", action: #selector(menuOpenBrief), keyEquivalent: "n")
        let rebuildItem = fileMenu.addItem(withTitle: "Rebuild Brief", action: #selector(menuRebuildBrief), keyEquivalent: "R")
        rebuildItem.keyEquivalentModifierMask = [.command, .shift]
        fileMenu.addItem(withTitle: "Sync Now", action: #selector(menuSyncNow), keyEquivalent: "")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // Edit Menu (essential for copy/paste inside WKWebView)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // View Menu
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Refresh Brief", action: #selector(menuReloadActiveWindow), keyEquivalent: "r")
        let hardReload = viewMenu.addItem(withTitle: "Hard Reload Page", action: #selector(menuHardReloadActiveWindow), keyEquivalent: "r")
        hardReload.keyEquivalentModifierMask = [.command, .option]
        viewMenu.addItem(withTitle: "Replay Opening Animation", action: #selector(menuReplayOpening), keyEquivalent: "")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "Actual Size", action: #selector(menuResetZoom), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "Zoom In", action: #selector(menuZoomIn), keyEquivalent: "=")
        viewMenu.addItem(withTitle: "Zoom Out", action: #selector(menuZoomOut), keyEquivalent: "-")
        viewMenu.addItem(.separator())
        let inspectorItem = viewMenu.addItem(withTitle: "Data Inspector", action: #selector(menuOpenInspector), keyEquivalent: "i")
        inspectorItem.keyEquivalentModifierMask = [.command, .option]
        viewMenu.addItem(.separator())
        let fullScreen = viewMenu.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        // Window Menu
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Morning Brief", action: #selector(menuOpenBrief), keyEquivalent: "1")
        windowMenu.addItem(withTitle: "Settings", action: #selector(menuOpenSettings), keyEquivalent: "2")
        windowMenu.addItem(withTitle: "Data Inspector", action: #selector(menuOpenInspector), keyEquivalent: "3")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        if let item = launchAtLoginMenuItem {
            if #available(macOS 13.0, *) {
                item.state = SMAppService.mainApp.status == .enabled ? .on : .off
            } else {
                item.isEnabled = false
            }
        }
    }

    @objc private func menuOpenBrief() {
        openBriefWindow()
    }

    @objc private func menuOpenSettings() {
        openSettingsWindow()
    }

    @objc private func menuOpenInspector() {
        openInspectorWindow()
    }

    @objc private func menuRebuildBrief() {
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await self.briefController.dispatchMessage(json: "{\"type\":\"brief:rebuild\"}")
                await self.briefController.refreshInPlace()
            } catch {
                self.showAlert(title: "Rebuild Failed", message: error.localizedDescription)
            }
        }
    }

    @objc private func menuSyncNow() {
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                _ = try await self.briefController.dispatchMessage(json: "{\"type\":\"sync:run\",\"full\":false}")
            } catch {
                self.showAlert(title: "Sync Failed", message: error.localizedDescription)
            }
        }
    }

    @objc private func menuToggleLaunchAtLogin() {
        guard #available(macOS 13.0, *) else { return }
        let service = SMAppService.mainApp
        do {
            if service.status == .enabled {
                try service.unregister()
            } else {
                try service.register()
            }
        } catch {
            showAlert(
                title: "Could not update Launch at Login",
                message: "macOS returned: \(error.localizedDescription)\n\nYou can also manage login items in System Settings → General → Login Items."
            )
        }
    }

    private func activeWebWindowController() -> WebWindowController {
        guard let keyWin = NSApp.keyWindow else { return briefController }
        return [briefController, settingsController, inspectorController].compactMap { $0 }.first { $0.window === keyWin } ?? briefController
    }

    @objc private func menuReloadActiveWindow() {
        let active = activeWebWindowController()
        if active === briefController {
            Task { @MainActor [weak self] in
                await self?.briefController.refreshInPlace()
            }
        } else {
            active.reloadPage()
        }
    }

    @objc private func menuHardReloadActiveWindow() {
        activeWebWindowController().reloadPage()
    }

    @objc private func menuReplayOpening() {
        briefController.showAndFocus()
        briefController.triggerIntro()
        if isSoundEnabled() {
            ambientSound.play(.open)
        }
    }

    @objc private func menuZoomIn() {
        activeWebWindowController().zoomIn()
    }

    @objc private func menuZoomOut() {
        activeWebWindowController().zoomOut()
    }

    @objc private func menuResetZoom() {
        activeWebWindowController().resetZoom()
    }

    private func showAlert(title: String, message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }
}

@MainActor
private final class DummyBridgeDelegate: NativeBridgeDelegate {
    var storageManager: StorageManager { fatalError("Uninitialized bridge delegate") }
    var alarmManager: AlarmManager { fatalError("Uninitialized bridge delegate") }
    var oauthServer: OAuthLoopbackServer { fatalError("Uninitialized bridge delegate") }
    func openBriefWindow() {}
    func openSettingsWindow() {}
    func openInspectorWindow() {}
    func openExternalOrInternal(urlString: String) {}
    func openCanvasLogin(origin: String) async throws {}
    func updateDockBadge(text: String) {}
    func updateTheme(_ theme: String) {}
    func playSound(_ name: String, force: Bool) {}
    func recordUIError(_ message: String) {}
    func dispatchBackgroundMessage(json: String) async throws -> String { "null" }
    func markBackgroundReady() {}
    func recordBackgroundError(message: String, fatal: Bool) {}
}
