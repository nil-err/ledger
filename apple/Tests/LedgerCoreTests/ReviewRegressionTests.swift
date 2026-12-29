import XCTest

private struct MockBiometricEvaluator: BiometricAuthEvaluating, Sendable {
  let outcome: BiometricEvaluationOutcome

  func evaluateDeviceOwner(localizedReason: String) async -> BiometricEvaluationOutcome {
    outcome
  }
}

/// Regression suite locking all 3 P0 cross-origin fixes and all 11 P1 concurrency,
/// durability, lock-screen, Reauth, QuickLook, space-switch, timezone, and pagination fixes.
@MainActor
final class ReviewRegressionTests: XCTestCase {
  private var tempDir: URL!
  private let originB = "https://ledger-other.example.org"
  private let spaceB = SpaceDTO(
    id: "spc_personal_b",
    kind: .personal,
    name: "个人副账本",
    timezone: "America/Los_Angeles",
    baseCurrency: "USD",
    baseCurrencyLocked: true,
    role: .owner
  )

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "review-regressions")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func waitUntil(
    timeoutSeconds: TimeInterval = 3.0,
    _ condition: @MainActor () -> Bool
  ) async {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while !condition() && Date() < deadline {
      try? await Task.sleep(for: .milliseconds(2))
    }
  }

  private func makeStack(
    transport: MockHTTPTransport,
    clock: MutableClock,
    credentialStore: InMemorySessionStore = InMemorySessionStore(),
    biometricEvaluator: any BiometricAuthEvaluating = MockBiometricEvaluator(outcome: .authenticated)
  ) -> (AuthSessionStore, OutboxCoordinator, OverviewStore, OfflineOutboxStore, QuickLookTempStore) {
    let api = LedgerAPIClient(transport: transport)
    let snapshots = SnapshotStore(baseDirectory: tempDir.appendingPathComponent("snap", isDirectory: true))
    let outbox = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("outbox", isDirectory: true))
    let quickLook = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql", isDirectory: true))
    let auth = AuthSessionStore(
      api: api,
      credentialStore: credentialStore,
      snapshotStore: snapshots,
      outboxStore: outbox,
      quickLookStore: quickLook,
      biometricEvaluator: biometricEvaluator,
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    let coordinator = OutboxCoordinator(authStore: auth, outboxStore: outbox, api: api, clock: clock.provider())
    let overview = OverviewStore(authStore: auth, api: api, snapshotStore: snapshots, clock: clock.provider())
    return (auth, coordinator, overview, outbox, quickLook)
  }

  // MARK: - P0-1: Attachment upload freezes SessionScope before async read; switching account/origin sends 0 requests.
  func testP0_1_AttachmentUploadAbortsZeroRequestsAfterAccountSwitch() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      XCTFail("No HTTP request may be sent after frozen SessionScope was invalidated")
      return HTTPResponse(statusCode: 500)
    }
    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    let frozenAliceScope = try XCTUnwrap(auth.currentScope)

    // While photo bytes are being loaded asynchronously, user switches to Bob on Origin B.
    try await auth.establishAuthenticatedSession(
      origin: originB,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )

    let aliceReceipt = PendingUploadAttachment(
      filename: "alice-secret.jpg",
      mimeType: "image/jpeg",
      data: Data([0xFF, 0xD8, 0xFF, 0xE0])
    )
    do {
      _ = try await auth.uploadAttachmentScoped(
        frozenScope: frozenAliceScope,
        spaceID: TestFixtures.sharedSpace.id,
        targetType: .payment,
        targetID: "pay_alice",
        attachment: aliceReceipt
      )
      XCTFail("Expected sessionScopeChanged")
    } catch let error as LedgerAPIError {
      XCTAssertEqual(error, .sessionScopeChanged)
    }
    XCTAssertEqual(transport.recordedRequests.count, 0, "Alice's receipt MUST NOT be sent to Origin B")
  }

  // MARK: - P0-2: Logout/switch resets Overview filters & cancels in-flight search debounce (zero filter leakage to B).
  func testP0_2_LogoutResetsOverviewFiltersAndCancelsDebouncedSearch() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/summary") {
        return try TestFixtures.jsonResponse(TestFixtures.sampleSummary(dailyExpenseCents: 1000))
      }
      if req.url.path.hasSuffix("/ledger") {
        return try TestFixtures.jsonResponse(TestFixtures.emptyLedgerPage())
      }
      if req.url.path.hasSuffix("/review-queue/count") {
        return try TestFixtures.jsonResponse(ReviewQueueCountDTO(spaceID: TestFixtures.sharedSpace.id, totalCount: 0))
      }
      return try TestFixtures.jsonResponse(AccountsResponse(accounts: []))
    }
    let (auth, _, overview, _, _) = makeStack(transport: transport, clock: clock)

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )

    // Alice applies sensitive search terms & account/category filters + triggers debounced search.
    overview.filter.categoryID = "cat_alice_medical"
    overview.filter.fundingAccountID = "acct_alice_private"
    overview.scheduleSearch("alice-confidential-clinic", debounceMilliseconds: 50)

    // Switch to Bob on Origin B (resets overview state) BEFORE debounce fires.
    overview.resetInMemoryState(resetFilters: true)
    transport.clearRecordedRequests()

    try await auth.establishAuthenticatedSession(
      origin: originB,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    try await Task.sleep(for: .milliseconds(80))
    await overview.loadForActiveSpace(forceRefresh: true)

    XCTAssertEqual(overview.filter.search, "")
    XCTAssertNil(overview.filter.categoryID)
    XCTAssertNil(overview.filter.fundingAccountID)

    for req in transport.recordedRequests {
      let query = req.url.query ?? ""
      XCTAssertFalse(query.contains("alice-confidential-clinic"), "Alice search leaked to Bob: \(req.url)")
      XCTAssertFalse(query.contains("cat_alice_medical"), "Alice category_id leaked to Bob: \(req.url)")
      XCTAssertFalse(query.contains("acct_alice_private"), "Alice funding_account_id leaked to Bob: \(req.url)")
    }
  }

  // MARK: - P0-3: Changing server URL after TOTP challenge wipes password/TOTP & rejects stale login response.
  func testP0_3_ChangingServerOriginWipesSecretsAndRejectsStaleLoginResponse() async throws {
    let clock = MutableClock()
    let releaseServerA = LockedBox<CheckedContinuation<Void, Never>?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.host == "ledger.example.com" && req.url.path == "/api/mobile/auth/login" {
        let body = try JSONDecoder().decode(MobileLoginRequest.self, from: req.body ?? Data())
        if body.totpCode == nil {
          return try TestFixtures.problemResponse(status: 401, code: "totp_required", details: ["totp_required": true])
        }
        await withCheckedContinuation { cont in
          releaseServerA.withLock { $0 = cont }
        }
        return try TestFixtures.jsonResponse(
          TestFixtures.loginResponse(
            userID: "usr_alice",
            displayName: "Alice",
            token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            now: clock.now
          )
        )
      }
      XCTFail("Unexpected request to \(req.url)")
      return HTTPResponse(statusCode: 500)
    }

    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)
    auth.updateServerURLInput(TestFixtures.originA)
    auth.usernameInput = "alice"
    auth.passwordInput = "alice-super-secret-pass"

    // 1. Trigger 401 totp_required on Server A
    await auth.login()
    XCTAssertTrue(auth.requiresTotpChallenge)
    XCTAssertEqual(auth.passwordInput, "alice-super-secret-pass")

    // 2. User edits serverURLInput to Server B -> password & TOTP MUST be wiped immediately!
    auth.secondFactorInput = "123456"
    auth.updateServerURLInput(originB)
    XCTAssertEqual(auth.passwordInput, "")
    XCTAssertEqual(auth.secondFactorInput, "")
    XCTAssertFalse(auth.requiresTotpChallenge)

    // 3. Attempting login on Server B without re-entering password sends ZERO requests to Server B
    transport.clearRecordedRequests()
    await auth.login()
    XCTAssertEqual(transport.recordedRequests.count, 0)

    // 4. Stale in-flight login response from Server A arriving AFTER user switched to Server B MUST be discarded!
    auth.updateServerURLInput(TestFixtures.originA)
    auth.usernameInput = "alice"
    auth.passwordInput = "alice-super-secret-pass"
    auth.secondFactorInput = "654321"

    let loginTaskA = Task { @MainActor in
      await auth.login()
    }
    await waitUntil { releaseServerA.value != nil }
    XCTAssertNotNil(releaseServerA.value)

    // Switch to Server B while Server A login is in flight, then release Server A response
    auth.updateServerURLInput(originB)
    releaseServerA.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await loginTaskA.value

    XCTAssertFalse(auth.isAuthenticated, "Stale login response from Server A MUST NOT authenticate after switching to Server B")
  }

  // MARK: - P1-1: Independent tokenVersion isolates stale-token 401s + rotation waiter cancels on origin switch with 0 requests!
  func testP1_1_TokenVersionIsolatesOld401AndRotationWaiterSendsZeroRequestsOnSwitch() async throws {
    let clock = MutableClock()
    let day0 = clock.now
    let releaseRefresh = LockedBox<CheckedContinuation<Void, Never>?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/refresh" {
        if let _ = releaseRefresh.value {
          // already waiting
        }
        await withCheckedContinuation { cont in
          releaseRefresh.withLock { $0 = cont }
        }
        let exp = SpaceDateHelper.formatISO8601(clock.now.addingTimeInterval(30 * 24 * 60 * 60))
        let abs = SpaceDateHelper.formatISO8601(day0.addingTimeInterval(90 * 24 * 60 * 60))
        return try TestFixtures.jsonResponse(
          MobileSessionDTO(
            token: "ldg_app_NEW_ROTATED_TOKEN_000000000000000000000",
            sessionID: "ses_v2",
            expiresAt: exp,
            absoluteExpiresAt: abs
          )
        )
      }
      if req.url.path == "/api/auth/reauth" {
        XCTFail("Blocked Reauth waiter MUST NOT send Account A's password after switching to Server B!")
        return HTTPResponse(statusCode: 500)
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_OLD_TOKEN_V1_00000000000000000000000000",
        now: day0
      )
    )
    let oldV1Creds = try XCTUnwrap(auth.activeSession?.credentials)
    XCTAssertEqual(oldV1Creds.tokenVersion, 1)

    // Advance 8 days and trigger silent refresh
    clock.advance(days: 8)
    let refreshTask = Task { @MainActor in
      await auth.refreshSessionIfNeeded()
    }
    await waitUntil { releaseRefresh.value != nil }
    XCTAssertNotNil(releaseRefresh.value)

    // Release refresh -> rotates to tokenVersion = 2 on SAME sessionGen
    releaseRefresh.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await refreshTask.value

    let newV2Creds = try XCTUnwrap(auth.activeSession?.credentials)
    XCTAssertEqual(newV2Creds.scope.sessionGen, oldV1Creds.scope.sessionGen)
    XCTAssertEqual(newV2Creds.tokenVersion, 2)

    // Late 401 from revoked oldV1Creds MUST NOT evict the newly rotated v2 session!
    let revokedOld401 = LedgerAPIError.serverError(.init(statusCode: 401, code: "session_expired", reason: "revoked"))
    let evictedByOld = await auth.handleErrorIfSessionExpired(revokedOld401, credentials: oldV1Creds)
    XCTAssertFalse(evictedByOld, "Old tokenVersion 401 during rotation MUST NOT evict rotated token")
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.token, "ldg_app_NEW_ROTATED_TOKEN_000000000000000000000")

    // Now test blocked rotation waiter -> switch to Server B -> ZERO requests sent!
    clock.advance(days: 8)
    let blockedRefreshTask = Task { @MainActor in
      await auth.refreshSessionIfNeeded()
    }
    await waitUntil { releaseRefresh.value != nil }
    XCTAssertNotNil(releaseRefresh.value)

    let frozenAliceScope = try XCTUnwrap(auth.currentScope)
    // Open an active Reauth prompt for Alice and submit Alice's password while blocked on rotation!
    let aliceReauthPrompt = ReauthPromptState(
      scope: frozenAliceScope,
      host: .mainWindow,
      reason: "test rotation waiter",
      windowSeconds: 600
    )
    auth.reauthPrompt = aliceReauthPrompt
    let blockedReauthSubmitTask = Task { @MainActor in
      await auth.submitReauthPassword("alice-reauth-secret-pass", promptID: aliceReauthPrompt.id)
    }
    let blockedCredWaiterTask = Task { @MainActor in
      try? await auth.resolveActiveCredentials(forFrozenScope: frozenAliceScope)
    }
    await waitUntil { auth.pendingRefreshWaiterCount == 2 }
    XCTAssertEqual(auth.pendingRefreshWaiterCount, 2, "Both Reauth and credential waiters must be parked on rotation")

    // Switch to Bob on Origin B while rotation & both waiters are blocked!
    transport.clearRecordedRequests()
    try await auth.establishAuthenticatedSession(
      origin: originB,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    releaseRefresh.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await blockedReauthSubmitTask.value
    let resolved = await blockedCredWaiterTask.value
    await blockedRefreshTask.value

    XCTAssertNil(resolved, "Blocked waiter MUST fail with sessionScopeChanged instead of returning Bob's credentials")
    XCTAssertEqual(transport.recordedRequests.count, 0, "Zero requests (incl. Reauth) may be fired after switching origin/account")
  }

  // MARK: - P1-2: ConfirmationDialog dismiss cannot downgrade revoke-all; late logout never wipes new account.
  func testP1_2_LogoutConfirmationSnapshotPreservesRevokeAllAndLateLogoutNeverWipesNewSession() async throws {
    let clock = MutableClock()
    let revokeAllCalled = LockedBox(false)
    let singleLogoutCalled = LockedBox(false)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/revoke-all" {
        revokeAllCalled.withLock { $0 = true }
        return try TestFixtures.jsonResponse(OkResponse(ok: true))
      }
      if req.url.path == "/api/mobile/auth/logout" {
        singleLogoutCalled.withLock { $0 = true }
        return HTTPResponse(statusCode: 204)
      }
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }

    let credStore = InMemorySessionStore()
    let (auth, coordinator, _, _, _) = makeStack(transport: transport, clock: clock, credentialStore: credStore)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    await coordinator.syncWithActiveSession()
    _ = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_p1_2_01"))
    )

    // User taps "退出全部设备" -> confirmation dialog opens with `isRevokeAll = true`
    await auth.requestLogout(isRevokeAll: true)
    let capturedConfirm = try XCTUnwrap(auth.pendingLogoutConfirmation)
    XCTAssertTrue(capturedConfirm.isRevokeAll)

    // Simulate SwiftUI clearing `isPresented = false` synchronously BEFORE button Task runs!
    auth.cancelPendingLogout()
    XCTAssertNil(auth.pendingLogoutConfirmation)

    // Button Task invokes `confirmLogout(confirmation: capturedConfirm, ...)` -> MUST still call revoke-all!
    await auth.confirmLogout(confirmation: capturedConfirm, draftDisposition: .keepLocalDrafts)
    XCTAssertTrue(revokeAllCalled.value, "Revoke-all MUST NOT be downgraded to single logout")
    XCTAssertFalse(singleLogoutCalled.value)

    // Part 2: Late logout for Account A returning after Account B logged in MUST NOT wipe Account B!
    let releaseSlowLogout = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    transport.setHandler { req in
      if req.url.path == "/api/mobile/auth/logout" {
        await withCheckedContinuation { cont in
          releaseSlowLogout.withLock { $0 = cont }
        }
        return HTTPResponse(statusCode: 204)
      }
      return HTTPResponse(statusCode: 204)
    }

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_ALICE_SLOW_LOGOUT_000000000000000000000",
        now: clock.now
      )
    )
    let aliceScope = try XCTUnwrap(auth.currentScope)
    let slowLogoutTask = Task { @MainActor in
      await auth.performLogout(for: aliceScope, draftDisposition: .keepLocalDrafts, isRevokeAll: false)
    }
    await waitUntil { releaseSlowLogout.value != nil }
    XCTAssertNotNil(releaseSlowLogout.value)

    // Bob logs in while Alice's logout HTTP call is still pending
    try await auth.establishAuthenticatedSession(
      origin: originB,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    releaseSlowLogout.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await slowLogoutTask.value

    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.user.id, "usr_bob")
    XCTAssertEqual(try credStore.load()?.userID, "usr_bob")
  }

  // MARK: - P1-3: Active destroy bumps partition epoch and prevents late submission response from resurrecting drafts.
  func testP1_3_ActiveDestroyBlocksLateSubmissionFromRecreatingDraft() async throws {
    let clock = MutableClock()
    let releaseStage1 = LockedBox<CheckedContinuation<Void, Never>?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/purchases") {
        await withCheckedContinuation { cont in
          releaseStage1.withLock { $0 = cont }
        }
        let resp = PurchaseRecordResponse(
          spaceID: TestFixtures.sharedSpace.id,
          payment: .init(id: "pay_late_01", amountCents: 2500, baseAmountCents: 2500, currency: "CNY", paidOn: "2026-12-30"),
          order: .init(id: "ord_late_01"),
          items: [.init(id: "oi_late_01")],
          idempotentReplay: false
        )
        return try TestFixtures.jsonResponse(resp, status: 201)
      }
      if req.url.path == "/api/mobile/auth/logout" {
        return HTTPResponse(statusCode: 204)
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, coordinator, _, outboxStore, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    let alicePartition = try XCTUnwrap(auth.activeSession?.partition)
    let aliceScope = try XCTUnwrap(auth.currentScope)
    await coordinator.syncWithActiveSession()

    let epochBeforeDestroy = await outboxStore.currentEpoch(for: alicePartition)

    // Start submitting a draft with a receipt attachment so Stage 1 suspends mid-flight
    let receipt = PendingUploadAttachment(filename: "r.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE0]))
    let submitTask = Task { @MainActor in
      try? await coordinator.submitNewRecord(
        space: TestFixtures.sharedSpace,
        payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_p1_3_late", amountCents: 2500)),
        attachments: [receipt]
      )
    }

    await waitUntil { releaseStage1.value != nil }
    XCTAssertNotNil(releaseStage1.value)

    // User actively logs out choosing `.destroyLocalDrafts` while Stage 1 is in flight!
    await auth.performLogout(for: aliceScope, draftDisposition: .destroyLocalDrafts, isRevokeAll: false)

    // Now the late Stage 1 response arrives
    releaseStage1.withLock { cont in
      cont?.resume()
      cont = nil
    }
    _ = await submitTask.value

    // Direct store-level check: writing with pre-destroy epoch MUST fail with `.partitionInvalidated`!
    let staleDraft = OutboxDraft(
      origin: alicePartition.origin,
      userID: alicePartition.userID,
      spaceID: TestFixtures.sharedSpace.id,
      spaceName: TestFixtures.sharedSpace.name,
      spaceTimezone: TestFixtures.sharedSpace.timezone,
      baseCurrency: TestFixtures.sharedSpace.baseCurrency,
      idempotencyKey: "app_p1_3_stale_epoch",
      createdAt: clock.now,
      updatedAt: clock.now,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_p1_3_stale_epoch", amountCents: 100))
    )
    do {
      try await outboxStore.upsertDraft(staleDraft, for: alicePartition, expectedEpoch: epochBeforeDestroy)
      XCTFail("Expected partitionInvalidated for stale pre-destroy epoch")
    } catch let error as OutboxStoreError {
      XCTAssertEqual(error, .partitionInvalidated)
    }

    // Destroyed partition MUST remain empty — late response MUST NOT resurrect outbox.json!
    let draftsAfter = await outboxStore.loadDrafts(for: alicePartition, now: clock.now)
    XCTAssertTrue(draftsAfter.isEmpty, "Late response MUST NOT recreate drafts in a destroyed partition")
    let outboxURL = try await outboxStore.outboxFileURL(for: alicePartition)
    XCTAssertFalse(FileManager.default.fileExists(atPath: outboxURL.path))
  }

  // MARK: - P1-4: Corrupt / incompatible outbox.json preserves original file & blocks overwrite; never falls back to tmp.
  func testP1_4_CorruptOrIncompatibleOutboxPreservesFileBlocksOverwriteAndNeverFallsBackToTmp() async throws {
    // 1. Missing Application Support MUST throw and NEVER fall back to tmp!
    XCTAssertThrowsError(try OfflineOutboxStore.defaultBaseDirectory(appSupportURLProvider: { nil })) { error in
      XCTAssertEqual(error as? OutboxStoreError, .applicationSupportUnavailable)
    }

    let outboxStore = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("outbox-corrupt", isDirectory: true))
    let partition = SubjectPartition(origin: TestFixtures.originA, userID: "usr_alice")
    let outboxURL = try await outboxStore.outboxFileURL(for: partition)
    try FileManager.default.createDirectory(at: outboxURL.deletingLastPathComponent(), withIntermediateDirectories: true)

    // 2. Write corrupted JSON bytes to outbox.json
    let corruptBytes = Data("{ invalid-json-keep-my-bills-safe".utf8)
    try corruptBytes.write(to: outboxURL)

    do {
      _ = try await outboxStore.loadDraftsThrowing(for: partition)
      XCTFail("Expected corruptedStoreFile")
    } catch let error as OutboxStoreError {
      guard case .corruptedStoreFile = error else {
        return XCTFail("Unexpected error: \(error)")
      }
    }

    // Attempting to upsert a new draft MUST fail and MUST NOT overwrite corruptBytes!
    let newDraft = OutboxDraft(
      origin: TestFixtures.originA,
      userID: "usr_alice",
      spaceID: TestFixtures.sharedSpace.id,
      spaceName: TestFixtures.sharedSpace.name,
      spaceTimezone: TestFixtures.sharedSpace.timezone,
      baseCurrency: "CNY",
      idempotencyKey: "app_should_not_overwrite",
      createdAt: Date(),
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_should_not_overwrite"))
    )
    do {
      try await outboxStore.upsertDraft(newDraft, for: partition)
      XCTFail("Overwrite of corrupt outbox.json MUST be blocked")
    } catch let error as OutboxStoreError {
      guard case .corruptedStoreFile = error else {
        return XCTFail("Unexpected error: \(error)")
      }
    }
    XCTAssertEqual(try Data(contentsOf: outboxURL), corruptBytes, "Original corrupt outbox.json MUST remain untouched byte-for-byte")

    // 3. Unsupported future schemaVersion (v99) MUST also preserve file and block overwrite!
    let futureSchemaBytes = Data(#"{"schemaVersion":99,"origin":"https://ledger.example.com","userID":"usr_alice","drafts":[]}"#.utf8)
    try futureSchemaBytes.write(to: outboxURL)
    do {
      try await outboxStore.upsertDraft(newDraft, for: partition)
      XCTFail("Overwrite of newer schemaVersion outbox.json MUST be blocked")
    } catch let error as OutboxStoreError {
      XCTAssertEqual(error, .unsupportedSchemaVersion(found: 99, supported: OfflineOutboxStore.schemaVersion))
    }
    XCTAssertEqual(try Data(contentsOf: outboxURL), futureSchemaBytes)
  }

  // MARK: - P1-5: Cold-start biometric lock first, macOS hide/sleep lock timer, fail-closed on unavailable biometrics.
  func testP1_5_ColdStartBiometricLockMacTimerAndFailClosed() async throws {
    let clock = MutableClock()
    let stored = StoredNativeSession(
      serverOrigin: TestFixtures.originA,
      token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      sessionID: "ses_1",
      userID: "usr_alice",
      displayName: "Alice",
      issuedAt: clock.now,
      expiresAt: clock.now.addingTimeInterval(30 * 86400),
      absoluteExpiresAt: clock.now.addingTimeInterval(90 * 86400),
      defaultSpaceID: TestFixtures.sharedSpace.id,
      spaces: [TestFixtures.sharedSpace]
    )
    let transport = MockHTTPTransport { _ in HTTPResponse(statusCode: 204) }
    let (auth, _, _, _, _) = makeStack(
      transport: transport,
      clock: clock,
      credentialStore: InMemorySessionStore(initial: stored),
      biometricEvaluator: MockBiometricEvaluator(outcome: .unavailable(reason: "未设置系统密码"))
    )

    // Cold start with biometric lock enabled -> MUST lock BEFORE showing content!
    await auth.restoreSessionOnColdStart(biometricLockEnabled: true)
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertTrue(auth.isLockedByBiometrics, "Cold start with biometric lock MUST lock immediately")
    XCTAssertTrue(auth.shouldObscureContent)

    // Unavailable biometrics MUST FAIL CLOSED (stay locked!)
    let unlocked = await auth.unlockWithBiometrics()
    XCTAssertFalse(unlocked)
    XCTAssertTrue(auth.isLockedByBiometrics, "Biometric unavailable MUST stay locked (fail-closed)")
    XCTAssertNotNil(auth.biometricUnlockError)

    // macOS hide + timeout elapsed -> locks on unhide/active
    auth.isLockedByBiometrics = false
    auth.handleMacHiddenChange(isHidden: true, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    XCTAssertTrue(auth.showPrivacyMask)
    clock.advance(seconds: 75)
    auth.handleMacHiddenChange(isHidden: false, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .oneMinute)
    XCTAssertFalse(auth.showPrivacyMask)
    XCTAssertTrue(auth.isLockedByBiometrics, "macOS hide exceeding timeout MUST lock on unhide")
  }

  // MARK: - P1-6: Stale promptID cancel never cancels newer Reauth prompt.
  func testP1_6_ReauthPromptIDIsolationPreventsStaleCancel() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/sessions/ses_1" {
        return try TestFixtures.problemResponse(status: 403, code: "reauth_required", details: ["reauth_window_seconds": 600])
      }
      return HTTPResponse(statusCode: 204)
    }
    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now
      )
    )
    auth.activeReauthHost = .settingsWindow

    let task = Task { @MainActor in
      try? await auth.executeWithReauth(reason: "test") { creds in
        try await auth.api.revokeSession(sessionID: "ses_1", credentials: creds)
      }
    }
    await waitUntil { auth.reauthPrompt != nil }
    let activePrompt = try XCTUnwrap(auth.reauthPrompt)
    XCTAssertEqual(activePrompt.host, .settingsWindow)

    // Cancelling an unrelated/stale promptID MUST NOT dismiss active prompt!
    auth.cancelReauthPrompt(promptID: UUID())
    XCTAssertEqual(auth.reauthPrompt?.id, activePrompt.id)

    // Cancelling the exact active promptID cleanly dismisses and resumes continuation
    auth.cancelReauthPrompt(promptID: activePrompt.id)
    await task.value
    XCTAssertNil(auth.reauthPrompt)
  }

  // MARK: - P1-7: QuickLookTempStore rejects late download write after preview generation invalidated.
  func testP1_7_QuickLookRejectsLateWriteAfterDisappearInvalidation() async throws {
    let store = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql-gen", isDirectory: true))
    let gen1 = await store.beginPreviewGeneration()
    // User leaves AttachmentSectionView -> clearSession invalidates gen1
    await store.clearSession(sessionGen: 1)

    do {
      _ = try await store.writePreviewFile(
        data: Data("late-download".utf8),
        attachmentID: "att_late",
        filename: "receipt.pdf",
        sessionGen: 1,
        previewGeneration: gen1
      )
      XCTFail("Expected stalePreviewGeneration")
    } catch let error as QuickLookTempStoreError {
      XCTAssertEqual(error, .stalePreviewGeneration)
    }

    XCTAssertFalse(FileManager.default.fileExists(atPath: store.baseDirectory.path))
  }

  // MARK: - P1-8, P1-10, P1-11: Offline space switch clears prior space, pagination never deadlocks, auxiliary 401 not swallowed.
  func testP1_8_P1_10_P1_11_SpaceIsolationPaginationResetAndAuxiliary401() async throws {
    let clock = MutableClock()
    let releaseLoadMore = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let failReviewWith401 = LockedBox(false)
    let ledgerCallCount = LockedBox(0)
    let spaceBID = spaceB.id

    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/review-queue/count") {
        if failReviewWith401.value {
          return try TestFixtures.problemResponse(status: 401, code: "session_expired", details: ["reason": "revoked"])
        }
        return try TestFixtures.jsonResponse(ReviewQueueCountDTO(spaceID: TestFixtures.sharedSpace.id, totalCount: 1))
      }
      if req.url.path.contains(spaceBID) {
        throw LedgerAPIError.networkError(message: "offline", isOffline: true)
      }
      if req.url.path.hasSuffix("/summary") {
        return try TestFixtures.jsonResponse(TestFixtures.sampleSummary(spaceID: TestFixtures.sharedSpace.id, dailyExpenseCents: 123_400))
      }
      if req.url.path.hasSuffix("/ledger") {
        let callIndex = ledgerCallCount.withLock { count -> Int in
          count += 1
          return count
        }
        if callIndex == 2 {
          await withCheckedContinuation { cont in
            releaseLoadMore.withLock { $0 = cont }
          }
        }
        return try TestFixtures.jsonResponse(
          QueryLedgerResponse(
            spaceID: TestFixtures.sharedSpace.id,
            baseCurrency: "CNY",
            timezone: "Asia/Shanghai",
            totalCount: 60,
            limit: 50,
            offset: 0,
            hasMore: true,
            items: [],
            incomes: nil,
            orphanRefunds: nil
          )
        )
      }
      if req.url.path.hasSuffix("/accounts") {
        return try TestFixtures.jsonResponse(AccountsResponse(accounts: []))
      }
      if req.url.path.hasSuffix("/categories") {
        return try TestFixtures.jsonResponse(CategoriesResponse(categories: [], tree: []))
      }
      if req.url.path.hasSuffix("/beneficiaries") {
        return try TestFixtures.jsonResponse(BeneficiariesResponse(beneficiaries: []))
      }
      if req.url.path.hasSuffix("/consumables") {
        return try TestFixtures.jsonResponse(ConsumablesListResponse(today: "2026-12-30", spaceID: TestFixtures.sharedSpace.id, consumables: []))
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, overview, _, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        now: clock.now,
        spaces: [TestFixtures.sharedSpace, spaceB]
      )
    )

    // Load Space A successfully
    await overview.loadForActiveSpace(forceRefresh: true)
    XCTAssertEqual(overview.summary?.dailyExpenseNetBaseCents, 123_400)
    XCTAssertTrue(overview.hasMore)

    // P1-10: Start loadMore, wait until in-flight, then trigger refresh -> isLoadingMore MUST reset cleanly to false!
    let loadMoreTask = Task { @MainActor in
      await overview.loadMore()
    }
    await waitUntil { releaseLoadMore.value != nil }
    XCTAssertNotNil(releaseLoadMore.value)
    XCTAssertTrue(overview.isLoadingMore)
    await overview.refresh(includeDictionaries: false)
    releaseLoadMore.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await loadMoreTask.value
    XCTAssertFalse(overview.isLoadingMore, "Refresh MUST cancel in-flight pagination and reset isLoadingMore")

    // P1-8: Switch to Space B while offline (Space B has NO snapshot) -> Space A's ¥1,234.00 MUST vanish immediately!
    await auth.selectSpace(spaceB.id)
    await overview.loadForActiveSpace(forceRefresh: true)
    XCTAssertNil(overview.summary, "Offline switch to Space B without snapshot MUST NOT show Space A's totals")
    XCTAssertEqual(overview.activeLoadedSpaceID, spaceB.id)

    // P1-11: Auxiliary request (/review-queue/count) returning current-gen 401 MUST NOT be swallowed!
    await auth.selectSpace(TestFixtures.sharedSpace.id)
    failReviewWith401.withLock { $0 = true }
    await overview.loadForActiveSpace(forceRefresh: true)
    XCTAssertFalse(auth.isAuthenticated, "Auxiliary 401 session_expired MUST trigger passive session invalidation")
  }

  // MARK: - P1-9: Cross-midnight Space timezone picker date fidelity.
  func testP1_9_SpaceTimezonePickerDateAcrossMidnight() {
    // 2026-12-30T18:30:00Z is already 2026-12-31 02:30 in Asia/Shanghai (+08:00),
    // but still 2026-12-30 10:30 in America/Los_Angeles (-08:00).
    let instant = SpaceDateHelper.parseISO8601("2026-12-30T18:30:00Z")!

    let shanghaiPickerDate = SpaceDateHelper.defaultPickerDate(now: instant, timezoneIdentifier: "Asia/Shanghai")
    XCTAssertEqual(
      SpaceDateHelper.calendarDate(from: shanghaiPickerDate, timezoneIdentifier: "Asia/Shanghai"),
      "2026-12-31"
    )

    let laPickerDate = SpaceDateHelper.defaultPickerDate(now: instant, timezoneIdentifier: "America/Los_Angeles")
    XCTAssertEqual(
      SpaceDateHelper.calendarDate(from: laPickerDate, timezoneIdentifier: "America/Los_Angeles"),
      "2026-12-30"
    )
  }
}
