import Foundation
import Security

/// Seam for persisting the active native session credential (`ldg_app_`).
public protocol SessionCredentialStore: Sendable {
  func load() throws -> StoredNativeSession?
  func save(_ session: StoredNativeSession) throws
  func delete() throws
}

public enum KeychainStoreError: Error, LocalizedError, Equatable, Sendable {
  case osStatus(Int32)

  public var errorDescription: String? {
    switch self {
    case .osStatus(let code):
      return "钥匙串操作失败（状态码 \(code)）。"
    }
  }
}

/// Real Keychain implementation:
/// - `kSecAttrService = <bundleId>.native-session`
/// - `kSecAttrAccessible = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (never synced to iCloud)
/// - No App Group, no forced `kSecUseDataProtectionKeychain` (unsigned macOS build compatible)
public final class KeychainSessionStore: SessionCredentialStore, Sendable {
  public let service: String
  public let account: String

  public init(
    bundleIdentifier: String = Bundle.main.bundleIdentifier ?? "org.example.ledger",
    account: String = "native_session_v1"
  ) {
    self.service = "\(bundleIdentifier).native-session"
    self.account = account
  }

  public func load() throws -> StoredNativeSession? {
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecReturnData: true,
      kSecMatchLimit: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess else {
      throw KeychainStoreError.osStatus(status)
    }
    guard let data = item as? Data else {
      return nil
    }
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return try? decoder.decode(StoredNativeSession.self, from: data)
  }

  public func save(_ session: StoredNativeSession) throws {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    let data = try encoder.encode(session)

    let deleteQuery: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
    ]
    SecItemDelete(deleteQuery as CFDictionary)

    let addQuery: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData: data,
    ]
    let status = SecItemAdd(addQuery as CFDictionary, nil)
    guard status == errSecSuccess else {
      throw KeychainStoreError.osStatus(status)
    }
  }

  public func delete() throws {
    let query: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
    ]
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw KeychainStoreError.osStatus(status)
    }
  }
}

/// Thread-safe in-memory credential store for deterministic unit testing (never touches host Keychain).
public final class InMemorySessionStore: SessionCredentialStore, @unchecked Sendable {
  private let lock = NSLock()
  private var stored: StoredNativeSession?

  public init(initial: StoredNativeSession? = nil) {
    self.stored = initial
  }

  public func load() throws -> StoredNativeSession? {
    lock.lock()
    defer { lock.unlock() }
    return stored
  }

  public func save(_ session: StoredNativeSession) throws {
    lock.lock()
    defer { lock.unlock() }
    stored = session
  }

  public func delete() throws {
    lock.lock()
    defer { lock.unlock() }
    stored = nil
  }
}
