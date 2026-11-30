import AppKit
import Foundation
import WebKit

@MainActor
protocol NativeBridgeDelegate: AnyObject {
    var storageManager: StorageManager { get }
    var alarmManager: AlarmManager { get }
    var oauthServer: OAuthLoopbackServer { get }
    func openBriefWindow()
    func openSettingsWindow()
    func openInspectorWindow()
    func openExternalOrInternal(urlString: String)
    func openCanvasLogin(origin: String) async throws
    func updateDockBadge(text: String)
    func updateTheme(_ theme: String)
    func playSound(_ name: String, force: Bool)
    func recordUIError(_ message: String)
    func dispatchBackgroundMessage(json: String) async throws -> String
    func markBackgroundReady()
    func recordBackgroundError(message: String, fatal: Bool)
}

@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var delegate: NativeBridgeDelegate?

    init(delegate: NativeBridgeDelegate) {
        self.delegate = delegate
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard let body = message.body as? [String: Any],
              let cmd = body["cmd"] as? String else {
            replyHandler(nil, "Malformed native bridge message")
            return
        }

        Task { @MainActor [weak self] in
            guard let self, let delegate = self.delegate else {
                replyHandler(nil, "App bridge is unavailable")
                return
            }
            do {
                let result = try await self.handle(cmd: cmd, body: body, delegate: delegate)
                replyHandler(result, nil)
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }

    private func handle(cmd: String, body: [String: Any], delegate: NativeBridgeDelegate) async throws -> Any {
        switch cmd {
        case "storage:get":
            let keysJson = body["keysJson"] as? String ?? "null"
            return try delegate.storageManager.get(keysJson: keysJson)

        case "storage:set":
            let itemsJson = body["itemsJson"] as? String ?? "{}"
            try delegate.storageManager.set(itemsJson: itemsJson)
            return true

        case "storage:remove":
            let keysJson = body["keysJson"] as? String ?? "[]"
            try delegate.storageManager.remove(keysJson: keysJson)
            return true

        case "alarms:create":
            let name = body["name"] as? String ?? ""
            let infoJson = body["infoJson"] as? String ?? "{}"
            delegate.alarmManager.create(name: name, infoJson: infoJson)
            return true

        case "alarms:get":
            let name = body["name"] as? String ?? ""
            return delegate.alarmManager.get(name: name)

        case "alarms:clear":
            let name = body["name"] as? String ?? ""
            return delegate.alarmManager.clear(name: name)

        case "identity:launchWebAuthFlow":
            let urlStr = body["url"] as? String ?? ""
            guard let url = URL(string: urlStr) else {
                throw NSError(domain: "MorningBriefAuth", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "Invalid OAuth authorization URL."
                ])
            }
            return try await delegate.oauthServer.startAuthFlow(url: url)

        case "identity:openCanvasLogin":
            let origin = body["origin"] as? String ?? ""
            try await delegate.openCanvasLogin(origin: origin)
            return true

        case "action:setBadgeText":
            let text = body["text"] as? String ?? ""
            delegate.updateDockBadge(text: text)
            return true

        case "action:setTitle":
            return true

        case "tabs:create":
            let urlStr = body["url"] as? String ?? ""
            delegate.openExternalOrInternal(urlString: urlStr)
            return true

        case "ui:openOptions":
            delegate.openSettingsWindow()
            return true

        case "ui:themeChanged":
            let theme = body["theme"] as? String ?? ""
            delegate.updateTheme(theme)
            return true

        case "sound:play":
            let name = body["name"] as? String ?? ""
            let force = body["force"] as? Bool ?? false
            delegate.playSound(name, force: force)
            return true

        case "ui:error":
            let msg = body["message"] as? String ?? "Unknown UI error"
            delegate.recordUIError(msg)
            return true

        case "runtime:sendMessage":
            let msgJson = body["msgJson"] as? String ?? "{}"
            return try await delegate.dispatchBackgroundMessage(json: msgJson)

        case "net:fetch":
            let reqJson = body["reqJson"] as? String ?? "{}"
            let cookieStore = WKWebsiteDataStore.default().httpCookieStore
            return try await NativeFetch.perform(reqJson: reqJson, cookieStore: cookieStore)

        case "bg:ready":
            delegate.markBackgroundReady()
            return true

        case "bg:error":
            let msg = body["message"] as? String ?? "Unknown background error"
            let fatal = body["fatal"] as? Bool ?? false
            delegate.recordBackgroundError(message: msg, fatal: fatal)
            return true

        default:
            throw NSError(domain: "MorningBriefBridge", code: 404, userInfo: [
                NSLocalizedDescriptionKey: "Unknown bridge command: \(cmd)"
            ])
        }
    }
}

@MainActor
struct WebRuntimeConfig {
    let appOrigin: String
    let oauthLoopbackUrl: String
    let oauthLocalhostUrl: String
    let manifest: Any
    let shimSource: String
    let initialTheme: String
    let bridge: NativeBridge

    func makeWebViewConfiguration(isHostEngine: Bool, windowRole: String) throws -> WKWebViewConfiguration {
        let cfgObj: [String: Any] = [
            "appOrigin": appOrigin,
            "oauthLoopbackUrl": oauthLoopbackUrl,
            "oauthLocalhostUrl": oauthLocalhostUrl,
            "manifest": manifest,
            "isHostEngine": isHostEngine,
            "windowRole": windowRole,
            "initialTheme": initialTheme,
        ]
        let cfgData = try JSONSerialization.data(withJSONObject: cfgObj)
        let cfgJson = String(data: cfgData, encoding: .utf8) ?? "{}"

        let contentController = WKUserContentController()
        contentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "native")
        contentController.addUserScript(WKUserScript(
            source: "window.__MB_CONFIG__ = \(cfgJson);",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        contentController.addUserScript(WKUserScript(
            source: shimSource,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.userContentController = contentController
        config.preferences.isElementFullscreenEnabled = true
        return config
    }
}
