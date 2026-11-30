import Darwin
import Foundation
import WebKit

enum NativeHost {
    static let hostName = "com.morningbrief.sync"
    static let extensionID = "morning-brief@zen.local"
    static let syncNotification = Notification.Name("com.morningbrief.extensionDidSync")
    private static let maxMessageBytes = 16 * 1024 * 1024

    static func run(dataDirOverride: URL?) -> Int32 {
        do {
            guard let inputData = try readMessage() else {
                return 0
            }
            guard let msg = try JSONSerialization.jsonObject(with: inputData) as? [String: Any],
                  let type = msg["type"] as? String else {
                try writeResponse(["ok": false, "error": "Invalid native message payload."])
                return 0
            }

            switch type {
            case "ping":
                try writeResponse(["ok": true, "host": hostName])
                return 0

            case "sync:push":
                let storage = try StorageManager(directoryURL: dataDirOverride)
                let settings = msg["settings"] as? [String: Any] ?? [:]
                let accounts = msg["accounts"] as? [String: Any] ?? [:]
                let syncedAt = (msg["syncedAt"] as? NSNumber)?.doubleValue ?? (Date().timeIntervalSince1970 * 1000.0)
                let rawCookies = msg["canvasCookies"] as? [[String: Any]] ?? []

                let cookiesFile = storage.directoryURL.appendingPathComponent("canvas-cookies.json")
                if rawCookies.isEmpty {
                    try? FileManager.default.removeItem(at: cookiesFile)
                } else {
                    let cookieData = try JSONSerialization.data(withJSONObject: rawCookies)
                    try cookieData.write(to: cookiesFile, options: .atomic)
                    try? FileManager.default.setAttributes(
                        [.posixPermissions: NSNumber(value: Int16(0o600))],
                        ofItemAtPath: cookiesFile.path
                    )
                }

                let accountCount = try storage.mergeExtensionSync(
                    settings: settings,
                    accounts: accounts,
                    syncedAt: syncedAt,
                    cookieCount: rawCookies.count
                )

                DistributedNotificationCenter.default().postNotificationName(
                    syncNotification,
                    object: nil,
                    userInfo: nil,
                    deliverImmediately: true
                )

                try writeResponse([
                    "ok": true,
                    "syncedAt": syncedAt,
                    "accounts": accountCount,
                    "canvasCookies": rawCookies.count,
                ])
                return 0

            default:
                try writeResponse(["ok": false, "error": "Unsupported message type: \(type)"])
                return 0
            }
        } catch {
            try? writeResponse(["ok": false, "error": error.localizedDescription])
            return 0
        }
    }

    static func installManifests(launcherPath: String) {
        guard FileManager.default.isExecutableFile(atPath: launcherPath) else { return }
        let manifest: [String: Any] = [
            "name": hostName,
            "description": "Morning Brief desktop login and settings sync host",
            "path": launcherPath,
            "type": "stdio",
            "allowed_extensions": [extensionID],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys]) else {
            return
        }

        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dirs = [
            appSupport.appendingPathComponent("Mozilla/NativeMessagingHosts", isDirectory: true),
            appSupport.appendingPathComponent("zen/NativeMessagingHosts", isDirectory: true),
        ]
        for dir in dirs {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let target = dir.appendingPathComponent("\(hostName).json")
            try? data.write(to: target, options: .atomic)
        }
    }

    @MainActor
    static func importCanvasCookies(from directoryURL: URL, into cookieStore: WKHTTPCookieStore) async -> Int {
        let cookiesFile = directoryURL.appendingPathComponent("canvas-cookies.json")
        guard let data = try? Data(contentsOf: cookiesFile),
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return 0
        }

        var count = 0
        for row in rows {
            guard let name = row["name"] as? String,
                  let value = row["value"] as? String,
                  let domain = row["domain"] as? String,
                  !name.isEmpty, !domain.isEmpty else {
                continue
            }
            var props: [HTTPCookiePropertyKey: Any] = [
                .name: name,
                .value: value,
                .domain: domain,
                .path: (row["path"] as? String) ?? "/",
            ]
            if (row["secure"] as? Bool) == true {
                props[.secure] = "TRUE"
            }
            if let exp = (row["expirationDate"] as? NSNumber)?.doubleValue, exp > 0 {
                props[.expires] = Date(timeIntervalSince1970: exp)
            }
            if let cookie = HTTPCookie(properties: props) {
                await cookieStore.setCookie(cookie)
                count += 1
            }
        }
        return count
    }

    private static func readMessage() throws -> Data? {
        guard let lenData = try readExact(fd: STDIN_FILENO, count: 4) else {
            return nil
        }
        let rawLen = lenData.withUnsafeBytes { ptr in
            ptr.loadUnaligned(as: UInt32.self)
        }
        let length = Int(UInt32(littleEndian: rawLen))
        guard length > 0 && length <= maxMessageBytes else {
            throw NSError(domain: "MorningBriefNativeHost", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Invalid native message size: \(length)"
            ])
        }
        guard let payload = try readExact(fd: STDIN_FILENO, count: length) else {
            throw NSError(domain: "MorningBriefNativeHost", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Unexpected EOF reading native message body."
            ])
        }
        return payload
    }

    private static func readExact(fd: Int32, count: Int) throws -> Data? {
        var out = Data()
        out.reserveCapacity(count)
        var buf = [UInt8](repeating: 0, count: min(count, 65536))
        while out.count < count {
            let remaining = count - out.count
            let n = Darwin.read(fd, &buf, min(remaining, buf.count))
            if n == 0 {
                return out.isEmpty ? nil : out
            }
            if n < 0 {
                if errno == EINTR { continue }
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            out.append(buf, count: n)
        }
        return out
    }

    private static func writeResponse(_ obj: [String: Any]) throws {
        let jsonData = try JSONSerialization.data(withJSONObject: obj)
        var lenLE = UInt32(jsonData.count).littleEndian
        let lenData = withUnsafeBytes(of: &lenLE) { Data($0) }
        try writeAll(fd: STDOUT_FILENO, data: lenData)
        try writeAll(fd: STDOUT_FILENO, data: jsonData)
    }

    private static func writeAll(fd: Int32, data: Data) throws {
        try data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                }
                sent += n
            }
        }
    }
}
