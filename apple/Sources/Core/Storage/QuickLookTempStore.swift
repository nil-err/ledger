import Foundation

public enum QuickLookTempStoreError: Error, Equatable, Sendable {
  case stalePreviewGeneration
}

/// Isolated temporary file manager for QuickLook attachment previews.
/// Path layout: `<tmp>/ledger-quicklook/gen-<sessionGen>/<attachmentID>/<sanitizedFilename>`.
/// Enforces `0600` permissions, excluded from backup, preview-generation guard against late download
/// recreation (P1-7), and immediate cleanup on view disappear, account/space switch, logout, 401, and cold start.
public actor QuickLookTempStore {
  public let baseDirectory: URL
  private var currentPreviewGeneration: UInt64 = 0

  public static func defaultBaseDirectory() -> URL {
    FileManager.default.temporaryDirectory
      .appendingPathComponent("ledger-quicklook", isDirectory: true)
  }

  public init(baseDirectory: URL = QuickLookTempStore.defaultBaseDirectory()) {
    self.baseDirectory = baseDirectory
  }

  /// Advances and returns the active preview generation token for a new preview download.
  public func beginPreviewGeneration() -> UInt64 {
    currentPreviewGeneration &+= 1
    return currentPreviewGeneration
  }

  public func activePreviewGeneration() -> UInt64 {
    currentPreviewGeneration
  }

  /// Advances the preview generation without writing, invalidating any in-flight downloads.
  @discardableResult
  public func invalidatePreviewGeneration() -> UInt64 {
    currentPreviewGeneration &+= 1
    return currentPreviewGeneration
  }

  /// Writes downloaded attachment bytes to an isolated preview file with `0600` permissions.
  /// If `previewGeneration` is supplied and no longer matches `currentPreviewGeneration`, throws
  /// `stalePreviewGeneration` without writing anything to disk (P1-7).
  public func writePreviewFile(
    data: Data,
    attachmentID: String,
    filename: String,
    sessionGen: UInt64,
    previewGeneration: UInt64? = nil
  ) throws -> URL {
    if let previewGeneration, previewGeneration != currentPreviewGeneration {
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
    return fileURL
  }

  /// Invalidates in-flight preview downloads and immediately wipes preview temp files for a session generation.
  public func clearSession(sessionGen: UInt64) {
    currentPreviewGeneration &+= 1
    let dir = baseDirectory.appendingPathComponent("gen-\(sessionGen)", isDirectory: true)
    try? FileManager.default.removeItem(at: dir)
  }

  /// Invalidates in-flight preview downloads and immediately wipes all preview temp files.
  public func clearAll() {
    currentPreviewGeneration &+= 1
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
