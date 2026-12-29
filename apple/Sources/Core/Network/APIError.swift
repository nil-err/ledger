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

  /// True when server rejected due to HTTP 409 conflict. Never treated as session invalidation.
  public var isConflict: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 409
    }
    return false
  }

  /// True for `409 monthly_preview_changed`.
  public var isMonthlyPreviewChanged: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 409 && payload.code == "monthly_preview_changed"
    }
    return false
  }

  /// True for `409` optimistic-lock conflicts in Review Queue.
  public var isReviewOptimisticConflict: Bool {
    if case .serverError(let payload) = self {
      guard payload.statusCode == 409 else { return false }
      return [
        "review_write_conflict",
        "payment_version_changed",
        "source_conflict_changed",
        "refund_write_conflict",
        "income_write_conflict",
      ].contains(payload.code)
    }
    return false
  }

  /// True for `409 reimbursement_write_conflict`.
  public var isReimbursementOptimisticConflict: Bool {
    if case .serverError(let payload) = self {
      return payload.statusCode == 409 && payload.code == "reimbursement_write_conflict"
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
    case "review_write_conflict", "payment_version_changed", "source_conflict_changed", "refund_write_conflict", "income_write_conflict":
      return "目标记录已被其他端修改（乐观锁冲突），已刷新最新数据，请核对后再操作。"
    case "frozen_allocation_requires_explicit_adjustment", "adjust_frozen_allocation_required":
      return "该消费明细的分摊额已冻结，需使用显式分摊调整并填写原因。"
    case "payment_funding_incomplete":
      return "该付款尚未补齐资金账户，无法直接确认已核平。"
    case "estimated_items_must_be_resolved_first":
      return "所属付款仍包含估算明细，请先核对明细后再确认整笔付款。"
    case "import_storage_unavailable":
      return "服务端未启用账单原件存储，请联系管理员检查配置。"
    case "import_original_missing":
      return "缺少账单原件，请重新选择原文件上传。"
    case "import_digest_mismatch":
      return "账单原件 SHA-256 校验不一致，请核对原文件。"
    case "import_chunks_missing":
      return "账单分片不完整，请使用原文件和相同映射续传。"
    case "import_batch_not_found":
      return "未找到该导入批次，可能已被删除或不属于当前空间。"
    case "import_batch_not_draft", "import_batch_not_committable":
      return "当前批次状态不支持该操作，请刷新批次状态。"
    case "import_batch_not_rollbackable":
      return "已提交或已撤销的批次不可再回滚。"
    case "import_rollback_conflict":
      return "该草稿批次存在外部关联或人工修改，无法撤销。"
    case "import_commit_in_progress":
      return "当前空间有账单批次正在提交，请先完成后再试。"
    case "asset_already_disposed":
      return "该固定资产已标记处置，持有天数已定格且不可重复处置。"
    case "fixed_asset_not_found":
      return "未找到该固定资产。"
    case "invalid_disposed_on":
      return "处置日期不能早于购入日期。"
    case "asset_sale_category_required":
      return "请先选择或创建二手出售/闲置变现收入分类。"
    case "consumable_not_found":
      return "未找到该日用消耗品。"
    case "consumable_already_open":
      return "该消耗品当前已有开封在用件，请先标记「已用完」。"
    case "consumable_out_of_stock":
      return "未开封库存为 0，请先补录库存再开封。"
    case "consumable_not_open":
      return "当前没有开封在用件，无需标记已用完。"
    case "invalid_consumable_status":
      return "消耗品当前状态不允许执行此操作。"
    case "invalid_consumable_date":
      return "操作日期无效或早于上次开封/用完日期。"
    case "consumable_purchase_unavailable":
      return "该采购明细已被认领或不可认领。"
    case "invalid_monthly_evidence":
      return "月度凭证格式无效，请检查来源、币种与金额（最多两位小数）。"
    case "monthly_preview_changed":
      return "账目或状态已发生变化，已自动重新拉取最新月度预览，请核对后再确认。"
    case "monthly_report_unchanged":
      return "与最新已确认版本完全一致，无需重复保存。"
    case "monthly_report_not_found":
      return "未找到该历史月度快照版本。"
    case "reimbursement_not_found":
      return "未找到该报销单。"
    case "reimbursement_not_draft":
      return "仅草稿状态的报销单允许编辑、提交或删除。"
    case "reimbursement_not_submitted":
      return "仅已提交状态的报销单允许登记打款或退回草稿。"
    case "reimbursement_write_conflict":
      return "该报销单已被其他端修改，已自动刷新最新版本，请核对后重试。"
    case "reimbursement_empty_items":
      return "报销单至少需要关联 1 笔消费明细才能提交。"
    case "reimbursement_claim_exceeds_net":
      return "申报金额超出关联消费的剩余可报销净额。"
    case "order_item_already_claimed":
      return "所选消费明细已被其他有效报销单关联。"
    case "reimbursement_has_payouts":
      return "该报销单已有实收打款记录，不可退回草稿或取消。"
    case "payout_exceeds_claimed":
      return "打款金额不能超过剩余未打款申报额。"
    case "reimbursement_not_over_reimbursed", "return_exceeds_over_reimbursed":
      return "现金退回金额无效或超出当前超额报销额。"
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
