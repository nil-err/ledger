import XCTest

/// Verifies Ledger Offline Outbox full state machine (aligned with item:893 final decision):
/// 1. Persisted under Application Support (NEVER Caches).
/// 2. Offline enqueue -> online manual retry with exact original idempotency_key -> confirmed (never counted in official overview before confirmed).
/// 3. Passive 401 preserves Account A draft -> switch to Account B 100% invisible & unreadable -> switch back to Account A visible & manual retry.
/// 4. Active logout with pending drafts requires hard confirmation (keepDrafts vs destroyDrafts).
/// 5. Past 7-day idempotency TTL -> `unknown_after_7d` stops queue & NEVER rotates idempotency_key.
/// 6. Space changed / membership lost / 409 conflict -> `needs_attention` stops queue.
/// 7. Two-phase receipt upload partial failure keeps confirmed record & retries ONLY Stage 2 (never double-posts Stage 1).
@MainActor
final class OfflineOutboxTests: XCTestCase {
  private var tempDir: URL!

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "outbox-tests")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeEnvironment(
    transport: MockHTTPTransport,
    clock: MutableClock
  ) -> (AuthSessionStore, OutboxCoordinator, OverviewStore, OfflineOutboxStore) {
    let api = LedgerAPIClient(transport: transport)
    let snapshots = SnapshotStore(baseDirectory: tempDir.appendingPathComponent("caches-snapshots", isDirectory: true))
    let outbox = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("app-support-outbox", isDirectory: true))
    let quickLook = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("tmp-quicklook", isDirectory: true))
    let auth = AuthSessionStore(
      api: api,
      credentialStore: InMemorySessionStore(),
      snapshotStore: snapshots,
      outboxStore: outbox,
      quickLookStore: quickLook,
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    let coordinator = OutboxCoordinator(authStore: auth, outboxStore: outbox, api: api, clock: clock.provider())
    let overview = OverviewStore(authStore: auth, api: api, snapshotStore: snapshots, clock: clock.provider())
    return (auth, coordinator, overview, outbox)
  }

  func testDefaultStoragePathIsApplicationSupportNotCaches() throws {
    let outboxPath = try OfflineOutboxStore.defaultBaseDirectory().standardizedFileURL.path
    let cachesPath = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!.standardizedFileURL.path
    let appSupportPath = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!.standardizedFileURL.path

    XCTAssertTrue(outboxPath.hasPrefix(appSupportPath), "Outbox MUST live inside Application Support, got \(outboxPath)")
    XCTAssertFalse(outboxPath.hasPrefix(cachesPath), "Outbox MUST NEVER live inside evictable Caches")
  }

  func testOfflineEnqueueThenOnlineManualRetryWithSameIdempotencyKey() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }
    let (auth, coordinator, overview, _) = makeEnvironment(transport: transport, clock: clock)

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

    let stableKey = "app_stable_key_offline_001"
    let request = TestFixtures.samplePurchaseRequest(idempotencyKey: stableKey, title: "地铁早饭", amountCents: 1850)
    let outcome1 = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(request)
    )

    guard case .savedOffline(let savedDraft) = outcome1 else {
      return XCTFail("Expected savedOffline, got \(outcome1)")
    }
    XCTAssertEqual(savedDraft.status, .pending)
    XCTAssertEqual(savedDraft.idempotencyKey, stableKey)
    XCTAssertEqual(coordinator.unfinishedCount, 1)
    // Unconfirmed draft is NEVER included in official Overview summary
    XCTAssertNil(overview.summary)

    // Network comes back online -> user manually retries draft
    transport.clearRecordedRequests()
    transport.setHandler { req in
      XCTAssertEqual(req.url.path, "/api/spaces/\(TestFixtures.sharedSpace.id)/purchases")
      XCTAssertEqual(req.headers["Idempotency-Key"], stableKey)
      let decoded = try JSONDecoder().decode(PurchaseRecordRequest.self, from: req.body ?? Data())
      XCTAssertEqual(decoded.idempotencyKey, stableKey)
      XCTAssertEqual(decoded.amountCents, 1850)
      let resp = PurchaseRecordResponse(
        spaceID: TestFixtures.sharedSpace.id,
        payment: .init(id: "pay_001", amountCents: 1850, baseAmountCents: 1850, currency: "CNY", paidOn: "2026-12-30"),
        order: .init(id: "ord_001"),
        items: [.init(id: "oi_001")],
        idempotentReplay: false
      )
      return try TestFixtures.jsonResponse(resp, status: 201)
    }

    let outcome2 = await coordinator.submitDraft(id: savedDraft.id)
    XCTAssertEqual(outcome2, .confirmed(resourceID: "pay_001", replayed: false))
    XCTAssertEqual(coordinator.unfinishedCount, 0)
  }

  func testPassive401KeepsDraftHiddenFromAccountBThenVisibleForAccountAManualRetry() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      try TestFixtures.problemResponse(status: 401, code: "session_expired", details: ["reason": "revoked"])
    }
    let (auth, coordinator, _, _) = makeEnvironment(transport: transport, clock: clock)

    // Account A logs in and submits record while session gets revoked (passive 401 from Web kick)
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

    let stableKey = "app_alice_revoked_draft_01"
    let outcome = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: stableKey, title: "Alice 私密账单", amountCents: 9900))
    )
    XCTAssertEqual(outcome, .sessionInvalidated)
    XCTAssertFalse(auth.isAuthenticated, "Passive 401 must sign out Alice")
    XCTAssertEqual(coordinator.unfinishedCount, 0, "Signed out state shows zero in-memory drafts")

    // Account B logs in on the SAME device & SAME origin -> Alice's draft MUST be 100% invisible & unreadable
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_bob",
        displayName: "Bob",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now
      )
    )
    await coordinator.syncWithActiveSession()
    XCTAssertEqual(coordinator.unfinishedCount, 0, "Account B MUST NOT see Account A's Outbox drafts")
    XCTAssertTrue(coordinator.drafts.isEmpty)

    // Account A logs back in -> draft is visible (NOT auto-submitted!), user manually retries with original key
    transport.clearRecordedRequests()
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_ALICE_NEW_SESSION_00000000000000000000000",
        now: clock.now
      )
    )
    await coordinator.syncWithActiveSession()
    XCTAssertEqual(coordinator.unfinishedCount, 1)
    XCTAssertEqual(transport.recordedRequests.count, 0, "Re-login MUST NOT auto-submit drafts without user action")
    let restoredDraft = try XCTUnwrap(coordinator.unfinishedDrafts.first)
    XCTAssertEqual(restoredDraft.idempotencyKey, stableKey)

    transport.setHandler { req in
      XCTAssertEqual(req.headers["Idempotency-Key"], stableKey)
      let resp = PurchaseRecordResponse(
        spaceID: TestFixtures.sharedSpace.id,
        payment: .init(id: "pay_alice_01", amountCents: 9900, baseAmountCents: 9900, currency: "CNY", paidOn: "2026-12-30"),
        order: .init(id: "ord_alice_01"),
        items: [.init(id: "oi_alice_01")],
        idempotentReplay: true
      )
      return try TestFixtures.jsonResponse(resp, status: 200)
    }

    let retryOutcome = await coordinator.submitDraft(id: restoredDraft.id)
    XCTAssertEqual(retryOutcome, .confirmed(resourceID: "pay_alice_01", replayed: true))
    XCTAssertEqual(coordinator.unfinishedCount, 0)
  }

  func testActiveLogoutWithPendingDraftsRequiresHardConfirmationKeepVsDestroy() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { req in
      if req.url.path == "/api/mobile/auth/logout" {
        return HTTPResponse(statusCode: 204)
      }
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }
    let (auth, coordinator, _, outboxStore) = makeEnvironment(transport: transport, clock: clock)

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
    await coordinator.syncWithActiveSession()

    _ = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_logout_keep_01"))
    )

    // Active logout MUST pause and raise confirmation showing exact pending count
    await auth.requestLogout()
    XCTAssertTrue(auth.isAuthenticated, "Active logout MUST wait for explicit Outbox disposition")
    XCTAssertEqual(auth.pendingLogoutConfirmation?.pendingCount, 1)

    // Choice 1: Keep local drafts
    await auth.confirmLogout(draftDisposition: .keepLocalDrafts)
    XCTAssertFalse(auth.isAuthenticated)
    let preserved = await outboxStore.unfinishedDraftCount(for: alicePartition, now: clock.now)
    XCTAssertEqual(preserved, 1, "keepLocalDrafts MUST retain drafts on disk")

    // Re-login as Alice, request active logout again, and choose Choice 2: Destroy local drafts
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_ALICE_2ND_TOKEN_0000000000000000000000000",
        now: clock.now
      )
    )
    await auth.requestLogout()
    XCTAssertEqual(auth.pendingLogoutConfirmation?.pendingCount, 1)
    await auth.confirmLogout(draftDisposition: .destroyLocalDrafts)
    XCTAssertFalse(auth.isAuthenticated)
    let afterDestroy = await outboxStore.unfinishedDraftCount(for: alicePartition, now: clock.now)
    XCTAssertEqual(afterDestroy, 0, "destroyLocalDrafts MUST permanently wipe partition drafts")
  }

  func testPast7DayTTLTransitionsToUnknownAfter7dStopsQueueAndNeverRotatesKey() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      throw LedgerAPIError.networkError(message: "offline", isOffline: true)
    }
    let (auth, coordinator, _, _) = makeEnvironment(transport: transport, clock: clock)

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

    let originalKey = "app_never_rotate_7d_key"
    let savedOutcome = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: originalKey))
    )
    guard case .savedOffline(let draft) = savedOutcome else {
      return XCTFail("Expected savedOffline")
    }

    // Fast-forward 7 days + 1 second (past server IDEMPOTENCY_TTL_MS)
    clock.advance(seconds: 7 * 24 * 60 * 60 + 1)
    transport.clearRecordedRequests()

    let retryOutcome = await coordinator.submitDraft(id: draft.id)
    guard case .stoppedUnknownAfter7d(let stoppedDraft) = retryOutcome else {
      return XCTFail("Expected stoppedUnknownAfter7d, got \(retryOutcome)")
    }
    XCTAssertEqual(stoppedDraft.status, .unknownAfter7d)
    XCTAssertEqual(stoppedDraft.idempotencyKey, originalKey, "MUST NEVER rotate idempotency_key")
    XCTAssertEqual(transport.recordedRequests.count, 0, "MUST stop queue with zero blind retry network calls")
  }

  func testSpaceChangedOrConflictStopsQueueAsNeedsAttention() async throws {
    let clock = MutableClock()
    let transport = MockHTTPTransport { _ in
      try TestFixtures.problemResponse(status: 403, code: "space_access_required")
    }
    let (auth, coordinator, _, _) = makeEnvironment(transport: transport, clock: clock)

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

    let outcome = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_space_revoked_01"))
    )
    guard case .needsAttention(let draft, _) = outcome else {
      return XCTFail("Expected needsAttention, got \(outcome)")
    }
    XCTAssertEqual(draft.status, .needsAttention)
    XCTAssertEqual(draft.lastErrorCode, "space_access_required")
  }

  func testTwoPhaseReceiptPartialFailureNeverDoublePostsStageOne() async throws {
    let clock = MutableClock()
    let purchaseCalls = LockedBox(0)
    let uploadCalls = LockedBox(0)

    let transport = MockHTTPTransport { req in
      if req.url.path.hasSuffix("/purchases") {
        purchaseCalls.withLock { $0 += 1 }
        let resp = PurchaseRecordResponse(
          spaceID: TestFixtures.sharedSpace.id,
          payment: .init(id: "pay_2phase_01", amountCents: 6800, baseAmountCents: 6800, currency: "CNY", paidOn: "2026-12-30"),
          order: .init(id: "ord_2phase_01"),
          items: [.init(id: "oi_2phase_01")],
          idempotentReplay: false
        )
        return try TestFixtures.jsonResponse(resp, status: 201)
      }
      if req.url.path == "/api/web/files" {
        let count = uploadCalls.withLock { value -> Int in
          value += 1
          return value
        }
        if count == 1 {
          throw LedgerAPIError.networkError(message: "upload timeout", isOffline: true)
        }
        let dto = AttachmentDTO(
          id: "file_001",
          spaceID: TestFixtures.sharedSpace.id,
          filename: "receipt.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 12,
          sha256: "abc",
          uploadedByUserID: "usr_alice",
          createdAt: "2026-12-30T00:00:00Z"
        )
        return try TestFixtures.jsonResponse(UploadAttachmentResponse(file: dto), status: 201)
      }
      return HTTPResponse(statusCode: 404)
    }

    let (auth, coordinator, _, _) = makeEnvironment(transport: transport, clock: clock)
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

    let fakeJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01])
    let receipt = PendingUploadAttachment(filename: "receipt.jpg", mimeType: "image/jpeg", data: fakeJpeg)

    // Attempt 1: Stage 1 purchase succeeds, Stage 2 receipt upload fails
    let first = try await coordinator.submitNewRecord(
      space: TestFixtures.sharedSpace,
      payload: .expense(TestFixtures.samplePurchaseRequest(idempotencyKey: "app_2phase_01", amountCents: 6800)),
      attachments: [receipt]
    )
    guard case .recordConfirmedAttachmentsPartial(let partialDraft, let failedCount) = first else {
      return XCTFail("Expected recordConfirmedAttachmentsPartial, got \(first)")
    }
    XCTAssertEqual(failedCount, 1)
    XCTAssertEqual(partialDraft.confirmedRecord?.paymentID, "pay_2phase_01")
    XCTAssertEqual(purchaseCalls.value, 1)
    XCTAssertEqual(uploadCalls.value, 1)

    // Attempt 2: Retry MUST skip Stage 1 completely and ONLY upload the failed receipt!
    let second = await coordinator.submitDraft(id: partialDraft.id)
    XCTAssertEqual(second, .confirmed(resourceID: "pay_2phase_01", replayed: false))
    XCTAssertEqual(purchaseCalls.value, 1, "Stage 1 purchase MUST NOT be called a second time")
    XCTAssertEqual(uploadCalls.value, 2)
    XCTAssertEqual(coordinator.unfinishedCount, 0)
  }
}
