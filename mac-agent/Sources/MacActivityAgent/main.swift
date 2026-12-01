import ActivityCore
import Darwin
import Foundation

let supportDir = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/MacActivityTracker", isDirectory: true)
try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)

let eventsURL = supportDir.appendingPathComponent("events.jsonl")
let stateURL = supportDir.appendingPathComponent("agent-state.json")

var verbose = true
var postToServer = true
var serverURL = URL(string: "http://127.0.0.1:8787")!
var runSeconds: Double? = nil

var args = Array(CommandLine.arguments.dropFirst())
while let arg = args.first {
    args.removeFirst()
    switch arg {
    case "--quiet":
        verbose = false
    case "--no-http":
        postToServer = false
    case "--server":
        if let value = args.first, let url = URL(string: value) {
            serverURL = url
            args.removeFirst()
        }
    case "--run-seconds":
        if let value = args.first, let seconds = Double(value) {
            runSeconds = seconds
            args.removeFirst()
        }
    case "--help", "-h":
        print("""
        MacActivityAgent — tracks the frontmost macOS application.

        Options:
          --quiet           Do not mirror events to stdout
          --no-http         Do not POST events to the local server
          --server URL      Local server base URL (default http://127.0.0.1:8787)
          --run-seconds N   Exit after N seconds (for automated tests)

        Device auth:
          Reads ~/Library/Application Support/MacActivityTracker/device-credentials.json
          or env TRACKER_DEVICE_ID + TRACKER_DEVICE_SECRET
          Enroll with: scripts/enroll-local-device.sh

        Events file: \(eventsURL.path)
        """)
        exit(0)
    default:
        fputs("Unknown argument: \(arg)\n", stderr)
        exit(2)
    }
}

var sinks: [EventSink] = [JSONLFileSink(url: eventsURL, verbose: verbose)]
var checkInClient: DeviceCheckInClient?
if postToServer {
    guard let creds = DeviceCredentialLoader.load(from: supportDir) else {
        fputs("""
        ERROR: Device credentials not found.
        HTTP posting requires an enrolled device.
        Run: scripts/enroll-local-device.sh
        Or set TRACKER_DEVICE_ID and TRACKER_DEVICE_SECRET.
        (Use --no-http to record JSONL only.)

        """, stderr)
        exit(3)
    }
    if let urlStr = creds.server_url, let url = URL(string: urlStr) {
        serverURL = url
    }
    let store = DeviceCredentialStore(
        supportDir: supportDir,
        initial: creds,
        baseURL: serverURL
    )
    // Align host disk with authoritative /api/local/device-config before posting.
    // Disk may hold a legacy device id that still authenticates (no 401) and would
    // otherwise never refresh — splitting focus history across two device_ids.
    let sem = DispatchSemaphore(value: 0)
    Task {
        _ = await store.reconcileWithAuthoritativeLocalConfig()
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 8)
    sinks.append(HTTPEventSink(store: store))
    checkInClient = DeviceCheckInClient(store: store)
    fputs("HTTP sink: device \(store.currentDeviceId) → \(store.endpointBase.absoluteString)\n", stderr)
}
let sink = MultiplexSink(sinks)
let agent = AgentController(sink: sink, stateURL: stateURL)
agent.start()
checkInClient?.start(interval: 60)

// Interactive commands only on a real TTY. LaunchAgent stdin is /dev/null and
// attaching a readabilityHandler there busy-loops (confirmed ~99% CPU).
if StdinCommandGate.shouldInstallHandler(isTTY: isatty(STDIN_FILENO) != 0) {
    FileHandle.standardInput.readabilityHandler = { handle in
        let data = handle.availableData
        guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return }
        for line in text.split(whereSeparator: \.isNewline).map({ $0.trimmingCharacters(in: .whitespaces) }) {
            switch line.lowercased() {
            case "status", "s":
                fputs(agent.statusLine + "\n", stderr)
            case "pause", "p":
                agent.pause()
            case "resume", "r":
                agent.resume()
            case "stop", "quit", "q", "exit":
                agent.stop()
                exit(0)
            case "":
                break
            default:
                fputs("Unknown command. Use: status | pause | resume | stop\n", stderr)
            }
        }
    }
} else {
    fputs("stdin is not a TTY — interactive commands disabled (LaunchAgent-safe)\n", stderr)
}

if let seconds = runSeconds {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
        agent.stop()
        exit(0)
    }
}

RunLoop.main.run()
