import Foundation
import WebKit

enum NativeFetch {
    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = 90
        cfg.timeoutIntervalForResource = 180
        return URLSession(configuration: cfg)
    }()

    @MainActor
    static func perform(reqJson: String, cookieStore: WKHTTPCookieStore) async throws -> String {
        guard let payload = try JSONSerialization.jsonObject(with: Data(reqJson.utf8)) as? [String: Any],
              let urlStr = payload["url"] as? String,
              let url = URL(string: urlStr) else {
            throw NSError(domain: "NativeFetch", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Invalid URL passed to native fetch."
            ])
        }

        let method = (payload["method"] as? String ?? "GET").uppercased()
        let headers = payload["headers"] as? [String: String] ?? [:]
        let credentials = payload["credentials"] as? String ?? "same-origin"

        var request = URLRequest(url: url)
        request.httpMethod = method
        if let timeoutMs = payload["timeoutMs"] as? Double, timeoutMs > 0 {
            request.timeoutInterval = max(5, min(180, timeoutMs / 1000.0))
        }
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }

        if let bodyBase64 = payload["bodyBase64"] as? String {
            request.httpBody = Data(base64Encoded: bodyBase64)
        } else if let bodyText = payload["bodyText"] as? String {
            request.httpBody = Data(bodyText.utf8)
        }

        if credentials == "include" {
            let cookies = await matchingCookies(for: url, from: cookieStore)
            if !cookies.isEmpty {
                let cookieHeader = cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
                request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
            }
        }

        let (data, response) = try await executeRequest(request)
        guard let http = response as? HTTPURLResponse else {
            throw NSError(domain: "NativeFetch", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Non-HTTP response received."
            ])
        }

        var responseHeaders: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            responseHeaders[String(describing: k)] = String(describing: v)
        }

        if credentials == "include", let finalURL = http.url ?? URL(string: urlStr) {
            let parsedCookies = HTTPCookie.cookies(withResponseHeaderFields: responseHeaders, for: finalURL)
            for cookie in parsedCookies {
                await cookieStore.setCookie(cookie)
            }
        }

        let result: [String: Any] = [
            "status": http.statusCode,
            "statusText": HTTPURLResponse.localizedString(forStatusCode: http.statusCode),
            "url": http.url?.absoluteString ?? urlStr,
            "headers": responseHeaders,
            "bodyBase64": data.base64EncodedString(),
        ]
        let out = try JSONSerialization.data(withJSONObject: result)
        return String(data: out, encoding: .utf8) ?? "{}"
    }

    private nonisolated static func executeRequest(_ request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }

    @MainActor
    private static func matchingCookies(for url: URL, from cookieStore: WKHTTPCookieStore) async -> [HTTPCookie] {
        let all = await cookieStore.allCookies()
        guard let host = url.host?.lowercased() else { return [] }
        let path = url.path.isEmpty ? "/" : url.path
        let isHTTPS = url.scheme?.lowercased() == "https"
        let now = Date()

        return all.filter { cookie in
            if let exp = cookie.expiresDate, exp < now { return false }
            if cookie.isSecure && !isHTTPS { return false }
            let domain = cookie.domain.lowercased()
            let domainMatches: Bool
            if domain.hasPrefix(".") {
                let bare = String(domain.dropFirst())
                domainMatches = host == bare || host.hasSuffix(domain)
            } else {
                domainMatches = host == domain
            }
            guard domainMatches else { return false }
            let cookiePath = cookie.path.isEmpty ? "/" : cookie.path
            return path.hasPrefix(cookiePath)
        }
    }
}
