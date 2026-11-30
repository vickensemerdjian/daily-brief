import Darwin
import Foundation

final class StaticHTTPServer: @unchecked Sendable {
    let webRootURL: URL
    private let canonicalWebRoot: URL
    private var listenFD: Int32 = -1
    private var acceptThread: Thread?
    private let clientQueue = DispatchQueue(label: "com.morningbrief.http.client", attributes: .concurrent)
    private let stateLock = NSLock()
    private var isRunning = false
    private(set) var port: UInt16 = 0

    var origin: String { "http://127.0.0.1:\(port)" }

    init(webRootURL: URL) {
        self.webRootURL = webRootURL
        self.canonicalWebRoot = webRootURL.standardizedFileURL.resolvingSymlinksInPath()
    }

    deinit {
        stop()
    }

    func start(preferredPort: UInt16 = 48123) throws {
        stateLock.lock()
        defer { stateLock.unlock() }
        if isRunning { return }

        let fd = try bindSocket(preferredPort: preferredPort)
        guard listen(fd, 64) == 0 else {
            let err = errno
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "Failed to listen on static HTTP port: \(String(cString: strerror(err)))"
            ])
        }

        var addr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let rc = withUnsafeMutablePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getsockname(fd, sa, &len)
            }
        }
        guard rc == 0 else {
            let err = errno
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(err))
        }

        self.port = UInt16(bigEndian: addr.sin_port)
        self.listenFD = fd
        self.isRunning = true

        let thread = Thread { [weak self] in
            self?.acceptLoop(fd: fd)
        }
        thread.name = "StaticHTTPServer.accept"
        thread.qualityOfService = .userInitiated
        self.acceptThread = thread
        thread.start()
    }

    func stop() {
        stateLock.lock()
        isRunning = false
        let fd = listenFD
        listenFD = -1
        stateLock.unlock()
        if fd >= 0 {
            shutdown(fd, SHUT_RDWR)
            close(fd)
        }
    }

    private func bindSocket(preferredPort: UInt16) throws -> Int32 {
        if let fd = tryBind(port: preferredPort) {
            return fd
        }
        if let fd = tryBind(port: 0) {
            return fd
        }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [
            NSLocalizedDescriptionKey: "Unable to bind loopback HTTP server: \(String(cString: strerror(errno)))"
        ])
    }

    private func tryBind(port: UInt16) -> Int32? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let res = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if res == 0 {
            return fd
        }
        close(fd)
        return nil
    }

    private func acceptLoop(fd: Int32) {
        while true {
            stateLock.lock()
            let running = isRunning
            stateLock.unlock()
            if !running { break }

            var clientAddr = sockaddr_storage()
            var addrLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    accept(fd, sa, &addrLen)
                }
            }
            if clientFD < 0 {
                if errno == EINTR { continue }
                break
            }
            var noSigPipe: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            clientQueue.async { [weak self] in
                self?.handleClient(fd: clientFD)
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }

        var tv = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 8192)
        let headerEnd = Data("\r\n\r\n".utf8)

        while true {
            var headerRange = buffer.range(of: headerEnd)
            while headerRange == nil && buffer.count < 65536 {
                let n = recv(fd, &chunk, chunk.count, 0)
                if n <= 0 {
                    if n < 0 && errno == EINTR { continue }
                    return
                }
                buffer.append(chunk, count: n)
                headerRange = buffer.range(of: headerEnd)
            }

            guard let range = headerRange,
                  let headerStr = String(data: buffer[..<range.lowerBound], encoding: .utf8) else {
                sendError(fd: fd, status: 400, text: "Bad Request")
                return
            }
            buffer.removeSubrange(0..<range.upperBound)

            let lines = headerStr.components(separatedBy: "\r\n")
            guard let requestLine = lines.first else {
                sendError(fd: fd, status: 400, text: "Bad Request")
                return
            }

            let parts = requestLine.split(separator: " ")
            guard parts.count >= 2 else {
                sendError(fd: fd, status: 400, text: "Bad Request")
                return
            }

            let method = String(parts[0]).uppercased()
            let version = parts.count >= 3 ? String(parts[2]).uppercased() : "HTTP/1.1"
            guard method == "GET" || method == "HEAD" else {
                sendError(fd: fd, status: 405, text: "Method Not Allowed")
                return
            }

            var connectionHeader = ""
            var ifNoneMatch = ""
            for line in lines.dropFirst() {
                if let colon = line.firstIndex(of: ":") {
                    let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                    let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                    if name == "connection" {
                        connectionHeader = val.lowercased()
                    } else if name == "if-none-match" {
                        ifNoneMatch = val
                    }
                }
            }
            let keepAlive = version == "HTTP/1.0" ? (connectionHeader == "keep-alive") : (connectionHeader != "close")
            let connField = keepAlive ? "keep-alive" : "close"

            var target = String(parts[1])
            if let qIdx = target.firstIndex(of: "?") {
                target = String(target[..<qIdx])
            }
            if let fIdx = target.firstIndex(of: "#") {
                target = String(target[..<fIdx])
            }
            guard let decoded = target.removingPercentEncoding, !decoded.contains("\0") else {
                sendError(fd: fd, status: 400, text: "Bad Request")
                return
            }

            let relPath = decoded.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let effectiveRel = relPath.isEmpty ? "src/newtab/newtab.html" : relPath

            if effectiveRel.split(separator: "/").contains("..") {
                sendError(fd: fd, status: 403, text: "Forbidden")
                return
            }

            let candidate = canonicalWebRoot.appendingPathComponent(effectiveRel)
                .standardizedFileURL
                .resolvingSymlinksInPath()

            let rootPath = canonicalWebRoot.path
            let candidatePath = candidate.path
            guard candidatePath == rootPath || candidatePath.hasPrefix(rootPath + "/") else {
                sendError(fd: fd, status: 403, text: "Forbidden")
                return
            }

            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: candidatePath, isDirectory: &isDir), !isDir.boolValue else {
                sendError(fd: fd, status: 404, text: "Not Found")
                return
            }

            let ext = candidate.pathExtension.lowercased()
            let cacheControl = isImmutableAsset(ext) ? "public, max-age=86400" : "no-cache"
            let attrs = try? FileManager.default.attributesOfItem(atPath: candidatePath)
            let size = (attrs?[.size] as? NSNumber)?.uint64Value ?? 0
            let mtimeMs = Int64(((attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0) * 1000)
            let etag = "W/\"\(size)-\(mtimeMs)\""

            if !ifNoneMatch.isEmpty && (ifNoneMatch == "*" || ifNoneMatch.contains(etag)) {
                let header = [
                    "HTTP/1.1 304 Not Modified",
                    "ETag: \(etag)",
                    "Cache-Control: \(cacheControl)",
                    "Connection: \(connField)",
                    "",
                    "",
                ].joined(separator: "\r\n")
                if !sendAll(fd: fd, data: Data(header.utf8)) || !keepAlive { return }
                continue
            }

            guard let data = try? Data(contentsOf: candidate) else {
                sendError(fd: fd, status: 500, text: "Internal Server Error")
                return
            }

            let mime = mimeType(forExtension: ext)
            let header = [
                "HTTP/1.1 200 OK",
                "Content-Type: \(mime)",
                "Content-Length: \(data.count)",
                "ETag: \(etag)",
                "Cache-Control: \(cacheControl)",
                "X-Content-Type-Options: nosniff",
                "Connection: \(connField)",
                "",
                "",
            ].joined(separator: "\r\n")

            if !sendAll(fd: fd, data: Data(header.utf8)) { return }
            if method == "GET" && !data.isEmpty {
                if !sendAll(fd: fd, data: data) { return }
            }
            if !keepAlive { return }
        }
    }

    private func isImmutableAsset(_ ext: String) -> Bool {
        switch ext {
        case "jpg", "jpeg", "png", "svg", "webp", "gif", "ico", "woff2":
            return true
        default:
            return false
        }
    }

    private func sendError(fd: Int32, status: Int, text: String) {
        let body = Data("\(status) \(text)\n".utf8)
        let header = [
            "HTTP/1.1 \(status) \(text)",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Length: \(body.count)",
            "Connection: close",
            "",
            "",
        ].joined(separator: "\r\n")
        _ = sendAll(fd: fd, data: Data(header.utf8))
        _ = sendAll(fd: fd, data: body)
    }

    @discardableResult
    private func sendAll(fd: Int32, data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            var sent = 0
            while sent < data.count {
                let n = send(fd, base.advanced(by: sent), data.count - sent, 0)
                if n <= 0 {
                    if n < 0 && errno == EINTR { continue }
                    return false
                }
                sent += n
            }
            return true
        }
    }

    private func mimeType(forExtension ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        default: return "application/octet-stream"
        }
    }
}
