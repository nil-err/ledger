import CryptoKit
import Foundation

public enum OriginValidationError: Error, LocalizedError, Equatable, Sendable {
  case empty
  case invalidURL
  case insecureSchemeNotAllowed

  public var errorDescription: String? {
    switch self {
    case .empty:
      return "请输入自建 Ledger 服务器地址。"
    case .invalidURL:
      return "服务器地址格式无效，请输入完整的 HTTPS 地址（例如 https://ledger.example.com）。"
    case .insecureSchemeNotAllowed:
      return "公网连接必须使用 HTTPS（仅 localhost / 127.0.0.1 允许 HTTP 本地调试）。"
    }
  }
}

public enum OriginNormalizer: Sendable {
  /// Normalizes a server URL string to canonical `scheme://host[:port]`.
  /// Rejects non-localhost HTTP to enforce HTTPS transport security.
  public static func normalize(_ raw: String) throws -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw OriginValidationError.empty
    }

    let candidate: String
    if trimmed.contains("://") {
      candidate = trimmed
    } else {
      candidate = "https://\(trimmed)"
    }

    guard let components = URLComponents(string: candidate),
          let rawScheme = components.scheme?.lowercased(),
          let rawHost = components.host?.lowercased(),
          !rawHost.isEmpty
    else {
      throw OriginValidationError.invalidURL
    }

    guard rawScheme == "https" || rawScheme == "http" else {
      throw OriginValidationError.invalidURL
    }

    if rawScheme == "http" && !isLoopbackHost(rawHost) {
      throw OriginValidationError.insecureSchemeNotAllowed
    }

    let formattedHost = rawHost.contains(":") && !rawHost.hasPrefix("[") ? "[\(rawHost)]" : rawHost
    if let port = components.port {
      let isDefaultPort = (rawScheme == "https" && port == 443) || (rawScheme == "http" && port == 80)
      if !isDefaultPort {
        return "\(rawScheme)://\(formattedHost):\(port)"
      }
    }
    return "\(rawScheme)://\(formattedHost)"
  }

  public static func origin(of url: URL) -> String? {
    try? normalize(url.absoluteString)
  }

  public static func sha256HexPrefix(_ value: String, byteCount: Int = 8) -> String {
    let digest = SHA256.hash(data: Data(value.utf8))
    return digest.prefix(byteCount).map { String(format: "%02x", $0) }.joined()
  }

  private static func isLoopbackHost(_ host: String) -> Bool {
    host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
  }
}
