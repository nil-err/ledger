import Foundation

/// Structured error representation covering RFC 9457 (`application/problem+json`),
/// legacy `{ error, code, details }` payloads, local validation, and transport failures.
public enum LedgerAPIError: Error, LocalizedError, Equatable, Sendable {
  case invalidOrigin(OriginValidationError)
  case crossOriginTokenMismatch(expected: String, actual: String)
  case sessionScopeChanged
  case networkError(message: String, isOffline: Bool)
  case invalidResponse
  case decodingFailed(String)
  case serverError(ServerErrorPayload)

  public struct ServerErrorPayload: Equatable, Sendable {
    public let statusCode: Int
    public let code: String
    public let title: String?
    public let detail: String?
    public let requestID: String?
    public let totpRequired: Bool
    public let reason: String?
    public let reauthWindowSeconds: Int?
    public let retryAfterSeconds: Int?

    public init(
      statusCode: Int,
      code: String,
      title: String? = nil,
      detail: String? = nil,
      requestID: String? = nil,
      totpRequired: Bool = false,
      reason: String? = nil,
      reauthWindowSeconds: Int? = nil,
      retryAfterSeconds: Int? = nil
    ) {
      self.statusCode = statusCode
      self.code = code
      self.title = title
      self.detail = detail
      self.requestID = requestID
      self.totpRequired = totpRequired
      self.reason = reason
      self.reauthWindowSeconds = reauthWindowSeconds
      self.retryAfterSeconds = retryAfterSeconds
    }
  }

  // MARK: - Semantic Classification (Red-Team C1 Strict Separation)

  /// True ONLY when `401 totp_required` is returned after password matched. Never triggers logout.
  public var isTotpRequired: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 401 && (payload.code == "totp_required" || (payload.totpRequired && payload.code != "totp_invalid"))
    }
    return false
  }

  /// True ONLY when `401 totp_invalid` is returned. Stays on login screen.
  public var isTotpInvalid: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 401 && payload.code == "totp_invalid"
    }
    return false
  }

  /// True ONLY when the active session token itself is expired or revoked (`401`).
  /// Strictly excludes `totp_required`, `totp_invalid`, and `invalid_credentials` (e.g. wrong password in login/reauth).
  public var isSessionInvalidated: Bool {
    if case .serverError(let payload) = self {
      guard payload.statusCode == 401 else { return false }
      return [
        "session_expired",
        "session_required",
        "session_invalid",
        "native_session_invalid",
      ].contains(payload.code)
    }
    return false
  }

  /// True ONLY for `403 reauth_required`. Pauses sensitive action without logging out.
  public var isReauthRequired: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 403 && payload.code == "reauth_required"
    }
    return false
  }

  /// True for transient transport / 5xx failures where read-only snapshot & Outbox must be preserved.
  public var isTransientNetworkOrServerFailure: Bool {
    switch self {
    case .networkError:
      return true
    case .serverError(let payload):
      return payload.statusCode >= 500 || payload.statusCode == 408
    default:
      return false
    }
  }

  /// True when an Outbox submission must stop the queue for human attention
  /// (space changed, membership lost, idempotency conflict, validation error).
  public var stopsOutboxQueueForAttention: Bool {
    guard case .serverError(let payload) = self else { return false }
    if payload.statusCode == 409 { return true }
    if payload.statusCode == 403 && !isReauthRequired { return true }
    if payload.statusCode == 400 || payload.statusCode == 404 || payload.statusCode == 422 {
      return true
    }
    return false
  }

  public var retryAfterSeconds: Int? {
    if case .serverError(let payload) = self, payload.statusCode == 429 {
      return payload.retryAfterSeconds ?? 60
    }
    return nil
  }

  public var serverCode: String? {
    if case .serverError(let payload) = self {
      return payload.code
    }
    return nil
  }

  public var errorDescription: String? {
    switch self {
    case .invalidOrigin(let err):
      return err.localizedDescription
    case .crossOriginTokenMismatch:
      return "请求地址与当前登录服务器不一致，已拒绝发送凭据。"
    case .sessionScopeChanged:
      return "登录账号或服务器已切换，已取消原会话的在途请求。"
    case .networkError(_, let isOffline):
      return isOffline ? "当前网络不可用，请检查连接后重试。" : "网络连接异常，请稍后重试。"
    case .invalidResponse:
      return "服务端返回了无法识别的响应。"
    case .decodingFailed:
      return "响应数据格式与客户端版本不匹配。"
    case .serverError(let payload):
      return Self.localizedMessage(for: payload)
    }
  }

  public static func localizedMessage(for payload: ServerErrorPayload) -> String {
    switch payload.code {
    case "invalid_credentials":
      return "用户名或密码不正确。"
    case "totp_required":
      return "请输入两步验证码或一次性恢复码。"
    case "totp_invalid":
      return "两步验证码无效或已被使用，请等待下一组后重试。"
    case "session_expired", "session_required", "session_invalid", "native_session_invalid":
      return payload.reason == "revoked"
        ? "当前设备会话已被撤销，请重新登录。"
        : "登录会话已过期，请重新登录。"
    case "reauth_required":
      return "此敏感操作需要先验证当前密码（10 分钟内有效）。"
    case "try_later", "rate_limited", "login_locked":
      if let seconds = payload.retryAfterSeconds, seconds > 0 {
        return "尝试过于频繁，请在 \(seconds) 秒后重试。"
      }
      return "尝试过于频繁，请稍后重试。"
    case "bootstrap_required":
      return "该服务器尚未完成首次管理员初始化，请先在网页端完成建库。"
    case "web_session_required":
      return "此管理操作仅支持在网页端执行。"
    case "credential_not_allowed":
      return "当前凭据类型无权访问此接口。"
    case "space_access_required", "space_access_changed":
      return "当前账号已失去该空间访问或写入权限，请核对空间成员状态。"
    case "idempotency_conflict":
      return "该幂等键已对应不同内容的记录，请核对后再操作。"
    case "idempotency_forbidden":
      return "幂等记录归属冲突，请检查账号或空间后核对。"
    case "file_too_large", "request_too_large":
      return "上传文件超出大小限制（单文件最大 20 MiB）。"
    case "unsupported_mime_type", "invalid_file_content", "mime_magic_mismatch":
      return "仅支持 JPEG、PNG、WebP、HEIC/HEIF 图片或 PDF 文件。"
    case "space_storage_quota_exceeded":
      return "当前空间附件存储配额已满。"
    case "session_not_found":
      return "目标会话不存在或已被撤销。"
    case "invalid_amount":
      return "金额必须为有效的整数分且大于 0。"
    case "same_transfer_account":
      return "转出账户与转入账户不能相同。"
    default:
      if payload.statusCode >= 500 {
        return "服务端暂时不可用，请稍后重试。"
      }
      return "请求失败（\(payload.code)）。"
    }
  }

  /// Parses either RFC 9457 (`application/problem+json`) or legacy `{ error, code, details }` JSON.
  public static func parseServerError(
    statusCode: Int,
    data: Data,
    headers: [String: String]
  ) -> LedgerAPIError {
    var retryAfter: Int?
    for (k, v) in headers where k.lowercased() == "retry-after" {
      retryAfter = Int(v.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return .serverError(
        ServerErrorPayload(
          statusCode: statusCode,
          code: "http_\(statusCode)",
          retryAfterSeconds: retryAfter
        )
      )
    }

    let code = (json["code"] as? String)
      ?? (json["error"] as? String)
      ?? "http_\(statusCode)"
    let title = json["title"] as? String
    let detail = json["detail"] as? String
    let requestID = json["request_id"] as? String
    let details = json["details"] as? [String: Any]

    let totpRequired = (details?["totp_required"] as? Bool)
      ?? (json["totp_required"] as? Bool)
      ?? (code == "totp_required")
    let reason = details?["reason"] as? String
    let reauthWindow = details?["reauth_window_seconds"] as? Int
    let detailsRetryAfter = details?["retry_after_seconds"] as? Int

    return .serverError(
      ServerErrorPayload(
        statusCode: statusCode,
        code: code,
        title: title,
        detail: detail,
        requestID: requestID,
        totpRequired: totpRequired,
        reason: reason,
        reauthWindowSeconds: reauthWindow,
        retryAfterSeconds: retryAfter ?? detailsRetryAfter
      )
    )
  }
}
