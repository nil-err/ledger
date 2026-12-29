import Foundation

public struct SnapshotEnvelope<T: Codable & Sendable>: Codable, Sendable {
  public let schemaVersion: Int
  public let origin: String
  public let userID: String
  public let spaceID: String
  public let cachedAt: Date
  public let payload: T

  public init(
    schemaVersion: Int,
    origin: String,
    userID: String,
    spaceID: String,
    cachedAt: Date,
    payload: T
  ) {
    self.schemaVersion = schemaVersion
    self.origin = origin
    self.userID = userID
    self.spaceID = spaceID
    self.cachedAt = cachedAt
    self.payload = payload
  }
}

public struct OverviewCachePayload: Codable, Equatable, Sendable {
  public let summary: SpendingSummaryDTO
  public let firstPage: QueryLedgerResponse
  public let reviewCount: ReviewQueueCountDTO?

  public init(
    summary: SpendingSummaryDTO,
    firstPage: QueryLedgerResponse,
    reviewCount: ReviewQueueCountDTO? = nil
  ) {
    self.summary = summary
    self.firstPage = firstPage
    self.reviewCount = reviewCount
  }
}

/// Subject- and generation-isolated read-only snapshot store (`Library/Caches/LedgerSnapshots`).
/// Enforces Red-Team C1:
/// 1. Physical partition `<originHash>/<userHash>/<spaceId>/` prevents same-space cross-user leaks.
/// 2. Tracks `activeScope: SessionScope?`; refuses any late write whose `scope != activeScope`.
/// 3. Verifies embedded `(origin, userID, spaceID, schemaVersion)` on read; corrupt/mismatched data self-heals.
/// 4. Atomic wipe of subject read-only cache on logout or current-gen 401 (never touches OfflineOutboxStore).
public actor SnapshotStore {
  public static let currentSchemaVersion = 1

  public let baseDirectory: URL
  private var activeScope: SessionScope?

  public static func defaultBaseDirectory() -> URL {
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
    return caches.appendingPathComponent("LedgerSnapshots", isDirectory: true)
  }

  public init(baseDirectory: URL = SnapshotStore.defaultBaseDirectory()) {
    self.baseDirectory = baseDirectory
  }

  /// Updates the sole authorized `(origin, userID, sessionGen)` allowed to read or write snapshots.
  /// Must be called BEFORE switching accounts or invalidating a session.
  public func setActiveScope(_ scope: SessionScope?) {
    self.activeScope = scope
  }

  public func currentActiveScope() -> SessionScope? {
    activeScope
  }

  /// Saves a read-only snapshot atomically ONLY if `scope` still matches `activeScope`.
  /// Returns `true` if persisted, `false` if discarded as stale (C1 protection).
  @discardableResult
  public func save<T: Codable & Sendable>(
    _ payload: T,
    name: String,
    spaceID: String,
    scope: SessionScope,
    now: Date = Date()
  ) -> Bool {
    guard activeScope == scope else {
      return false
    }

    let envelope = SnapshotEnvelope(
      schemaVersion: Self.currentSchemaVersion,
      origin: scope.origin,
      userID: scope.userID,
      spaceID: spaceID,
      cachedAt: now,
      payload: payload
    )

    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    guard let data = try? encoder.encode(envelope) else {
      return false
    }

    // Re-check right before touching disk.
    guard activeScope == scope else {
      return false
    }

    let dir = spaceDirectory(for: scope.partition, spaceID: spaceID)
    do {
      try ensureSecureDirectory(dir)
      let fileURL = dir.appendingPathComponent(sanitizedFilename(name), isDirectory: false)
      try writeSecureAtomic(data: data, to: fileURL)
      return true
    } catch {
      return false
    }
  }

  /// Loads a read-only snapshot ONLY if `scope` matches `activeScope` AND the on-disk envelope matches
  /// `(origin, userID, spaceID, schemaVersion)`.
  public func load<T: Codable & Sendable>(
    _ type: T.Type,
    name: String,
    spaceID: String,
    scope: SessionScope
  ) -> SnapshotEnvelope<T>? {
    guard activeScope == scope else {
      return nil
    }

    let fileURL = spaceDirectory(for: scope.partition, spaceID: spaceID)
      .appendingPathComponent(sanitizedFilename(name), isDirectory: false)
    guard let data = try? Data(contentsOf: fileURL) else {
      return nil
    }

    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    guard let envelope = try? decoder.decode(SnapshotEnvelope<T>.self, from: data) else {
      try? FileManager.default.removeItem(at: fileURL)
      return nil
    }

    guard envelope.schemaVersion == Self.currentSchemaVersion,
          envelope.origin == scope.origin,
          envelope.userID == scope.userID,
          envelope.spaceID == spaceID
    else {
      try? FileManager.default.removeItem(at: fileURL)
      return nil
    }

    return envelope
  }

  /// Atomically removes all read-only snapshots for a single `(origin, userID)` subject.
  public func clearSubject(_ partition: SubjectPartition) {
    let dir = subjectDirectory(for: partition)
    try? FileManager.default.removeItem(at: dir)
  }

  /// Removes all read-only snapshots across all subjects/origins.
  public func clearAll() {
    try? FileManager.default.removeItem(at: baseDirectory)
  }

  public func totalSizeBytes() -> Int64 {
    let fm = FileManager.default
    guard let enumerator = fm.enumerator(
      at: baseDirectory,
      includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else {
      return 0
    }
    var total: Int64 = 0
    for case let url as URL in enumerator {
      if let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
         values.isRegularFile == true,
         let size = values.fileSize {
        total += Int64(size)
      }
    }
    return total
  }

  public func subjectDirectory(for partition: SubjectPartition) -> URL {
    baseDirectory
      .appendingPathComponent(partition.originHash, isDirectory: true)
      .appendingPathComponent(partition.userHash, isDirectory: true)
  }

  public func spaceDirectory(for partition: SubjectPartition, spaceID: String) -> URL {
    let spaceHash = OriginNormalizer.sha256HexPrefix(spaceID, byteCount: 8)
    return subjectDirectory(for: partition)
      .appendingPathComponent(spaceHash, isDirectory: true)
  }

  private func sanitizedFilename(_ name: String) -> String {
    let cleaned = name.replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: "..", with: "_")
    return cleaned.hasSuffix(".json") ? cleaned : "\(cleaned).json"
  }

  private func ensureSecureDirectory(_ url: URL) throws {
    let fm = FileManager.default
    if !fm.fileExists(atPath: url.path) {
      try fm.createDirectory(
        at: url,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: NSNumber(value: 0o700)]
      )
    }
    var mutableURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }

  private func writeSecureAtomic(data: Data, to fileURL: URL) throws {
    #if os(iOS)
    try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    #else
    try data.write(to: fileURL, options: [.atomic])
    #endif
    try? FileManager.default.setAttributes(
      [.posixPermissions: NSNumber(value: 0o600)],
      ofItemAtPath: fileURL.path
    )
    var mutableURL = fileURL
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }
}
