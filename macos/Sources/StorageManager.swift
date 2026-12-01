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

    private func persistLocked() throws {
        let data = try JSONSerialization.data(withJSONObject: store, options: [.sortedKeys])
        try data.write(to: storageFileURL, options: .atomic)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: storageFileURL.path
        )
    }
}
