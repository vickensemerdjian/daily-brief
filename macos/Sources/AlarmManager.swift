import AppKit
import Foundation

struct AlarmEntry: Codable {
    var name: String
    var scheduledTime: Double
    var periodInMinutes: Double?
}

@MainActor
final class AlarmManager {
    private let fileURL: URL
    private var alarms: [String: AlarmEntry] = [:]
    private var timer: Timer?
    private var wakeObserver: NSObjectProtocol?
    private var wakeTask: Task<Void, Never>?
    var onFire: ((AlarmEntry) -> Void)?

    init(directoryURL: URL) {
        self.fileURL = directoryURL.appendingPathComponent("alarms.json")
        if let data = try? Data(contentsOf: fileURL),
           let decoded = try? JSONDecoder().decode([String: AlarmEntry].self, from: data) {
            self.alarms = decoded
        }
    }

    func start() {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.checkDueAlarms()
            }
        }
        timer?.tolerance = 5.0
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.wakeTask?.cancel()
                self.wakeTask = Task { @MainActor [weak self] in
                    // Give macOS Wi-Fi/DNS a few seconds to reconnect after wake.
                    try? await Task.sleep(nanoseconds: 4_000_000_000)
                    guard !Task.isCancelled else { return }
                    self?.checkDueAlarms()
                }
            }
        }
    }

    func stop() {
        wakeTask?.cancel()
        wakeTask = nil
        timer?.invalidate()
        timer = nil
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
    }

    func create(name: String, infoJson: String) {
        let info = (try? JSONSerialization.jsonObject(with: Data(infoJson.utf8)) as? [String: Any]) ?? [:]
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let period = (info["periodInMinutes"] as? NSNumber)?.doubleValue
        let delay = (info["delayInMinutes"] as? NSNumber)?.doubleValue
        let when = (info["when"] as? NSNumber)?.doubleValue

        let scheduledTime: Double
        if let when {
            scheduledTime = when
        } else if let delay {
            scheduledTime = nowMs + delay * 60_000.0
        } else if let period {
            scheduledTime = nowMs + period * 60_000.0
        } else {
            scheduledTime = nowMs
        }

        alarms[name] = AlarmEntry(name: name, scheduledTime: scheduledTime, periodInMinutes: period)
        persist()
    }

    func get(name: String) -> String {
        guard let entry = alarms[name],
              let data = try? JSONEncoder().encode(entry),
              let str = String(data: data, encoding: .utf8) else {
            return "null"
        }
        return str
    }

    func clear(name: String) -> Bool {
        let existed = alarms.removeValue(forKey: name) != nil
        if existed { persist() }
        return existed
    }

    func checkDueAlarms() {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        var due: [AlarmEntry] = []
        var changed = false

        for (name, entry) in alarms {
            if nowMs >= entry.scheduledTime {
                due.append(entry)
                if let period = entry.periodInMinutes, period > 0 {
                    var updated = entry
                    updated.scheduledTime = nowMs + period * 60_000.0
                    alarms[name] = updated
                } else {
                    alarms.removeValue(forKey: name)
                }
                changed = true
            }
        }

        if changed { persist() }
        for entry in due {
            onFire?(entry)
        }
    }

    private func persist() {
        guard let data = try? JSONEncoder().encode(alarms) else { return }
        try? data.write(to: fileURL, options: .atomic)
    }
}
