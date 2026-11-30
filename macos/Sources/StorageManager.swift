import Foundation

final class StorageManager: @unchecked Sendable {
    let directoryURL: URL
    let storageFileURL: URL
    let isFirstRun: Bool

    private let queue = DispatchQueue(label: "com.morningbrief.storage")
    private var store: [String: Any]

    init(directoryURL: URL? = nil) throws {
        let dir: URL
        if let directoryURL {
            dir = directoryURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            dir = appSupport.appendingPathComponent("Morning Brief", isDirectory: true)
        }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? FileManager.default.setAttributes([.posixPermissions: NSNumber(value: Int16(0o700))], ofItemAtPath: dir.path)

        self.directoryURL = dir
        self.storageFileURL = dir.appendingPathComponent("storage.json")

        let existed = FileManager.default.fileExists(atPath: storageFileURL.path)
        self.isFirstRun = !existed

        if existed,
           let data = try? Data(contentsOf: storageFileURL),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            self.store = parsed
        } else {
            self.store = [:]
        }
    }

    func get(keysJson: String) throws -> String {
        try queue.sync {
            let decoded = try JSONSerialization.jsonObject(
                with: Data(keysJson.utf8),
                options: [.fragmentsAllowed]
            )
            let result: [String: Any]
            if decoded is NSNull {
                result = store
            } else if let key = decoded as? String {
                result = store[key].map { [key: $0] } ?? [:]
            } else if let keys = decoded as? [String] {
                var out: [String: Any] = [:]
                for k in keys {
                    if let v = store[k] { out[k] = v }
                }
                result = out
            } else if let defaults = decoded as? [String: Any] {
                var out: [String: Any] = [:]
                for (k, defVal) in defaults {
                    out[k] = store[k] ?? defVal
                }
                result = out
            } else {
                result = [:]
            }
            let outData = try JSONSerialization.data(withJSONObject: result)
            return String(data: outData, encoding: .utf8) ?? "{}"
        }
    }

    func set(itemsJson: String) throws {
        try queue.sync {
            guard let items = try JSONSerialization.jsonObject(with: Data(itemsJson.utf8)) as? [String: Any] else {
                return
            }
            for (k, v) in items {
                store[k] = v
            }
            try persistLocked()
        }
    }

    func remove(keysJson: String) throws {
        try queue.sync {
            let decoded = try JSONSerialization.jsonObject(
                with: Data(keysJson.utf8),
                options: [.fragmentsAllowed]
            )
            if let key = decoded as? String {
                store.removeValue(forKey: key)
            } else if let keys = decoded as? [String] {
                for k in keys {
                    store.removeValue(forKey: k)
                }
            }
            try persistLocked()
        }
    }

    func reloadFromDisk() {
        queue.sync {
            if let data = try? Data(contentsOf: storageFileURL),
               let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                self.store = parsed
            }
        }
    }

    private static let loginSettingKeys: Set<String> = [
        "googleClientId",
        "googleClientSecret",
        "googleRedirectMode",
        "microsoftClientId",
        "microsoftTenant",
        "canvasBaseUrl",
        "canvasToken",
    ]

    func mergeExtensionSync(
        settings: [String: Any],
        accounts: [String: Any],
        syncedAt: Double,
        cookieCount: Int
    ) throws -> Int {
        try queue.sync {
            var currentSettings = store["settings"] as? [String: Any] ?? [:]
            for (k, v) in settings {
                if Self.loginSettingKeys.contains(k) {
                    currentSettings[k] = v
                } else if let existing = currentSettings[k] {
                    if let str = existing as? String, str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        currentSettings[k] = v
                    } else if existing is NSNull {
                        currentSettings[k] = v
                    }
                } else {
                    currentSettings[k] = v
                }
            }
            store["settings"] = currentSettings

            let existingAccounts = store["accounts"] as? [String: Any] ?? [:]
            var mergedAccounts: [String: Any] = [:]
            for (id, val) in accounts {
                guard var incoming = val as? [String: Any] else { continue }
                if let existing = existingAccounts[id] as? [String: Any] {
                    let existingNeedsReconnect = (existing["needsReconnect"] as? Bool) ?? false
                    let incomingNeedsReconnect = (incoming["needsReconnect"] as? Bool) ?? false
                    let existingConnected = (existing["connectedAt"] as? NSNumber)?.doubleValue ?? 0
                    let incomingConnected = (incoming["connectedAt"] as? NSNumber)?.doubleValue ?? 0
                    if !existingNeedsReconnect && !incomingNeedsReconnect && existingConnected == incomingConnected,
                       let existingTokens = existing["tokens"] as? [String: Any],
                       let incomingTokens = incoming["tokens"] as? [String: Any] {
                        let existingExp = (existingTokens["expires_at"] as? NSNumber)?.doubleValue
                            ?? (existingTokens["expiresAt"] as? NSNumber)?.doubleValue ?? 0
                        let incomingExp = (incomingTokens["expires_at"] as? NSNumber)?.doubleValue
                            ?? (incomingTokens["expiresAt"] as? NSNumber)?.doubleValue ?? 0
                        if existingExp > incomingExp, let access = existingTokens["access_token"] {
                            var updatedTokens = incomingTokens
                            updatedTokens["access_token"] = access
                            if let eAt = existingTokens["expires_at"] { updatedTokens["expires_at"] = eAt }
                            if let eAtCamel = existingTokens["expiresAt"] { updatedTokens["expiresAt"] = eAtCamel }
                            incoming["tokens"] = updatedTokens
                        }
                    }
                }
                mergedAccounts[id] = incoming
            }

            store["accounts"] = mergedAccounts
            store["extensionSyncMeta"] = [
                "lastSyncedAt": syncedAt,
                "accountCount": mergedAccounts.count,
                "canvasCookieCount": cookieCount,
            ]
            try persistLocked()
            return mergedAccounts.count
        }
    }

    private func persistLocked() throws {
        let data = try JSONSerialization.data(withJSONObject: store, options: [.sortedKeys])
        try data.write(to: storageFileURL, options: .atomic)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: storageFileURL.path
        )
    }
}
