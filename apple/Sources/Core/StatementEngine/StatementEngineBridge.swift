import CoreFoundation
import CryptoKit
import Foundation
@preconcurrency import JavaScriptCore

public enum StatementEngineError: Error, LocalizedError, Equatable, Sendable {
  case bundleMissing
  case fileTooLarge
  case emptyFile
  case unsupportedFormat(String)
  case zipPasswordRequired(String)
  case xlsxPasswordRequired(String)
  case zipPasswordInvalid(String)
  case xlsxPasswordInvalid(String)
  case parseError(String)
  case engineFault(String)

  public var requiresZipPassword: Bool {
    switch self {
    case .zipPasswordRequired, .zipPasswordInvalid: return true
    default: return false
    }
  }

  public var requiresXlsxPassword: Bool {
    switch self {
    case .xlsxPasswordRequired, .xlsxPasswordInvalid: return true
    default: return false
    }
  }

  public var errorDescription: String? {
    switch self {
    case .bundleMissing:
      return "离线账单解析引擎资源缺失，请重新安装或构建客户端。"
    case .fileTooLarge:
      return "账单文件超过 32 MiB 大小上限。"
    case .emptyFile:
      return "账单文件内容为空。"
    case .unsupportedFormat(let ext):
      return "不支持的文件格式（.\(ext)），仅支持微信 XLSX、支付宝 CSV、银行 CSV 或单文件 ZIP。"
    case .zipPasswordRequired(let msg),
         .xlsxPasswordRequired(let msg),
         .zipPasswordInvalid(let msg),
         .xlsxPasswordInvalid(let msg),
         .parseError(let msg),
         .engineFault(let msg):
      return msg
    }
  }
}

/// Memory-only password holder with explicit zeroing semantics.
/// NEVER conforms to `Codable`, NEVER persists to disk/UserDefaults/Keychain, NEVER prints passwords in descriptions.
public struct StatementPasswordBuffer: Equatable, CustomStringConvertible, CustomDebugStringConvertible, Sendable {
  public var zipPassword: String
  public var xlsxPassword: String

  public init(zipPassword: String = "", xlsxPassword: String = "") {
    self.zipPassword = zipPassword
    self.xlsxPassword = xlsxPassword
  }

  public var isEmpty: Bool {
    zipPassword.isEmpty && xlsxPassword.isEmpty
  }

  public mutating func wipe() {
    zipPassword.removeAll(keepingCapacity: false)
    xlsxPassword.removeAll(keepingCapacity: false)
  }

  public var description: String { "StatementPasswordBuffer(<redacted>)" }
  public var debugDescription: String { "StatementPasswordBuffer(<redacted>)" }
}

private final class BundleFinderToken {}

/// Runs Ledger's bundled pure-JS `statements/` engine completely offline inside an isolated Apple `JavaScriptCore` (`JSContext`).
/// Security & concurrency invariants:
/// - Creates a fresh, ephemeral `JSContext` per invocation and destroys it immediately upon exit.
/// - Passwords exist only as transient local parameters; never stored, logged, cached, or transmitted over network.
/// - Bridges strict UTF-8 (with BOM stripping) and GB18030 via CoreFoundation so Alipay CSV & ZIP filenames decode identically to Web.
public actor StatementEngineBridge {
  private let scriptSourceProvider: @Sendable () throws -> String

  public init(bundle: Bundle? = nil) {
    self.scriptSourceProvider = {
      try Self.loadBundledScript(preferredBundle: bundle)
    }
  }

  public init(scriptSource: String) {
    self.scriptSourceProvider = { scriptSource }
  }

  public static func loadBundledScript(preferredBundle: Bundle? = nil) throws -> String {
    var candidates: [Bundle] = []
    if let preferredBundle {
      candidates.append(preferredBundle)
    }
    candidates.append(Bundle(for: BundleFinderToken.self))
    candidates.append(Bundle.main)
    candidates.append(contentsOf: Bundle.allBundles)

    for candidate in candidates {
      if let url = candidate.url(forResource: "statement-engine.bundle", withExtension: "js") {
        return try String(contentsOf: url, encoding: .utf8)
      }
      if let url = candidate.url(forResource: "statement-engine.bundle", withExtension: "js", subdirectory: "StatementEngine") {
        return try String(contentsOf: url, encoding: .utf8)
      }
    }
    throw StatementEngineError.bundleMissing
  }

  public static func validateIncomingFile(filename: String, byteCount: Int) throws {
    guard byteCount > 0 else {
      throw StatementEngineError.emptyFile
    }
    guard byteCount <= IncomingStatementFile.maxSizeBytes else {
      throw StatementEngineError.fileTooLarge
    }
    let ext = URL(fileURLWithPath: filename).pathExtension.lowercased()
    guard IncomingStatementFile.supportedExtensions.contains(ext) else {
      throw StatementEngineError.unsupportedFormat(ext.isEmpty ? "unknown" : ext)
    }
  }

  /// Inspects a local statement file completely offline in an ephemeral `JSContext`.
  /// Passwords are used solely during this call and never stored or echoed.
  public func inspectFile(
    filename: String,
    data: Data,
    kind: StatementInputKind = .wallet,
    zipPassword: String? = nil,
    xlsxPassword: String? = nil
  ) throws -> StatementInspectResult {
    try Self.validateIncomingFile(filename: filename, byteCount: data.count)

    var payload: [String: Any] = [
      "filename": filename,
      "base64_bytes": data.base64EncodedString(),
      "kind": kind.rawValue,
    ]
    if let zipPassword, !zipPassword.isEmpty {
      payload["zip_password"] = zipPassword
    }
    if let xlsxPassword, !xlsxPassword.isEmpty {
      payload["xlsx_password"] = xlsxPassword
    }

    let rawResult = try invokeEngine(functionName: "inspectStatementFile", payloadObject: payload)
    return try decodeEngineSuccess(StatementInspectResult.self, from: rawResult)
  }

  /// Builds a server-compatible wallet import draft plan (metadata + SHA-256 + chunk bodies + idempotency key) offline.
  /// When `preparedWallet` from `inspectFile` is supplied, strictly verifies `preparedWallet.sourceFileSHA256 == sha256(data)`
  /// on BOTH Swift and JS sides before reusing the passwordless parsed records (P1-1 + R2 P0).
  public func buildWalletDraftPlan(
    filename: String,
    data: Data,
    origin: String,
    spaceID: String,
    mapping: WalletMappingInput,
    preparedWallet: PreparedWalletStatementDTO? = nil,
    zipPassword: String? = nil,
    xlsxPassword: String? = nil
  ) throws -> StatementDraftBuildResult {
    try Self.validateIncomingFile(filename: filename, byteCount: data.count)

    if let preparedWallet {
      let actualSHA = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard !preparedWallet.sourceFileSHA256.isEmpty,
            preparedWallet.sourceFileSHA256 == actualSHA
      else {
        throw StatementEngineError.parseError("账单文件已变更，缓存的解析结果与当前文件哈希不一致，请重新解析。")
      }
    }

    let mappingData = try JSONEncoder().encode(mapping)
    guard let mappingObj = try JSONSerialization.jsonObject(with: mappingData) as? [String: Any] else {
      throw StatementEngineError.parseError("映射配置序列化失败。")
    }

    var payload: [String: Any] = [
      "filename": filename,
      "base64_bytes": data.base64EncodedString(),
      "origin": origin,
      "space_id": spaceID,
      "mapping": mappingObj,
    ]
    if let preparedWallet {
      let preparedData = try JSONEncoder().encode(preparedWallet)
      if let preparedObj = try JSONSerialization.jsonObject(with: preparedData) as? [String: Any] {
        payload["prepared_wallet"] = preparedObj
      }
    } else {
      if let zipPassword, !zipPassword.isEmpty {
        payload["zip_password"] = zipPassword
      }
      if let xlsxPassword, !xlsxPassword.isEmpty {
        payload["xlsx_password"] = xlsxPassword
      }
    }

    let rawResult = try invokeEngine(functionName: "buildWalletDraftPlan", payloadObject: payload)
    return try decodeEngineSuccess(StatementDraftBuildResult.self, from: rawResult)
  }

  /// Builds a bank CSV draft plan using a saved bank mapping profile JSON offline.
  public func buildBankDraftPlan(
    filename: String,
    data: Data,
    origin: String,
    mappingJSON: String
  ) throws -> StatementDraftBuildResult {
    try Self.validateIncomingFile(filename: filename, byteCount: data.count)
    guard let mappingData = mappingJSON.data(using: .utf8),
          let mappingObj = try JSONSerialization.jsonObject(with: mappingData) as? [String: Any]
    else {
      throw StatementEngineError.parseError("银行映射配置格式无效。")
    }
    let payload: [String: Any] = [
      "base64_bytes": data.base64EncodedString(),
      "origin": origin,
      "mapping": mappingObj,
    ]
    let rawResult = try invokeEngine(functionName: "buildBankDraftPlan", payloadObject: payload)
    return try decodeEngineSuccess(StatementDraftBuildResult.self, from: rawResult)
  }

  // MARK: - Ephemeral JSContext Execution & Native Text Decoding

  private func invokeEngine(functionName: String, payloadObject: [String: Any]) throws -> Data {
    let script = try scriptSourceProvider()
    let inputData = try JSONSerialization.data(withJSONObject: payloadObject)
    guard let inputJSON = String(data: inputData, encoding: .utf8) else {
      throw StatementEngineError.engineFault("离线解析参数编码失败。")
    }

    guard let vm = JSVirtualMachine(), let context = JSContext(virtualMachine: vm) else {
      throw StatementEngineError.engineFault("无法初始化本机 JavaScriptCore 沙盒。")
    }

    var unhandledException: String?
    context.exceptionHandler = { _, value in
      unhandledException = value?.toString() ?? "JavaScriptCore execution exception"
    }

    // Bridge native UTF-8 (strict, BOM-stripped) & GB18030 decoding into JSContext.
    let decodeBlock: @convention(block) (String, String, Bool, Bool) -> Any = { base64, encoding, fatal, ignoreBOM in
      guard let decoded = Self.nativeDecodeText(
        base64: base64,
        encoding: encoding,
        fatal: fatal,
        ignoreBOM: ignoreBOM
      ) else {
        return NSNull()
      }
      return decoded
    }
    context.setObject(decodeBlock, forKeyedSubscript: "__ledgerDecodeText" as NSString)

    context.evaluateScript(script)
    if let ex = unhandledException {
      throw StatementEngineError.engineFault("账单引擎初始化异常：\(ex)")
    }

    guard let engineObj = context.objectForKeyedSubscript("LedgerStatementEngine"),
          !engineObj.isUndefined,
          let fn = engineObj.objectForKeyedSubscript(functionName),
          !fn.isUndefined
    else {
      throw StatementEngineError.engineFault("账单引擎缺少入口函数 \(functionName)。")
    }

    var capturedJSON: String?
    let onDone: @convention(block) (String) -> Void = { result in
      capturedJSON = result
    }
    let callbackValue = JSValue(object: onDone, in: context)

    _ = fn.call(withArguments: [inputJSON, callbackValue as Any])

    // Explicit teardown: clear bridge references before leaving scope so heap & transient secrets are released promptly.
    context.setObject(nil, forKeyedSubscript: "__ledgerDecodeText" as NSString)
    context.setObject(nil, forKeyedSubscript: "LedgerStatementEngine" as NSString)

    if let ex = unhandledException {
      throw StatementEngineError.engineFault("账单解析执行异常：\(ex)")
    }
    guard let capturedJSON, let data = capturedJSON.data(using: .utf8) else {
      throw StatementEngineError.engineFault("账单解析未返回有效结果。")
    }
    return data
  }

  private struct EnvelopeProbe: Decodable {
    let ok: Bool
    let errorCode: String?
    let message: String?

    enum CodingKeys: String, CodingKey {
      case ok, message
      case errorCode = "error_code"
    }
  }

  private func decodeEngineSuccess<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    let probe = try JSONDecoder().decode(EnvelopeProbe.self, from: data)
    if !probe.ok {
      let message = probe.message ?? "账单解析失败，请检查文件格式与密码。"
      switch probe.errorCode {
      case "zip_password_required":
        throw StatementEngineError.zipPasswordRequired(message)
      case "xlsx_password_required":
        throw StatementEngineError.xlsxPasswordRequired(message)
      case "zip_password_invalid":
        throw StatementEngineError.zipPasswordInvalid(message)
      case "xlsx_password_invalid":
        throw StatementEngineError.xlsxPasswordInvalid(message)
      case "import_parse_error":
        throw StatementEngineError.parseError(message)
      default:
        throw StatementEngineError.engineFault(message)
      }
    }

    do {
      return try JSONDecoder().decode(T.self, from: data)
    } catch {
      throw StatementEngineError.engineFault("账单解析结果格式异常：\(error.localizedDescription)")
    }
  }

  public static func nativeDecodeText(
    base64: String,
    encoding: String,
    fatal: Bool,
    ignoreBOM: Bool
  ) -> String? {
    guard let data = Data(base64Encoded: base64) else {
      return nil
    }
    let normalized = encoding.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if normalized == "utf-8" || normalized == "utf8" {
      let slice: Data
      if !ignoreBOM && data.count >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
        slice = data.dropFirst(3)
      } else {
        slice = data
      }
      if let strict = String(data: slice, encoding: .utf8) {
        return strict
      }
      return fatal ? nil : String(decoding: slice, as: UTF8.self)
    }

    if normalized == "gb18030" || normalized == "gbk" || normalized == "gb2312" {
      let cfEnc = CFStringConvertEncodingToNSStringEncoding(
        CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
      )
      let nsEnc = String.Encoding(rawValue: cfEnc)
      return String(data: data, encoding: nsEnc)
    }

    return nil
  }
}
