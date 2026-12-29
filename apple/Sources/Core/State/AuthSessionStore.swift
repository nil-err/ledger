import Foundation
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
  /// Increments on each in-session silent token rotation so stale-token 401s never evict the rotated token (P1-1).
  public let tokenVersion: UInt64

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
    LedgerAPIClient.RequestCredentials(
      origin: origin,
      token: token,
      scope: scope,
      tokenVersion: tokenVersion
    )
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
  public let id: UUID
  public let scope: SessionScope
  public let pendingCount: Int
  public let isRevokeAll: Bool

  public init(id: UUID = UUID(), scope: SessionScope, pendingCount: Int, isRevokeAll: Bool) {
    self.id = id
    self.scope = scope
    self.pendingCount = pendingCount
    self.isRevokeAll = isRevokeAll
  }
}

/// R2 P1-6: Explicit attachment picker binding captured BEFORE presenting photo/camera/file pickers.
/// Callbacks MUST validate this context and MUST NEVER fall back to `authStore.currentScope`.
public struct BoundAttachmentPickerContext: Equatable, Sendable {
  public let expectedScope: SessionScope
  public let spaceID: String
  public let targetType: AttachmentTargetType
  public let targetID: String

  public init(
    expectedScope: SessionScope,
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String
  ) {
    self.expectedScope = expectedScope
    self.spaceID = spaceID
    self.targetType = targetType
    self.targetID = targetID
  }

  @MainActor
  public func isValid(
    in authStore: AuthSessionStore,
    currentSpaceID: String,
    currentTargetType: AttachmentTargetType,
    currentTargetID: String
  ) -> Bool {
    authStore.isCurrentScope(expectedScope)
      && !authStore.shouldObscureContent
      && spaceID == currentSpaceID
      && targetType == currentTargetType
      && targetID == currentTargetID
  }
}

public enum ReauthHost: String, Equatable, Sendable {
  case mainWindow
  case settingsWindow
}

public struct ReauthPromptState: Identifiable, Equatable, Sendable {
  public let id: UUID
  public let scope: SessionScope
  public let host: ReauthHost
  public let reason: String
  public let windowSeconds: Int
  public var errorMessage: String?
  public var rateLimitUntil: Date?
  public var isSubmitting: Bool = false

  public init(
    id: UUID = UUID(),
    scope: SessionScope,
    host: ReauthHost = .mainWindow,
    reason: String,
    windowSeconds: Int,
    errorMessage: String? = nil,
    rateLimitUntil: Date? = nil,
    isSubmitting: Bool = false
  ) {
    self.id = id
    self.scope = scope
    self.host = host
    self.reason = reason
    self.windowSeconds = windowSeconds
    self.errorMessage = errorMessage
    self.rateLimitUntil = rateLimitUntil
    self.isSubmitting = isSubmitting
  }
}

/// Core authentication, generation & tokenVersion isolation (C1 + P1-1), origin-bound login (P0-3),
/// 7d silent refresh (90d cap + rotation waiter barrier), 10-minute Reauth pause+replay (P1-6),
/// active/passive logout with immutable confirmation snapshots (P1-2), and fail-closed biometric lock (P1-5).
@MainActor
@Observable
public final class AuthSessionStore {
  // MARK: - Dependencies

  public let api: LedgerAPIClient
  public let credentialStore: any SessionCredentialStore
  public let snapshotStore: SnapshotStore
  public let outboxStore: OfflineOutboxStore
  public let quickLookStore: QuickLookTempStore
  public let biometricEvaluator: any BiometricAuthEvaluating
  public let clock: @Sendable () -> Date

  // MARK: - Session State

  public private(set) var sessionGen: UInt64 = 0
  public private(set) var activeSession: ActiveSession?
  public private(set) var signedOutNotice: String?
  public private(set) var lastOrigin: String

  // MARK: - Origin-Bound Login Form State (P0-3)

  public var serverURLInput: String
  public var usernameInput: String = ""
  public var passwordInput: String = ""
  public var secondFactorInput: String = ""
  public var useRecoveryCode: Bool = false
  public private(set) var requiresTotpChallenge: Bool = false
  public private(set) var isSubmittingLogin: Bool = false
  public private(set) var loginErrorMessage: String?
  public private(set) var loginRateLimitUntil: Date?

  /// Normalized origin bound to the currently entered/challenged credentials (P0-3).
  private var boundLoginOriginKey: String
  private var challengeBoundOrigin: String?
  private var loginAttemptSeq: UInt64 = 0
  private var activeLoginTask: Task<Void, Never>?

  // MARK: - Reauth & Active Sessions State (P1-6)

  public var activeReauthHost: ReauthHost = .mainWindow
  public var reauthPrompt: ReauthPromptState?
  private var reauthContinuation: (promptID: UUID, continuation: CheckedContinuation<Bool, Never>)?
  public private(set) var activeSessions: [SessionSummaryDTO] = []
  public private(set) var isLoadingSessions: Bool = false
  public private(set) var sessionsErrorMessage: String?

  // MARK: - Active Logout Hard Confirmation (item:893 + P1-2 + R2 P1-4)

  public var pendingLogoutConfirmation: LogoutOutboxConfirmation?
  public var pendingLockedLogoutConfirmation: LogoutOutboxConfirmation?

  // MARK: - Biometric Lock & Privacy Mask State (P1-5)

  public var isLockedByBiometrics: Bool = false
  public private(set) var biometricUnlockError: String?
  public private(set) var backgroundedAt: Date?
  public private(set) var showPrivacyMask: Bool = false

  // MARK: - Lifecycle Hooks, Rotation Waiters & In-flight Task Management

  public var onSessionChanged: ((ActiveSession?) -> Void)?
  private var cancelSessionHooks: [UUID: @MainActor () -> Void] = [:]
  private var activeSpaceChangedHooks: [UUID: @MainActor (String?) -> Void] = [:]
  private var inFlightTasks: [UUID: Task<Void, Never>] = [:]
  private var activeRefreshTask: Task<Void, Never>?
  private var activeRefreshTaskID: UUID?
  private var activeRefreshScope: SessionScope?
  private var refreshWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]

  public var pendingRefreshWaiterCount: Int {
    refreshWaiters.count
  }

  private static let lastOriginDefaultsKey = "ledger.lastServerOrigin"

  public init(
    api: LedgerAPIClient = LedgerAPIClient(),
    credentialStore: any SessionCredentialStore = KeychainSessionStore(),
    snapshotStore: SnapshotStore = SnapshotStore(),
    outboxStore: OfflineOutboxStore = OfflineOutboxStore(),
    quickLookStore: QuickLookTempStore = QuickLookTempStore(),
    biometricEvaluator: any BiometricAuthEvaluating = SystemBiometricAuthEvaluator(),
    initialLastOrigin: String? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.api = api
    self.credentialStore = credentialStore
    self.snapshotStore = snapshotStore
    self.outboxStore = outboxStore
    self.quickLookStore = quickLookStore
    self.biometricEvaluator = biometricEvaluator
    self.clock = clock

    let savedOrigin = initialLastOrigin
      ?? UserDefaults.standard.string(forKey: Self.lastOriginDefaultsKey)
      ?? "https://ledger.example.com"
    self.lastOrigin = savedOrigin
    self.serverURLInput = savedOrigin
    self.boundLoginOriginKey = Self.canonicalOriginKey(savedOrigin)
  }

  public var isAuthenticated: Bool {
    activeSession != nil
  }

  public var shouldObscureContent: Bool {
    showPrivacyMask || isLockedByBiometrics
  }

  public var currentScope: SessionScope? {
    activeSession?.scope
  }

  public func isCurrentScope(_ scope: SessionScope) -> Bool {
    activeSession?.scope == scope && sessionGen == scope.sessionGen
  }

  public func isCurrentCredentials(_ credentials: LedgerAPIClient.RequestCredentials) -> Bool {
    guard let session = activeSession else { return false }
    return session.scope == credentials.scope
      && sessionGen == credentials.scope.sessionGen
      && session.tokenVersion == credentials.tokenVersion
  }

  @discardableResult
  public func registerSessionCancellationHook(_ hook: @escaping @MainActor () -> Void) -> UUID {
    let id = UUID()
    cancelSessionHooks[id] = hook
    return id
  }

  public func removeSessionCancellationHook(_ id: UUID) {
    cancelSessionHooks.removeValue(forKey: id)
  }

  /// Registers a synchronous callback fired whenever `activeSession?.activeSpaceID` changes
  /// (including when `/me` removes membership in the previously selected space -> reassigned or `nil`).
  @discardableResult
  public func registerActiveSpaceChangedHook(_ hook: @escaping @MainActor (String?) -> Void) -> UUID {
    let id = UUID()
    activeSpaceChangedHooks[id] = hook
    return id
  }

  public func removeActiveSpaceChangedHook(_ id: UUID) {
    activeSpaceChangedHooks.removeValue(forKey: id)
  }

  private func notifyActiveSpaceChanged(_ newSpaceID: String?) {
    for hook in activeSpaceChangedHooks.values {
      hook(newSpaceID)
    }
  }

  // MARK: - P1-1 Rotation Waiter Barrier & Frozen-Scope Credential Resolution

  /// Resolves the freshest credentials for a pre-frozen `SessionScope`.
  /// HARD RULE (P1-1):
  /// 1. Caller MUST capture `frozenScope` BEFORE its first `await`.
  /// 2. If a silent token rotation is in flight for this session, awaits completion (woken immediately on cancel/logout/switch).
  /// 3. Re-verifies `frozenScope` AFTER awaiting so a waiting request can NEVER send Account A's secret to Account B!
  public func resolveActiveCredentials(
    forFrozenScope frozenScope: SessionScope
  ) async throws -> LedgerAPIClient.RequestCredentials {
    guard !Task.isCancelled, isCurrentScope(frozenScope) else {
      throw LedgerAPIError.sessionScopeChanged
    }

    if activeRefreshTask != nil {
      await waitForInFlightRotation()
    }

    guard !Task.isCancelled,
          isCurrentScope(frozenScope),
          let live = activeSession,
          live.origin == frozenScope.origin,
          live.user.id == frozenScope.userID
    else {
      throw LedgerAPIError.sessionScopeChanged
    }
    return live.credentials
  }

  private func waitForInFlightRotation() async {
    guard activeRefreshTask != nil else { return }
    let waiterID = UUID()
    await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        if self.activeRefreshTask == nil || Task.isCancelled {
          continuation.resume()
        } else {
          self.refreshWaiters[waiterID] = continuation
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        if let cont = self?.refreshWaiters.removeValue(forKey: waiterID) {
          cont.resume()
        }
      }
    }
  }

  private func wakeAllRefreshWaiters() {
    let waiters = refreshWaiters
    refreshWaiters.removeAll()
    for continuation in waiters.values {
      continuation.resume()
    }
  }

  // MARK: - P0-1 Scoped Attachment Upload Gate (Cross-Account / Cross-Origin Protection)

  /// R2 P1-6: Uploads an attachment ONLY when an explicitly pre-bound picker context exists,
  /// matches the still-active `SessionScope`, matches the target `(spaceID, targetType, targetID)`,
  /// and content is not obscured. NEVER falls back to `currentScope` — missing/mismatched context sends 0 requests.
  public func uploadAttachmentWithBoundContext(
    _ context: BoundAttachmentPickerContext?,
    currentSpaceID: String,
    currentTargetType: AttachmentTargetType,
    currentTargetID: String,
    attachment: PendingUploadAttachment
  ) async throws -> AttachmentDTO {
    guard let context,
          context.isValid(
            in: self,
            currentSpaceID: currentSpaceID,
            currentTargetType: currentTargetType,
            currentTargetID: currentTargetID
          )
    else {
      throw LedgerAPIError.sessionScopeChanged
    }
    return try await uploadAttachmentScoped(
      frozenScope: context.expectedScope,
      spaceID: context.spaceID,
      targetType: context.targetType,
      targetID: context.targetID,
      attachment: attachment
    )
  }

  /// Uploads an attachment ONLY if the caller's pre-frozen `SessionScope` and target space are still active
  /// after any async photo/file reading and any in-flight token rotation.
  public func uploadAttachmentScoped(
    frozenScope: SessionScope,
    spaceID: String,
    targetType: AttachmentTargetType,
    targetID: String,
    attachment: PendingUploadAttachment
  ) async throws -> AttachmentDTO {
    let creds = try await resolveActiveCredentials(forFrozenScope: frozenScope)
    guard !Task.isCancelled,
          isCurrentScope(frozenScope),
          let live = activeSession,
          live.spaces.contains(where: { $0.id == spaceID })
    else {
      throw LedgerAPIError.sessionScopeChanged
    }

    do {
      let uploaded = try await api.uploadAttachment(
        spaceID: spaceID,
        targetType: targetType,
        targetID: targetID,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        data: attachment.data,
        credentials: creds
      )
      guard isCurrentScope(frozenScope) else {
        throw LedgerAPIError.sessionScopeChanged
      }
      return uploaded
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds, error: error)
      }
      throw error
    }
  }

  // MARK: - Cold Start Restore (P1-5: Cold-Start Biometric Lock First)

  /// Restores any Keychain-stored session on cold start and sweeps stale QuickLook temp files.
  /// When `biometricLockEnabled` is true and a live session is restored, sets `isLockedByBiometrics = true`
  /// BEFORE exposing content (P1-5).
  public func restoreSessionOnColdStart(biometricLockEnabled: Bool = false) async {
    await quickLookStore.clearAll()

    guard let stored = try? credentialStore.load() else {
      sessionGen &+= 1
      activeSession = nil
      isLockedByBiometrics = false
      biometricUnlockError = nil
      await snapshotStore.setActiveScope(nil)
      onSessionChanged?(nil)
      return
    }

    let now = clock()
    if now >= stored.absoluteExpiresAt || now >= stored.expiresAt {
      let expiredPartition = stored.partition
      let pendingCount = await outboxStore.unfinishedDraftCount(for: expiredPartition, now: now)
      try? credentialStore.delete()
      sessionGen &+= 1
      activeSession = nil
      isLockedByBiometrics = false
      biometricUnlockError = nil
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
      sessionGen: gen,
      tokenVersion: 1
    )

    // P1-5: Lock BEFORE publishing activeSession when biometric lock is enabled!
    if PrivacyMaskPolicy.shouldLockOnColdStart(biometricLockEnabled: biometricLockEnabled, isAuthenticated: true) {
      isLockedByBiometrics = true
      biometricUnlockError = nil
    } else {
      isLockedByBiometrics = false
    }

    activeSession = restored
    lastOrigin = stored.serverOrigin
    serverURLInput = stored.serverOrigin
    boundLoginOriginKey = Self.canonicalOriginKey(stored.serverOrigin)
    await snapshotStore.setActiveScope(restored.scope)
    onSessionChanged?(restored)
  }

  // MARK: - P0-3 Origin-Bound Native Direct Login (`ldg_app_` + Adaptive 401 totp_required)

  /// Called whenever the user edits the server URL field.
  /// Immediately clears entered password, TOTP/recovery code, and cancels any in-flight login attempt
  /// whenever the target origin changes so secrets can NEVER be sent across servers (P0-3).
  public func handleServerURLInputChanged(_ newValue: String) {
    let nextKey = Self.canonicalOriginKey(newValue)
    guard nextKey != boundLoginOriginKey else { return }
    boundLoginOriginKey = nextKey
    invalidatePendingLoginSecrets(reasonNotice: nil)
  }

  public func updateServerURLInput(_ newValue: String) {
    serverURLInput = newValue
    handleServerURLInputChanged(newValue)
  }

  private func invalidatePendingLoginSecrets(reasonNotice: String?) {
    loginAttemptSeq &+= 1
    activeLoginTask?.cancel()
    activeLoginTask = nil
    isSubmittingLogin = false
    passwordInput = ""
    secondFactorInput = ""
    useRecoveryCode = false
    requiresTotpChallenge = false
    challengeBoundOrigin = nil
    loginRateLimitUntil = nil
    loginErrorMessage = reasonNotice
  }

  public func login(deviceLabel: String? = nil) async {
    loginErrorMessage = nil
    signedOutNotice = nil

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

    // P0-3 defense-in-depth: if serverURLInput was mutated directly without calling updateServerURLInput
    // and now targets a different origin than boundLoginOriginKey / challengeBoundOrigin, wipe secrets & abort!
    let nextKey = Self.canonicalOriginKey(normalizedOrigin)
    if (challengeBoundOrigin != nil && challengeBoundOrigin != normalizedOrigin) ||
       (nextKey != boundLoginOriginKey && (!passwordInput.isEmpty || !secondFactorInput.isEmpty || requiresTotpChallenge)) {
      boundLoginOriginKey = nextKey
      invalidatePendingLoginSecrets(reasonNotice: "服务器地址已变更，已自动清空原密码与验证码，请重新输入。")
      return
    }
    boundLoginOriginKey = nextKey

    let now = clock()
    if let until = loginRateLimitUntil, until > now {
      let rem = Int(ceil(until.timeIntervalSince(now)))
      loginErrorMessage = "尝试过于频繁，请在 \(rem) 秒后重试。"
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

    // Sequence number rejects stale login responses if server URL changes or a newer attempt starts (P0-3).
    activeLoginTask?.cancel()
    loginAttemptSeq &+= 1
    let seq = loginAttemptSeq
    let attemptOrigin = normalizedOrigin

    isSubmittingLogin = true

    let request = MobileLoginRequest(
      username: username,
      password: passwordInput,
      platform: NativePlatform.current,
      deviceLabel: deviceLabel ?? Self.currentDeviceLabel(),
      totpCode: totpCode,
      recoveryCode: recoveryCode
    )

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if seq == self.loginAttemptSeq {
          self.isSubmittingLogin = false
          self.activeLoginTask = nil
        }
      }

      do {
        let response = try await self.api.mobileLogin(origin: attemptOrigin, payload: request)
        // P0-3: Reject stale response if loginAttemptSeq advanced or serverURLInput changed while in flight!
        guard seq == self.loginAttemptSeq,
              !Task.isCancelled,
              Self.canonicalOriginKey(self.serverURLInput) == Self.canonicalOriginKey(attemptOrigin)
        else {
          return
        }
        try await self.establishAuthenticatedSession(origin: attemptOrigin, response: response)
        self.passwordInput = ""
        self.secondFactorInput = ""
        self.useRecoveryCode = false
        self.requiresTotpChallenge = false
        self.challengeBoundOrigin = nil
        self.loginErrorMessage = nil
        self.loginRateLimitUntil = nil
      } catch let error as LedgerAPIError {
        guard seq == self.loginAttemptSeq,
              !Task.isCancelled,
              Self.canonicalOriginKey(self.serverURLInput) == Self.canonicalOriginKey(attemptOrigin)
        else {
          return
        }
        // Red-Team C1: 401 totp_required / totp_invalid stays on login screen for THIS origin only.
        if error.isTotpRequired {
          self.requiresTotpChallenge = true
          self.challengeBoundOrigin = attemptOrigin
          self.loginErrorMessage = error.localizedDescription
        } else if error.isTotpInvalid {
          self.requiresTotpChallenge = true
          self.challengeBoundOrigin = attemptOrigin
          self.secondFactorInput = ""
          self.loginErrorMessage = error.localizedDescription
        } else if let retryAfter = error.retryAfterSeconds {
          self.loginRateLimitUntil = self.clock().addingTimeInterval(TimeInterval(retryAfter))
          self.loginErrorMessage = error.localizedDescription
        } else {
          self.loginErrorMessage = error.localizedDescription
        }
      } catch is CancellationError {
        return
      } catch {
        guard seq == self.loginAttemptSeq, !Task.isCancelled else { return }
        self.loginErrorMessage = error.localizedDescription
      }
    }

    activeLoginTask = task
    await task.value
  }

  /// Transitions atomically into a newly authenticated session, invalidating any prior generation first.
  public func establishAuthenticatedSession(origin: String, response: MobileLoginResponse) async throws {
    let now = clock()
    // P1-1 HARD INVARIANT: Increment `sessionGen`, clear `activeSession`, and dismiss any active Reauth
    // prompt SYNCHRONOUSLY BEFORE cancelling/waking rotation waiters or crossing any `await` boundary!
    // Otherwise a woken waiter running during `await quickLookStore.clearAll()` would still observe
    // the old scope as valid and transmit Account A's secrets.
    sessionGen &+= 1
    let gen = sessionGen
    activeSession = nil
    activeSessions = []
    dismissAllReauthPrompts(succeeded: false)
    pendingLogoutConfirmation = nil
    pendingLockedLogoutConfirmation = nil
    cancelAllInFlightTasks()

    await quickLookStore.clearAll()
    guard sessionGen == gen else { return }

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
      sessionGen: gen,
      tokenVersion: 1
    )

    try credentialStore.save(session.toStored())
    lastOrigin = origin
    serverURLInput = origin
    boundLoginOriginKey = Self.canonicalOriginKey(origin)
    UserDefaults.standard.set(origin, forKey: Self.lastOriginDefaultsKey)

    activeSession = session
    activeSessions = []
    signedOutNotice = nil
    pendingLogoutConfirmation = nil
    isLockedByBiometrics = false
    biometricUnlockError = nil
    await snapshotStore.setActiveScope(session.scope)
    onSessionChanged?(session)
  }

  // MARK: - Foreground 7-Day Silent Refresh (P1-1: Independent tokenVersion + Safe Rotation Waiters)

  public func refreshSessionIfNeeded() async {
    guard let session = activeSession else { return }
    let stored = session.toStored()
    let now = clock()
    guard stored.needsSilentRefresh(now: now) else { return }

    if activeRefreshTask != nil {
      await waitForInFlightRotation()
      return
    }

    let capturedCredentials = session.credentials
    let refreshID = UUID()
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if self.activeRefreshTaskID == refreshID {
          self.activeRefreshTask = nil
          self.activeRefreshTaskID = nil
          self.activeRefreshScope = nil
          self.wakeAllRefreshWaiters()
        }
      }
      do {
        let rotated = try await self.api.refreshMobileSession(credentials: capturedCredentials)
        guard !Task.isCancelled,
              self.isCurrentCredentials(capturedCredentials),
              let current = self.activeSession
        else {
          return
        }
        let nowAfter = self.clock()
        let absExpiry = SpaceDateHelper.parseISO8601(rotated.absoluteExpiresAt) ?? current.absoluteExpiresAt
        let boundedAbs = min(absExpiry, current.absoluteExpiresAt)
        let rawExpiry = SpaceDateHelper.parseISO8601(rotated.expiresAt)
          ?? nowAfter.addingTimeInterval(30 * 24 * 60 * 60)
        // P1-1: Bump `tokenVersion` independently of `sessionGen` so late 401s on the revoked old token
        // never evict the newly rotated token, while snapshots stay valid on the same `sessionGen`!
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
          sessionGen: current.sessionGen,
          tokenVersion: current.tokenVersion &+ 1
        )
        try? self.credentialStore.save(next.toStored())
        self.activeSession = next
      } catch let error as LedgerAPIError {
        if error.isSessionInvalidated {
          // R2 P1-1: Refresh request's own 401 is handled directly (`isFromRefreshRequest: true`) without waiting on itself.
          await self.handlePassiveSessionInvalidation(
            for: capturedCredentials,
            error: error,
            isFromRefreshRequest: true
          )
        }
      } catch {
        // Transient network errors never log out or clear cache.
      }
    }
    activeRefreshTaskID = refreshID
    activeRefreshScope = capturedCredentials.scope
    activeRefreshTask = task
    await task.value
  }

  /// Refreshes `/api/mobile/auth/me` to keep spaces, TOTP status, and reauth window synchronized.
  /// R2 P1-2: If membership removal causes `activeSpaceID` to change (or become `nil`), synchronously
  /// clears QuickLook temp files & registered space observers and emits `onSessionChanged` so stale
  /// removed-space balances/streams/filters are wiped and reloaded for the new space (or empty state).
  public func refreshMe() async {
    guard let frozenScope = activeSession?.scope else { return }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }

    do {
      let me = try await api.fetchMe(credentials: creds)
      guard isCurrentScope(frozenScope), var current = activeSession else { return }
      let previousSpaceID = current.activeSpaceID
      current.spaces = me.spaces
      let fallbackSpaceID: String? = {
        if let def = me.defaultSpaceID, me.spaces.contains(where: { $0.id == def }) {
          return def
        }
        return me.spaces.first?.id
      }()
      if let activeID = current.activeSpaceID, !me.spaces.contains(where: { $0.id == activeID }) {
        current.activeSpaceID = fallbackSpaceID
      } else if current.activeSpaceID == nil {
        current.activeSpaceID = fallbackSpaceID
      }
      let spaceDidChange = current.activeSpaceID != previousSpaceID

      current.totpEnabled = me.totpEnabled
      current.remainingRecoveryCodes = me.remainingRecoveryCodes
      current.reauthExpiresAt = SpaceDateHelper.parseISO8601(me.reauthExpiresAt)
      activeSession = current
      try? credentialStore.save(current.toStored())

      if spaceDidChange {
        // Final polish #3: Notify space-change hooks (wiping Overview display & closing open QuickRecordSheet)
        // AND clear QuickLook files SYNCHRONOUSLY BEFORE crossing the first `await`!
        QuickLookTempStore.clearAllSynchronously(baseDirectory: quickLookStore.baseDirectory)
        notifyActiveSpaceChanged(current.activeSpaceID)
        await quickLookStore.clearSession(sessionGen: current.sessionGen)
        guard isCurrentScope(frozenScope) else { return }
        onSessionChanged?(current)
      }
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds, error: error)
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
    let frozenScope = current.scope
    current.activeSpaceID = spaceID
    activeSession = current
    try? credentialStore.save(current.toStored())
    // Final polish #3: Clear QuickLook & notify space-change hooks SYNCHRONOUSLY BEFORE the first `await`!
    QuickLookTempStore.clearAllSynchronously(baseDirectory: quickLookStore.baseDirectory)
    notifyActiveSpaceChanged(spaceID)
    await quickLookStore.clearSession(sessionGen: current.sessionGen)
    guard isCurrentScope(frozenScope) else { return }
    onSessionChanged?(current)

    // Best-effort persist default space on server; keep exact `sentCredentials` for 401 tokenVersion matching (R2 P1-1).
    var sentCredentials: LedgerAPIClient.RequestCredentials?
    do {
      let creds = try await resolveActiveCredentials(forFrozenScope: frozenScope)
      sentCredentials = creds
      try await api.setDefaultSpace(spaceID: spaceID, credentials: creds)
    } catch let error as LedgerAPIError where error.isSessionInvalidated {
      if let sentCredentials {
        await handlePassiveSessionInvalidation(for: sentCredentials, error: error)
      }
    } catch {
      // Non-fatal if offline or scope changed.
    }
  }

  // MARK: - Red-Team C1 + P1-1 + R2 P1-1: Generation, TokenVersion & Rotation-Window 401 Handling

  @discardableResult
  public func handleErrorIfSessionExpired(
    _ error: LedgerAPIError,
    credentials: LedgerAPIClient.RequestCredentials
  ) async -> Bool {
    guard error.isSessionInvalidated else {
      return false
    }
    return await handlePassiveSessionInvalidation(for: credentials, error: error)
  }

  /// Backward-compatible scope-only entry point (captures active session's current `tokenVersion`).
  @discardableResult
  public func handleErrorIfSessionExpired(_ error: LedgerAPIError, scope: SessionScope) async -> Bool {
    guard error.isSessionInvalidated else {
      return false
    }
    return await handlePassiveSessionInvalidation(for: scope, error: error)
  }

  /// Processes passive 401 ONLY if BOTH `(origin, userID, sessionGen)` AND `tokenVersion` match the active session.
  /// R2 P1-1 + Final polish #1:
  /// - A non-refresh request's 401 arriving while a same-generation silent token rotation is in flight
  ///   NEVER cancels the rotation; it waits for the rotation to settle and re-checks `tokenVersion`.
  /// - If the waiting task is cancelled (e.g. superseded by a newer refresh) OR the same-generation
  ///   rotation is still in flight when waking up, immediately returns `false` without evicting the session
  ///   or cancelling the in-flight rotation.
  @discardableResult
  public func handlePassiveSessionInvalidation(
    for credentials: LedgerAPIClient.RequestCredentials,
    error: LedgerAPIError? = nil,
    isFromRefreshRequest: Bool = false
  ) async -> Bool {
    if !isFromRefreshRequest, Task.isCancelled {
      return false
    }
    guard isCurrentCredentials(credentials) else {
      return false
    }
    if !isFromRefreshRequest,
       activeRefreshTask != nil,
       activeRefreshScope == credentials.scope {
      await waitForInFlightRotation()
      guard !Task.isCancelled,
            !(activeRefreshTask != nil && activeRefreshScope == credentials.scope)
      else {
        return false
      }
    }
    if !isFromRefreshRequest, Task.isCancelled {
      return false
    }
    guard isCurrentCredentials(credentials) else {
      return false
    }
    return await finalizePassiveInvalidation(scope: credentials.scope, error: error)
  }

  @discardableResult
  public func handlePassiveSessionInvalidation(
    for scope: SessionScope,
    error: LedgerAPIError? = nil
  ) async -> Bool {
    guard let currentCreds = activeSession?.credentials, currentCreds.scope == scope else {
      return false
    }
    return await handlePassiveSessionInvalidation(
      for: currentCreds,
      error: error,
      isFromRefreshRequest: false
    )
  }

  private func finalizePassiveInvalidation(scope: SessionScope, error: LedgerAPIError?) async -> Bool {
    let invalidatedPartition = scope.partition
    // Invalidate session state synchronously BEFORE waking rotation waiters or invoking cancel hooks.
    sessionGen &+= 1
    activeSession = nil
    activeSessions = []
    isLockedByBiometrics = false
    biometricUnlockError = nil
    showPrivacyMask = false
    dismissAllReauthPrompts(succeeded: false)
    pendingLogoutConfirmation = nil
    pendingLockedLogoutConfirmation = nil
    cancelAllInFlightTasks()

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

  // MARK: - Active Logout (item:893 + P1-2 Immutable Confirmation Snapshot & Scope Verification)

  public func requestLogout(isRevokeAll: Bool = false) async {
    // R2 P1-4 defense-in-depth: While locked, never open destructive settings confirmation; route to keep-only locked flow.
    if isLockedByBiometrics {
      _ = await requestLockedScreenLogout()
      return
    }
    guard let session = activeSession else { return }
    let frozenScope = session.scope
    let count = await outboxStore.unfinishedDraftCount(for: session.partition, now: clock())
    guard isCurrentScope(frozenScope) else { return }
    if count > 0 {
      pendingLogoutConfirmation = LogoutOutboxConfirmation(
        scope: frozenScope,
        pendingCount: count,
        isRevokeAll: isRevokeAll
      )
      return
    }
    await performLogout(for: frozenScope, draftDisposition: .keepLocalDrafts, isRevokeAll: isRevokeAll)
  }

  /// R2 P1-4: Lock-screen sign-out flow that works on cold start even when `SettingsView` is unmounted
  /// and NEVER exposes local draft destruction to an unauthenticated/locked user.
  /// Returns a confirmation snapshot when pending drafts exist (keep-only); otherwise signs out immediately and returns `nil`.
  @discardableResult
  public func requestLockedScreenLogout() async -> LogoutOutboxConfirmation? {
    guard let session = activeSession else { return nil }
    let frozenScope = session.scope
    let count = await outboxStore.unfinishedDraftCount(for: session.partition, now: clock())
    guard isCurrentScope(frozenScope) else { return nil }
    if count > 0 {
      let confirmation = LogoutOutboxConfirmation(
        scope: frozenScope,
        pendingCount: count,
        isRevokeAll: false
      )
      pendingLockedLogoutConfirmation = confirmation
      return confirmation
    }
    await performLogout(for: frozenScope, draftDisposition: .keepLocalDrafts, isRevokeAll: false)
    return nil
  }

  /// R2 P1-4: Completes lock-screen logout strictly preserving all local Outbox drafts (never destroys drafts).
  public func confirmLockedScreenLogout(confirmation: LogoutOutboxConfirmation) async {
    if pendingLockedLogoutConfirmation?.id == confirmation.id {
      pendingLockedLogoutConfirmation = nil
    }
    await performLogout(
      for: confirmation.scope,
      draftDisposition: .keepLocalDrafts,
      isRevokeAll: false
    )
  }

  public func cancelLockedScreenLogout(confirmationID: UUID? = nil) {
    if let confirmationID {
      if pendingLockedLogoutConfirmation?.id == confirmationID {
        pendingLockedLogoutConfirmation = nil
      }
    } else {
      pendingLockedLogoutConfirmation = nil
    }
  }

  /// P1-2: Accepts the immutable confirmation snapshot captured BEFORE SwiftUI dismisses `.confirmationDialog`,
  /// preventing `isRevokeAll` from silently downgrading to single-device logout.
  public func confirmLogout(
    confirmation: LogoutOutboxConfirmation,
    draftDisposition: LogoutDraftDisposition
  ) async {
    if pendingLogoutConfirmation?.id == confirmation.id {
      pendingLogoutConfirmation = nil
    }
    // R2 P1-4 defense-in-depth: Never allow destroying local drafts while device is locked!
    let effectiveDisposition: LogoutDraftDisposition = isLockedByBiometrics ? .keepLocalDrafts : draftDisposition
    await performLogout(
      for: confirmation.scope,
      draftDisposition: effectiveDisposition,
      isRevokeAll: confirmation.isRevokeAll
    )
  }

  public func confirmLogout(draftDisposition: LogoutDraftDisposition) async {
    guard let confirmation = pendingLogoutConfirmation else { return }
    await confirmLogout(confirmation: confirmation, draftDisposition: draftDisposition)
  }

  public func cancelPendingLogout(confirmationID: UUID? = nil) {
    if let confirmationID {
      if pendingLogoutConfirmation?.id == confirmationID {
        pendingLogoutConfirmation = nil
      }
    } else {
      pendingLogoutConfirmation = nil
    }
  }

  public func performLogout(
    for frozenScope: SessionScope,
    draftDisposition: LogoutDraftDisposition,
    isRevokeAll: Bool
  ) async {
    guard isCurrentScope(frozenScope), let session = activeSession else { return }
    let partition = session.partition

    if isRevokeAll {
      // Final polish #2: NEVER treat a 401 on `revoke-all` as success! Other devices remain active unless
      // the server explicitly confirms `revokeAllSessions`. Route 401 through `sentCredentials`-bound
      // rotation-safe invalidation; if rotation kept the session alive with a fresh token, retry ONCE.
      var serverConfirmedRevokeAll = false
      for attempt in 0..<2 {
        do {
          _ = try await executeWithReauth(
            frozenScope: frozenScope,
            reason: "退出全部设备需要先验证当前密码",
            handleSessionInvalidatedOn401: true
          ) { activeCreds in
            try await self.api.revokeAllSessions(credentials: activeCreds)
          }
          serverConfirmedRevokeAll = true
          break
        } catch let error as LedgerAPIError {
          if error.isSessionInvalidated {
            if attempt == 0, isCurrentScope(frozenScope) {
              // Stale-token 401 waited for in-flight rotation and session stayed alive with new token -> retry once.
              continue
            }
            // Genuine 401 already triggered passive teardown (without false "已退出全部设备" notice),
            // or retry still failed -> surface failure and NEVER claim revoke-all succeeded!
            if isCurrentScope(frozenScope) {
              sessionsErrorMessage = "全端退出未能确认完成（\(error.localizedDescription)），请重试。"
            }
            return
          } else {
            if isCurrentScope(frozenScope) {
              sessionsErrorMessage = error.localizedDescription
            }
            return
          }
        } catch {
          if isCurrentScope(frozenScope) {
            sessionsErrorMessage = error.localizedDescription
          }
          return
        }
      }
      guard serverConfirmedRevokeAll else {
        return
      }
    } else {
      if let creds = try? await resolveActiveCredentials(forFrozenScope: frozenScope) {
        _ = try? await api.logoutMobileSession(credentials: creds)
      }
    }

    // P1-2: Re-verify `frozenScope` AFTER awaiting network logout so a stale logout can NEVER wipe a newer session!
    guard isCurrentScope(frozenScope) else {
      return
    }

    // P1-1 + P1-3: Invalidate session state synchronously BEFORE cancelling tasks & waking rotation waiters!
    sessionGen &+= 1
    activeSession = nil
    activeSessions = []
    isLockedByBiometrics = false
    biometricUnlockError = nil
    showPrivacyMask = false
    dismissAllReauthPrompts(succeeded: false)
    pendingLogoutConfirmation = nil
    pendingLockedLogoutConfirmation = nil
    cancelAllInFlightTasks()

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

  // MARK: - 10-Minute Reauth Pause + Automatic Single Replay (P1-1 + P1-6)

  public func reauthRemainingSeconds(now: Date? = nil) -> Int {
    guard let expires = activeSession?.reauthExpiresAt else { return 0 }
    let remaining = expires.timeIntervalSince(now ?? clock())
    return max(0, Int(floor(remaining)))
  }

  /// Runs a Reauth-protected operation. On `403 reauth_required`, pauses WITHOUT logging out,
  /// opens `ReauthSheet` on the single active host (`activeReauthHost`), and replays ONCE upon verification.
  /// R2 P1-1: When `handleSessionInvalidatedOn401` is true, 401 errors are routed using the EXACT
  /// `sentCredentials` (including `tokenVersion`) that triggered the 401, never re-reading `activeSession?.credentials`.
  public func executeWithReauth<T: Sendable>(
    frozenScope: SessionScope? = nil,
    host: ReauthHost? = nil,
    reason: String,
    handleSessionInvalidatedOn401: Bool = false,
    operation: @escaping @Sendable (LedgerAPIClient.RequestCredentials) async throws -> T
  ) async throws -> T {
    guard let scope = frozenScope ?? activeSession?.scope else {
      throw LedgerAPIError.serverError(.init(statusCode: 401, code: "session_required"))
    }
    let initialCreds = try await resolveActiveCredentials(forFrozenScope: scope)

    do {
      return try await operation(initialCreds)
    } catch let error as LedgerAPIError where error.isReauthRequired {
      guard isCurrentScope(scope) else {
        throw LedgerAPIError.sessionScopeChanged
      }
      let windowSeconds: Int
      if case .serverError(let payload) = error {
        windowSeconds = payload.reauthWindowSeconds ?? 600
      } else {
        windowSeconds = 600
      }

      let verified = await awaitUserReauth(
        scope: scope,
        host: host ?? activeReauthHost,
        reason: reason,
        windowSeconds: windowSeconds
      )
      guard verified, isCurrentScope(scope) else {
        throw error
      }
      let replayCreds = try await resolveActiveCredentials(forFrozenScope: scope)
      do {
        return try await operation(replayCreds)
      } catch let replayError as LedgerAPIError where replayError.isSessionInvalidated && handleSessionInvalidatedOn401 {
        await handlePassiveSessionInvalidation(for: replayCreds, error: replayError)
        throw replayError
      }
    } catch let error as LedgerAPIError where error.isSessionInvalidated && handleSessionInvalidatedOn401 {
      await handlePassiveSessionInvalidation(for: initialCreds, error: error)
      throw error
    }
  }

  private func awaitUserReauth(
    scope: SessionScope,
    host: ReauthHost,
    reason: String,
    windowSeconds: Int
  ) async -> Bool {
    dismissAllReauthPrompts(succeeded: false)
    let prompt = ReauthPromptState(
      scope: scope,
      host: host,
      reason: reason,
      windowSeconds: windowSeconds
    )
    reauthPrompt = prompt
    return await withCheckedContinuation { continuation in
      self.reauthContinuation = (prompt.id, continuation)
    }
  }

  /// Submits current password to `POST /api/auth/reauth` bound strictly to `promptID` and `prompt.scope` (P1-1 + P1-6).
  public func submitReauthPassword(_ password: String, promptID: UUID? = nil) async {
    guard var prompt = reauthPrompt else { return }
    if let promptID, prompt.id != promptID {
      return
    }
    let frozenScope = prompt.scope
    guard isCurrentScope(frozenScope) else {
      dismissReauthPrompt(promptID: prompt.id, succeeded: false)
      return
    }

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

    // P1-1: Freeze scope BEFORE awaiting any in-flight token rotation so Account A's password can NEVER go to Account B!
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      dismissReauthPrompt(promptID: prompt.id, succeeded: false)
      return
    }

    guard reauthPrompt?.id == prompt.id, isCurrentScope(frozenScope) else {
      return
    }

    do {
      let response = try await api.reauthenticate(password: password, credentials: creds)
      guard reauthPrompt?.id == prompt.id, isCurrentScope(frozenScope), var live = activeSession else {
        dismissReauthPrompt(promptID: prompt.id, succeeded: false)
        return
      }
      live.reauthExpiresAt = SpaceDateHelper.parseISO8601(response.reauthExpiresAt)
        ?? clock().addingTimeInterval(TimeInterval(response.reauthWindowSeconds))
      activeSession = live
      dismissReauthPrompt(promptID: prompt.id, succeeded: true)
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        // R2 P1-1: Wait for any in-flight same-gen rotation before deciding whether to evict!
        let evicted = await handlePassiveSessionInvalidation(for: creds, error: error)
        if !evicted, reauthPrompt?.id == prompt.id {
          var updated = reauthPrompt ?? prompt
          updated.isSubmitting = false
          updated.errorMessage = "令牌刚完成刷新，请重试验证。"
          reauthPrompt = updated
        }
        return
      }
      guard reauthPrompt?.id == prompt.id else { return }
      var updated = reauthPrompt ?? prompt
      updated.isSubmitting = false
      updated.errorMessage = error.localizedDescription
      if let retryAfter = error.retryAfterSeconds {
        updated.rateLimitUntil = clock().addingTimeInterval(TimeInterval(retryAfter))
      }
      reauthPrompt = updated
    } catch {
      guard reauthPrompt?.id == prompt.id else { return }
      var updated = reauthPrompt ?? prompt
      updated.isSubmitting = false
      updated.errorMessage = error.localizedDescription
      reauthPrompt = updated
    }
  }

  /// P1-6: Cancels ONLY the matching `promptID` (or active prompt when `promptID == nil`),
  /// guaranteeing stale window/sheet close events can never cancel a newer Reauth continuation.
  public func cancelReauthPrompt(promptID: UUID? = nil) {
    if let promptID {
      dismissReauthPrompt(promptID: promptID, succeeded: false)
    } else {
      dismissAllReauthPrompts(succeeded: false)
    }
  }

  private func dismissReauthPrompt(promptID: UUID, succeeded: Bool) {
    if reauthPrompt?.id == promptID {
      reauthPrompt = nil
    }
    if let pending = reauthContinuation, pending.promptID == promptID {
      reauthContinuation = nil
      pending.continuation.resume(returning: succeeded)
    }
  }

  private func dismissAllReauthPrompts(succeeded: Bool) {
    reauthPrompt = nil
    if let pending = reauthContinuation {
      reauthContinuation = nil
      pending.continuation.resume(returning: succeeded)
    }
  }

  // MARK: - Active Sessions Management

  public func loadActiveSessions() async {
    guard let frozenScope = activeSession?.scope else { return }
    let creds: LedgerAPIClient.RequestCredentials
    do {
      creds = try await resolveActiveCredentials(forFrozenScope: frozenScope)
    } catch {
      return
    }

    isLoadingSessions = true
    sessionsErrorMessage = nil
    defer { isLoadingSessions = false }

    do {
      let list = try await api.listSessions(credentials: creds)
      guard isCurrentScope(frozenScope) else { return }
      activeSessions = list
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        await handlePassiveSessionInvalidation(for: creds, error: error)
      } else if isCurrentScope(frozenScope) {
        sessionsErrorMessage = error.localizedDescription
      }
    } catch {
      if isCurrentScope(frozenScope) {
        sessionsErrorMessage = error.localizedDescription
      }
    }
  }

  public func revokeSession(_ target: SessionSummaryDTO) async -> Bool {
    guard let session = activeSession else { return false }
    if target.isCurrent {
      await requestLogout(isRevokeAll: false)
      return true
    }

    let frozenScope = session.scope
    sessionsErrorMessage = nil
    do {
      try await executeWithReauth(
        frozenScope: frozenScope,
        reason: "踢出设备「\(target.displayTitle)」需要先验证当前密码",
        handleSessionInvalidatedOn401: true
      ) { activeCreds in
        try await self.api.revokeSession(sessionID: target.id, credentials: activeCreds)
      }
      guard isCurrentScope(frozenScope) else { return false }
      activeSessions.removeAll { $0.id == target.id }
      return true
    } catch let error as LedgerAPIError {
      if error.isSessionInvalidated {
        // R2 P1-1: Already evaluated against the exact `sentCredentials` inside `executeWithReauth`.
        // If session stayed alive (stale tokenVersion during rotation), surface a safe retry hint without logging out.
        if isCurrentScope(frozenScope) {
          sessionsErrorMessage = "令牌刚完成刷新，请重试踢出操作。"
        }
      } else if !error.isReauthRequired && isCurrentScope(frozenScope) {
        sessionsErrorMessage = error.localizedDescription
      }
      return false
    } catch {
      if isCurrentScope(frozenScope) {
        sessionsErrorMessage = error.localizedDescription
      }
      return false
    }
  }

  // MARK: - Privacy Mask & Fail-Closed Biometric Lock Lifecycle (P1-5)

  public func handleIOSScenePhase(
    _ phase: AppLifecyclePhase,
    privacyMaskEnabled: Bool,
    biometricLockEnabled: Bool,
    biometricTimeout: BiometricLockTimeout
  ) {
    // Hard rule preserved: iOS privacy mask strictly .background ONLY (NEVER .inactive).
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
        biometricUnlockError = nil
      }
      backgroundedAt = nil
    }
  }

  /// P1-5: macOS global hidden listener + biometric lock timer (never masks merely unfocused windows).
  public func handleMacHiddenChange(
    isHidden: Bool,
    privacyMaskEnabled: Bool,
    biometricLockEnabled: Bool = false,
    biometricTimeout: BiometricLockTimeout = .oneMinute
  ) {
    showPrivacyMask = PrivacyMaskPolicy.shouldShowMacPrivacyMask(
      isEnabled: privacyMaskEnabled,
      isAuthenticated: isAuthenticated,
      isApplicationHidden: isHidden
    )

    if isHidden {
      if backgroundedAt == nil {
        backgroundedAt = clock()
      }
    } else {
      if PrivacyMaskPolicy.shouldLockOnReturnToForeground(
        biometricLockEnabled: biometricLockEnabled,
        isAuthenticated: isAuthenticated,
        backgroundedAt: backgroundedAt,
        now: clock(),
        timeout: biometricTimeout
      ) {
        isLockedByBiometrics = true
        biometricUnlockError = nil
      }
      backgroundedAt = nil
    }
  }

  /// P1-5: macOS screen sleep / session lock records timestamp for biometric unlock on wake.
  public func handleMacScreenOrSessionLocked() {
    guard isAuthenticated else { return }
    if backgroundedAt == nil {
      backgroundedAt = clock()
    }
  }

  public func handleMacBecameActive(
    privacyMaskEnabled: Bool,
    biometricLockEnabled: Bool,
    biometricTimeout: BiometricLockTimeout
  ) {
    handleMacHiddenChange(
      isHidden: false,
      privacyMaskEnabled: privacyMaskEnabled,
      biometricLockEnabled: biometricLockEnabled,
      biometricTimeout: biometricTimeout
    )
  }

  /// P1-5 Fail-Closed: Biometrics unavailable or evaluation failure MUST keep `isLockedByBiometrics == true`!
  public func unlockWithBiometrics() async -> Bool {
    biometricUnlockError = nil
    let outcome = await biometricEvaluator.evaluateDeviceOwner(
      localizedReason: "解锁 Ledger 查看个人财务数据"
    )
    switch outcome {
    case .authenticated:
      isLockedByBiometrics = false
      biometricUnlockError = nil
      pendingLockedLogoutConfirmation = nil
      return true
    case .failed(let reason):
      isLockedByBiometrics = true
      biometricUnlockError = reason
      return false
    case .unavailable(let reason):
      isLockedByBiometrics = true
      biometricUnlockError = "无法验证本机身份（\(reason)）。已保持锁定，请先在系统设置启用密码或退出登录。"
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
    activeRefreshTaskID = nil
    activeRefreshScope = nil
    wakeAllRefreshWaiters()

    for hook in cancelSessionHooks.values {
      hook()
    }
    for task in inFlightTasks.values {
      task.cancel()
    }
    inFlightTasks.removeAll()
  }

  public static func canonicalOriginKey(_ raw: String) -> String {
    if let normalized = try? OriginNormalizer.normalize(raw) {
      return normalized
    }
    return raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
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
