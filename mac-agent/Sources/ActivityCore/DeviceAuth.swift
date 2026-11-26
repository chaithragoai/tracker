import Foundation

/// Pure helpers for local Tracker device auth (no secrets logged).

public enum DeviceAuthHTTP {
    /// HTTP statuses that mean device auth must be refreshed.
    public static func isAuthFailure(statusCode: Int) -> Bool {
        statusCode == 401 || statusCode == 403
    }
}

public struct LocalDeviceConfig: Equatable, Sendable {
    public var deviceId: String
    public var deviceSecret: String
    public var serverURL: URL?

    public init(deviceId: String, deviceSecret: String, serverURL: URL? = nil) {
        self.deviceId = deviceId
        self.deviceSecret = deviceSecret
        self.serverURL = serverURL
    }
}

public enum LocalDeviceConfigParser {
    /// Parse `/api/local/device-config` JSON. Returns nil if malformed.
    public static func parse(_ data: Data) -> LocalDeviceConfig? {
        guard
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return parse(obj)
    }

    public static func parse(_ obj: [String: Any]) -> LocalDeviceConfig? {
        let id = (obj["device_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let secret = (obj["device_secret"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !id.isEmpty, !secret.isEmpty else { return nil }
        var serverURL: URL?
        if let raw = obj["server_url"] as? String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !trimmed.isEmpty {
                serverURL = URL(string: trimmed.hasPrefix("http") ? trimmed : "http://\(trimmed)")
            }
        }
        return LocalDeviceConfig(deviceId: id, deviceSecret: secret, serverURL: serverURL)
    }
}

/// Whether interactive stdin command monitoring should be installed.
public enum StdinCommandGate {
    /// LaunchAgent attaches `/dev/null`; installing a readabilityHandler there busy-loops.
    public static func shouldInstallHandler(isTTY: Bool) -> Bool {
        isTTY
    }
}
