import AppKit
import Darwin
import Foundation

@MainActor
final class OAuthLoopbackServer {
    private var listenFD4: Int32 = -1
    private var listenFD6: Int32 = -1
    private var acceptThreads: [Thread] = []
    private let clientQueue = DispatchQueue(label: "com.morningbrief.oauth.client", attributes: .concurrent)
    private var running = false
    private(set) var port: UInt16 = 0

    private var pendingContinuation: CheckedContinuation<String, Error>?
    private var timeoutTask: Task<Void, Never>?

    var loopbackCallbackURL: String { "http://127.0.0.1:\(port)/oauth/callback" }
    var localhostCallbackURL: String { "http://localhost:\(port)/oauth/callback" }

    deinit {
        if listenFD4 >= 0 {
            shutdown(listenFD4, SHUT_RDWR)
            close(listenFD4)
        }
        if listenFD6 >= 0 {
            shutdown(listenFD6, SHUT_RDWR)
            close(listenFD6)
        }
    }

    func start(preferredPort: UInt16 = 48124) throws {
        if running { return }

        let (fd4, fd6, boundPort) = try bindDualStack(preferredPort: preferredPort)
        guard listen(fd4, 16) == 0, listen(fd6, 16) == 0 else {
            let err = errno
            close(fd4)
            close(fd6)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(err), userInfo: [
                NSLocalizedDescriptionKey: "Failed to listen on OAuth loopback port: \(String(cString: strerror(err)))"
            ])
        }

        self.listenFD4 = fd4
        self.listenFD6 = fd6
        self.port = boundPort
        self.running = true

        for (label, fd) in [("v4", fd4), ("v6", fd6)] {
            let thread = Thread { [weak self] in
                self?.acceptLoop(fd: fd)
            }
            thread.name = "OAuthLoopback.\(label)"
            thread.qualityOfService = .userInitiated
            acceptThreads.append(thread)
            thread.start()
        }
    }

    func stop() {
        running = false
        if listenFD4 >= 0 {
            shutdown(listenFD4, SHUT_RDWR)
            close(listenFD4)
            listenFD4 = -1
        }
        if listenFD6 >= 0 {
            shutdown(listenFD6, SHUT_RDWR)
            close(listenFD6)
            listenFD6 = -1
        }
        failPending(with: NSError(domain: "MorningBriefOAuth", code: 2, userInfo: [
            NSLocalizedDescriptionKey: "OAuth server stopped."
        ]))
    }

    func startAuthFlow(url: URL) async throws -> String {
        failPending(with: NSError(domain: "MorningBriefOAuth", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Sign-in cancelled because a new sign-in started."
        ]))

        guard NSWorkspace.shared.open(url) else {
            throw NSError(domain: "MorningBriefOAuth", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Unable to open the default browser for sign-in."
            ])
        }

        return try await withCheckedThrowingContinuation { continuation in
            self.pendingContinuation = continuation
            self.timeoutTask?.cancel()
            self.timeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 300_000_000_000)
                guard !Task.isCancelled else { return }
                self?.failPending(with: NSError(domain: "MorningBriefOAuth", code: 4, userInfo: [
                    NSLocalizedDescriptionKey: "Sign-in timed out after 5 minutes."
                ]))
            }
        }
    }

    private func completePending(with callbackURL: String) {
        timeoutTask?.cancel()
        timeoutTask = nil
        guard let cont = pendingContinuation else { return }
        pendingContinuation = nil
        NSApp.activate(ignoringOtherApps: true)
        cont.resume(returning: callbackURL)
    }

    private func failPending(with error: Error) {
        timeoutTask?.cancel()
        timeoutTask = nil
        guard let cont = pendingContinuation else { return }
        pendingContinuation = nil
        cont.resume(throwing: error)
    }

    private func bindDualStack(preferredPort: UInt16) throws -> (Int32, Int32, UInt16) {
        if let pair = tryBindPair(port: preferredPort) {
            return (pair.0, pair.1, preferredPort)
        }
        for _ in 0..<8 {
            if let fd4 = tryBindV4(port: 0) {
                let assignedPort = localPortV4(fd: fd4)
                if assignedPort > 0, let fd6 = tryBindV6(port: assignedPort) {
                    return (fd4, fd6, assignedPort)
                }
                close(fd4)
            }
        }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [
            NSLocalizedDescriptionKey: "Failed to bind IPv4/IPv6 OAuth loopback ports."
        ])
    }

    private func tryBindPair(port: UInt16) -> (Int32, Int32)? {
        guard let fd4 = tryBindV4(port: port) else { return nil }
        guard let fd6 = tryBindV6(port: port) else {
            close(fd4)
            return nil
        }
        return (fd4, fd6)
    }

    private func tryBindV4(port: UInt16) -> Int32? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if rc == 0 { return fd }
        close(fd)
        return nil
    }

    private func tryBindV6(port: UInt16) -> Int32? {
        let fd = socket(AF_INET6, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var v6Only: Int32 = 1
        setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &v6Only, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in6()
        addr.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
        addr.sin6_family = sa_family_t(AF_INET6)
        addr.sin6_port = port.bigEndian
        addr.sin6_addr = in6addr_loopback

        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in6>.size))
            }
        }
        if rc == 0 { return fd }
        close(fd)
        return nil
    }

    private func localPortV4(fd: Int32) -> UInt16 {
        var addr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let rc = withUnsafeMutablePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getsockname(fd, sa, &len)
            }
        }
        return rc == 0 ? UInt16(bigEndian: addr.sin_port) : 0
    }

    nonisolated private func acceptLoop(fd: Int32) {
        while true {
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

    nonisolated private func handleClient(fd: Int32) {
        defer { close(fd) }

        var tv = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let headerEnd = Data("\r\n\r\n".utf8)
        while buffer.count < 65536 {
            let n = recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { break }
            buffer.append(chunk, count: n)
            if buffer.range(of: headerEnd) != nil { break }
        }

        guard let headerRange = buffer.range(of: headerEnd),
              let headerText = String(data: buffer[..<headerRange.lowerBound], encoding: .utf8) else {
            return
        }

        let lines = headerText.components(separatedBy: "\r\n")
        guard let reqLine = lines.first else { return }
        let parts = reqLine.split(separator: " ")
        guard parts.count >= 2 else { return }
        let target = String(parts[1])
        let pathOnly = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? target

        guard pathOnly == "/oauth/callback" else {
            let notFound = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found"
            sendAll(fd: fd, data: Data(notFound.utf8))
            return
        }

        var hostHeader = ""
        for line in lines.dropFirst() {
            if let idx = line.firstIndex(of: ":"),
               line[..<idx].trimmingCharacters(in: .whitespaces).lowercased() == "host" {
                hostHeader = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
                break
            }
        }

        let html = """
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8" />
          <title>Morning Brief — Signed in</title>
          <style>
            body {
              margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif;
              background: #f6f4ef; color: #1f1d2b;
              display: grid; place-items: center; min-height: 100vh;
            }
            @media (prefers-color-scheme: dark) {
              body { background: #17161d; color: #eceaf3; }
              .box { background: #211f2a; border-color: #2f2c3a; }
            }
            .box {
              background: #fff; border: 1px solid #e6e2d9; border-radius: 16px;
              padding: 28px 34px; text-align: center; max-width: 420px;
              box-shadow: 0 10px 30px rgba(0,0,0,0.08);
            }
            h1 { margin: 0 0 8px; font-size: 20px; }
            p { margin: 0; opacity: 0.78; font-size: 14px; line-height: 1.5; }
          </style>
        </head>
        <body>
          <div class="box">
            <h1>Signed in to Morning Brief</h1>
            <p>You can close this tab and return to Morning Brief.</p>
          </div>
          <script>setTimeout(() => { try { window.close(); } catch {} }, 400);</script>
        </body>
        </html>
        """
        let body = Data(html.utf8)
        let response = [
            "HTTP/1.1 200 OK",
            "Content-Type: text/html; charset=utf-8",
            "Content-Length: \(body.count)",
            "Cache-Control: no-store",
            "Connection: close",
            "",
            "",
        ].joined(separator: "\r\n")
        sendAll(fd: fd, data: Data(response.utf8))
        sendAll(fd: fd, data: body)

        Task { @MainActor [weak self] in
            guard let self else { return }
            let useLocalhost = hostHeader.lowercased().hasPrefix("localhost")
            let origin = useLocalhost ? "http://localhost:\(self.port)" : "http://127.0.0.1:\(self.port)"
            self.completePending(with: "\(origin)\(target)")
        }
    }

    nonisolated private func sendAll(fd: Int32, data: Data) {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let n = send(fd, base.advanced(by: sent), data.count - sent, 0)
                if n <= 0 {
                    if n < 0 && errno == EINTR { continue }
                    break
                }
                sent += n
            }
        }
    }
}
