import Foundation

public enum BoundedFileReadError: Error, LocalizedError, Equatable, Sendable {
  case fileTooLarge(limitBytes: Int)
  case emptyFile
  case unreadable(String)

  public var errorDescription: String? {
    switch self {
    case .fileTooLarge(let limitBytes):
      let limitText = ByteCountFormatter.string(fromByteCount: Int64(limitBytes), countStyle: .file)
      return "文件超过 \(limitText) 大小上限，已拒绝读取。"
    case .emptyFile:
      return "文件内容为空。"
    case .unreadable(let detail):
      return "无法读取文件：\(detail)"
    }
  }
}

/// Safe bounded file reader that pre-checks filesystem metadata size AND streams via `FileHandle`
/// in chunks capped at `maxBytes + 1`, preventing unbounded `Data(contentsOf:)` memory spikes / OOM.
public enum BoundedFileReader: Sendable {
  private static let chunkSize = 256 * 1024

  public static func readData(
    at url: URL,
    maxBytes: Int,
    allowEmpty: Bool = false
  ) throws -> Data {
    precondition(maxBytes > 0, "maxBytes must be positive")

    // Fast-path pre-check: reject oversized regular files before opening or allocating buffers.
    if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
       let fileSize = values.fileSize,
       fileSize > maxBytes {
      throw BoundedFileReadError.fileTooLarge(limitBytes: maxBytes)
    }

    let handle: FileHandle
    do {
      handle = try FileHandle(forReadingFrom: url)
    } catch {
      throw BoundedFileReadError.unreadable(error.localizedDescription)
    }
    defer { try? handle.close() }

    // Stream with strict hard cap `maxBytes + 1` (covers pipes, cloud files, or files growing during read).
    var result = Data()
    let hardCeiling = maxBytes + 1
    while result.count < hardCeiling {
      let remaining = hardCeiling - result.count
      let toRead = min(chunkSize, remaining)
      let chunk: Data?
      do {
        chunk = try handle.read(upToCount: toRead)
      } catch {
        throw BoundedFileReadError.unreadable(error.localizedDescription)
      }
      guard let chunk, !chunk.isEmpty else {
        break
      }
      result.append(chunk)
      if result.count > maxBytes {
        throw BoundedFileReadError.fileTooLarge(limitBytes: maxBytes)
      }
    }

    if !allowEmpty && result.isEmpty {
      throw BoundedFileReadError.emptyFile
    }
    return result
  }
}
