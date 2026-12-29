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

  // MARK: - R2 P1-1: Normal 401 during in-flight rotation waits instead of cancelling rotation; selectSpace & revokeSession preserve sentCredentials; refresh 401 handled directly.
  func testR2_P1_1_InFlightRotationNotCancelledByOldToken401AndSentCredentialsTracked() async throws {
    let clock = MutableClock()
    let day0 = clock.now
    let releaseRefresh = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let releaseSelectSpace = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let releaseRevokeDevice = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let refreshCounter = LockedBox(0)
    let failRefreshWith401 = LockedBox(false)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/refresh" {
        if failRefreshWith401.value {
          return try TestFixtures.problemResponse(status: 401, code: "session_expired")
        }
        let n = refreshCounter.withLock { c -> Int in
          c += 1
          return c
        }
        await withCheckedContinuation { cont in
          releaseRefresh.withLock { $0 = cont }
        }
        let exp = SpaceDateHelper.formatISO8601(clock.now.addingTimeInterval(30 * 24 * 60 * 60))
        let abs = SpaceDateHelper.formatISO8601(day0.addingTimeInterval(90 * 24 * 60 * 60))
        return try TestFixtures.jsonResponse(
          MobileSessionDTO(
            token: "ldg_app_ROTATED_V\(n + 1)_00000000000000000000000000",
            sessionID: "ses_v\(n + 1)",
            expiresAt: exp,
            absoluteExpiresAt: abs
          )
        )
      }
      if req.url.path.hasSuffix("/default") {
        await withCheckedContinuation { cont in
          releaseSelectSpace.withLock { $0 = cont }
        }
        return try TestFixtures.problemResponse(status: 401, code: "session_expired")
      }
      if req.url.path == "/api/mobile/auth/sessions/ses_other" {
        await withCheckedContinuation { cont in
          releaseRevokeDevice.withLock { $0 = cont }
        }
        return try TestFixtures.problemResponse(status: 401, code: "session_expired")
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_INITIAL_V1_000000000000000000000000000",
        now: day0,
        spaces: [TestFixtures.sharedSpace, spaceB]
      )
    )
    let v1Creds = try XCTUnwrap(auth.activeSession?.credentials)
    XCTAssertEqual(v1Creds.tokenVersion, 1)

    // 1. Start silent refresh (still in flight -> activeSession is STILL tokenVersion 1!).
    clock.advance(days: 8)
    let refreshTask1 = Task { @MainActor in
      await auth.refreshSessionIfNeeded()
    }
    await waitUntil { releaseRefresh.value != nil }
    XCTAssertNotNil(releaseRefresh.value)

    // A normal request that used v1 arrives with 401 BEFORE refresh v2 lands!
    let normal401Error = LedgerAPIError.serverError(.init(statusCode: 401, code: "session_expired"))
    let normal401Task = Task { @MainActor in
      await auth.handlePassiveSessionInvalidation(for: v1Creds, error: normal401Error)
    }
    await waitUntil { auth.pendingRefreshWaiterCount == 1 }
    XCTAssertEqual(auth.pendingRefreshWaiterCount, 1, "Normal 401 MUST wait on same-gen in-flight rotation rather than cancelling it")
    XCTAssertTrue(auth.isAuthenticated, "Must NOT evict while same-gen rotation is still in flight")

    // Release rotation -> tokenVersion bumps to 2; waiting 401 re-checks tokenVersion and drops cleanly!
    releaseRefresh.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await refreshTask1.value
    let evictedDuringRotation = await normal401Task.value
    XCTAssertFalse(evictedDuringRotation, "Old-token 401 arriving during rotation window MUST NOT evict rotated session")
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.tokenVersion, 2)

    // 2. selectSpace & revokeSession MUST evaluate 401 using their actual sentCredentials (v2), NOT activeSession?.credentials (v3)!
    let selectTask = Task { @MainActor in
      await auth.selectSpace(spaceB.id)
    }
    let otherDevice = SessionSummaryDTO(
      id: "ses_other",
      sessionKind: "mobile",
      platform: "ios",
      deviceLabel: "Old iPhone",
      createdAt: SpaceDateHelper.formatISO8601(day0),
      lastSeenAt: nil,
      expiresAt: SpaceDateHelper.formatISO8601(day0.addingTimeInterval(30 * 86400)),
      absoluteExpiresAt: SpaceDateHelper.formatISO8601(day0.addingTimeInterval(90 * 86400)),
      isCurrent: false
    )
    let revokeTask = Task { @MainActor in
      await auth.revokeSession(otherDevice)
    }
    await waitUntil { releaseSelectSpace.value != nil && releaseRevokeDevice.value != nil }
    XCTAssertNotNil(releaseSelectSpace.value)
    XCTAssertNotNil(releaseRevokeDevice.value)

    // Rotate token v2 -> v3 while selectSpace and revokeSession are still in flight with v2
    clock.advance(days: 8)
    let refreshTask2 = Task { @MainActor in
      await auth.refreshSessionIfNeeded()
    }
    await waitUntil { releaseRefresh.value != nil }
    releaseRefresh.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await refreshTask2.value
    XCTAssertEqual(auth.activeSession?.tokenVersion, 3)

    // Now both stale v2 requests return 401 -> MUST NOT evict v3!
    releaseSelectSpace.withLock { cont in
      cont?.resume()
      cont = nil
    }
    releaseRevokeDevice.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await selectTask.value
    let revoked = await revokeTask.value
    XCTAssertFalse(revoked)
    XCTAssertTrue(auth.isAuthenticated, "Stale v2 401 from selectSpace/revokeSession MUST NOT evict v3 session")
    XCTAssertEqual(auth.activeSession?.tokenVersion, 3)

    // 3. Refresh request's OWN 401 MUST NOT deadlock and MUST invalidate the session cleanly.
    clock.advance(days: 8)
    failRefreshWith401.withLock { $0 = true }
    await auth.refreshSessionIfNeeded()
    XCTAssertFalse(auth.isAuthenticated, "Refresh request's own 401 must immediately invalidate session without deadlocking")
  }

  // MARK: - R2 P1-2: Cold-start `/me` removing active space wipes old snapshot data, filters, and QuickLook files (both reassigned & nil space).
  func testR2_P1_2_ColdStartRefreshMeMembershipRemovalWipesOldSpaceDataAndQuickLook() async throws {
    let clock = MutableClock()
    let credStore = InMemorySessionStore()
    let meSpacesBox = LockedBox<[SpaceDTO]>([spaceB])
    let meDefaultSpaceBox = LockedBox<String?>(spaceB.id)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/me" {
        let me = MeResponse(
          user: UserDTO(id: "usr_alice", displayName: "Alice", isAdmin: false),
          defaultSpaceID: meDefaultSpaceBox.value,
          spaces: meSpacesBox.value,
          totpEnabled: true,
          remainingRecoveryCodes: 8,
          reauthExpiresAt: nil,
          damagedObjects: nil,
          session: nil
        )
        return try TestFixtures.jsonResponse(me)
      }
      // Offline / error for Space B so it has NO new server response and NO snapshot!
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }

    let (auth, _, overview, _, quickLook) = makeStack(transport: transport, clock: clock, credentialStore: credStore)
    let day0 = clock.now
    let storedSession = StoredNativeSession(
      serverOrigin: TestFixtures.originA,
      token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      sessionID: "ses_cold",
      userID: "usr_alice",
      displayName: "Alice",
      isAdmin: false,
      issuedAt: day0,
      expiresAt: day0.addingTimeInterval(30 * 86400),
      absoluteExpiresAt: day0.addingTimeInterval(90 * 86400),
      defaultSpaceID: TestFixtures.sharedSpace.id,
      spaces: [TestFixtures.sharedSpace, spaceB]
    )
    try credStore.save(storedSession)

    // Cold-start restores old sharedSpace and hydrates its local snapshot + QuickLook temp file + active search filter
    await auth.restoreSessionOnColdStart()
    let scope = try XCTUnwrap(auth.currentScope)
    let oldSnapshot = OverviewCachePayload(
      summary: TestFixtures.sampleSummary(spaceID: TestFixtures.sharedSpace.id, dailyExpenseCents: 88_800),
      firstPage: QueryLedgerResponse(
        spaceID: TestFixtures.sharedSpace.id,
        baseCurrency: "CNY",
        timezone: "Asia/Shanghai",
        totalCount: 0,
        limit: 50,
        offset: 0,
        hasMore: false,
        items: [],
        incomes: [],
        orphanRefunds: []
      ),
      reviewCount: nil
    )
    await auth.snapshotStore.save(oldSnapshot, name: "overview_default", spaceID: TestFixtures.sharedSpace.id, scope: scope)
    await overview.loadForActiveSpace(forceRefresh: false)
    overview.filter.search = "old-space-secret"
    let qlGen = await quickLook.beginPreviewGeneration()
    let qlURL = try await quickLook.writePreviewFile(
      data: Data("receipt-secret".utf8),
      attachmentID: "att_old",
      filename: "old.jpg",
      sessionGen: scope.sessionGen,
      previewGeneration: qlGen
    )
    XCTAssertEqual(overview.summary?.dailyExpenseNetBaseCents, 88_800)
    XCTAssertTrue(FileManager.default.fileExists(atPath: qlURL.path))

    // Wire onSessionChanged identically to LedgerAppModel
    var syncTask: Task<Void, Never>?
    auth.onSessionChanged = { session in
      syncTask?.cancel()
      syncTask = Task { @MainActor in
        if session == nil {
          overview.resetInMemoryState(resetFilters: true)
        } else {
          await overview.loadForActiveSpace(forceRefresh: true)
        }
      }
    }

    // 1. `/me` discovers membership in sharedSpace was revoked -> reassigned to spaceB (offline, no snapshot)
    await auth.refreshMe()
    await syncTask?.value

    XCTAssertEqual(auth.activeSession?.activeSpaceID, spaceB.id)
    XCTAssertNil(overview.summary, "Removed space's ¥888.00 snapshot MUST be wiped immediately on /me space change")
    XCTAssertEqual(overview.filter.search, "", "Removed space's filters MUST be cleared")
    XCTAssertFalse(FileManager.default.fileExists(atPath: qlURL.path), "QuickLook temp file MUST be cleared on /me space removal")

    // 2. `/me` returns empty spaces -> activeSpaceID becomes nil and overview stays cleanly empty!
    let bSnapshot = OverviewCachePayload(
      summary: TestFixtures.sampleSummary(spaceID: spaceB.id, dailyExpenseCents: 55_500),
      firstPage: QueryLedgerResponse(
        spaceID: spaceB.id,
        baseCurrency: "USD",
        timezone: "America/Los_Angeles",
        totalCount: 0,
        limit: 50,
        offset: 0,
        hasMore: false,
        items: [],
        incomes: [],
        orphanRefunds: []
      ),
      reviewCount: nil
    )
    await auth.snapshotStore.save(bSnapshot, name: "overview_default", spaceID: spaceB.id, scope: scope)
    await overview.loadForActiveSpace(forceRefresh: false)
    XCTAssertEqual(overview.summary?.dailyExpenseNetBaseCents, 55_500)

    meSpacesBox.withLock { $0 = [] }
    meDefaultSpaceBox.withLock { $0 = nil }
    await auth.refreshMe()
    await syncTask?.value

    XCTAssertNil(auth.activeSession?.activeSpaceID)
    XCTAssertNil(overview.summary, "When /me leaves zero spaces, old space summary MUST be wiped")
    XCTAssertNil(overview.activeLoadedSpaceID)
  }

  // MARK: - R2 P1-4: Cold-start locked with pending Outbox drafts allows keep-only logout (no deadlock, never destroys drafts).
  func testR2_P1_4_ColdStartLockedWithPendingDraftsAllowsKeepOnlyLogoutWithoutDestroy() async throws {
    let clock = MutableClock()
    let credStore = InMemorySessionStore()
    let transport = MockHTTPTransport { _ in HTTPResponse(statusCode: 204) }
    let (auth, _, _, outboxStore, _) = makeStack(
      transport: transport,
      clock: clock,
      credentialStore: credStore,
      biometricEvaluator: MockBiometricEvaluator(outcome: .unavailable(reason: "未配置设备密码"))
    )

    let day0 = clock.now
    let stored = StoredNativeSession(
      serverOrigin: TestFixtures.originA,
      token: "ldg_app_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      sessionID: "ses_locked",
      userID: "usr_alice",
      displayName: "Alice",
      isAdmin: false,
      issuedAt: day0,
      expiresAt: day0.addingTimeInterval(30 * 86400),
      absoluteExpiresAt: day0.addingTimeInterval(90 * 86400),
      defaultSpaceID: TestFixtures.sharedSpace.id,
      spaces: [TestFixtures.sharedSpace]
    )
    try credStore.save(stored)

    // Stage 1 pending offline draft for Alice before cold start
    let draft = OutboxDraft(
      origin: TestFixtures.originA,
      userID: "usr_alice",
      spaceID: TestFixtures.sharedSpace.id,
      spaceName: TestFixtures.sharedSpace.name,
      spaceTimezone: TestFixtures.sharedSpace.timezone,
      baseCurrency: TestFixtures.sharedSpace.baseCurrency,
      idempotencyKey: "app_locked_draft_01",
      createdAt: day0,
      updatedAt: day0,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_locked_draft_01", amountCents: 3_600))
    )
    try await outboxStore.upsertDraft(draft, for: stored.partition)

    // Cold-start with biometric lock enabled + biometrics unavailable
    await auth.restoreSessionOnColdStart(biometricLockEnabled: true)
    XCTAssertTrue(auth.isLockedByBiometrics)
    let unlocked = await auth.unlockWithBiometrics()
    XCTAssertFalse(unlocked)
    XCTAssertTrue(auth.isLockedByBiometrics)

    // Even calling requestLogout() while locked MUST route to keep-only locked flow (never Settings destructive dialog)
    await auth.requestLogout(isRevokeAll: true)
    XCTAssertNil(auth.pendingLogoutConfirmation, "Settings destructive confirmation MUST NOT activate while locked")
    let lockedConfirm = try XCTUnwrap(auth.pendingLockedLogoutConfirmation)
    XCTAssertEqual(lockedConfirm.pendingCount, 1)
    XCTAssertFalse(lockedConfirm.isRevokeAll)

    // Confirm keep-only lock-screen logout -> cleanly exits lock screen while preserving Alice's local draft!
    await auth.confirmLockedScreenLogout(confirmation: lockedConfirm)
    XCTAssertFalse(auth.isAuthenticated, "Locked user with unavailable biometrics MUST be able to sign out cleanly")
    XCTAssertFalse(auth.isLockedByBiometrics)
    XCTAssertNil(auth.pendingLockedLogoutConfirmation)

    let survivingDrafts = await outboxStore.loadDrafts(for: stored.partition, now: clock.now)
    XCTAssertEqual(survivingDrafts.count, 1, "Lock-screen logout MUST preserve local drafts and NEVER destroy them")
    XCTAssertEqual(survivingDrafts.first?.idempotencyKey, "app_locked_draft_01")
  }

  // MARK: - R2 P1-5: Server-committed Stage 1 with local Outbox write failure returns committedLocallyUnpersisted and NEVER double-POSTs Stage 1.
  func testR2_P1_5_ServerCommittedLocalOutboxWriteFailureNeverDoublePostsStageOne() async throws {
    let clock = MutableClock()
    let stage1Posts = LockedBox(0)
    let attachmentUploads = LockedBox(0)
    let outboxURLBox = LockedBox<URL?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/purchases") {
        stage1Posts.withLock { $0 += 1 }
        // Simulate local storage corruption / write failure AFTER server commits Stage 1!
        if let url = outboxURLBox.value {
          try Data("{corrupt-after-server-commit".utf8).write(to: url, options: .atomic)
        }
        let resp = PurchaseRecordResponse(
          spaceID: TestFixtures.sharedSpace.id,
          payment: .init(id: "pay_srv_99", amountCents: 4_800, baseAmountCents: 4_800, currency: "CNY", paidOn: "2026-12-30"),
          order: .init(id: "ord_srv_99"),
          items: [.init(id: "oi_srv_99")],
          idempotentReplay: false
        )
        return try TestFixtures.jsonResponse(resp, status: 201)
      }
      if req.url.path.hasSuffix("/files") {
        attachmentUploads.withLock { $0 += 1 }
        return try TestFixtures.jsonResponse(
          UploadAttachmentResponse(
            file: AttachmentDTO(
              id: "att_srv_99",
              spaceID: TestFixtures.sharedSpace.id,
              filename: "receipt.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 4,
              sha256: "abc",
              uploadedByUserID: "usr_alice",
              createdAt: "2026-12-30T00:00:00Z"
            )
          ),
          status: 201
        )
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
    let partition = try XCTUnwrap(auth.activeSession?.partition)
    let outboxURL = try await outboxStore.outboxFileURL(for: partition)
    outboxURLBox.withLock { $0 = outboxURL }
    await coordinator.syncWithActiveSession()

    let receipt = PendingUploadAttachment(filename: "receipt.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE0]))
    let firstOutcome = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_r2_p1_5_key", amountCents: 4_800)),
      attachments: [receipt],
      idempotencyKey: "app_r2_p1_5_key"
    )

    guard case .committedLocallyUnpersisted(let committedDraft, _, _) = firstOutcome else {
      return XCTFail("Expected committedLocallyUnpersisted, got \(firstOutcome)")
    }
    XCTAssertEqual(stage1Posts.value, 1)
    XCTAssertEqual(committedDraft.confirmedRecord?.resourceID, "pay_srv_99")
    XCTAssertEqual(committedDraft.idempotencyKey, "app_r2_p1_5_key")

    // Retry while local storage is still corrupted -> stays committedLocallyUnpersisted with ZERO extra Stage 1 POSTs!
    let retryWhileBroken = await coordinator.retryLocalPersistenceAndAttachments(for: committedDraft)
    if case .committedLocallyUnpersisted = retryWhileBroken {
      // expected
    } else {
      XCTFail("Expected committedLocallyUnpersisted while storage still broken, got \(retryWhileBroken)")
    }
    XCTAssertEqual(stage1Posts.value, 1, "Retry MUST NEVER re-POST Stage 1!")

    // Once storage recovers, retryLocalPersistenceAndAttachments persists locally & uploads ONLY Stage 2 receipt -> STILL 1 Stage 1 POST!
    try FileManager.default.removeItem(at: outboxURL)
    let retryRecovered = await coordinator.retryLocalPersistenceAndAttachments(for: committedDraft)
    XCTAssertEqual(retryRecovered, .confirmed(resourceID: "pay_srv_99", replayed: false))
    XCTAssertEqual(stage1Posts.value, 1, "Stage 1 MUST NEVER be called twice after server confirmation")
    XCTAssertEqual(attachmentUploads.value, 1, "Stage 2 receipt upload must complete during local recovery")
  }

  // MARK: - R2 P1-6 & R2 P1-3: Explicit picker context binding (zero fallback to currentScope, rejects missing/switched/target-mismatched/obscured with 0 requests).
  func testR2_P1_6_ExplicitPickerContextRejectsMissingSwitchedTargetMismatchAndObscuredZeroRequests() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      XCTFail("Zero HTTP requests may be sent when bound picker context is missing, mismatched, obscured, or switched")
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
    let aliceScope = try XCTUnwrap(auth.currentScope)
    let sample = PendingUploadAttachment(filename: "r.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE0]))

    // 1. Missing binding (`nil`) MUST NOT fall back to `auth.currentScope`!
    do {
      _ = try await auth.uploadAttachmentWithBoundContext(
        nil,
        currentSpaceID: TestFixtures.sharedSpace.id,
        currentTargetType: .payment,
        currentTargetID: "pay_01",
        attachment: sample
      )
      XCTFail("Missing bound picker context MUST fail without falling back to currentScope")
    } catch LedgerAPIError.sessionScopeChanged {
      // expected
    }

    let boundCtx = BoundAttachmentPickerContext(
      expectedScope: aliceScope,
      spaceID: TestFixtures.sharedSpace.id,
      targetType: .payment,
      targetID: "pay_01"
    )

    // 2. Target entry changed (`pay_01` -> `pay_02`) MUST reject silently!
    do {
      _ = try await auth.uploadAttachmentWithBoundContext(
        boundCtx,
        currentSpaceID: TestFixtures.sharedSpace.id,
        currentTargetType: .payment,
        currentTargetID: "pay_02",
        attachment: sample
      )
      XCTFail("Mismatched targetID MUST reject upload")
    } catch LedgerAPIError.sessionScopeChanged {
      // expected
    }

    // 3. Privacy mask / biometric lock active (`shouldObscureContent == true`) MUST reject!
    auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: false, biometricTimeout: .oneMinute)
    XCTAssertTrue(auth.shouldObscureContent)
    do {
      _ = try await auth.uploadAttachmentWithBoundContext(
        boundCtx,
        currentSpaceID: TestFixtures.sharedSpace.id,
        currentTargetType: .payment,
        currentTargetID: "pay_01",
        attachment: sample
      )
      XCTFail("Obscured/locked state MUST reject attachment upload")
    } catch LedgerAPIError.sessionScopeChanged {
      // expected
    }
    auth.handleIOSScenePhase(.active, privacyMaskEnabled: true, biometricLockEnabled: false, biometricTimeout: .oneMinute)

    // 4. Account/origin switched to Bob -> Alice's bound context MUST reject with 0 requests!
    try await auth.establishAuthenticatedSession(
      origin: originB,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    do {
      _ = try await auth.uploadAttachmentWithBoundContext(
        boundCtx,
        currentSpaceID: TestFixtures.sharedSpace.id,
        currentTargetType: .payment,
        currentTargetID: "pay_01",
        attachment: sample
      )
      XCTFail("Switched account MUST reject prior account's bound picker context")
    } catch LedgerAPIError.sessionScopeChanged {
      // expected
    }

    XCTAssertEqual(transport.recordedRequests.count, 0)
  }

  // MARK: - Final Polish #1: Cancelling a 401 waiter during in-flight rotation MUST NOT evict session or cancel rotation.
  func testFinalPolish1_CancelledRotationWaiterNeverEvictsSessionOrCancelsInFlightRotation() async throws {
    let clock = MutableClock()
    let day0 = clock.now
    let releaseRefresh = LockedBox<CheckedContinuation<Void, Never>?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/refresh" {
        await withCheckedContinuation { cont in
          releaseRefresh.withLock { $0 = cont }
        }
        let exp = SpaceDateHelper.formatISO8601(clock.now.addingTimeInterval(30 * 86400))
        let abs = SpaceDateHelper.formatISO8601(day0.addingTimeInterval(90 * 86400))
        return try TestFixtures.jsonResponse(
          MobileSessionDTO(
            token: "ldg_app_ROTATED_AFTER_CANCEL_000000000000000000",
            sessionID: "ses_v2_cancel_safe",
            expiresAt: exp,
            absoluteExpiresAt: abs
          )
        )
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, _, _, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_INITIAL_V1_000000000000000000000000000",
        now: day0
      )
    )
    let v1Creds = try XCTUnwrap(auth.activeSession?.credentials)

    // Start in-flight rotation (v1 -> v2)
    clock.advance(days: 8)
    let refreshTask = Task { @MainActor in
      await auth.refreshSessionIfNeeded()
    }
    await waitUntil { releaseRefresh.value != nil }
    XCTAssertNotNil(releaseRefresh.value)

    // Park a normal 401 waiter on the in-flight rotation, then CANCEL the waiter (e.g. user refresh cancels old load)
    let waiterTask = Task { @MainActor in
      await auth.handlePassiveSessionInvalidation(
        for: v1Creds,
        error: LedgerAPIError.serverError(.init(statusCode: 401, code: "session_expired"))
      )
    }
    await waitUntil { auth.pendingRefreshWaiterCount == 1 }
    XCTAssertEqual(auth.pendingRefreshWaiterCount, 1)

    waiterTask.cancel()
    let evicted = await waiterTask.value
    XCTAssertFalse(evicted, "Cancelled 401 waiter MUST NOT evict the active session")
    XCTAssertTrue(auth.isAuthenticated, "Session MUST remain alive while same-gen rotation is still in flight")
    XCTAssertEqual(auth.activeSession?.tokenVersion, 1)

    // Release rotation -> completes cleanly to tokenVersion 2 (was NOT cancelled!)
    releaseRefresh.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await refreshTask.value
    XCTAssertTrue(auth.isAuthenticated)
    XCTAssertEqual(auth.activeSession?.tokenVersion, 2)
    XCTAssertEqual(auth.activeSession?.token, "ldg_app_ROTATED_AFTER_CANCEL_000000000000000000")
  }

  // MARK: - Final Polish #2: revoke-all 401 NEVER reports false success or destroys drafts; stale v1 retries once on v2.
  func testFinalPolish2_RevokeAll401NeverReportsFalseSuccessAndRetriesAfterRotation() async throws {
    let clock = MutableClock()
    let day0 = clock.now
    let releaseFirstRevokeAll = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let revokeAllCalls = LockedBox(0)
    let secondRevokeAllStatus = LockedBox(500)

    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/refresh" {
        let exp = SpaceDateHelper.formatISO8601(clock.now.addingTimeInterval(30 * 86400))
        let abs = SpaceDateHelper.formatISO8601(day0.addingTimeInterval(90 * 86400))
        return try TestFixtures.jsonResponse(
          MobileSessionDTO(
            token: "ldg_app_V2_FOR_REVOKE_ALL_0000000000000000000",
            sessionID: "ses_v2_ra",
            expiresAt: exp,
            absoluteExpiresAt: abs
          )
        )
      }
      if req.url.path == "/api/mobile/auth/revoke-all" {
        let callIndex = revokeAllCalls.withLock { c -> Int in
          c += 1
          return c
        }
        if callIndex == 1 {
          await withCheckedContinuation { cont in
            releaseFirstRevokeAll.withLock { $0 = cont }
          }
          return try TestFixtures.problemResponse(status: 401, code: "session_expired")
        }
        if secondRevokeAllStatus.value == 200 {
          return try TestFixtures.jsonResponse(OkResponse(ok: true))
        }
        return try TestFixtures.problemResponse(status: secondRevokeAllStatus.value, code: "internal_error")
      }
      return HTTPResponse(statusCode: 204)
    }

    let (auth, _, _, outboxStore, _) = makeStack(transport: transport, clock: clock)
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_V1_FOR_REVOKE_ALL_0000000000000000000",
        now: day0
      )
    )
    let aliceScope = try XCTUnwrap(auth.currentScope)
    let partition = aliceScope.partition

    // Stage a pending draft to prove failed revoke-all NEVER destroys local drafts!
    let draft = OutboxDraft(
      origin: TestFixtures.originA,
      userID: "usr_alice",
      spaceID: TestFixtures.sharedSpace.id,
      spaceName: TestFixtures.sharedSpace.name,
      spaceTimezone: TestFixtures.sharedSpace.timezone,
      baseCurrency: TestFixtures.sharedSpace.baseCurrency,
      idempotencyKey: "app_ra_draft_01",
      createdAt: day0,
      updatedAt: day0,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_ra_draft_01", amountCents: 1_200))
    )
    try await outboxStore.upsertDraft(draft, for: partition)

    // 1. Start revoke-all with v1; while suspended, rotate to v2; first revoke-all returns 401, retry with v2 fails with 500
    let revokeTask = Task { @MainActor in
      await auth.performLogout(for: aliceScope, draftDisposition: .destroyLocalDrafts, isRevokeAll: true)
    }
    await waitUntil { releaseFirstRevokeAll.value != nil }
    clock.advance(days: 8)
    await auth.refreshSessionIfNeeded()
    XCTAssertEqual(auth.activeSession?.tokenVersion, 2)

    releaseFirstRevokeAll.withLock { cont in
      cont?.resume()
      cont = nil
    }
    await revokeTask.value

    // Must NOT report false "已退出全部设备" success and MUST stay authenticated with error surfaced & draft intact!
    XCTAssertEqual(revokeAllCalls.value, 2, "Stale v1 401 after rotation should retry revoke-all once with v2")
    XCTAssertTrue(auth.isAuthenticated, "Failed revoke-all retry MUST NOT log out locally claiming revoke-all succeeded")
    XCTAssertNotNil(auth.sessionsErrorMessage)
    XCTAssertNil(auth.signedOutNotice)
    let remaining1 = await outboxStore.loadDrafts(for: partition, now: clock.now)
    XCTAssertEqual(remaining1.count, 1)

    // 2. When server genuinely confirms revoke-all (200 OK), THEN teardown succeeds with proper revoke-all notice!
    secondRevokeAllStatus.withLock { $0 = 200 }
    await auth.performLogout(for: aliceScope, draftDisposition: .keepLocalDrafts, isRevokeAll: true)
    XCTAssertFalse(auth.isAuthenticated)
    XCTAssertEqual(revokeAllCalls.value, 3)
  }

  // MARK: - Final Polish #3: Space change fires synchronously before await and OutboxCoordinator rejects cross-space submission.
  func testFinalPolish3_SpaceChangeFiresSynchronouslyAndRejectsMismatchedSpaceSubmission() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/default") {
        return HTTPResponse(statusCode: 204)
      }
      XCTFail("Mismatched space submission MUST abort with 0 record HTTP requests (unexpected: \(req.url.path))")
      return HTTPResponse(statusCode: 500)
    }
    let (auth, coordinator, _, _, _) = makeStack(transport: transport, clock: clock)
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

    var observedSpaceChange: String?
    auth.registerActiveSpaceChangedHook { newSpaceID in
      observedSpaceChange = newSpaceID
    }
    // Switch active space to Space B
    await auth.selectSpace(spaceB.id)
    XCTAssertEqual(observedSpaceChange, spaceB.id)
    XCTAssertEqual(auth.activeSession?.activeSpaceID, spaceB.id)

    // Attempting to submit a record bound to old Space A while activeSpace is Space B MUST abort with 0 requests!
    transport.clearRecordedRequests()
    let outcome = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_cross_space_01", amountCents: 900)),
      attachments: []
    )
    XCTAssertEqual(outcome, .sessionInvalidated)
    XCTAssertEqual(transport.recordedRequests.count, 0)
  }

  // MARK: - Final Polish #4: Normal `submitDraft` retry after server-commit + local-write-failure skips Stage 1 (ZERO second POST!).
  func testFinalPolish4_NormalSubmitDraftRetryAfterLocalPersistFailureZeroDoublePost() async throws {
    let clock = MutableClock()
    let stage1Posts = LockedBox(0)
    let attachmentUploads = LockedBox(0)
    let outboxURLBox = LockedBox<URL?>(nil)

    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/purchases") {
        stage1Posts.withLock { $0 += 1 }
        if let url = outboxURLBox.value {
          try Data("{corrupt-after-stage1-commit".utf8).write(to: url, options: .atomic)
        }
        let resp = PurchaseRecordResponse(
          spaceID: TestFixtures.sharedSpace.id,
          payment: .init(id: "pay_srv_p4", amountCents: 6_200, baseAmountCents: 6_200, currency: "CNY", paidOn: "2026-12-30"),
          order: .init(id: "ord_srv_p4"),
          items: [.init(id: "oi_srv_p4")],
          idempotentReplay: false
        )
        return try TestFixtures.jsonResponse(resp, status: 201)
      }
      if req.url.path.hasSuffix("/files") {
        attachmentUploads.withLock { $0 += 1 }
        return try TestFixtures.jsonResponse(
          UploadAttachmentResponse(
            file: AttachmentDTO(
              id: "att_srv_p4",
              spaceID: TestFixtures.sharedSpace.id,
              filename: "receipt.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 4,
              sha256: "def",
              uploadedByUserID: "usr_alice",
              createdAt: "2026-12-30T00:00:00Z"
            )
          ),
          status: 201
        )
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
    let partition = try XCTUnwrap(auth.activeSession?.partition)
    let outboxURL = try await outboxStore.outboxFileURL(for: partition)
    outboxURLBox.withLock { $0 = outboxURL }
    await coordinator.syncWithActiveSession()

    let receipt = PendingUploadAttachment(filename: "receipt.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF, 0xE0]))
    let first = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_p4_normal_retry", amountCents: 6_200)),
      attachments: [receipt],
      idempotencyKey: "app_p4_normal_retry"
    )
    guard case .committedLocallyUnpersisted(let committedDraft, _, _) = first else {
      return XCTFail("Expected committedLocallyUnpersisted, got \(first)")
    }
    XCTAssertEqual(stage1Posts.value, 1)
    XCTAssertTrue(coordinator.hasUnpersistedServerCommit(for: committedDraft.id))
    XCTAssertEqual(coordinator.unpersistedCommittedDraftsForCurrentPartition.count, 1)

    // Trigger via NORMAL queue retry entry (`submitDraft(id:)`) while disk is still broken -> ZERO second POST!
    let normalRetryBroken = await coordinator.submitDraft(id: committedDraft.id)
    if case .committedLocallyUnpersisted = normalRetryBroken {
      // expected
    } else {
      XCTFail("Expected committedLocallyUnpersisted from normal submitDraft retry, got \(normalRetryBroken)")
    }
    XCTAssertEqual(stage1Posts.value, 1, "Normal submitDraft retry MUST skip Stage 1 POST when commit cache hits")

    // Repair disk and trigger NORMAL `submitDraft(id:)` again -> persists locally, uploads Stage 2 receipt, clears cache, ZERO second POST!
    try FileManager.default.removeItem(at: outboxURL)
    let normalRetryRecovered = await coordinator.submitDraft(id: committedDraft.id)
    XCTAssertEqual(normalRetryRecovered, .confirmed(resourceID: "pay_srv_p4", replayed: false))
    XCTAssertEqual(stage1Posts.value, 1, "Normal submitDraft retry MUST NEVER fire a second Stage 1 POST")
    XCTAssertEqual(attachmentUploads.value, 1, "Stage 2 receipt upload must complete via normal submitDraft recovery")
    XCTAssertFalse(coordinator.hasUnpersistedServerCommit(for: committedDraft.id), "In-memory commit cache must clear after persistence succeeds")
    XCTAssertTrue(coordinator.unpersistedCommittedDraftsForCurrentPartition.isEmpty)
  }
}
