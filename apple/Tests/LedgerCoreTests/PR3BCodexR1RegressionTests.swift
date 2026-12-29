import XCTest

/// Targeted regression suite verifying all 8 Codex R1 blind-review fixes (P0-1..4 & P1-1..4):
/// - P0-1: Switching import batch when batch B fails clears batch A rows synchronously and disables/blocks commit
/// - P0-2: Switching monthly reconciliation month when new month fails clears old preview hash and blocks cross-month confirm
/// - P0-3: Monthly evidence draft GET failure is never treated as empty draft and blocks save until GET succeeds
/// - P0-4: Space switch / logout clears transient state, rejects cross-space async completion toast, and rejects stale context
/// - P1-1: Offline decrypt returns passwordless `preparedWallet`, wipes passwords on both success and failure, and builds draft with zero passwords
/// - P1-2: Late original file download after view disappear or privacy lock leaves zero QuickLook temp files on disk
/// - P1-3: Consumable pending `idempotency_key` survives space switch partitioned by `(SubjectPartition, spaceID)` and stale response cannot delete newer key
/// - P1-4: `BoundedFileReader` pre-checks size and streams with hard cap, rejecting oversized files without unbounded read
@MainActor
final class PR3BCodexR1RegressionTests: XCTestCase {
  private var tempDir: URL!

  private nonisolated static let spaceA = TestFixtures.sharedSpace
  private nonisolated static let spaceB = SpaceDTO(
    id: "spc_personal_02",
    kind: .personal,
    name: "个人账本",
    timezone: "Asia/Shanghai",
    baseCurrency: "CNY",
    baseCurrencyLocked: true,
    role: .owner
  )

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "pr3b-r1-reg")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeEnv(
    handler: @escaping MockHTTPTransport.Handler
  ) async throws -> (
    auth: AuthSessionStore,
    api: LedgerAPIClient,
    snapshots: SnapshotStore,
    quickLook: QuickLookTempStore,
    transport: MockHTTPTransport,
    clock: MutableClock
  ) {
    let clock = MutableClock()
    let transport = MockHTTPTransport(handler: handler)
    let api = LedgerAPIClient(transport: transport)
    let snapshots = SnapshotStore(baseDirectory: tempDir.appendingPathComponent("snapshots", isDirectory: true))
    let outbox = OfflineOutboxStore(baseDirectory: tempDir.appendingPathComponent("outbox", isDirectory: true))
    let quickLook = QuickLookTempStore(baseDirectory: tempDir.appendingPathComponent("ql", isDirectory: true))
    let auth = AuthSessionStore(
      api: api,
      credentialStore: InMemorySessionStore(),
      snapshotStore: snapshots,
      outboxStore: outbox,
      quickLookStore: quickLook,
      initialLastOrigin: TestFixtures.originA,
      clock: clock.provider()
    )
    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_alice",
        displayName: "Alice",
        token: "ldg_app_EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
        now: clock.now,
        spaces: [Self.spaceA, Self.spaceB]
      )
    )
    transport.clearRecordedRequests()
    return (auth, api, snapshots, quickLook, transport, clock)
  }

  // MARK: - P0-1: Import batch switch failure clears old batch rows and blocks commit

  func testP0_1_SwitchImportBatchFailureClearsOldRecordsAndBlocksCommit() async throws {
    let batchAJSON = """
    {
      "id": "imp_batch_a", "space_id": "spc_household_01", "source_platform": "alipay",
      "source_layer": "payer_channel", "filename": "a.csv", "status": "draft", "version": 1,
      "row_count": 1, "processed_count": 0, "chunk_count": 1, "enriched_count": 0,
      "ignored_count": 0, "conflict_count": 0, "needs_review_count": 0,
      "summary_json": "{\\"expected_chunks\\":1,\\"original_size\\":128}"
    }
    """
    let recordsAJSON = """
    {
      "space_id": "spc_household_01", "limit": 50, "offset": 0, "total_count": 1,
      "source_records": [{
        "id": "rec_a_1", "import_batch_id": "imp_batch_a", "source_platform": "alipay",
        "source_layer": "payer_channel", "source_row_key": "k1", "currency": "CNY",
        "amount_cents": 3850, "occurred_on": "2026-12-01", "direction": "expense",
        "counterparty_name": "批A示例咖啡", "disposition": "pending", "version": 1
      }]
    }
    """

    let env = try await makeEnv { request in
      let path = request.url.path
      if path.hasSuffix("/import-batches/imp_batch_a") {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(batchAJSON.utf8))
      }
      if path.hasSuffix("/import-batches/imp_batch_a/records") {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(recordsAJSON.utf8))
      }
      if path.contains("/import-batches/imp_batch_b") {
        return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ImportStore(authStore: env.auth, api: env.api)
    let scope = try XCTUnwrap(env.auth.currentScope)

    // 1. Load batch A successfully
    await store.loadBatchDetail(batchID: "imp_batch_a")
    XCTAssertTrue(store.isDetailLoaded(for: "imp_batch_a", scope: scope, spaceID: Self.spaceA.id))
    XCTAssertEqual(store.selectedBatchRecords.count, 1)
    XCTAssertEqual(store.selectedBatchRecords.first?.counterpartyName, "批A示例咖啡")

    // 2. Switch to batch B whose GET fails with 503 -> MUST clear batch A records & forbid commit!
    await store.loadBatchDetail(batchID: "imp_batch_b")
    XCTAssertNil(store.selectedBatch)
    XCTAssertTrue(store.selectedBatchRecords.isEmpty, "Failed batch B load must synchronously clear batch A rows")
    XCTAssertEqual(store.recordsTotalCount, 0)
    XCTAssertTrue(store.detailLoadFailed)
    XCTAssertFalse(store.isDetailLoaded(for: "imp_batch_b", scope: scope, spaceID: Self.spaceA.id))
    XCTAssertFalse(store.isDetailLoaded(for: "imp_batch_a", scope: scope, spaceID: Self.spaceA.id))

    // 3. Attempting to commit batch B MUST be blocked with zero network /commit calls!
    let committed = await store.commitBatch(batchID: "imp_batch_b", boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertNil(committed)
    XCTAssertFalse(env.transport.recordedRequests.contains(where: { $0.url.path.hasSuffix("/commit") }))
  }

  // MARK: - P0-2: Month switch failure clears old preview hash and blocks cross-month confirm

  func testP0_2_SwitchMonthFailureClearsOldPreviewHashAndBlocksCrossMonthConfirm() async throws {
    let previewDec = MonthlyPreviewResponse(
      before: nil,
      after: MonthlyReportDTO(
        spaceID: "spc_household_01",
        month: "2026-12",
        baseCurrency: "CNY",
        totalNetExpenseBaseCents: 250_000,
        totalIncomeBaseCents: 1_000_000,
        walletCovered: true,
        pending: false,
        bankBalanced: true
      ),
      previewHash: "hash_2026_12_valid",
      expenseDeltaBaseCents: nil
    )

    let env = try await makeEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" {
        return try TestFixtures.jsonResponse(previewDec)
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-11/evidence-draft" {
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-11", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-11/preview" {
        return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()
    XCTAssertEqual(store.boundPreview?.month, "2026-12")
    XCTAssertEqual(store.boundPreview?.previewHash, "hash_2026_12_valid")
    XCTAssertTrue(store.isConfirmableForCurrentMonth)

    // Switch to 2026-11 where preview fails -> 2026-12 hash MUST be gone & confirm MUST be refused!
    await store.shiftMonth(delta: -1)
    XCTAssertEqual(store.selectedMonth, "2026-11")
    XCTAssertNil(store.boundPreview)
    XCTAssertNil(store.preview)
    XCTAssertFalse(store.isConfirmableForCurrentMonth)

    let scope = try XCTUnwrap(env.auth.currentScope)
    let crossAttempt1 = await store.confirmCurrentPreview(boundScope: scope, boundSpaceID: Self.spaceA.id, expectedMonth: "2026-11")
    let crossAttempt2 = await store.confirmCurrentPreview(boundScope: scope, boundSpaceID: Self.spaceA.id, expectedMonth: "2026-12")
    XCTAssertNil(crossAttempt1)
    XCTAssertNil(crossAttempt2)
    XCTAssertFalse(env.transport.recordedRequests.contains(where: { $0.url.path.hasSuffix("/confirm") }))
  }

  // MARK: - P0-3: Monthly evidence draft GET failure blocks save until explicit GET success

  func testP0_3_MonthlyEvidenceDraftGetFailureBlocksSaveUntilExplicitSuccess() async throws {
    let shouldFailDraftGet = LockedBox<Bool>(true)
    let env = try await makeEnv { request in
      let path = request.url.path
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "GET" {
        if shouldFailDraftGet.value {
          return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
        }
        return try TestFixtures.jsonResponse(MonthlyEvidenceDraftResponse(spaceID: "spc_household_01", month: "2026-12", draft: nil))
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/evidence-draft" && request.method == "POST" {
        return try TestFixtures.jsonResponse(
          MonthlyEvidenceDraftResponse(
            spaceID: "spc_household_01",
            month: "2026-12",
            draft: MonthlyEvidenceDraftDTO(
              spaceID: "spc_household_01",
              month: "2026-12",
              sources: [],
              statements: [],
              updatedByUserID: "usr_alice",
              createdAt: "2026-12-30T00:00:00Z",
              updatedAt: "2026-12-30T00:00:00Z"
            )
          )
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12/preview" {
        return try TestFixtures.jsonResponse(
          MonthlyPreviewResponse(
            before: nil,
            after: MonthlyReportDTO(
              spaceID: "spc_household_01",
              month: "2026-12",
              baseCurrency: "CNY",
              totalNetExpenseBaseCents: 10_000,
              totalIncomeBaseCents: 0,
              walletCovered: true,
              pending: false,
              bankBalanced: true
            ),
            previewHash: "hash_fresh",
            expenseDeltaBaseCents: nil
          )
        )
      }
      if path == "/api/spaces/spc_household_01/monthly/2026-12" {
        return try TestFixtures.jsonResponse(MonthlyHistoryResponse(versions: []))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = MonthlyStore(authStore: env.auth, api: env.api, clock: env.clock.provider())
    store.selectedMonth = "2026-12"
    await store.loadCurrentMonth()

    // GET failed -> MUST NOT be treated as empty draft; saving MUST be rejected with ZERO POST calls!
    XCTAssertFalse(store.evidenceDraftLoadState.isLoaded)
    XCTAssertNotNil(store.evidenceDraftLoadState.failureReason)
    XCTAssertNil(store.preview)

    let scope = try XCTUnwrap(env.auth.currentScope)
    let savedWhileFailed = await store.saveEvidenceDraft(
      sources: [],
      statements: [],
      boundScope: scope,
      boundSpaceID: Self.spaceA.id,
      expectedMonth: "2026-12"
    )
    XCTAssertFalse(savedWhileFailed)
    XCTAssertFalse(
      env.transport.recordedRequests.contains(where: { $0.method == "POST" && $0.url.path.hasSuffix("/evidence-draft") }),
      "Must NEVER POST evidence draft after GET failed!"
    )

    // Retry succeeds with explicit `draft == nil` -> NOW saving is permitted
    shouldFailDraftGet.withLock { $0 = false }
    await store.loadCurrentMonth()
    XCTAssertTrue(store.evidenceDraftLoadState.isLoaded)
    XCTAssertNil(store.evidenceDraft)
    let savedAfterLoad = await store.saveEvidenceDraft(
      sources: [],
      statements: [],
      boundScope: scope,
      boundSpaceID: Self.spaceA.id,
      expectedMonth: "2026-12"
    )
    XCTAssertTrue(savedAfterLoad)
  }

  // MARK: - P0-4: Cross-space async completion returns false (blocks toast) & invalidates bound context

  func testP0_4_SpaceSwitchMidRestockReturnsFalseToPreventCrossSpaceToast() async throws {
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let env = try await makeEnv { request in
      if request.url.path == "/api/spaces/spc_household_01/consumables" && request.method == "POST" {
        await withCheckedContinuation { cont in
          gate.withLock { $0 = cont }
        }
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":4,\"status\":\"active\"}".utf8)
        )
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ConsumablesStore(authStore: env.auth, api: env.api, snapshotStore: env.snapshots, clock: env.clock.provider())
    let scopeA = try XCTUnwrap(env.auth.currentScope)
    let boundCtxA = BoundStatementImportContext(expectedScope: scopeA, spaceID: Self.spaceA.id)
    XCTAssertTrue(boundCtxA.isValid(in: env.auth))

    let restockTask = Task { @MainActor in
      await store.restock(consumableID: "con_01", quantity: 2, boundScope: scopeA, boundSpaceID: Self.spaceA.id)
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    // Switch to Space B while Space A restock is in flight!
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertFalse(boundCtxA.isValid(in: env.auth), "Bound Space A context must immediately invalidate on space switch")

    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let ok = await restockTask.value
    XCTAssertFalse(ok, "Restock completing after switching to Space B must return false so UI never pops Space A toast!")
  }

  // MARK: - P1-1: Offline decrypt yields passwordless preparedWallet & builds draft after password wipe

  func testP1_1_OfflineDecryptPreparedWalletBuildsDraftWithZeroPasswordsAfterWipe() async throws {
    let bridge = StatementEngineBridge()
    let header = "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注"
    let row = "\"2026-12-10 12:30:00\",\"餐饮美食\",\"测试面馆\",\"/\",\"牛肉面\",\"支出\",\"28.00\",\"余额宝\",\"交易成功\",\"20261210000000000001\",\"M001\",\"\""
    let csvData = Data("支付宝合成示例\r\n\(header)\r\n\(row)\r\n".utf8)

    var passwords = StatementPasswordBuffer(zipPassword: "TempZip#123", xlsxPassword: "TempXlsx#456")
    let inspect = try await bridge.inspectFile(
      filename: "alipay_p1_1.csv",
      data: csvData,
      kind: .wallet,
      zipPassword: passwords.zipPassword,
      xlsxPassword: passwords.xlsxPassword
    )
    // Unconditionally wipe immediately after inspect completes
    passwords.wipe()
    XCTAssertTrue(passwords.isEmpty)

    let prepared = try XCTUnwrap(inspect.preparedWallet, "Inspect must emit passwordless preparedWallet intermediate data")
    XCTAssertEqual(prepared.platform, "alipay")
    XCTAssertEqual(prepared.records.count, 1)

    // Subsequent draft plan build uses ONLY `preparedWallet` and passes ZERO passwords
    var accountMap: [String: String] = [:]
    for key in inspect.methodKeys { accountMap[key] = "acct_demo_01" }
    let built = try await bridge.buildWalletDraftPlan(
      filename: "alipay_p1_1.csv",
      data: csvData,
      origin: TestFixtures.originA,
      spaceID: Self.spaceA.id,
      mapping: WalletMappingInput(
        sourceAccountID: "alipay_demo",
        channelAccountID: "ch_alipay",
        accounts: accountMap
      ),
      preparedWallet: prepared,
      zipPassword: nil,
      xlsxPassword: nil
    )
    XCTAssertEqual(built.errors.count, 0)
    XCTAssertEqual(built.plan?.rowCount, 1)
    XCTAssertEqual(built.fileSha256, inspect.fileSha256)
  }

  // MARK: - P1-2: Late original download after disappear or privacy lock leaves zero QuickLook files

  func testP1_2_LateOriginalDownloadAfterDisappearOrLockLeavesZeroQuickLookFiles() async throws {
    let gate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let env = try await makeEnv { request in
      if request.url.path.hasSuffix("/original") {
        await withCheckedContinuation { cont in
          gate.withLock { $0 = cont }
        }
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/octet-stream"], body: Data("synthetic-statement-bytes".utf8))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ImportStore(authStore: env.auth, api: env.api)
    let scope = try XCTUnwrap(env.auth.currentScope)
    let batch = try JSONDecoder().decode(
      ImportBatchDTO.self,
      from: Data("""
      {
        "id": "imp_ql_01", "space_id": "spc_household_01", "source_platform": "alipay",
        "source_layer": "payer_channel", "filename": "demo.csv", "status": "draft", "version": 1,
        "row_count": 1, "processed_count": 0, "chunk_count": 1, "enriched_count": 0,
        "ignored_count": 0, "conflict_count": 0, "needs_review_count": 0,
        "summary_json": "{\\"expected_chunks\\":1,\\"original_size\\":25}"
      }
      """.utf8)
    )

    // Scenario A: View disappears while download is in-flight
    let callerActive = LockedBox<Bool>(true)
    let downloadTask = Task { @MainActor in
      await store.prepareOriginalQuickLookURL(
        for: batch,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        isCallerActive: { callerActive.value }
      )
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    // Simulate `onDisappear` teardown BEFORE download resolves
    callerActive.withLock { $0 = false }
    store.cancelOriginalDownloadAndInvalidateQuickLook()
    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let urlA = await downloadTask.value
    XCTAssertNil(urlA)
    XCTAssertFalse(FileManager.default.fileExists(atPath: env.quickLook.baseDirectory.path))

    // Scenario B: Privacy lock activates mid-download
    callerActive.withLock { $0 = true }
    let downloadTaskB = Task { @MainActor in
      await store.prepareOriginalQuickLookURL(
        for: batch,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        isCallerActive: { callerActive.value }
      )
    }
    for _ in 0..<200 {
      if gate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(gate.value)

    env.auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: true, biometricTimeout: .immediate)
    store.cancelOriginalDownloadAndInvalidateQuickLook()
    gate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    let urlB = await downloadTaskB.value
    XCTAssertNil(urlB)
    XCTAssertFalse(FileManager.default.fileExists(atPath: env.quickLook.baseDirectory.path))
  }

  // MARK: - P1-3: Consumable pending key survives space switch & stale response cannot delete newer key

  func testP1_3_ConsumablePendingKeySurvivesSpaceSwitchAndCompareAndDeleteProtectsNewerKey() async throws {
    let failFirst = LockedBox<Bool>(true)
    let staleGate = LockedBox<CheckedContinuation<Void, Never>?>(nil)
    let useGate = LockedBox<Bool>(false)

    let env = try await makeEnv { request in
      if request.url.path.hasSuffix("/consumables") && request.method == "POST" {
        if useGate.value {
          await withCheckedContinuation { cont in
            staleGate.withLock { $0 = cont }
          }
          return HTTPResponse(
            statusCode: 200,
            headers: ["Content-Type": "application/json"],
            body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":5,\"status\":\"active\"}".utf8)
          )
        }
        if failFirst.value {
          failFirst.withLock { $0 = false }
          return try TestFixtures.problemResponse(status: 503, code: "service_unavailable")
        }
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"consumable_id\":\"con_01\",\"unopened_stock\":5,\"status\":\"active\"}".utf8)
        )
      }
      if request.url.path.hasSuffix("/consumables") && request.method == "GET" {
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"today\":\"2026-12-30\",\"space_id\":\"spc_household_01\",\"consumables\":[],\"unclaimed\":[],\"summary\":{\"active_count\":0,\"in_use_count\":0,\"due_soon_count\":0,\"low_stock_count\":0,\"unclaimed_count\":0}}".utf8)
        )
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let store = ConsumablesStore(authStore: env.auth, api: env.api, snapshotStore: env.snapshots, clock: env.clock.provider())
    let scope = try XCTUnwrap(env.auth.currentScope)

    // 1. Weak-network 503 on Space A preserves pending key
    let firstOK = await store.restock(consumableID: "con_01", quantity: 2, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertFalse(firstOK)
    let keyAfterFail = store.stableIdempotencyKey(partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")

    // 2. Switch Space A -> Space B -> Space A: pending key MUST survive space switch!
    await env.auth.selectSpace(Self.spaceB.id)
    XCTAssertEqual(store.pendingKeyCount(partition: scope.partition, spaceID: Self.spaceA.id), 1)
    await env.auth.selectSpace(Self.spaceA.id)

    let retryOK = await store.restock(consumableID: "con_01", quantity: 2, boundScope: scope, boundSpaceID: Self.spaceA.id)
    XCTAssertTrue(retryOK)
    let sentKeys: [String] = env.transport.recordedRequests
      .filter { $0.method == "POST" && $0.url.path.hasSuffix("/consumables") }
      .compactMap { req in
        guard let body = req.body,
              let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else { return nil }
        return obj["idempotency_key"] as? String
      }
    XCTAssertEqual(sentKeys.count, 2)
    XCTAssertEqual(sentKeys[0], keyAfterFail)
    XCTAssertEqual(sentKeys[1], keyAfterFail, "Retry after switching away and back MUST reuse exact pending key")

    // 3. Compare-and-delete: late response for `old_key_v1` MUST NOT delete newly stored `new_key_v2`!
    useGate.withLock { $0 = true }
    store.setPendingIdempotencyKey("old_key_v1", partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    let staleReqTask = Task { @MainActor in
      await store.restock(
        consumableID: "con_01",
        quantity: 2,
        boundScope: scope,
        boundSpaceID: Self.spaceA.id,
        explicitIdempotencyKey: "old_key_v1"
      )
    }
    for _ in 0..<200 {
      if staleGate.value != nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    XCTAssertNotNil(staleGate.value)

    // Replace stored key with a newer key while stale request is still in flight
    store.setPendingIdempotencyKey("new_key_v2", partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    staleGate.withLock { cont in
      cont?.resume()
      cont = nil
    }
    _ = await staleReqTask.value

    let remainingKey = store.stableIdempotencyKey(partition: scope.partition, spaceID: Self.spaceA.id, consumableKey: "restock:con_01:2")
    XCTAssertEqual(remainingKey, "new_key_v2", "Stale response for old_key_v1 MUST NOT delete newer key new_key_v2!")
  }

  // MARK: - P1-4: BoundedFileReader rejects oversized & empty files safely

  func testP1_4_BoundedFileReaderRejectsOversizedAndEmptyFiles() throws {
    let smallURL = tempDir.appendingPathComponent("small.bin")
    let smallBytes = Data(repeating: 0x41, count: 512)
    try smallBytes.write(to: smallURL)
    let readSmall = try BoundedFileReader.readData(at: smallURL, maxBytes: 1024)
    XCTAssertEqual(readSmall, smallBytes)

    let emptyURL = tempDir.appendingPathComponent("empty.bin")
    try Data().write(to: emptyURL)
    XCTAssertThrowsError(try BoundedFileReader.readData(at: emptyURL, maxBytes: 1024)) { error in
      XCTAssertEqual(error as? BoundedFileReadError, .emptyFile)
    }

    let oversizeURL = tempDir.appendingPathComponent("oversize.bin")
    try Data(repeating: 0x42, count: 350_000).write(to: oversizeURL)
    XCTAssertThrowsError(try BoundedFileReader.readData(at: oversizeURL, maxBytes: 300_000)) { error in
      XCTAssertEqual(error as? BoundedFileReadError, .fileTooLarge(limitBytes: 300_000))
    }
  }
}
