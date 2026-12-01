import ActivityCore
import Foundation

protocol EventSink: AnyObject {
    func emit(_ event: ActivityEvent)
}

/// Appends one JSON object per line to a file and mirrors to stdout when verbose.
final class JSONLFileSink: EventSink {
    private let url: URL
    private let verbose: Bool
    private let queue = DispatchQueue(label: "mac.activity.agent.jsonl")

    init(url: URL, verbose: Bool) {
        self.url = url
        self.verbose = verbose
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
    }

    func emit(_ event: ActivityEvent) {
        queue.async {
            do {
                let line = try EventEncoder.jsonLine(from: event) + "\n"
                if let handle = try? FileHandle(forWritingTo: self.url) {
                    defer { try? handle.close() }
                    try handle.seekToEnd()
                    if let data = line.data(using: .utf8) {
                        try handle.write(contentsOf: data)
                    }
                }
                if self.verbose {
                    FileHandle.standardOutput.write(Data(line.utf8))
                }
            } catch {
                fputs("event write error: \(error)\n", stderr)
            }
        }
    }
}

/// Shared, reloadable device credentials. Secrets are never logged.
final class DeviceCredentialStore {
    private let lock = NSLock()
    private let supportDir: URL
    private let session: URLSession
    private var deviceId: String
    private var deviceSecret: String
    private var baseURL: URL
    private var refreshWaiters: [CheckedContinuation<Bool, Never>] = []
    private var isRefreshing = false

    init(supportDir: URL, initial: DeviceCredentialsFile, baseURL: URL, session: URLSession = .shared) {
        self.supportDir = supportDir
        self.session = session
        self.deviceId = initial.device_id
        self.deviceSecret = initial.device_secret
        self.baseURL = baseURL
    }

    var authorizationHeader: String {
        lock.lock(); defer { lock.unlock() }
        return "Device \(deviceId) \(deviceSecret)"
    }

    var endpointBase: URL {
        lock.lock(); defer { lock.unlock() }
        return baseURL
    }

    var currentDeviceId: String {
        lock.lock(); defer { lock.unlock() }
        return deviceId
    }

    /// Authoritative reconcile with `/api/local/device-config` (startup / ops).
    /// Prefer validated server local config over a stale host disk identity when they differ.
    /// Does not delete historical events; only updates in-memory + disk credentials for future posts.
    @discardableResult
    func reconcileWithAuthoritativeLocalConfig() async -> Bool {
        let before = currentDeviceId
        let applied = await fetchAndApplyLocalConfig()
        guard applied else {
            fputs("device reconcile: device-config unavailable — keeping \(before.prefix(8))…\n", stderr)
            return false
        }
        guard await validateCurrentCredentials() else {
            fputs("device reconcile: device-config failed validation — keeping prior credentials\n", stderr)
            // Reload disk so we do not leave unvalidated config in memory.
            _ = reloadFromDiskIfChanged()
            return false
        }
        persistCurrentToDisk()
        let after = currentDeviceId
        if after != before {
            fputs("device reconcile: aligned \(before.prefix(8))… → \(after.prefix(8))… via local device-config\n", stderr)
        } else {
            fputs("device reconcile: already on authoritative device \(after.prefix(8))…\n", stderr)
        }
        return true
    }

    /// Reload from disk if the file differs; otherwise fetch `/api/local/device-config`.
    /// Entire refresh is single-flight. Credentials are validated via check-in before success.
    func refreshAfterAuthFailure() async -> Bool {
        enum Gate { case begin, join }
        let gate: Gate = lock.withLock {
            if isRefreshing { return .join }
            isRefreshing = true
            return .begin
        }
        if gate == .join {
            return await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                lock.withLock { refreshWaiters.append(cont) }
            }
        }
        let ok = await performRefresh()
        let waiters: [CheckedContinuation<Bool, Never>] = lock.withLock {
            let w = refreshWaiters
            refreshWaiters = []
            isRefreshing = false
            return w
        }
        for w in waiters { w.resume(returning: ok) }
        return ok
    }

    /// Cooldown after a failed refresh so concurrent 401s do not busy-loop.
    private var authRefreshCooldownUntil: Date = .distantPast
    private let authRefreshCooldownSeconds: TimeInterval = 30

    private func performRefresh() async -> Bool {
        // Respect cooldown after a failed refresh (prevents stderr/401 storms).
        let now = Date()
        if now < authRefreshCooldownUntil {
            fputs("credential refresh: in cooldown — skipping\n", stderr)
            return false
        }

        // 1) Try on-disk credentials if they differ from memory (host enroll / align).
        if reloadFromDiskIfChanged() {
            fputs("device credentials reloaded from disk\n", stderr)
            if await validateCurrentCredentials() {
                return true
            }
            fputs("device credentials from disk failed validation — trying device-config\n", stderr)
        }

        // 2) Authoritative local plaintext for the tracker server is /api/local/device-config
        // (server support dir, e.g. Docker /data). Host disk can be stale — never prefer
        // unvalidated disk over a validated device-config response.
        let applied = await fetchAndApplyLocalConfig()
        if applied, await validateCurrentCredentials() {
            persistCurrentToDisk()
            fputs("device credentials recovered from local device-config (device \(currentDeviceId.prefix(8))…)\n", stderr)
            return true
        }

        authRefreshCooldownUntil = Date().addingTimeInterval(authRefreshCooldownSeconds)
        fputs("credential refresh: validation failed (cooldown \(Int(authRefreshCooldownSeconds))s)\n", stderr)
        return false
    }

    @discardableResult
    func reloadFromDiskIfChanged() -> Bool {
        guard let file = DeviceCredentialLoader.load(from: supportDir) else { return false }
        lock.lock()
        let same = file.device_id == deviceId && file.device_secret == deviceSecret
        if !same {
            deviceId = file.device_id
            deviceSecret = file.device_secret
            if let urlStr = file.server_url, let url = URL(string: urlStr) {
                baseURL = url
            }
        }
        lock.unlock()
        return !same
    }

    private func fetchAndApplyLocalConfig() async -> Bool {
        let base = endpointBase
        let url = base.appendingPathComponent("api/local/device-config")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 5
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                fputs("credential refresh: invalid response\n", stderr)
                return false
            }
            guard (200...299).contains(http.statusCode) else {
                fputs("credential refresh status: \(http.statusCode)\n", stderr)
                return false
            }
            guard let parsed = LocalDeviceConfigParser.parse(data) else {
                fputs("credential refresh: malformed device-config\n", stderr)
                return false
            }
            apply(parsed)
            return true
        } catch {
            fputs("credential refresh error: \(error.localizedDescription)\n", stderr)
            return false
        }
    }

    /// Confirm current in-memory credentials are accepted before declaring recovery.
    private func validateCurrentCredentials() async -> Bool {
        var request = URLRequest(url: endpointBase.appendingPathComponent("api/devices/check-in"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(authorizationHeader, forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 5
        request.httpBody = Data(#"{"client":"mac-agent-cred-validate"}"#.utf8)
        do {
            let (_, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return false }
            return (200...299).contains(http.statusCode)
        } catch {
            return false
        }
    }

    private func persistCurrentToDisk() {
        lock.lock()
        let cfg = LocalDeviceConfig(deviceId: deviceId, deviceSecret: deviceSecret, serverURL: baseURL)
        lock.unlock()
        persistToDisk(cfg)
    }

    private func apply(_ cfg: LocalDeviceConfig) {
        lock.lock()
        deviceId = cfg.deviceId
        deviceSecret = cfg.deviceSecret
        if let url = cfg.serverURL {
            baseURL = url
        }
        lock.unlock()
    }

    private func persistToDisk(_ cfg: LocalDeviceConfig) {
        let payload: [String: Any] = [
            "device_id": cfg.deviceId,
            "device_secret": cfg.deviceSecret,
            "display_name": "Local Mac (refreshed)",
            "server_url": (cfg.serverURL ?? baseURL).absoluteString,
            "created_at": ISO8601DateFormatter().string(from: Date()),
            "note": "Refreshed by MacActivityAgent after auth failure. Do not commit or share.",
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) else { return }
        let url = supportDir.appendingPathComponent("device-credentials.json")
        try? data.write(to: url, options: [.atomic])
    }
}

/// POSTs events to the local/central server with device credentials.
/// On 401/403: refresh credentials once and retry the event once.
final class HTTPEventSink: EventSink {
    private let store: DeviceCredentialStore
    private let session: URLSession
    private let queue = DispatchQueue(label: "mac.activity.agent.http")
    private let pendingLock = NSLock()
    private var pending: [ActivityEvent] = []
    private let pendingLimit = 200
    private var flushTimer: DispatchSourceTimer?

    init(store: DeviceCredentialStore, session: URLSession = .shared) {
        self.store = store
        self.session = session
        startPendingFlushTimer()
    }

    func emit(_ event: ActivityEvent) {
        queue.async {
            self.post(event, allowAuthRefresh: true, networkAttempt: 0)
        }
    }

    private func startPendingFlushTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self] in
            self?.flushPending()
        }
        timer.resume()
        flushTimer = timer
    }

    private func enqueuePending(_ event: ActivityEvent) {
        pendingLock.lock()
        if pending.count >= pendingLimit {
            pending.removeFirst(pending.count - pendingLimit + 1)
        }
        pending.append(event)
        pendingLock.unlock()
    }

    private func flushPending() {
        pendingLock.lock()
        let batch = pending
        pending = []
        pendingLock.unlock()
        for event in batch {
            post(event, allowAuthRefresh: true, networkAttempt: 1)
        }
    }

    private func post(_ event: ActivityEvent, allowAuthRefresh: Bool, networkAttempt: Int) {
        do {
            var request = URLRequest(url: store.endpointBase.appendingPathComponent("api/events"))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(store.authorizationHeader, forHTTPHeaderField: "Authorization")
            request.timeoutInterval = 5
            request.httpBody = try EventEncoder.jsonData(from: event)

            let task = session.dataTask(with: request) { [weak self] _, response, error in
                guard let self else { return }
                if let error {
                    fputs("http sink error: \(error.localizedDescription)\n", stderr)
                    // Bounded network retry via pending buffer (not JSONL drain).
                    if networkAttempt < 2 {
                        self.enqueuePending(event)
                    }
                    return
                }
                guard let http = response as? HTTPURLResponse else { return }
                if (200...299).contains(http.statusCode) {
                    return
                }
                if DeviceAuthHTTP.isAuthFailure(statusCode: http.statusCode) {
                    fputs("http sink status: \(http.statusCode)\n", stderr)
                    guard allowAuthRefresh else { return }
                    Task {
                        let refreshed = await self.store.refreshAfterAuthFailure()
                        guard refreshed else {
                            // Do not enqueue auth failures into the network pending buffer —
                            // that creates a 401 storm. Cooldown is handled inside the store.
                            return
                        }
                        // Exactly one retry after a successful refresh.
                        self.queue.async {
                            self.post(event, allowAuthRefresh: false, networkAttempt: networkAttempt)
                        }
                    }
                    return
                }
                fputs("http sink status: \(http.statusCode)\n", stderr)
            }
            task.resume()
        } catch {
            fputs("http sink encode error: \(error)\n", stderr)
        }
    }
}

final class MultiplexSink: EventSink {
    private let sinks: [EventSink]

    init(_ sinks: [EventSink]) {
        self.sinks = sinks
    }

    func emit(_ event: ActivityEvent) {
        for sink in sinks {
            sink.emit(event)
        }
    }
}

/// Loads device credentials from Application Support (written by enroll-local-device / server auto-provision).
struct DeviceCredentialsFile: Decodable {
    let device_id: String
    let device_secret: String
    let server_url: String?
    let display_name: String?
}

enum DeviceCredentialLoader {
    static func load(from supportDir: URL) -> DeviceCredentialsFile? {
        if let envId = ProcessInfo.processInfo.environment["TRACKER_DEVICE_ID"],
           let envSecret = ProcessInfo.processInfo.environment["TRACKER_DEVICE_SECRET"],
           !envId.isEmpty, !envSecret.isEmpty {
            return DeviceCredentialsFile(
                device_id: envId,
                device_secret: envSecret,
                server_url: ProcessInfo.processInfo.environment["TRACKER_SERVER_URL"],
                display_name: nil
            )
        }
        let url = supportDir.appendingPathComponent("device-credentials.json")
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(DeviceCredentialsFile.self, from: data)
    }
}

/// Authenticated reachability heartbeat — updates last_check_in_at only (not activity).
final class DeviceCheckInClient {
    private let store: DeviceCredentialStore
    private let session: URLSession
    private var timer: Timer?

    init(store: DeviceCredentialStore, session: URLSession = .shared) {
        self.store = store
        self.session = session
    }

    func start(interval: TimeInterval = 60) {
        stop()
        sendOnce(allowAuthRefresh: true)
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            self?.sendOnce(allowAuthRefresh: true)
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    private func sendOnce(allowAuthRefresh: Bool) {
        var request = URLRequest(url: store.endpointBase.appendingPathComponent("api/devices/check-in"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(store.authorizationHeader, forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 5
        request.httpBody = Data(#"{"client":"mac-agent"}"#.utf8)
        session.dataTask(with: request) { [weak self] _, response, error in
            guard let self else { return }
            if let error {
                fputs("check-in error: \(error.localizedDescription)\n", stderr)
                return
            }
            guard let http = response as? HTTPURLResponse else { return }
            if (200...299).contains(http.statusCode) { return }
            fputs("check-in status: \(http.statusCode)\n", stderr)
            guard allowAuthRefresh, DeviceAuthHTTP.isAuthFailure(statusCode: http.statusCode) else { return }
            Task {
                let refreshed = await self.store.refreshAfterAuthFailure()
                // On failure, store cooldown suppresses repeated refresh storms.
                if refreshed {
                    self.sendOnce(allowAuthRefresh: false)
                }
            }
        }.resume()
    }
}
