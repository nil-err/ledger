import Foundation

/// Partition identity for subject-isolated caches and offline Outbox drafts.
public struct SubjectPartition: Codable, Equatable, Hashable, Sendable {
  public let origin: String
  public let originHash: String
  public let userID: String
  public let userHash: String

  public init(origin: String, userID: String) {
    self.origin = origin
    self.originHash = OriginNormalizer.sha256HexPrefix(origin, byteCount: 8)
    self.userID = userID
    self.userHash = OriginNormalizer.sha256HexPrefix(userID, byteCount: 8)
  }
}

/// Captures `(origin, userId, sessionGen)` for every authenticated network request & snapshot write.
/// Enforces Red-Team C1 isolation so stale 401s or late responses can never pollute or log out a newer session.
/// Note: `sessionGen` identifies the logical login session and remains stable across silent 7-day token rotations;
/// `tokenVersion` on `RequestCredentials` / `ActiveSession` isolates stale-token 401s during rotation (P1-1).
public struct SessionScope: Equatable, Hashable, Sendable {
  public let partition: SubjectPartition
  public let sessionGen: UInt64

  public var origin: String { partition.origin }
  public var originHash: String { partition.originHash }
  public var userID: String { partition.userID }
  public var userHash: String { partition.userHash }

  public init(origin: String, userID: String, sessionGen: UInt64) {
    self.partition = SubjectPartition(origin: origin, userID: userID)
    self.sessionGen = sessionGen
  }
}

/// Keychain-persisted Layer 2 native session (`ldg_app_`), strongly bound to normalized `serverOrigin`.
public struct StoredNativeSession: Codable, Equatable, Sendable {
  public let serverOrigin: String
  public let token: String
  public let sessionID: String
  public let userID: String
  public let displayName: String
  public let isAdmin: Bool
  public let issuedAt: Date
  public let expiresAt: Date
  public let absoluteExpiresAt: Date
  public let defaultSpaceID: String?
  public let spaces: [SpaceDTO]

  public init(
    serverOrigin: String,
    token: String,
    sessionID: String,
    userID: String,
    displayName: String,
    isAdmin: Bool = false,
    issuedAt: Date,
    expiresAt: Date,
    absoluteExpiresAt: Date,
    defaultSpaceID: String? = nil,
    spaces: [SpaceDTO] = []
  ) {
    self.serverOrigin = serverOrigin
    self.token = token
    self.sessionID = sessionID
    self.userID = userID
    self.displayName = displayName
    self.isAdmin = isAdmin
    self.issuedAt = issuedAt
    self.expiresAt = min(expiresAt, absoluteExpiresAt)
    self.absoluteExpiresAt = absoluteExpiresAt
    self.defaultSpaceID = defaultSpaceID
    self.spaces = spaces
  }

  public var partition: SubjectPartition {
    SubjectPartition(origin: serverOrigin, userID: userID)
  }

  /// True when the token was issued at least 7 days ago and has not yet hit its 90-day absolute cap.
  public func needsSilentRefresh(now: Date) -> Bool {
    let sevenDays: TimeInterval = 7 * 24 * 60 * 60
    return now.timeIntervalSince(issuedAt) >= sevenDays && now < absoluteExpiresAt
  }
}
