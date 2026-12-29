import Foundation

public enum QuickLookTempStoreError: Error, Equatable, Sendable {
  case stalePreviewGeneration
}

/// Thread-safe synchronous generation counter shared by `QuickLookTempStore` so `onDisappear`,
/// privacy lock, space switch, and logout invalidate in-flight preview writes immediately without
/// an async actor hop race (P1-2 + P1-7).
private final class QuickLookGenerationCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var value: UInt64 = 0

  func advance() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    value &+= 1
    return value
  }

  func current() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

/// Isolated temporary file manager for QuickLook attachment previews.
/// Path layout: `<tmp>/ledger-quicklook/gen-<sessionGen>/<attachmentID>/<sanitizedFilename>`.
/// Enforces `0600` permissions, excluded from backup, preview-generation guard against late download
/// recreation (P1-7 / P1-2), and immediate synchronous invalidation + cleanup on view disappear,
/// account/space switch, logout, privacy lock, 401, and cold start.
public actor QuickLookTempStore {
  public let baseDirectory: URL
  private nonisolated let generationCounter = QuickLookGenerationCounter()

  public static func defaultBaseDirectory() -> URL {
    FileManager.default.temporaryDirectory
      .appendingPathComponent("ledger-quicklook", isDirectory: true)
  }

  public init(baseDirectory: URL = QuickLookTempStore.defaultBaseDirectory()) {
    self.baseDirectory = baseDirectory
  }

  /// Synchronously advances and returns the active preview generation token without an actor hop.
  public nonisolated func beginPreviewGenerationSynchronously() -> UInt64 {
    generationCounter.advance()
  }

  /// Synchronously reads the active preview generation token without an actor hop.
  public nonisolated func activePreviewGenerationSynchronously() -> UInt64 {
    generationCounter.current()
  }

  /// Synchronously advances the preview generation AND wipes all temp files on the calling thread,
  /// closing the race window between view disappear / lock and in-flight downloads.
  @discardableResult
  public nonisolated func invalidateAndClearSynchronously() -> UInt64 {
    let next = generationCounter.advance()
    Self.clearAllSynchronously(baseDirectory: baseDirectory)
    return next
  }

  /// Advances and returns the active preview generation token for a new preview download.
  public func beginPreviewGeneration() -> UInt64 {
    generationCounter.advance()
  }

  public func activePreviewGeneration() -> UInt64 {
    generationCounter.current()
  }

  /// Advances the preview generation without writing, invalidating any in-flight downloads.
  @discardableResult
  public func invalidatePreviewGeneration() -> UInt64 {
    generationCounter.advance()
  }

  /// Writes downloaded attachment bytes to an isolated preview file with `0600` permissions.
  /// Checks `previewGeneration` BOTH before and after disk write; if invalidated mid-write,
  /// deletes the newly written file immediately and throws `stalePreviewGeneration`.
  public func writePreviewFile(
    data: Data,
    attachmentID: String,
    filename: String,
    sessionGen: UInt64,
    previewGeneration: UInt64? = nil
  ) throws -> URL {
    if let previewGeneration, previewGeneration != generationCounter.current() {
      throw QuickLookTempStoreError.stalePreviewGeneration
    }

    let safeAttachment = Self.sanitizeComponent(attachmentID, fallback: "attachment")
    let safeFilename = Self.sanitizeComponent(filename, fallback: "preview.bin")
    let dir = baseDirectory
      .appendingPathComponent("gen-\(sessionGen)", isDirectory: true)
      .appendingPathComponent(safeAttachment, isDirectory: true)

    let fm = FileManager.default
    try fm.createDirectory(
      at: dir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: NSNumber(value: 0o700)]
    )
    let fileURL = dir.appendingPathComponent(safeFilename, isDirectory: false)
    #if os(iOS)
    try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUnlessOpen])
    #else
    try data.write(to: fileURL, options: [.atomic])
    #endif
    try fm.setAttributes([.posixPermissions: NSNumber(value: 0o600)], ofItemAtPath: fileURL.path)

    var mutableURL = fileURL
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)

    // Re-check generation AFTER disk write: if invalidated while writing, remove immediately!
    if let previewGeneration, previewGeneration != generationCounter.current() {
      try? fm.removeItem(at: fileURL)
      try? fm.removeItem(at: dir)
      throw QuickLookTempStoreError.stalePreviewGeneration
    }

    return fileURL
  }

  /// Invalidates in-flight preview downloads and immediately wipes preview temp files for a session generation.
  public func clearSession(sessionGen: UInt64) {
    _ = generationCounter.advance()
    let dir = baseDirectory.appendingPathComponent("gen-\(sessionGen)", isDirectory: true)
    try? FileManager.default.removeItem(at: dir)
  }

  /// Invalidates in-flight preview downloads and immediately wipes all preview temp files.
  public func clearAll() {
    _ = generationCounter.advance()
    try? FileManager.default.removeItem(at: baseDirectory)
  }

  /// Synchronous non-actor cleanup helper for cold start or `onDisappear` teardown.
  public nonisolated static func clearAllSynchronously(baseDirectory: URL = QuickLookTempStore.defaultBaseDirectory()) {
    try? FileManager.default.removeItem(at: baseDirectory)
  }

  public static func sanitizeComponent(_ raw: String, fallback: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let filteredScalars = trimmed.unicodeScalars.filter { scalar in
      scalar.value >= 0x20 && scalar.value != 0x7F && scalar != "/" && scalar != "\\"
    }
    let cleaned = String(String.UnicodeScalarView(filteredScalars))
      .replacingOccurrences(of: "..", with: "_")
    guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else {
      return fallback
    }
    return String(cleaned.prefix(120))
  }
}
