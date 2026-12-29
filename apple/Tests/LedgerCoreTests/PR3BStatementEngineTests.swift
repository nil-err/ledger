import CoreFoundation
import XCTest

/// Verifies offline JavaScriptCore statement engine parsing (UTF-8 & GB18030 synthetic Alipay CSV),
/// bad-file error isolation, memory-only password buffer zeroing, explicit import context binding,
/// draft-only upload (never auto-commits), human-confirmed commit loop, rollback, and cross-space isolation.
@MainActor
final class PR3BStatementEngineTests: XCTestCase {
  private var tempDir: URL!

  override func setUp() async throws {
    tempDir = try TestFixtures.makeTempDirectory(prefix: "pr3b-statement")
  }

  override func tearDown() async throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeSyntheticAlipayCSVString() -> String {
    let header = "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注"
    let row1 = "\"2026-12-01 09:15:00\",\"餐饮美食\",\"示例咖啡馆\",\"/\",\"手冲拿铁\",\"支出\",\"38.50\",\"招商银行储蓄卡(0001)\",\"交易成功\",\"20261201000000000001\",\"M202612010001\",\"\""
    let row2 = "\"2026-12-03 18:40:00\",\"日用百货\",\"示例超市\",\"/\",\"日用纸巾\",\"支出\",\"125.00\",\"余额宝\",\"交易成功\",\"20261203000000000002\",\"M202612030002\",\"\""
    let footer = "------------------------------------------------------------------------------------\r\n共2笔记录"
    return "支付宝合成示例账单\r\n\(header)\r\n\(row1)\r\n\(row2)\r\n\(footer)\r\n"
  }

  private func encodeGB18030(_ text: String) throws -> Data {
    let encoding = CFStringConvertEncodingToNSStringEncoding(
      CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
    )
    guard let data = text.data(using: String.Encoding(rawValue: encoding)) else {
      throw NSError(domain: "PR3BStatementEngineTests", code: 1)
    }
    return data
  }

  private func makeAuthenticatedImportSetup(
    spaces: [SpaceDTO] = [
      TestFixtures.sharedSpace,
      SpaceDTO(
        id: "spc_personal_02",
        kind: .personal,
        name: "个人账本",
        timezone: "Asia/Shanghai",
        baseCurrency: "CNY",
        baseCurrencyLocked: true,
        role: .owner
      ),
    ],
    handler: @escaping MockHTTPTransport.Handler
  ) async throws -> (AuthSessionStore, ImportStore, MockHTTPTransport, MutableClock) {
    let clock = MutableClock()
    let transport = MockHTTPTransport { request in
      return try await handler(request)
    }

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
    let importStore = ImportStore(authStore: auth, api: api, engine: StatementEngineBridge())

    try await auth.establishAuthenticatedSession(
      origin: TestFixtures.originA,
      response: TestFixtures.loginResponse(
        userID: "usr_demo",
        displayName: "Demo User",
        token: "ldg_app_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        now: clock.now,
        spaces: spaces
      )
    )
    XCTAssertTrue(auth.isAuthenticated)
    transport.clearRecordedRequests()
    return (auth, importStore, transport, clock)
  }

  // 1. Offline JSC parsing: synthetic UTF-8 Alipay CSV -> inspect & buildWalletDraftPlan
  func testOfflineAlipayCSVUTF8InspectAndDraftPlan() async throws {
    let bridge = StatementEngineBridge()
    let csvData = Data(makeSyntheticAlipayCSVString().utf8)

    let inspect = try await bridge.inspectFile(
      filename: "alipay_demo_202612.csv",
      data: csvData,
      kind: .wallet
    )
    XCTAssertEqual(inspect.platform, "alipay")
    XCTAssertEqual(inspect.totalCount, 2)
    XCTAssertEqual(inspect.periodFirst, "2026-12-01")
    XCTAssertEqual(inspect.periodLast, "2026-12-03")
    XCTAssertGreaterThanOrEqual(inspect.truncatedFooterLines, 1)
    XCTAssertEqual(inspect.fileSha256?.count, 64)
    XCTAssertEqual(inspect.sampleRows.count, 2)
    XCTAssertEqual(inspect.sampleRows[0].amountCents, 3850)
    XCTAssertEqual(inspect.sampleRows[1].amountCents, 12500)

    var methodMap: [String: String] = [:]
    for key in inspect.methodKeys {
      methodMap[key] = "acct_demo_01"
    }
    let built = try await bridge.buildWalletDraftPlan(
      filename: "alipay_demo_202612.csv",
      data: csvData,
      origin: TestFixtures.originA,
      spaceID: TestFixtures.sharedSpace.id,
      mapping: WalletMappingInput(
        sourceAccountID: "alipay_demo_acct",
        channelAccountID: "acct_ch_alipay",
        accounts: methodMap
      )
    )
    XCTAssertEqual(built.platform, "alipay")
    XCTAssertEqual(built.errors.count, 0)
    let plan = try XCTUnwrap(built.plan)
    XCTAssertEqual(plan.rowCount, 2)
    XCTAssertEqual(plan.chunkCount, 1)
    XCTAssertEqual(plan.bodies.count, 1)
    XCTAssertFalse(plan.idempotencyKey.isEmpty)
    XCTAssertTrue(plan.metadataJSON.contains("alipay"))
  }

  // 2. Offline JSC parsing: GB18030 encoded Alipay CSV via native CoreFoundation bridge
  func testOfflineAlipayCSVGB18030DecodingViaCoreFoundationBridge() async throws {
    let bridge = StatementEngineBridge()
    let gbData = try encodeGB18030(makeSyntheticAlipayCSVString())
    // Verify bytes are genuinely NOT valid UTF-8 so GB18030 bridge is exercised!
    XCTAssertNil(String(data: gbData, encoding: .utf8))

    let inspect = try await bridge.inspectFile(
      filename: "alipay_gb18030_demo.csv",
      data: gbData,
      kind: .wallet
    )
    XCTAssertEqual(inspect.platform, "alipay")
    XCTAssertEqual(inspect.totalCount, 2)
    XCTAssertEqual(inspect.sampleRows.first?.amountCents, 3850)
  }

  // 3. Bad / corrupt / unsupported input fails cleanly without crash
  func testOfflineStatementEngineIsolatesBadInputWithoutCrash() async throws {
    let bridge = StatementEngineBridge()

    do {
      _ = try await bridge.inspectFile(filename: "empty.csv", data: Data(), kind: .wallet)
      XCTFail("Expected emptyFile error")
    } catch let error as StatementEngineError {
      XCTAssertEqual(error, .emptyFile)
    }

    do {
      _ = try await bridge.inspectFile(filename: "notes.txt", data: Data("hello".utf8), kind: .wallet)
      XCTFail("Expected unsupportedFormat error")
    } catch let error as StatementEngineError {
      XCTAssertEqual(error, .unsupportedFormat("txt"))
    }

    do {
      let badCSV = Data("not,a,valid,statement\n1,2,3,4\n".utf8)
      _ = try await bridge.inspectFile(filename: "corrupt.csv", data: badCSV, kind: .wallet)
      XCTFail("Expected parseError for invalid headers")
    } catch let error as StatementEngineError {
      switch error {
      case .parseError(let message):
        XCTAssertFalse(message.isEmpty)
      default:
        XCTFail("Expected parseError, got \(error)")
      }
    }
  }

  // 4. Password buffer memory-only zeroing & redaction (zero UserDefaults/log leaks)
  func testPasswordBufferWipesMemoryAndRedactsLogs() {
    let secretZip = "DemoZipPass#9988"
    let secretXlsx = "DemoXlsxPass#7766"
    var buffer = StatementPasswordBuffer(zipPassword: secretZip, xlsxPassword: secretXlsx)

    XCTAssertFalse(buffer.isEmpty)
    XCTAssertFalse(buffer.description.contains(secretZip))
    XCTAssertFalse(buffer.description.contains(secretXlsx))
    XCTAssertFalse(buffer.debugDescription.contains(secretZip))
    XCTAssertFalse(buffer.debugDescription.contains(secretXlsx))
    XCTAssertEqual(buffer.description, "StatementPasswordBuffer(<redacted>)")

    buffer.wipe()
    XCTAssertTrue(buffer.isEmpty)
    XCTAssertEqual(buffer.zipPassword, "")
    XCTAssertEqual(buffer.xlsxPassword, "")
  }

  // 5. ImportStore explicit context binding, draft-only upload (no auto-commit), explicit commit, rollback & cross-space reset
  func testImportStoreContextBindingDraftUploadAndExplicitCommit() async throws {
    let draftBatchJSON = """
    {
      "id": "imp_demo_01",
      "space_id": "spc_household_01",
      "source_platform": "alipay",
      "source_layer": "payer_channel",
      "filename": "alipay_demo_202612.csv",
      "source_file_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "status": "draft",
      "version": 1,
      "row_count": 2,
      "processed_count": 0,
      "chunk_count": 1,
      "enriched_count": 0,
      "ignored_count": 0,
      "conflict_count": 0,
      "needs_review_count": 0,
      "summary_json": "{\\"expected_chunks\\":1,\\"original_size\\":256}",
      "created_at": "2026-12-30T00:00:00.000Z"
    }
    """
    let committedBatchJSON = draftBatchJSON
      .replacingOccurrences(of: "\"status\": \"draft\"", with: "\"status\": \"committed\"")
      .replacingOccurrences(of: "\"processed_count\": 0", with: "\"processed_count\": 2")
    let rolledBackBatchJSON = draftBatchJSON
      .replacingOccurrences(of: "\"status\": \"draft\"", with: "\"status\": \"rolled_back\"")

    let (auth, importStore, transport, _) = try await makeAuthenticatedImportSetup { request in
      let path = request.url.path
      if path.hasSuffix("/import-batches") && request.method == "POST" {
        return HTTPResponse(statusCode: 201, headers: ["Content-Type": "application/json"], body: Data(draftBatchJSON.utf8))
      }
      if path.hasSuffix("/import-batches/imp_demo_01/original") && request.method == "PUT" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"ok\":true}".utf8))
      }
      if path.hasSuffix("/import-batches/imp_demo_01/chunks") && request.method == "POST" {
        return HTTPResponse(
          statusCode: 200,
          headers: ["Content-Type": "application/json"],
          body: Data("{\"batch_id\":\"imp_demo_01\",\"chunk_index\":0,\"accepted_count\":2,\"row_count\":2}".utf8)
        )
      }
      if path.hasSuffix("/import-batches/imp_demo_01/commit") && request.method == "POST" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(committedBatchJSON.utf8))
      }
      if path.hasSuffix("/import-batches/imp_demo_01/rollback") && request.method == "POST" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(rolledBackBatchJSON.utf8))
      }
      if path.hasSuffix("/import-batches") && request.method == "GET" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"space_id\":\"spc_household_01\",\"batches\":[\(draftBatchJSON)],\"limit\":25,\"offset\":0}".utf8))
      }
      if path.hasSuffix("/import-batches/imp_demo_01/records") && request.method == "GET" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"space_id\":\"spc_household_01\",\"limit\":25,\"offset\":0,\"total_count\":0,\"source_records\":[]}".utf8))
      }
      if path.hasSuffix("/import-batches/imp_demo_01") && request.method == "GET" {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data(draftBatchJSON.utf8))
      }
      if path.hasSuffix("/import-mappings") {
        return HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/json"], body: Data("{\"profiles\":[]}".utf8))
      }
      return try TestFixtures.problemResponse(status: 404, code: "not_found")
    }

    let validCtx = try XCTUnwrap(importStore.makeCurrentImportContext())
    let wrongSpaceCtx = BoundStatementImportContext(expectedScope: validCtx.expectedScope, spaceID: "spc_personal_02")
    let sampleFile = IncomingStatementFile(filename: "alipay_demo_202612.csv", data: Data(makeSyntheticAlipayCSVString().utf8))

    // Rejects mismatched space context immediately
    XCTAssertFalse(importStore.acceptIncomingFile(sampleFile, context: wrongSpaceCtx))
    XCTAssertNil(importStore.pendingIncomingFile)

    // Rejects when privacy mask is active (.background)
    auth.handleIOSScenePhase(.background, privacyMaskEnabled: true, biometricLockEnabled: false, biometricTimeout: .oneMinute)
    XCTAssertTrue(auth.shouldObscureContent)
    XCTAssertFalse(importStore.acceptIncomingFile(sampleFile, context: validCtx))
    auth.handleIOSScenePhase(.active, privacyMaskEnabled: true, biometricLockEnabled: false, biometricTimeout: .oneMinute)
    XCTAssertFalse(auth.shouldObscureContent)

    // Accepts valid bound context
    XCTAssertTrue(importStore.acceptIncomingFile(sampleFile, context: validCtx))
    XCTAssertNotNil(importStore.pendingIncomingFile)

    // Upload draft plan -> MUST call POST /import-batches, PUT /original, POST /chunks, and NEVER /commit!
    let plan = StatementDraftPlanDTO(
      idempotencyKey: "idem_demo_import_01",
      metadataJSON: "{\"source_platform\":\"alipay\",\"source_layer\":\"payer_channel\",\"filename\":\"alipay_demo_202612.csv\",\"row_count\":2,\"chunk_hashes\":[\"h1\"]}",
      bodies: ["{\"chunk_index\":0,\"rows\":[]}"],
      requestHash: "reqhash",
      confirmation: "ok",
      chunkCount: 1,
      rowCount: 2
    )
    let uploaded = await importStore.uploadDraftPlan(
      plan: plan,
      originalData: sampleFile.data,
      saveWalletMapping: nil,
      boundScope: validCtx.expectedScope,
      boundSpaceID: validCtx.spaceID
    )
    XCTAssertEqual(uploaded?.id, "imp_demo_01")
    XCTAssertEqual(uploaded?.status, .draft)
    let uploadPaths = transport.recordedRequests.map { "\($0.method) \($0.url.path)" }
    XCTAssertTrue(uploadPaths.contains("POST /api/spaces/spc_household_01/import-batches"))
    XCTAssertTrue(uploadPaths.contains("PUT /api/spaces/spc_household_01/import-batches/imp_demo_01/original"))
    XCTAssertTrue(uploadPaths.contains("POST /api/spaces/spc_household_01/import-batches/imp_demo_01/chunks"))
    XCTAssertFalse(uploadPaths.contains(where: { $0.contains("/commit") }), "Draft upload must NEVER auto-commit!")

    // P0-1: commitBatch for any unloaded batch ID MUST be rejected with zero /commit calls!
    let blockedCommit = await importStore.commitBatch(
      batchID: "imp_unloaded_99",
      boundScope: validCtx.expectedScope,
      boundSpaceID: validCtx.spaceID
    )
    XCTAssertNil(blockedCommit)

    // Explicit human-confirmed rollback on draft works
    let rolled = await importStore.rollbackBatch(
      batchID: "imp_demo_01",
      boundScope: validCtx.expectedScope,
      boundSpaceID: validCtx.spaceID
    )
    XCTAssertEqual(rolled?.status, .rolledBack)

    // Explicit human-confirmed commit works once batch detail is loaded
    await importStore.loadBatchDetail(batchID: "imp_demo_01", disposition: nil)
    XCTAssertTrue(importStore.isDetailLoaded(for: "imp_demo_01", scope: validCtx.expectedScope, spaceID: validCtx.spaceID))
    let committed = await importStore.commitBatch(
      batchID: "imp_demo_01",
      boundScope: validCtx.expectedScope,
      boundSpaceID: validCtx.spaceID
    )
    XCTAssertEqual(committed?.status, .committed)

    // Space switch synchronously wipes ImportStore state & pending incoming file
    XCTAssertTrue(importStore.acceptIncomingFile(sampleFile, context: validCtx))
    await auth.selectSpace("spc_personal_02")
    XCTAssertNil(importStore.pendingIncomingFile)
    XCTAssertNil(importStore.pendingIncomingContext)
    XCTAssertTrue(importStore.batches.isEmpty)
  }
}
