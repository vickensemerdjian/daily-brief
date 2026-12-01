import AppKit
import Foundation
import WebKit

@MainActor
enum SmokeTest {
    struct CheckError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static var passedCount = 0

    static func run(dataDirOverride: URL?) async -> Int32 {
        let tempDir = dataDirOverride ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("morning-brief-smoke-\(UUID().uuidString)", isDirectory: true)
        let shouldCleanTemp = (dataDirOverride == nil)
        defer {
            if shouldCleanTemp {
                try? FileManager.default.removeItem(at: tempDir)
            }
        }

        var coordinator: AppDelegate?

        do {
            let app = try AppDelegate(dataDirectoryURL: tempDir)
            coordinator = app
            app.alarmManager.start()
            app.briefController.loadInitialPage()

            // 1. Static HTTP server tests (HTML, JS, JPG, ETag/304, Cache-Control, traversal block)
            try await check("Static HTTP server serves HTML, JS, JPG with ETag/304 & blocks traversal") {
                let base = app.staticServer.origin
                let htmlReq = URLRequest(url: URL(string: "\(base)/src/newtab/newtab.html")!)
                let (htmlData, htmlResp) = try await URLSession.shared.data(for: htmlReq)
                let htmlHttp = htmlResp as! HTTPURLResponse
                guard htmlHttp.statusCode == 200,
                      (htmlHttp.value(forHTTPHeaderField: "Content-Type") ?? "").contains("text/html"),
                      !htmlData.isEmpty else {
                    throw CheckError(message: "Unexpected response for newtab.html: \(htmlHttp.statusCode)")
                }

                let jsReq = URLRequest(url: URL(string: "\(base)/src/background.js")!)
                let (_, jsResp) = try await URLSession.shared.data(for: jsReq)
                let jsHttp = jsResp as! HTTPURLResponse
                guard jsHttp.statusCode == 200,
                      (jsHttp.value(forHTTPHeaderField: "Content-Type") ?? "").contains("javascript") else {
                    throw CheckError(message: "Unexpected response for background.js: \(jsHttp.statusCode)")
                }

                let imgURL = URL(string: "\(base)/src/newtab/art/chase-autumn.jpg")!
                let (imgData, imgResp) = try await URLSession.shared.data(for: URLRequest(url: imgURL))
                let imgHttp = imgResp as! HTTPURLResponse
                let etag = imgHttp.value(forHTTPHeaderField: "ETag") ?? ""
                let cacheControl = imgHttp.value(forHTTPHeaderField: "Cache-Control") ?? ""
                guard imgHttp.statusCode == 200,
                      (imgHttp.value(forHTTPHeaderField: "Content-Type") ?? "").contains("image/jpeg"),
                      cacheControl.contains("public"),
                      !etag.isEmpty,
                      imgData.count > 1000 else {
                    throw CheckError(message: "Unexpected response for chase-autumn.jpg: status=\(imgHttp.statusCode) etag=\(etag) cc=\(cacheControl)")
                }

                let status304 = try rawHTTPStatus(
                    port: app.staticServer.port,
                    path: "/src/newtab/art/chase-autumn.jpg",
                    extraHeaders: ["If-None-Match": etag]
                )
                guard status304 == 304 else {
                    throw CheckError(message: "Expected 304 Not Modified for matching ETag, got \(status304)")
                }

                let traversalStatus = try rawHTTPStatus(port: app.staticServer.port, path: "/../Info.plist")
                guard traversalStatus == 403 || traversalStatus == 404 else {
                    throw CheckError(message: "Expected 403/404 for traversal request, got \(traversalStatus)")
                }
            }

            // 2. Single host engine loads src/background.js inside Brief WKWebView cleanly
            try await check("Single Brief WKWebView host engine loads src/background.js cleanly") {
                try await app.briefController.waitUntilLoaded(timeoutSeconds: 15.0)
                try await app.briefController.waitUntilBackgroundReady(timeoutSeconds: 15.0)
                await app.briefController.dispatchLifecycle("installed", payloadJson: "{\"reason\":\"install\"}")
                if !app.briefController.backgroundErrors.isEmpty {
                    throw CheckError(message: "Background runtime errors: \(app.briefController.backgroundErrors.joined(separator: "; "))")
                }
            }

            // 3. crypto.subtle works in Secure Context
            try await check("crypto.subtle.digest succeeds inside WKWebView") {
                let hex = try await app.briefController.evaluateAsync("""
                    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("morning-brief"));
                    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
                """) as? String
                guard let hex, hex.count == 64 else {
                    throw CheckError(message: "Unexpected SHA-256 result: \(String(describing: hex))")
                }
            }

            // 4. IndexedDB opens morning-brief v4
            try await check("IndexedDB opens morning-brief v4 inside Brief WKWebView") {
                let stores = try await app.briefController.evaluateAsync("""
                    return await new Promise((resolve, reject) => {
                      const req = indexedDB.open("morning-brief", 4);
                      req.onupgradeneeded = () => {
                        const db = req.result;
                        for (const name of ["threads", "events", "tasks", "docs", "people", "canvas"]) {
                          if (!db.objectStoreNames.contains(name)) {
                            const s = db.createObjectStore(name, { keyPath: "id" });
                            s.createIndex("accountId", "accountId");
                          }
                        }
                        if (!db.objectStoreNames.contains("sync")) db.createObjectStore("sync", { keyPath: "key" });
                        if (!db.objectStoreNames.contains("triage")) db.createObjectStore("triage", { keyPath: "id" });
                        if (!db.objectStoreNames.contains("briefs")) db.createObjectStore("briefs", { keyPath: "dateKey" });
                      };
                      req.onsuccess = () => {
                        const names = Array.from(req.result.objectStoreNames);
                        req.result.close();
                        resolve(JSON.stringify(names));
                      };
                      req.onerror = () => reject(req.error);
                    });
                """) as? String
                guard let stores, stores.contains("briefs"), stores.contains("threads") else {
                    throw CheckError(message: "IndexedDB store check failed: \(String(describing: stores))")
                }
            }

            // 5. In-process browser.runtime.sendMessage returns default settings
            try await check("Brief WKWebView -> browser.runtime.sendMessage('settings:get')") {
                let json = try await app.briefController.evaluateAsync("""
                    const res = await browser.runtime.sendMessage({ type: "settings:get" });
                    return JSON.stringify(res);
                """) as? String
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      parsed["ok"] as? Bool == true,
                      let inner = parsed["data"] as? [String: Any],
                      inner["briefTime"] as? String == "06:00",
                      inner["soundEnabled"] as? Bool == true else {
                    throw CheckError(message: "Unexpected settings:get response: \(String(describing: json))")
                }
            }

            // 6. settings:save persists to storage.json with 0600 permissions and reads back identically
            try await check("settings:save persists to storage.json (0600) and reads back") {
                let json = try await app.briefController.evaluateAsync("""
                    await browser.runtime.sendMessage({ type: "settings:save", patch: { locationName: "SmokeTestCity" } });
                    const readBack = await browser.runtime.sendMessage({ type: "settings:get" });
                    return JSON.stringify(readBack);
                """) as? String
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let inner = parsed["data"] as? [String: Any],
                      inner["locationName"] as? String == "SmokeTestCity" else {
                    throw CheckError(message: "Read-back mismatch: \(String(describing: json))")
                }

                let filePath = app.storageManager.storageFileURL.path
                let attrs = try FileManager.default.attributesOfItem(atPath: filePath)
                let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? -1
                guard perms == 0o600 else {
                    throw CheckError(message: "Expected storage.json permissions 0600, got \(String(perms, radix: 8))")
                }
                let rawDisk = try String(contentsOfFile: filePath, encoding: .utf8)
                guard rawDisk.contains("SmokeTestCity") else {
                    throw CheckError(message: "storage.json does not contain saved setting on disk")
                }
            }

            // 7. auth:redirectUris returns loopback and localhost OAuth ports
            try await check("auth:redirectUris returns dual loopback & localhost URLs") {
                let json = try await app.briefController.evaluateAsync("""
                    const res = await browser.runtime.sendMessage({ type: "auth:redirectUris" });
                    return JSON.stringify(res);
                """) as? String
                let expectedLoopback = "http://127.0.0.1:\(app.oauthServer.port)/oauth/callback"
                let expectedLocalhost = "http://localhost:\(app.oauthServer.port)/oauth/callback"
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let inner = parsed["data"] as? [String: Any],
                      inner["loopback"] as? String == expectedLoopback,
                      inner["extension"] as? String == expectedLocalhost,
                      inner["microsoft"] as? String == expectedLocalhost else {
                    throw CheckError(message: "Unexpected redirectUris: \(String(describing: json))")
                }
            }

            // 8. schedule:get returns valid future epoch timestamp and grokbot:status responds cleanly
            try await check("schedule:get returns a future epoch timestamp & grokbot:status works") {
                let json = try await app.briefController.evaluateAsync("""
                    const [sched, gb] = await Promise.all([
                      browser.runtime.sendMessage({ type: "schedule:get" }),
                      browser.runtime.sendMessage({ type: "grokbot:status" }),
                    ]);
                    return JSON.stringify({ sched, gb });
                """) as? String
                let nowMs = Date().timeIntervalSince1970 * 1000.0
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let sched = parsed["sched"] as? [String: Any],
                      let scheduled = (sched["data"] as? NSNumber)?.doubleValue,
                      scheduled > nowMs,
                      let gb = parsed["gb"] as? [String: Any],
                      gb["ok"] as? Bool == true else {
                    throw CheckError(message: "Expected future timestamp & valid grokbot:status, got: \(String(describing: json))")
                }
            }

            // 9. newtab.html sets initial theme, plays intro animation, renders DOM, and refreshes in place
            try await check("newtab.html sets initial theme, runs intro, renders DOM, and refreshes in place") {
                app.briefController.triggerIntro()
                try await Task.sleep(nanoseconds: 250_000_000)
                let introCleared = try await app.briefController.evaluateAsync("""
                    return !document.documentElement.classList.contains("intro-pending");
                """) as? Bool
                guard introCleared == true else {
                    throw CheckError(message: "Expected intro-pending class to clear after triggerIntro()")
                }
                await app.briefController.refreshInPlace()
                try await Task.sleep(nanoseconds: 150_000_000)
                let domJson = try await app.briefController.evaluateAsync("""
                    return JSON.stringify({
                      theme: document.documentElement.dataset.theme || "",
                      nameMark: document.getElementById("name-mark")?.textContent || "",
                      heroTitle: document.getElementById("hero-title")?.textContent || "",
                      isMacOS: Boolean(window.__MORNING_BRIEF_MACOS__),
                      switched: document.body.classList.contains("brief-switched")
                    });
                """) as? String
                guard let domJson,
                      let data = domJson.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let theme = parsed["theme"] as? String,
                      (theme == "light" || theme == "dark"),
                      !(parsed["nameMark"] as? String ?? "").isEmpty,
                      !(parsed["heroTitle"] as? String ?? "").isEmpty,
                      parsed["isMacOS"] as? Bool == true,
                      parsed["switched"] as? Bool == true else {
                    throw CheckError(message: "Unexpected DOM check: \(String(describing: domJson))")
                }
                if !app.uiErrors.isEmpty {
                    throw CheckError(message: "Uncaught UI errors: \(app.uiErrors.joined(separator: "; "))")
                }
                for cue in AmbientSound.Cue.allCases {
                    let wav = AmbientSound.wavData(for: cue)
                    guard wav.count > 44,
                          String(data: wav.prefix(4), encoding: .ascii) == "RIFF",
                          String(data: wav.subdata(in: 8..<12), encoding: .ascii) == "WAVE",
                          wav.dropFirst(44).contains(where: { $0 != 0 }) else {
                        throw CheckError(message: "Invalid synthesized WAV buffer for \(cue.rawValue)")
                    }
                }
            }

            // 10. Standalone Settings UI serves accounts, OAuth, Canvas sign-in, and omits extension sync/perms
            try await check("Standalone Settings UI & accounts:list work without extension or manifest.json") {
                let json = try await app.briefController.evaluateAsync("""
                    const [acctRes, optionsHtml] = await Promise.all([
                      browser.runtime.sendMessage({ type: "accounts:list" }),
                      fetch("/src/options/options.html").then((r) => r.text()),
                    ]);
                    return JSON.stringify({ acctRes, optionsHtml });
                """) as? String
                let manifestStatus = try rawHTTPStatus(port: app.staticServer.port, path: "/manifest.json")
                guard manifestStatus == 404 else {
                    throw CheckError(message: "Expected /manifest.json to return 404, got \(manifestStatus)")
                }
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let acctRes = parsed["acctRes"] as? [String: Any],
                      acctRes["ok"] as? Bool == true,
                      (acctRes["data"] as? [Any]) != nil,
                      let html = parsed["optionsHtml"] as? String,
                      html.contains("id=\"accounts\""),
                      html.contains("id=\"signin-canvas\""),
                      html.contains("id=\"oauth-clients-wrap\""),
                      html.contains("id=\"aiProvider\""),
                      html.contains("id=\"calendars-card\""),
                      !html.contains("id=\"sync-card\""),
                      !html.contains("id=\"perm-card\"") else {
                    throw CheckError(message: "Standalone Settings UI smoke check failed: \(String(describing: json))")
                }
            }

            // 11. GrokBot emails are excluded and brief:get repairs polluted spotlight/suspense/slipped links
            try await check("GrokBot threads are filtered and brief:get repairs polluted email links") {
                let json = try await app.briefController.evaluateAsync("""
                    const { isAutomatedBriefThread } = await import("/src/lib/util.js");
                    const d = new Date();
                    d.setDate(d.getDate() - 1);
                    const testDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                    const grokFlag = isAutomatedBriefThread({
                      subject: `Morning Brief — ${testDay}`,
                      to: { email: "digest@mail.grokbot.com", name: "" },
                    });
                    const normalFwdFlag = isAutomatedBriefThread({
                      subject: "FW: Request for access to Morning Brief has expired",
                      from: { email: "user@example.com", name: "User" },
                    });
                    const badUrl = "https://mail.google.com/mail/?authuser=det%40example.com#all/badgrok123";
                    const goodUrl = "https://mail.google.com/mail/?authuser=det%40example.com#all/realthread999";
                    await browser.storage.local.set({
                      suspenseCache: {
                        "google:det@example.com|badgrok123": { hash: "h1", items: [{ title: "Submit POC Continuity document" }] },
                        "google:det@example.com|realthread999": { hash: "h2", items: [{ title: "Submit POC Continuity" }] },
                      },
                      brief: {
                        dateKey: testDay,
                        generatedAt: Date.now(),
                        status: "ready",
                        priorities: [
                          {
                            id: "suspense:bad1",
                            sourceId: "suspense:bad1",
                            sourceType: "suspense",
                            title: "Submit POC Continuity document",
                            webUrl: badUrl,
                            accountId: "google:det@example.com",
                          },
                        ],
                        suspenses: [
                          {
                            id: "suspense:good1",
                            title: "Submit POC Continuity",
                            subject: "THUD THUNDER 26 (18 Nov 26)",
                            threadId: "google:det@example.com|realthread999",
                            webUrl: goodUrl,
                            accountId: "google:det@example.com",
                          },
                          {
                            id: "suspense:bad1",
                            title: "Submit POC Continuity document",
                            subject: `Morning Brief — ${testDay}`,
                            threadId: "google:det@example.com|badgrok123",
                            webUrl: badUrl,
                            accountId: "google:det@example.com",
                          },
                        ],
                        inbox: { needsReply: [], fyi: [], noiseCount: 0 },
                        slipped: {
                          unanswered: [],
                          waitingOnReply: [
                            {
                              id: "google:det@example.com|oldgrok1",
                              subject: "Morning Brief — 2026-11-27",
                              to: { email: "digest@mail.grokbot.com", name: "" },
                              webUrl: "https://mail.google.com/mail/?authuser=det%40example.com#all/oldgrok1",
                            },
                            {
                              id: "google:me@gmail.com|realwait1",
                              subject: "Resume 2026",
                              to: { email: "recruiter@example.com", name: "" },
                              webUrl: "https://mail.google.com/mail/?authuser=me%40gmail.com#all/realwait1",
                            },
                          ],
                        },
                      },
                    });
                    const res = await browser.runtime.sendMessage({ type: "brief:get", dateKey: testDay });
                    const { suspenseCache } = await browser.storage.local.get("suspenseCache");
                    return JSON.stringify({ grokFlag, normalFwdFlag, res, suspenseCache });
                """) as? String
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      parsed["grokFlag"] as? Bool == true,
                      parsed["normalFwdFlag"] as? Bool == false,
                      let res = parsed["res"] as? [String: Any],
                      let brief = res["data"] as? [String: Any],
                      let prios = brief["priorities"] as? [[String: Any]],
                      prios.count == 1,
                      prios[0]["id"] as? String == "suspense:good1",
                      prios[0]["webUrl"] as? String == "https://mail.google.com/mail/?authuser=det%40example.com#all/realthread999",
                      let susps = brief["suspenses"] as? [[String: Any]],
                      susps.count == 1,
                      susps[0]["id"] as? String == "suspense:good1",
                      let slipped = brief["slipped"] as? [String: Any],
                      let waiting = slipped["waitingOnReply"] as? [[String: Any]],
                      waiting.count == 1,
                      waiting[0]["subject"] as? String == "Resume 2026",
                      let sc = parsed["suspenseCache"] as? [String: Any],
                      sc["google:det@example.com|badgrok123"] == nil,
                      sc["google:det@example.com|realthread999"] != nil else {
                    throw CheckError(message: "Polluted brief sanitization check failed: \(String(describing: json))")
                }
            }

            // 12. Calendar visibility helpers, options UI elements, and calendars:save filtering work cleanly
            try await check("Calendar visibility settings persist and filter timeline events") {
                let json = try await app.briefController.evaluateAsync("""
                    const { calendarKey, isCalendarVisible } = await import("/src/lib/util.js");
                    const db = await import("/src/model/db.js");
                    const now = new Date();
                    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
                    const visMap = {
                      [calendarKey("google:test@example.com", "test@example.com")]: false,
                      [calendarKey("google:test@example.com", "cal-visible")]: true,
                      [calendarKey("google:test@example.com", "cal-hidden")]: false,
                    };
                    const helperChecks = {
                      hidePrimary: isCalendarVisible(calendarKey("google:test@example.com", "test@example.com"), visMap, true) === false,
                      showSecondary: isCalendarVisible(calendarKey("google:test@example.com", "cal-visible"), visMap, false) === true,
                      primaryAlias: isCalendarVisible({ accountId: "google:test@example.com", calendarId: "primary" }, visMap, true) === false,
                      fallbackDefault: isCalendarVisible(calendarKey("google:test@example.com", "cal-unset"), visMap, false) === false,
                    };

                    const startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0).getTime();
                    const endMs = startMs + 3600000;
                    await db.putMany("events", [
                      {
                        id: "google:test@example.com|cal-visible|ev1",
                        accountId: "google:test@example.com",
                        calendarId: "cal-visible",
                        calendarName: "Visible Cal",
                        eventId: "ev1",
                        iCalUID: "ev1@uid",
                        title: "Visible Event",
                        startMs,
                        endMs,
                        allDay: false,
                        attendees: [],
                        myResponse: "owner",
                        webUrl: "https://calendar.google.com/",
                      },
                      {
                        id: "google:test@example.com|cal-hidden|ev2",
                        accountId: "google:test@example.com",
                        calendarId: "cal-hidden",
                        calendarName: "Hidden Cal",
                        eventId: "ev2",
                        iCalUID: "ev2@uid",
                        title: "Hidden Event",
                        startMs,
                        endMs,
                        allDay: false,
                        attendees: [],
                        myResponse: "owner",
                        webUrl: "https://calendar.google.com/",
                      },
                    ]);
                    await browser.runtime.sendMessage({
                      type: "calendars:save",
                      visibility: {
                        "google:test@example.com|cal-hidden": false,
                        "google:test@example.com|cal-visible": true,
                      },
                    });
                    const [settingsRes, briefRes, optionsHtml] = await Promise.all([
                      browser.runtime.sendMessage({ type: "settings:get" }),
                      browser.runtime.sendMessage({ type: "brief:get", dateKey: today }),
                      fetch("/src/options/options.html").then((r) => r.text()),
                    ]);
                    return JSON.stringify({ helperChecks, settingsRes, briefRes, optionsHtml });
                """) as? String
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let hc = parsed["helperChecks"] as? [String: Bool],
                      hc["hidePrimary"] == true,
                      hc["showSecondary"] == true,
                      hc["primaryAlias"] == true,
                      hc["fallbackDefault"] == true,
                      let sRes = parsed["settingsRes"] as? [String: Any],
                      let sData = sRes["data"] as? [String: Any],
                      let calVis = sData["calendarVisibility"] as? [String: Bool],
                      calVis["google:test@example.com|cal-hidden"] == false,
                      calVis["google:test@example.com|cal-visible"] == true,
                      let bRes = parsed["briefRes"] as? [String: Any],
                      let brief = bRes["data"] as? [String: Any],
                      let timeline = brief["timeline"] as? [[String: Any]],
                      timeline.count == 1,
                      timeline[0]["calendarId"] as? String == "cal-visible",
                      let html = parsed["optionsHtml"] as? String,
                      html.contains("id=\"calendars-card\""),
                      html.contains("id=\"calendars-list\"") else {
                    throw CheckError(message: "Calendar visibility smoke check failed: \(String(describing: json))")
                }
            }

            // 13. Multi-provider AI client (Google, OpenAI, Anthropic) schemas, JSON parsing, settings, and UI
            try await check("Multi-provider AI settings, schema conversion, and Options UI work") {
                let json = try await app.briefController.evaluateAsync("""
                    const { AI_PROVIDERS, toJsonSchema, parseJsonOutput } = await import("/src/ai/llm.js");
                    const converted = toJsonSchema({
                      type: "OBJECT",
                      properties: {
                        items: {
                          type: "ARRAY",
                          items: {
                            type: "OBJECT",
                            properties: {
                              id: { type: "STRING" },
                              urgency: { type: "INTEGER" },
                              ok: { type: "BOOLEAN" },
                              kind: { type: "STRING", enum: ["a", "b"] }
                            },
                            required: ["id", "urgency"]
                          }
                        }
                      },
                      required: ["items"]
                    });
                    const plainParsed = parseJsonOutput('{"ok":true,"n":2}');
                    const fencedParsed = parseJsonOutput('```json\\n{"ok":true,"name":"Brief"}\\n```');
                    await browser.runtime.sendMessage({
                      type: "settings:save",
                      patch: {
                        aiProvider: "anthropic",
                        openaiApiKey: "sk-test-123",
                        openaiModel: "gpt-4.1-mini",
                        anthropicApiKey: "sk-ant-test-456",
                        anthropicModel: "claude-sonnet-4-20250514"
                      }
                    });
                    const [settingsRes, optionsHtml] = await Promise.all([
                      browser.runtime.sendMessage({ type: "settings:get" }),
                      fetch("/src/options/options.html").then((r) => r.text()),
                    ]);
                    return JSON.stringify({
                      providers: Object.keys(AI_PROVIDERS).sort(),
                      converted,
                      plainParsed,
                      fencedParsed,
                      settingsRes,
                      optionsHtml
                    });
                """) as? String
                guard let json,
                      let data = json.data(using: .utf8),
                      let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let providers = parsed["providers"] as? [String],
                      providers == ["anthropic", "google", "openai"],
                      let converted = parsed["converted"] as? [String: Any],
                      converted["type"] as? String == "object",
                      converted["additionalProperties"] as? Bool == false,
                      let convProps = converted["properties"] as? [String: Any],
                      let itemsProp = convProps["items"] as? [String: Any],
                      itemsProp["type"] as? String == "array",
                      let itemSchema = itemsProp["items"] as? [String: Any],
                      itemSchema["type"] as? String == "object",
                      itemSchema["additionalProperties"] as? Bool == false,
                      let itemProps = itemSchema["properties"] as? [String: Any],
                      (itemProps["urgency"] as? [String: Any])?["type"] as? String == "integer",
                      (itemProps["ok"] as? [String: Any])?["type"] as? String == "boolean",
                      (itemProps["kind"] as? [String: Any])?["enum"] as? [String] == ["a", "b"],
                      let plainParsed = parsed["plainParsed"] as? [String: Any],
                      plainParsed["ok"] as? Bool == true,
                      let fencedParsed = parsed["fencedParsed"] as? [String: Any],
                      fencedParsed["name"] as? String == "Brief",
                      let sRes = parsed["settingsRes"] as? [String: Any],
                      let sData = sRes["data"] as? [String: Any],
                      sData["aiProvider"] as? String == "anthropic",
                      sData["openaiApiKey"] as? String == "sk-test-123",
                      sData["openaiModel"] as? String == "gpt-4.1-mini",
                      sData["anthropicApiKey"] as? String == "sk-ant-test-456",
                      sData["anthropicModel"] as? String == "claude-sonnet-4-20250514",
                      let html = parsed["optionsHtml"] as? String,
                      html.contains("id=\"aiProvider\""),
                      html.contains("id=\"aiApiKey\""),
                      html.contains("id=\"aiModel\""),
                      html.contains("value=\"openai\""),
                      html.contains("value=\"anthropic\"") else {
                    throw CheckError(message: "Multi-provider AI smoke check failed: \(String(describing: json))")
                }
            }

            coordinator?.alarmManager.stop()
            coordinator?.oauthServer.stop()
            coordinator?.staticServer.stop()
            print("Smoke test summary: \(passedCount)/13 checks passed.")
            return 0
        } catch {
            coordinator?.alarmManager.stop()
            coordinator?.oauthServer.stop()
            coordinator?.staticServer.stop()
            fputs("FAIL: \(error.localizedDescription)\n", stderr)
            return 1
        }
    }

    private static func check(_ label: String, _ body: () async throws -> Void) async throws {
        do {
            try await body()
            passedCount += 1
            print("PASS [\(passedCount)/13]: \(label)")
        } catch {
            fputs("FAIL [\(label)]: \(error.localizedDescription)\n", stderr)
            throw error
        }
    }

    private static func rawHTTPStatus(port: UInt16, path: String, extraHeaders: [String: String] = [:]) throws -> Int {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw CheckError(message: "Socket creation failed")
        }
        defer { close(fd) }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let connected = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                connect(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard connected == 0 else {
            throw CheckError(message: "Failed to connect to loopback port \(port)")
        }

        var lines = [
            "GET \(path) HTTP/1.1",
            "Host: 127.0.0.1:\(port)",
        ]
        for (k, v) in extraHeaders {
            lines.append("\(k): \(v)")
        }
        lines.append("Connection: close")
        lines.append("")
        lines.append("")
        let req = lines.joined(separator: "\r\n")
        _ = req.withCString { ptr in
            send(fd, ptr, strlen(ptr), 0)
        }
        var buf = [UInt8](repeating: 0, count: 512)
        let n = recv(fd, &buf, buf.count, 0)
        guard n > 0, let text = String(bytes: buf[..<n], encoding: .utf8),
              let firstLine = text.split(separator: "\r\n").first else {
            return 0
        }
        let parts = firstLine.split(separator: " ")
        return parts.count >= 2 ? (Int(parts[1]) ?? 0) : 0
    }
}
