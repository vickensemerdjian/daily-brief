import AppKit
import Darwin
import Foundation

signal(SIGPIPE, SIG_IGN)

var isSmokeTest = false
var isNativeHost = false
var dataDirURL: URL?

var idx = 1
let args = CommandLine.arguments
while idx < args.count {
    let arg = args[idx]
    if arg == "--smoke-test" {
        isSmokeTest = true
    } else if arg == "--native-host" {
        isNativeHost = true
    } else if arg == "--data-dir", idx + 1 < args.count {
        idx += 1
        dataDirURL = URL(fileURLWithPath: args[idx], isDirectory: true)
    }
    idx += 1
}

if isNativeHost {
    exit(NativeHost.run(dataDirOverride: dataDirURL))
} else if isSmokeTest {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    Task { @MainActor in
        let code = await SmokeTest.run(dataDirOverride: dataDirURL)
        exit(code)
    }
    app.run()
} else {
    do {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let delegate = try MainActor.assumeIsolated {
            try AppDelegate(dataDirectoryURL: dataDirURL)
        }
        app.delegate = delegate
        app.run()
    } catch {
        fputs("Fatal startup error: \(error.localizedDescription)\n", stderr)
        exit(1)
    }
}
