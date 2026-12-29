import Foundation

/// RFC 7578 `multipart/form-data` payload builder for `/api/web/files`.
public enum MultipartBuilder: Sendable {
  public struct BuiltPayload: Sendable {
    public let contentType: String
    public let body: Data
  }

  public static func buildAttachmentUpload(
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String,
    filename: String,
    mimeType: String,
    fileData: Data,
    boundary: String = "LedgerBoundary-\(UUID().uuidString)"
  ) -> BuiltPayload {
    var body = Data()
    let crlf = "\r\n"

    func appendField(name: String, value: String) {
      body.append(Data("--\(boundary)\(crlf)".utf8))
      body.append(Data("Content-Disposition: form-data; name=\"\(name)\"\(crlf)\(crlf)".utf8))
      body.append(Data("\(value)\(crlf)".utf8))
    }

    appendField(name: "space_id", value: spaceID)
    appendField(name: "target_type", value: targetType.rawValue)
    appendField(name: "target_id", value: targetID)
    appendField(name: "filename", value: sanitizeHeaderValue(filename))
    appendField(name: "mime_type", value: sanitizeHeaderValue(mimeType))

    let safeName = sanitizeHeaderValue(filename)
    body.append(Data("--\(boundary)\(crlf)".utf8))
    body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\(crlf)".utf8))
    body.append(Data("Content-Type: \(sanitizeHeaderValue(mimeType))\(crlf)\(crlf)".utf8))
    body.append(fileData)
    body.append(Data("\(crlf)--\(boundary)--\(crlf)".utf8))

    return BuiltPayload(
      contentType: "multipart/form-data; boundary=\(boundary)",
      body: body
    )
  }

  private static func sanitizeHeaderValue(_ raw: String) -> String {
    raw
      .replacingOccurrences(of: "\"", with: "_")
      .replacingOccurrences(of: "\r", with: "")
      .replacingOccurrences(of: "\n", with: "")
  }
}
