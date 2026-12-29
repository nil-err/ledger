import Foundation

public enum NativePlatform: String, Codable, Sendable {
  case ios
  case macos

  public static var current: NativePlatform {
    #if os(iOS)
    return .ios
    #else
    return .macos
    #endif
  }

  public var defaultDeviceLabel: String {
    #if os(iOS)
    return "iOS App"
    #else
    return "macOS App"
    #endif
  }
}

public struct HealthzResponse: Codable, Equatable, Sendable {
  public let status: String
  public let database: String?
  public let initialized: Bool?
  public let timestamp: String?
}

public struct MobileLoginRequest: Codable, Equatable, Sendable {
  public let username: String
  public let password: String
  public let platform: NativePlatform
  public let deviceLabel: String?
  public let totpCode: String?
  public let recoveryCode: String?

  enum CodingKeys: String, CodingKey {
    case username
    case password
    case platform
    case deviceLabel = "device_label"
    case totpCode = "totp_code"
    case recoveryCode = "recovery_code"
  }

  public init(
    username: String,
    password: String,
    platform: NativePlatform,
    deviceLabel: String? = nil,
    totpCode: String? = nil,
    recoveryCode: String? = nil
  ) {
    self.username = username
    self.password = password
    self.platform = platform
    self.deviceLabel = deviceLabel
    self.totpCode = totpCode
    self.recoveryCode = recoveryCode
  }
}

public struct UserDTO: Codable, Equatable, Hashable, Sendable {
  public let id: String
  public let displayName: String
  public let isAdmin: Bool

  enum CodingKeys: String, CodingKey {
    case id
    case displayName = "display_name"
    case isAdmin = "is_admin"
  }

  public init(id: String, displayName: String, isAdmin: Bool = false) {
    self.id = id
    self.displayName = displayName
    self.isAdmin = isAdmin
  }
}

public enum SpaceKind: String, Codable, Equatable, Hashable, Sendable {
  case personal
  case household
}

public enum SpaceRole: String, Codable, Equatable, Hashable, Sendable {
  case owner
  case member
}

public struct SpaceDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let kind: SpaceKind
  public let name: String
  public let timezone: String
  public let baseCurrency: String
  public let baseCurrencyLocked: Bool
  public let role: SpaceRole

  enum CodingKeys: String, CodingKey {
    case id
    case kind
    case name
    case timezone
    case baseCurrency = "base_currency"
    case baseCurrencyLocked = "base_currency_locked"
    case role
  }

  public init(
    id: String,
    kind: SpaceKind,
    name: String,
    timezone: String,
    baseCurrency: String,
    baseCurrencyLocked: Bool = false,
    role: SpaceRole = .owner
  ) {
    self.id = id
    self.kind = kind
    self.name = name
    self.timezone = timezone
    self.baseCurrency = baseCurrency
    self.baseCurrencyLocked = baseCurrencyLocked
    self.role = role
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try container.decode(String.self, forKey: .id)
    self.kind = try container.decode(SpaceKind.self, forKey: .kind)
    self.name = try container.decode(String.self, forKey: .name)
    self.timezone = try container.decode(String.self, forKey: .timezone)
    self.baseCurrency = try container.decode(String.self, forKey: .baseCurrency)
    self.role = try container.decode(SpaceRole.self, forKey: .role)
    if let boolValue = try? container.decode(Bool.self, forKey: .baseCurrencyLocked) {
      self.baseCurrencyLocked = boolValue
    } else if let intValue = try? container.decode(Int.self, forKey: .baseCurrencyLocked) {
      self.baseCurrencyLocked = intValue != 0
    } else {
      self.baseCurrencyLocked = false
    }
  }
}

public struct MobileSessionDTO: Codable, Equatable, Sendable {
  public let token: String
  public let sessionID: String
  public let sessionKind: String
  public let platform: String
  public let deviceLabel: String
  public let expiresAt: String
  public let absoluteExpiresAt: String

  enum CodingKeys: String, CodingKey {
    case token
    case sessionID = "session_id"
    case sessionKind = "session_kind"
    case platform
    case deviceLabel = "device_label"
    case expiresAt = "expires_at"
    case absoluteExpiresAt = "absolute_expires_at"
  }

  public init(
    token: String,
    sessionID: String,
    sessionKind: String = "mobile",
    platform: String = NativePlatform.current.rawValue,
    deviceLabel: String = NativePlatform.current.defaultDeviceLabel,
    expiresAt: String,
    absoluteExpiresAt: String
  ) {
    self.token = token
    self.sessionID = sessionID
    self.sessionKind = sessionKind
    self.platform = platform
    self.deviceLabel = deviceLabel
    self.expiresAt = expiresAt
    self.absoluteExpiresAt = absoluteExpiresAt
  }
}

public struct MobileLoginResponse: Codable, Equatable, Sendable {
  public let token: String
  public let sessionID: String
  public let sessionKind: String
  public let platform: String
  public let deviceLabel: String
  public let expiresAt: String
  public let absoluteExpiresAt: String
  public let totpEnabled: Bool
  public let recoveryCodeUsed: Bool
  public let remainingRecoveryCodes: Int
  public let totpDisabledByRecovery: Bool?
  public let reauthExpiresAt: String?
  public let user: UserDTO
  public let defaultSpaceID: String?
  public let spaces: [SpaceDTO]

  enum CodingKeys: String, CodingKey {
    case token
    case sessionID = "session_id"
    case sessionKind = "session_kind"
    case platform
    case deviceLabel = "device_label"
    case expiresAt = "expires_at"
    case absoluteExpiresAt = "absolute_expires_at"
    case totpEnabled = "totp_enabled"
    case recoveryCodeUsed = "recovery_code_used"
    case remainingRecoveryCodes = "remaining_recovery_codes"
    case totpDisabledByRecovery = "totp_disabled_by_recovery"
    case reauthExpiresAt = "reauth_expires_at"
    case user
    case defaultSpaceID = "default_space_id"
    case spaces
  }

  public init(
    token: String,
    sessionID: String,
    sessionKind: String = "mobile",
    platform: String = NativePlatform.current.rawValue,
    deviceLabel: String = NativePlatform.current.defaultDeviceLabel,
    expiresAt: String,
    absoluteExpiresAt: String,
    totpEnabled: Bool = false,
    recoveryCodeUsed: Bool = false,
    remainingRecoveryCodes: Int = 0,
    totpDisabledByRecovery: Bool? = nil,
    reauthExpiresAt: String? = nil,
    user: UserDTO,
    defaultSpaceID: String?,
    spaces: [SpaceDTO]
  ) {
    self.token = token
    self.sessionID = sessionID
    self.sessionKind = sessionKind
    self.platform = platform
    self.deviceLabel = deviceLabel
    self.expiresAt = expiresAt
    self.absoluteExpiresAt = absoluteExpiresAt
    self.totpEnabled = totpEnabled
    self.recoveryCodeUsed = recoveryCodeUsed
    self.remainingRecoveryCodes = remainingRecoveryCodes
    self.totpDisabledByRecovery = totpDisabledByRecovery
    self.reauthExpiresAt = reauthExpiresAt
    self.user = user
    self.defaultSpaceID = defaultSpaceID
    self.spaces = spaces
  }
}

public struct MeSessionInfoDTO: Codable, Equatable, Sendable {
  public let id: String
  public let sessionKind: String
  public let platform: String?
  public let deviceLabel: String?
  public let expiresAt: String
  public let absoluteExpiresAt: String?

  enum CodingKeys: String, CodingKey {
    case id
    case sessionKind = "session_kind"
    case platform
    case deviceLabel = "device_label"
    case expiresAt = "expires_at"
    case absoluteExpiresAt = "absolute_expires_at"
  }
}

public struct MeResponse: Codable, Equatable, Sendable {
  public let user: UserDTO
  public let defaultSpaceID: String?
  public let spaces: [SpaceDTO]
  public let totpEnabled: Bool
  public let remainingRecoveryCodes: Int
  public let reauthExpiresAt: String?
  public let damagedObjects: Int?
  public let session: MeSessionInfoDTO?

  enum CodingKeys: String, CodingKey {
    case user
    case defaultSpaceID = "default_space_id"
    case spaces
    case totpEnabled = "totp_enabled"
    case remainingRecoveryCodes = "remaining_recovery_codes"
    case reauthExpiresAt = "reauth_expires_at"
    case damagedObjects = "damaged_objects"
    case session
  }
}

public struct SessionSummaryDTO: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let sessionKind: String
  public let platform: String?
  public let deviceLabel: String?
  public let createdAt: String
  public let lastSeenAt: String?
  public let expiresAt: String
  public let absoluteExpiresAt: String?
  public let isCurrent: Bool

  enum CodingKeys: String, CodingKey {
    case id
    case sessionKind = "session_kind"
    case platform
    case deviceLabel = "device_label"
    case createdAt = "created_at"
    case lastSeenAt = "last_seen_at"
    case expiresAt = "expires_at"
    case absoluteExpiresAt = "absolute_expires_at"
    case isCurrent = "is_current"
  }

  public init(
    id: String,
    sessionKind: String,
    platform: String?,
    deviceLabel: String?,
    createdAt: String,
    lastSeenAt: String?,
    expiresAt: String,
    absoluteExpiresAt: String?,
    isCurrent: Bool
  ) {
    self.id = id
    self.sessionKind = sessionKind
    self.platform = platform
    self.deviceLabel = deviceLabel
    self.createdAt = createdAt
    self.lastSeenAt = lastSeenAt
    self.expiresAt = expiresAt
    self.absoluteExpiresAt = absoluteExpiresAt
    self.isCurrent = isCurrent
  }

  public var displayTitle: String {
    if let deviceLabel, !deviceLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return deviceLabel
    }
    switch platform {
    case "ios": return "iOS 设备"
    case "macos": return "macOS 设备"
    case "web": return "Web 浏览器"
    default: return sessionKind == "mobile" ? "原生客户端" : "Web 浏览器"
    }
  }

  public var platformIconName: String {
    switch platform {
    case "ios": return "iphone"
    case "macos": return "laptopcomputer"
    default: return "globe"
    }
  }
}

public struct SessionListResponse: Codable, Equatable, Sendable {
  public let sessions: [SessionSummaryDTO]
}

public struct ReauthRequest: Codable, Equatable, Sendable {
  public let password: String

  public init(password: String) {
    self.password = password
  }
}

public struct ReauthResponse: Codable, Equatable, Sendable {
  public let reauthed: Bool
  public let reauthExpiresAt: String
  public let reauthWindowSeconds: Int

  enum CodingKeys: String, CodingKey {
    case reauthed
    case reauthExpiresAt = "reauth_expires_at"
    case reauthWindowSeconds = "reauth_window_seconds"
  }

  public init(reauthed: Bool = true, reauthExpiresAt: String, reauthWindowSeconds: Int = 600) {
    self.reauthed = reauthed
    self.reauthExpiresAt = reauthExpiresAt
    self.reauthWindowSeconds = reauthWindowSeconds
  }
}

public struct OkResponse: Codable, Equatable, Sendable {
  public let ok: Bool
}
