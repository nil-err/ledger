import Foundation

public enum AttachmentTargetType: String, Codable, Sendable {
  case payment
  case order
  case orderItem = "order_item"
  case reimbursement
  case fixedAsset = "fixed_asset"
}

public struct AttachmentDTO: Codable, Equatable, Hashable, Identifiable, Sendable {
  public let id: String
  public let spaceID: String
  public let filename: String
  public let mimeType: String
  public let sizeBytes: Int64
  public let sha256: String
  public let uploadedByUserID: String
  public let createdAt: String

  enum CodingKeys: String, CodingKey {
    case id
    case spaceID = "space_id"
    case filename
    case mimeType = "mime_type"
    case sizeBytes = "size_bytes"
    case sha256
    case uploadedByUserID = "uploaded_by_user_id"
    case createdAt = "created_at"
  }

  public var symbolName: String {
    if mimeType == "application/pdf" {
      return "doc.richtext"
    }
    if mimeType.hasPrefix("image/") {
      return "photo"
    }
    return "paperclip"
  }

  public var formattedSize: String {
    ByteCountFormatter.string(fromByteCount: sizeBytes, countStyle: .file)
  }
}

public struct ListAttachmentsResponse: Codable, Equatable, Sendable {
  public let spaceID: String
  public let targetType: AttachmentTargetType
  public let targetID: String
  public let attachments: [AttachmentDTO]

  enum CodingKeys: String, CodingKey {
    case spaceID = "space_id"
    case targetType = "target_type"
    case targetID = "target_id"
    case attachments
  }
}

public struct UploadAttachmentResponse: Codable, Equatable, Sendable {
  public let file: AttachmentDTO
}

public struct DeleteAttachmentResponse: Codable, Equatable, Sendable {
  public let deletedFileID: String
  public let spaceID: String
  public let objectDeleted: Bool

  enum CodingKeys: String, CodingKey {
    case deletedFileID = "deleted_file_id"
    case spaceID = "space_id"
    case objectDeleted = "object_deleted"
  }
}

public struct PendingUploadAttachment: Identifiable, Equatable, Sendable {
  public let id: UUID
  public let filename: String
  public let mimeType: String
  public let data: Data

  public static let maxSizeBytes = 20 * 1024 * 1024 // 20 MiB matching server MAX_ATTACHMENT_BYTES

  public static let allowedMimeTypes: Set<String> = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
    "application/pdf",
  ]

  public init(id: UUID = UUID(), filename: String, mimeType: String, data: Data) {
    self.id = id
    self.filename = filename
    self.mimeType = mimeType
    self.data = data
  }

  public var formattedSize: String {
    ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file)
  }

  public static func inferMimeType(filename: String, declared: String? = nil) -> String? {
    if let declared {
      let clean = declared.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
      if allowedMimeTypes.contains(clean) {
        return clean
      }
    }
    let lower = filename.lowercased()
    if lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") { return "image/jpeg" }
    if lower.hasSuffix(".png") { return "image/png" }
    if lower.hasSuffix(".webp") { return "image/webp" }
    if lower.hasSuffix(".heic") { return "image/heic" }
    if lower.hasSuffix(".heif") { return "image/heif" }
    if lower.hasSuffix(".pdf") { return "application/pdf" }
    return nil
  }
}
