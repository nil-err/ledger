import Foundation
import LocalAuthentication
import Observation

public struct ActiveSession: Equatable, Sendable {
  public let origin: String
  public let token: String
  public let sessionID: String
  public let user: UserDTO
  public var spaces: [SpaceDTO]
  public var activeSpaceID: String?
  public let issuedAt: Date
  public let expiresAt: Date
  public let absoluteExpiresAt: Date
  public var reauthExpiresAt: Date?
  public var totpEnabled: Bool
  public var remainingRecoveryCodes: Int
  public let sessionGen: UInt64

  public var scope: SessionScope {
    SessionScope(origin: origin, userID: user.id, sessionGen: sessionGen)
  }

  public var partition: SubjectPartition {
    scope.partition
  }

  public var activeSpace: SpaceDTO? {
    if let activeSpaceID, let match = spaces.first(where: { $0.id == activeSpaceID }) {
      return match
    }
    return spaces.first
  }

  public var credentials: LedgerAPIClient.RequestCredentials {
    LedgerAPIClient.RequestCredentials(origin: origin, token: token, scope: scope)
  }

  public func toStored() -> StoredNativeSession {
    StoredNativeSession(
      serverOrigin: origin,
      token: token,
      sessionID: sessionID,
      userID: user.id,
      displayName: user.displayName,
      isAdmin: user.isAdmin,
      issuedAt: issuedAt,
      expiresAt: expiresAt,
      absoluteExpiresAt: absoluteExpiresAt,
      defaultSpaceID: activeSpaceID,
      spaces: spaces
    )
  }
}

public enum LogoutDraftDisposition: Equatable, Sendable {
  case keepLocalDrafts
  case destroyLocalDrafts
}

public struct LogoutOutboxConfirmation: Identifiable, Equatable, Sendable {
  public let id = UUID()
  public let pendingCount: Int
  public let isRevokeAll: Bool
}

public struct ReauthPromptState: Identifiable, Equatable, Sendable {
  public let id = UUID()
  public let reason: String
  public let windowSeconds: Int
  public var errorMessage: String?
  public var rateLimitUntil: Date?
  public var isSubmitting: Bool = false
}

/// Core authentication, generation-isolation (Red-Team C1), 7d silent refresh (90d cap),
/// 10-minute Reauth pause+replay, and active/passive logout coordinator.
@MainActor
@Observable
public final class AuthSessionStore {
  // MARK: - Dependencies

  public let api: LedgerAPIClient
  public let credentialStore: any SessionCredentialStore
  public let snapshotStore: SnapshotStore
  public let outboxStore: OfflineOutboxStore
  public let quickLookStore: QuickLookTempStore
  public let clock: @Sendable () -> Date

  // MARK: - Session State

  public private(set) var sessionGen: UInt64 = 0
  public private(set) var activeSession: ActiveSession?
  public private(set) var signedOutNotice: String?
  public private(set) var lastOrigin: String

  // MARK: - Login Form State (Preserved across 401 totp_required / totp_invalid!)

  public var serverURLInput: String
  public var usernameInput: String = ""
  public var passwordInput: String = ""
  public var secondFactorInput: String = ""
  public var useRecoveryCode: Bool = false
  public private(set) var requiresTotpChallenge: Bool = false
  public private(set) var isSubmittingLogin: Bool = false
  public private(set) var loginErrorMessage: String?
  public private(set) var loginRateLimitUntil: Date?

  // MARK: - Reauth & Active Sessions State

  public var reauthPrompt: ReauthPromptState?
  private var reauthContinuation: CheckedContinuation<Bool, Never>?
  public private(set) var activeSessions: [SessionSummaryDTO] = []
  public private(set) var isLoadingSessions: Bool = false
  public private(set) var sessionsErrorMessage: String?

  // MARK: - Active Logout Hard Confirmation (item:893 Outbox protection)

  public var pendingLogoutConfirmation: LogoutOutboxConfirmation?

  // MARK: - Biometric Lock & Privacy Mask State

  public var isLockedByBiometrics: Bool = false
  public private(set) var backgroundedAt: Date?
  public private(set) var showPrivacyMask: Bool = false

  // MARK: - Lifecycle Hooks & In-flight Task Management

  public var onSessionChanged: ((ActiveSession?) -> Void)?
  private var inFlightTasks: [UUID: Task<Void, Never>] = [:]
  private var activeRefreshTask: Task<Void, Never>?

  private static let lastOriginDefaultsKey = "ledger.lastServerOrigin"

  public init(
    api: LedgerAPIClient = LedgerAPIClient(),
    credentialStore: any SessionCredentialStore = KeychainSessionStore(),
    snapshotStore: SnapshotStore = SnapshotStore(),
    outboxStore: OfflineOutboxStore = OfflineOutboxStore(),
    quickLookStore: QuickLookTempStore = QuickLookTempStore(),
    initialLastOrigin: String? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.api = api
    self.credentialStore = credentialStore
    self.snapshotStore = snapshotStore
    self.outboxStore = outboxStore
    self.quickLookStore = quickLookStore
    self.clock = clock

    let savedOrigin = initialLastOrigin
      ?? UserDefaults.standard.string(forKey: Self.lastOriginDefaultsKey)
      ?? "https://ledger.example.com"
    self.lastOrigin = savedOrigin
    self.serverURLInput = savedOrigin
  }

  public var isAuthenticated: Bool {
    activeSession != nil
  }

  public var currentScope: SessionScope? {
    activeSession?.scope
  }

  public func isCurrentScope(_ scope: SessionScope) -> Bool {
    activeSession?.scope == scope && sessionGen == scope.sessionGen
  }

  // MARK: - Cold Start Restore

  /// Restores any Keychain-stored session on cold start and sweeps stale QuickLook temp files.
  public func restoreSessionOnColdStart() async {
    await quickLookStore.clearAll()

    guard let stored = try? credentialStore.load() else {
      sessionGen &+= 1
      activeSession = nil
      await snapshotStore.setActiveScope(nil)
      onSessionChanged?(nil)
      return
    }

    let now = clock()
    if now >= stored.absoluteExpiresAt || now >= stored.expiresAt {
      // Stored session has already expired locally: evict read-only cache, keep Outbox intact.
      let expiredPartition = stored.partition
      let pendingCount = await outboxStore.unfinishedDraftCount(for: expiredPartition, now: now)
      try? credentialStore.delete()
      sessionGen &+= 1
      activeSession = nil
      await snapshotStore.setActiveScope(nil)
      await snapshotStore.clearSubject(expiredPartition)
      signedOutNotice = pendingCount > 0
        ? "登录会话已过期，请重新登录。原账号仍有 \(pendingCount) 笔未提交草稿已安全保留。"
        : "登录会话已过期，请重新登录。"
      onSessionChanged?(nil)
      return
    }

    sessionGen &+= 1
    let gen = sessionGen
    let restored = ActiveSession(
      origin: stored.serverOrigin,
      token: stored.token,
      sessionID: stored.sessionID,
      user: UserDTO(id: stored.userID, displayName: stored.displayName, isAdmin: stored.isAdmin),
      spaces: stored.spaces,
      activeSpaceID: stored.defaultSpaceID ?? stored.spaces.first?.id,
      issuedAt: stored.issuedAt,
      expiresAt: min(stored.expiresAt, stored.absoluteExpiresAt),
      absoluteExpiresAt: stored.absoluteExpiresAt,
      reauthExpiresAt: nil,
      totpEnabled: false,
      remainingRecoveryCodes: 0,
      sessionGen: gen
    )
    activeSession = restored
    lastOrigin = stored.serverOrigin
    serverURLInput = stored.serverOrigin
    await snapshotStore.setActiveScope(restored.scope)
    onSessionChanged?(restored)
  }

  // MARK: - Native Direct Login (`ldg_app_` + Adaptive 401 totp_required)

  public func login(deviceLabel: String? = nil) async {
    loginErrorMessage = nil
    signedOutNotice = nil

    let now = clock()
    if let until = loginRateLimitUntil, until > now {
      let rem = Int(ceil(until.timeIntervalSince(now)))
      loginErrorMessage = "尝试过于频繁，请在 \(rem) 秒后重试。"
      return
    }

    let normalizedOrigin: String
    do {
      normalizedOrigin = try OriginNormalizer.normalize(serverURLInput)
    } catch let error as OriginValidationError {
      loginErrorMessage = error.localizedDescription
      return
    } catch {
      loginErrorMessage = "服务器地址无效。"
      return
    }

    let username = usernameInput.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !username.isEmpty else {
      loginErrorMessage = "请输入用户名。"
      return
    }
    guard passwordInput.count >= 12 else {
      loginErrorMessage = "密码长度至少为 12 位。"
      return
    }

    let trimmedSecondFactor = secondFactorInput.trimmingCharacters(in: .whitespacesAndNewlines)
    let totpCode: String? = (!useRecoveryCode && !trimmedSecondFactor.isEmpty) ? trimmedSecondFactor : nil
    let recoveryCode: String? = (useRecoveryCode && !trimmedSecondFactor.isEmpty) ? trimmedSecondFactor : nil

    isSubmittingLogin = true
    defer { isSubmittingLogin = false }

    let request = MobileLoginRequest(
      username: username,
      password: passwordInput,
      platform: NativePlatform.current,
      deviceLabel: deviceLabel ?? Self.currentDeviceLabel(),
      totpCode: totpCode,
      recoveryCode: recoveryCode
    )

    do {
      let response = try await api.mobileLogin(origin: normalizedOrigin, payload: request)
      try await establishAuthenticatedSession(origin: normalizedOrigin, response: response)
      // Clear sensitive inputs only AFTER successful login.
      passwordInput = ""
      secondFactorInput = ""
      useRecoveryCode = false
      requiresTotpChallenge = false
      loginErrorMessage = nil
      loginRateLimitUntil = nil
    } catch let error as LedgerAPIError {
      // Red-Team C1: 401 totp_required / totp_invalid stays on login screen and NEVER clears credentials.
      if error.isTotpRequired {
        requiresTotpChallenge = true
        loginErrorMessage = error.localizedDescription
      } else if error.isTotpInvalid {
        requiresTotpChallenge = true
        secondFactorInput = ""
        loginErrorMessage = error.localizedDescription
      } else if let retryAfter = error.retryAfterSeconds {
        loginRateLimitUntil = clock().addingTimeInterval(TimeInterval(retryAfter))
        loginErrorMessage = error.localizedDescription
      } else {
        loginErrorMessage = error.localizedDescription
      }
    } catch {
      loginErrorMessage = error.localizedDescription
    }
  }

  /// Transitions atomically into a newly authenticated session, invalidating any prior generation first.
  public func establishAuthenticatedSession(origin: String, response: MobileLoginResponse) async throws {
    let now = clock()
    cancelAllInFlightTasks()
    await quickLookStore.clearAll()

    // Invalidate previous generation BEFORE setting up the new one so late responses drop safely.
    sessionGen &+= 1
    let gen = sessionGen

    let absoluteExpiry = SpaceDateHelper.parseISO8601(response.absoluteExpiresAt)
      ?? now.addingTimeInterval(90 * 24 * 60 * 60)
    let rawExpiry = SpaceDateHelper.parseISO8601(response.expiresAt)
      ?? now.addingTimeInterval(30 * 24 * 60 * 60)
    let clampedExpiry = min(rawExpiry, absoluteExpiry)

    let session = ActiveSession(
      origin: origin,
      token: response.token,
      sessionID: response.sessionID,
      user: response.user,
      spaces: response.spaces,
      activeSpaceID: response.defaultSpaceID ?? response.spaces.first?.id,
      issuedAt: now,
      expiresAt: clampedExpiry,
      absoluteExpiresAt: absoluteExpiry,
      reauthExpiresAt: SpaceDateHelper.parseISO8601(response.reauthExpiresAt),
      totpEnabled: response.totpEnabled,
      remainingRecoveryCodes: response.remainingRecoveryCodes,
      sessionGen: gen
    )

    try credentialStore.save(session.toStored())
    lastOrigin = origin
    UserDefaults.standard.set(origin, forKey: Self.lastOriginDefaultsKey)

    activeSession = session
    activeSessions = []
    signedOutNotice = nil
    pendingLogoutConfirmation = nil
    await snapshotStore.setActiveScope(session.scope)
    onSessionChanged?(session)
  }

  // MARK: - Foreground 7-Day Silent Refresh (Respecting 90-Day Absolute Cap)

  public func refreshSessionIfNeeded() async {
    guard let session = activeSession else { return }
    let stored = session.toStored()
    let now = clock()
    guard stored.needsSilentRefresh(now: now) else { return }
    guard activeRefreshTask == nil else { return }

    let capturedCredentials = session.credentials
    let task = Task { [weak self] in
      guard let self else { return }
      defer { self.activeRefreshTask = nil }
      do {
        let rotated = try await self.api.refreshMobileSession(credentials: capturedCredentials)
        guard self.isCurrentScope(capturedCredentials.scope), let current = self.activeSession else {
          return
        }
        let nowAfter = self.clock()
        let absExpiry = SpaceDateHelper.parseISO8601(rotated.absoluteExpiresAt) ?? current.absoluteExpiresAt
        // Defensive clamp: rotated expiry NEVER exceeds original absolute cap.
        let boundedAbs = min(absExpiry, current.absoluteExpiresAt)
        let rawExpiry = SpaceDateHelper.parseISO8601(rotated.expiresAt)
          ?? nowAfter.addingTimeInterval(30 * 24 * 60 * 60)
        let next = ActiveSession(
          origin: current.origin,
          token: rotated.token,
          sessionID: rotated.sessionID,
          user: current.user,
          spaces: current.spaces,
          activeSpaceID: current.activeSpaceID,
          issuedAt: nowAfter,
          expiresAt: min(rawExpiry, boundedAbs),
          absoluteExpiresAt: boundedAbs,
          reauthExpiresAt: current.reauthExpiresAt,
          totpEnabled: current.totpEnabled,
          remainingRecoveryCodes: current.remainingRecoveryCodes,
          sessionGen: current.sessionGen
        )
        try? self.credentialStore.save(next.toStored())
        self.activeSession = next
      } catch let error as LedgerAPIError {
        if error.isSessionInvalidated {
          await self.handlePassiveSessionInvalidation(for: capturedCredentials.scope, error: error)
        }
      } catch {
        // Transient network errors never log out or clear cache.
      }
    }
    activeRefreshTask = task
    await task.value
  }

  /// Refreshes `/api/mobile/auth/me` to keep spaces, TOTP status, and reauth window synchronized.
  public func refreshMe() async {
    guard let session = activeSession else { return }
    let creds = session.credentials
    do {
      let me = try await api.fetchMe(credentials: creds)
      guard isCurrentScope(creds.scope), var current = activeSession else { return }
      current.spaces = me.spaces
      if let activeID = current.activeSpaceID, !me.spaces.contains(where: { $0.id == activeID }) {
        current.activeSpaceID = me.defaultSpaceID ?? me.spaces.first?.id
      } else if current.activeSpaceID == nil {
        current.activeSpaceID = me.defaultSpaceID ?? me.spaces.first?.id
      }
      current.totpEnabled = me.totpEnabled
      current.remainingRecoveryCodes = me.remainingRecoveryCodes
      current.reauthExpiresAt = SpaceDateHelper.parseISO8601(me.reauthExpiresAt)
      activeSession = current
      try? credentialStore.save(current.toStored())
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds.scope, error: error)
      }
    } catch {
      // Preserve read-only snapshot on network error.
    }
  }

  // MARK: - Space Switching

  public func selectSpace(_ spaceID: String) async {
    guard var current = activeSession,
          current.spaces.contains(where: { $0.id == spaceID }),
          current.activeSpaceID != spaceID
    else {
      return
    }
    let creds = current.credentials
    current.activeSpaceID = spaceID
    activeSession = current
    try? credentialStore.save(current.toStored())
    await quickLookStore.clearSession(sessionGen: current.sessionGen)
    onSessionChanged?(current)

    // Best-effort persist default space on server.
    do {
      try await api.setDefaultSpace(spaceID: spaceID, credentials: creds)
    } catch let error as LedgerAPIError where error.isSessionInvalidated {
      await handlePassiveSessionInvalidation(for: creds.scope, error: error)
    } catch {
      // Non-fatal if offline.
    }
  }

  // MARK: - Red-Team C1: Generation-Guarded Passive 401 Handling

  /// Processes an authentication error ONLY if `scope` matches the currently active `(origin, userID, sessionGen)`.
  /// - Late 401 from an older `sessionGen` is silently ignored (never evicts the new account).
  /// - `401 totp_required` / `totp_invalid` / `403 reauth_required` / network errors NEVER trigger logout.
  /// - Valid current-gen session expiry wipes Keychain + read-only snapshots + QuickLook temp files,
  ///   while PRESERVING the subject's OfflineOutboxStore drafts intact for manual retry after re-login.
  @discardableResult
  public func handleErrorIfSessionExpired(_ error: LedgerAPIError, scope: SessionScope) async -> Bool {
    guard error.isSessionInvalidated else {
      return false
    }
    return await handlePassiveSessionInvalidation(for: scope, error: error)
  }

  @discardableResult
  public func handlePassiveSessionInvalidation(for scope: SessionScope, error: LedgerAPIError? = nil) async -> Bool {
    guard isCurrentScope(scope) else {
      // Stale generation 401 arrived late — discard!
      return false
    }

    let invalidatedPartition = scope.partition
    cancelAllInFlightTasks()

    // Invalidate current generation immediately so concurrent responses drop.
    sessionGen &+= 1
    activeSession = nil
    activeSessions = []
    dismissReauthPrompt(succeeded: false)
    pendingLogoutConfirmation = nil

    try? credentialStore.delete()
    await snapshotStore.setActiveScope(nil)
    await snapshotStore.clearSubject(invalidatedPartition)
    await quickLookStore.clearAll()
    URLCache.shared.removeAllCachedResponses()

    // CRITICAL (item:893): Passive 401 NEVER deletes OfflineOutboxStore drafts for this user!
    let preservedDrafts = await outboxStore.unfinishedDraftCount(for: invalidatedPartition, now: clock())
    let baseMessage = error?.localizedDescription ?? "登录会话已失效，请重新登录。"
    if preservedDrafts > 0 {
      signedOutNotice = "\(baseMessage) 原账号的 \(preservedDrafts) 笔未提交草稿已安全保留，重新登录后可手动重试。"
    } else {
      signedOutNotice = baseMessage
    }

    onSessionChanged?(nil)
    return true
  }

  // MARK: - Active Logout (With Outbox Hard Confirmation Gate)

  /// Initiates active logout. If current user has unfinished Outbox drafts, blocks and raises
  /// `pendingLogoutConfirmation` requiring an explicit choice (keep vs destroy drafts).
  public func requestLogout(isRevokeAll: Bool = false) async {
    guard let session = activeSession else { return }
    let count = await outboxStore.unfinishedDraftCount(for: session.partition, now: clock())
    if count > 0 {
      pendingLogoutConfirmation = LogoutOutboxConfirmation(pendingCount: count, isRevokeAll: isRevokeAll)
      return
    }
    await performLogout(draftDisposition: .keepLocalDrafts, isRevokeAll: isRevokeAll)
  }

  /// Completes logout after the user has explicitly selected how to handle pending local drafts.
  public func confirmLogout(draftDisposition: LogoutDraftDisposition) async {
    let isRevokeAll = pendingLogoutConfirmation?.isRevokeAll ?? false
    pendingLogoutConfirmation = nil
    await performLogout(draftDisposition: draftDisposition, isRevokeAll: isRevokeAll)
  }

  public func cancelPendingLogout() {
    pendingLogoutConfirmation = nil
  }

  public func performLogout(draftDisposition: LogoutDraftDisposition, isRevokeAll: Bool) async {
    guard let session = activeSession else { return }
    let creds = session.credentials
    let partition = session.partition

    if isRevokeAll {
      do {
        _ = try await executeWithReauth(reason: "退出全部设备需要先验证当前密码") { activeCreds in
          try await self.api.revokeAllSessions(credentials: activeCreds)
        }
      } catch let error as LedgerAPIError {
        if error.isSessionInvalidated {
          // Session already gone on server; still finalize local teardown respecting user choice.
        } else {
          sessionsErrorMessage = error.localizedDescription
          return
        }
      } catch {
        sessionsErrorMessage = error.localizedDescription
        return
      }
    } else {
      // Idempotent best-effort logout on server (no Reauth required).
      _ = try? await api.logoutMobileSession(credentials: creds)
    }

    cancelAllInFlightTasks()
    sessionGen &+= 1
    activeSession = nil
    activeSessions = []
    dismissReauthPrompt(succeeded: false)

    try? credentialStore.delete()
    await snapshotStore.setActiveScope(nil)
    await snapshotStore.clearSubject(partition)
    await quickLookStore.clearAll()
    URLCache.shared.removeAllCachedResponses()

    if draftDisposition == .destroyLocalDrafts {
      await outboxStore.destroyPartition(partition)
      signedOutNotice = isRevokeAll ? "已退出全部设备并清除本地未提交草稿。" : "已退出登录并清除本地未提交草稿。"
    } else {
      let remaining = await outboxStore.unfinishedDraftCount(for: partition, now: clock())
      if remaining > 0 {
        signedOutNotice = "已退出登录，\(remaining) 笔本地草稿已为当前账号安全保留（切换其他账号不可见）。"
      } else {
        signedOutNotice = isRevokeAll ? "已退出全部设备。" : "已安全退出登录。"
      }
    }

    onSessionChanged?(nil)
  }

  // MARK: - 10-Minute Reauth Pause + Automatic Single Replay

  public func reauthRemainingSeconds(now: Date? = nil) -> Int {
    guard let expires = activeSession?.reauthExpiresAt else { return 0 }
    let remaining = expires.timeIntervalSince(now ?? clock())
    return max(0, Int(floor(remaining)))
  }

  /// Runs a Reauth-protected operation. On `403 reauth_required`, pauses WITHOUT logging out,
  /// opens `ReauthSheet`, and upon password verification automatically replays the operation ONCE.
  public func executeWithReauth<T: Sendable>(
    reason: String,
    operation: @escaping @Sendable (LedgerAPIClient.RequestCredentials) async throws -> T
  ) async throws -> T {
    guard let session = activeSession else {
      throw LedgerAPIError.serverError(.init(statusCode: 401, code: "session_required"))
    }
    let initialCreds = session.credentials

    do {
      return try await operation(initialCreds)
    } catch let error as LedgerAPIError where error.isReauthRequired {
      guard isCurrentScope(initialCreds.scope) else {
        throw error
      }
      let windowSeconds: Int
      if case .serverError(let payload) = error {
        windowSeconds = payload.reauthWindowSeconds ?? 600
      } else {
        windowSeconds = 600
      }

      let verified = await awaitUserReauth(reason: reason, windowSeconds: windowSeconds)
      guard verified, let liveSession = activeSession, isCurrentScope(initialCreds.scope) else {
        throw error
      }
      // Automatically replay the protected operation exactly ONCE.
      return try await operation(liveSession.credentials)
    }
  }

  private func awaitUserReauth(reason: String, windowSeconds: Int) async -> Bool {
    if reauthContinuation != nil {
      dismissReauthPrompt(succeeded: false)
    }
    reauthPrompt = ReauthPromptState(reason: reason, windowSeconds: windowSeconds)
    return await withCheckedContinuation { continuation in
      self.reauthContinuation = continuation
    }
  }

  /// Submits current password to `POST /api/auth/reauth` inside `ReauthSheet`.
  public func submitReauthPassword(_ password: String) async {
    guard let session = activeSession, var prompt = reauthPrompt else { return }
    let now = clock()
    if let until = prompt.rateLimitUntil, until > now {
      let rem = Int(ceil(until.timeIntervalSince(now)))
      prompt.errorMessage = "尝试过于频繁，请在 \(rem) 秒后重试。"
      reauthPrompt = prompt
      return
    }
    guard password.count >= 12 else {
      prompt.errorMessage = "请输入完整的当前登录密码（至少 12 位）。"
      reauthPrompt = prompt
      return
    }

    prompt.isSubmitting = true
    prompt.errorMessage = nil
    reauthPrompt = prompt

    let creds = session.credentials
    do {
      let response = try await api.reauthenticate(password: password, credentials: creds)
      guard isCurrentScope(creds.scope), var live = activeSession else {
        dismissReauthPrompt(succeeded: false)
        return
      }
      live.reauthExpiresAt = SpaceDateHelper.parseISO8601(response.reauthExpiresAt)
        ?? clock().addingTimeInterval(TimeInterval(response.reauthWindowSeconds))
      activeSession = live
      dismissReauthPrompt(succeeded: true)
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        dismissReauthPrompt(succeeded: false)
        await handlePassiveSessionInvalidation(for: creds.scope, error: error)
        return
      }
      var updated = reauthPrompt ?? prompt
      updated.isSubmitting = false
      updated.errorMessage = error.localizedDescription
      if let retryAfter = error.retryAfterSeconds {
        updated.rateLimitUntil = clock().addingTimeInterval(TimeInterval(retryAfter))
      }
      reauthPrompt = updated
    } catch {
      var updated = reauthPrompt ?? prompt
      updated.isSubmitting = false
      updated.errorMessage = error.localizedDescription
      reauthPrompt = updated
    }
  }

  public func cancelReauthPrompt() {
    dismissReauthPrompt(succeeded: false)
  }

  private func dismissReauthPrompt(succeeded: Bool) {
    reauthPrompt = nil
    if let cont = reauthContinuation {
      reauthContinuation = nil
      cont.resume(returning: succeeded)
    }
  }

  // MARK: - Active Sessions Management

  public func loadActiveSessions() async {
    guard let session = activeSession else { return }
    let creds = session.credentials
    isLoadingSessions = true
    sessionsErrorMessage = nil
    defer { isLoadingSessions = false }

    do {
      let list = try await api.listSessions(credentials: creds)
      guard isCurrentScope(creds.scope) else { return }
      activeSessions = list
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else {
        sessionsErrorMessage = error.localizedDescription
      }
    } catch {
      sessionsErrorMessage = error.localizedDescription
    }
  }

  public func revokeSession(_ target: SessionSummaryDTO) async -> Bool {
    guard let session = activeSession else { return false }
    if target.isCurrent {
      await requestLogout(isRevokeAll: false)
      return true
    }

    let creds = session.credentials
    sessionsErrorMessage = nil
    do {
      try await executeWithReauth(reason: "踢出设备「\(target.displayTitle)」需要先验证当前密码") { activeCreds in
        try await self.api.revokeSession(sessionID: target.id, credentials: activeCreds)
      }
      guard isCurrentScope(creds.scope) else { return false }
      activeSessions.removeAll { $0.id == target.id }
      return true
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds.scope, error: error)
      } else if !error.isReauthRequired {
        sessionsErrorMessage = error.localizedDescription
      }
      return false
    } catch {
      sessionsErrorMessage = error.localizedDescription
      return false
    }
  }

  // MARK: - Privacy Mask & Biometric Lock Lifecycle

  public func handleIOSScenePhase(
    _ phase: AppLifecyclePhase,
    privacyMaskEnabled: Bool,
    biometricLockEnabled: Bool,
    biometricTimeout: BiometricLockTimeout
  ) {
    showPrivacyMask = PrivacyMaskPolicy.shouldShowIOSPrivacyMask(
      isEnabled: privacyMaskEnabled,
      isAuthenticated: isAuthenticated,
      phase: phase
    )

    if phase == .background {
      backgroundedAt = clock()
    } else if phase == .active {
      if PrivacyMaskPolicy.shouldLockOnReturnToForeground(
        biometricLockEnabled: biometricLockEnabled,
        isAuthenticated: isAuthenticated,
        backgroundedAt: backgroundedAt,
        now: clock(),
        timeout: biometricTimeout
      ) {
        isLockedByBiometrics = true
      }
      backgroundedAt = nil
    }
  }

  public func handleMacHiddenChange(isHidden: Bool, privacyMaskEnabled: Bool) {
    showPrivacyMask = PrivacyMaskPolicy.shouldShowMacPrivacyMask(
      isEnabled: privacyMaskEnabled,
      isAuthenticated: isAuthenticated,
      isApplicationHidden: isHidden
    )
  }

  public func unlockWithBiometrics() async -> Bool {
    let context = LAContext()
    var authError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {
      isLockedByBiometrics = false
      return true
    }
    do {
      let ok = try await context.evaluatePolicy(
        .deviceOwnerAuthentication,
        localizedReason: "解锁 Ledger 查看个人财务数据"
      )
      if ok {
        isLockedByBiometrics = false
      }
      return ok
    } catch {
      return false
    }
  }

  // MARK: - Read-only Cache Maintenance & Task Tracking

  public func clearReadOnlyCache() async {
    if let partition = activeSession?.partition {
      await snapshotStore.clearSubject(partition)
    } else {
      await snapshotStore.clearAll()
    }
    await quickLookStore.clearAll()
    URLCache.shared.removeAllCachedResponses()
  }

  @discardableResult
  public func trackTask(_ operation: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
    let id = UUID()
    let task = Task { @MainActor [weak self] in
      defer { self?.inFlightTasks.removeValue(forKey: id) }
      await operation()
    }
    inFlightTasks[id] = task
    return task
  }

  public func cancelAllInFlightTasks() {
    activeRefreshTask?.cancel()
    activeRefreshTask = nil
    for task in inFlightTasks.values {
      task.cancel()
    }
    inFlightTasks.removeAll()
  }

  public static func currentDeviceLabel() -> String {
    #if os(iOS)
    return "iPhone / iPad (Ledger iOS)"
    #else
    let host = ProcessInfo.processInfo.hostName
    return host.isEmpty ? "Mac (Ledger macOS)" : "\(host) (Ledger macOS)"
    #endif
  }
}
