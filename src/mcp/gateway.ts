import { ImportRollbackConflict } from "../ledger/import-batches";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AuthError } from "../auth/identity";
import { authenticateOAuthAccess } from "../auth/oauth-access";
import {
  authenticatePat,
  DRAFT_SCOPE,
  patWriteGuard,
  touchPatLastUsed,
  type LedgerScope,
} from "../auth/pat";
import type { WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { McpToolRegistry } from "./types";
import { registerLedgerTools } from "./tools/ledger";
import { registerSpaceTools } from "./tools/spaces";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const MCP_SERVER_INFO = { name: "ledger", version: "0.1.0" } as const;
const MCP_MAX_BODY_BYTES = 65_536;

type JsonRpcId = string | number | null;
type McpContext = Context<WebEnv>;

const TOOL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_arguments: "Invalid tool arguments.",
  invalid_action: "Unsupported tool action.",
  invalid_space_id: "space_id must be a non-empty string.",
  space_access_required: "Target Space is unavailable or User lacks active Membership.",
  space_access_changed: "Space status, Membership, or credential state changed during update.",
  invalid_account_id: "Account identifier must be a non-empty string.",
  invalid_account_name: "Account name must be 1 to 120 characters.",
  invalid_account_kind: "account_kind must be payment_channel or funding_account and cannot be changed.",
  invalid_funding_subtype: "Funding Account requires a valid funding_subtype; Payment Channel must omit it.",
  invalid_currency: "currency must be a 3-letter uppercase ISO code.",
  invalid_billing_schedule: "billing_day and due_day must be integers 1-31 on credit_card Funding Accounts only.",
  invalid_balance_snapshot: "Balance snapshot must be a safe integer in cents with a valid UTC timestamp on a Funding Account.",
  invalid_archive_flag: "is_archived must be a boolean.",
  missing_account_updates: "Provide at least one Account field to update.",
  account_not_found: "Account was not found in the target Space.",
  account_name_exists: "An Account with the same account_kind and name already exists in this Space.",
  account_in_use: "Account is referenced by historical ledger records; archive it instead of deleting.",
  account_archived: "Archived Accounts cannot be used for new ledger records.",
  funding_account_required: "Use an active Funding Account in the same Space.",
  payment_channel_required: "Use an active Payment Channel in the same Space.",
  payer_membership_required: "The payer must have active Membership in the Space.",
  purchase_write_conflict: "Space settings, access, or one of the referenced records changed during the purchase.",
  external_payment_already_recorded: "This external payment number is already recorded for the Payment Channel or direct settlement.",
  combined_payment_mismatch: "Combined Payment fields (Funding Account, currency, amount, platform discount/fee, or paid date) do not match the existing Payment.",
  external_order_already_recorded: "This external order number is already recorded under this Payment.",
  external_refund_already_recorded: "This external refund number is already recorded for this Order Item.",
  order_item_not_found: "Order Item was not found in the target Space.",
  order_item_not_refundable: "Order Item cannot be refunded in its current status.",
  order_item_not_adjustable: "Order Item allocation cannot be adjusted in its current status.",
  refund_currency_mismatch: "Refund currency must match the parent Order currency.",
  refund_exceeds_allocated_order: "Cumulative refunds in Order currency cannot exceed the Order Item's allocated_order_cents.",
  refund_write_conflict: "Payment version, Space settings, or refund totals changed during the refund.",
  allocation_below_refunded_minimum: "Adjusted allocation cannot be lower than cumulative refunded Order amount or refunded Base Currency principal.",
  invalid_allocation_adjustment: "When remaining refundable Order amount is 0, remaining unrefunded Base Currency principal must also be 0.",
  allocation_adjustment_conflict: "Payment version or Order Item state changed during the allocation adjustment.",
  missing_allocation_updates: "Provide at least one allocation field to adjust.",
  invalid_reason: "reason must be a non-empty string up to 500 characters.",
  invalid_is_estimated: "is_estimated must be a boolean.",
  invalid_order_item_id: "order_item_id must be a non-empty string.",
  invalid_external_refund_no: "external_refund_no must be a non-empty string up to 128 characters.",
  invalid_expected_payment_version: "expected_payment_version must be a positive integer.",
  same_transfer_account: "from_account_id and to_account_id must be different Funding Accounts.",
  invalid_category_id: "Category identifier must be a non-empty string.",
  invalid_category_name: "Category name must be 1 to 120 characters.",
  invalid_category_level: "Category level must be 1 or 2 and cannot be changed.",
  invalid_category_parent: "Level-2 Category requires an existing level-1 parent Category in the same Space.",
  category_max_depth_exceeded: "Categories are strictly two-level; a level-2 Category cannot be a parent.",
  invalid_sort_order: "sort_order must be an integer.",
  missing_category_updates: "Provide at least one Category field to update.",
  category_not_found: "Category was not found in the target Space.",
  category_name_exists: "A Category with the same name already exists under this parent in this Space.",
  category_in_use: "Category has child Categories or historical references; archive it instead of deleting.",
  invalid_idempotency_key: "idempotency_key must be a non-empty string up to 128 characters.",
  idempotency_conflict: "idempotency_key was already used with a different request payload.",
  idempotency_forbidden: "idempotency_key belongs to another User or credential namespace.",
  invalid_transfer_type: "transfer_type must be bank_transfer, credit_repayment, top_up, withdrawal, or other.",
  invalid_amount: "Amounts must be safe integers within the tool's allowed range.",
  invalid_fx_conversion: "Provide valid integer fx_rate_num and fx_rate_den or base_amount_cents for a cross-currency settlement.",
  invalid_calendar_date: "Date must be a valid Gregorian calendar date in YYYY-MM-DD format.",
  invalid_date_range: "Start date must be less than or equal to end date.",
  invalid_limit: "limit must be an integer between 1 and 200.",
  invalid_offset: "offset must be a non-negative integer.",
  invalid_accounting_type: "accounting_type must be daily_expense, asset_purchase, consumable_purchase, or reimbursable_advance.",
  invalid_reconcile_status: "reconcile_status must be reconciled or needs_review.",
  invalid_reimbursement_basis: "reimbursement_basis must be submitted_and_reimbursed or reimbursed_only.",
  invalid_exclude_needs_review: "exclude_needs_review must be a boolean.",
  invalid_search: "search must be a string up to 200 characters.",
  invalid_funding_account_id: "funding_account_id must be a non-empty string.",
  invalid_channel_account_id: "channel_account_id must be a non-empty string.",
  invalid_payer_user_id: "payer_user_id must be a non-empty string.",
  invalid_note: "note must be a string up to 500 characters.",
  invalid_reimbursement_id: "reimbursement_id must be a non-empty string.",
  invalid_reimbursement_title: "title must be a non-empty string up to 200 characters.",
  invalid_reimbursement_status: "status must be draft, submitted, reimbursed, over_reimbursed, or settled.",
  invalid_reimbursement_items: "items must be an array of valid Order Item claim entries.",
  duplicate_order_item_id: "Each order_item_id may appear at most once in the same command.",
  invalid_claimant_user_id: "claimant_user_id must be a non-empty string.",
  invalid_adjustment_id: "adjustment_id must be a non-empty string.",
  invalid_adjustment_type: "adjustment_type must be cash_return or next_claim_offset.",
  invalid_offset_target: "next_claim_offset requires offset_target_reimbursement_id; cash_return must omit it.",
  invalid_offset_applications: "offset_applications must be an array of valid { adjustment_id, applied_base_cents } entries.",
  duplicate_adjustment_id: "Each adjustment_id may appear at most once per payout line.",
  offset_applied_mismatch: "offset_applied_base_cents must equal the sum of offset_applications.",
  invalid_paid_at: "paid_at must be a valid ISO-8601 timestamp with timezone offset or trailing Z.",
  invalid_expected_version: "expected_version must be a positive integer.",
  invalid_claim_excess_flagged: "claim_excess_flagged must be a boolean.",
  missing_reimbursement_updates: "Provide at least one field to update on the draft Reimbursement.",
  claimant_membership_required: "The claimant must have active Membership in the Space.",
  reimbursement_not_found: "Reimbursement was not found in the target Space.",
  reimbursement_item_not_found: "Reimbursement Item was not found on the target Reimbursement.",
  reimbursement_adjustment_not_found: "Reimbursement adjustment was not found in the target Space.",
  offset_target_not_found: "Target Reimbursement for next_claim_offset was not found in the Space.",
  order_item_not_reimbursable: "Draft import Order Items cannot be attached to a Reimbursement.",
  reimbursement_not_draft: "Operation is only allowed when the Reimbursement is in draft status.",
  reimbursement_not_submitted: "Operation is only allowed when the Reimbursement is in submitted status.",
  reimbursement_not_over_reimbursed: "Adjustment is only allowed when the Reimbursement is in over_reimbursed status.",
  reimbursement_empty_items: "A Reimbursement must contain at least one Order Item before submission.",
  reimbursement_claim_exceeds_net: "Claimed amount exceeds the Order Item's remaining reimbursable net amount.",
  reimbursement_has_payouts: "Submitted Reimbursements with recorded payouts cannot be returned to draft.",
  reimbursement_in_use: "Reimbursement is referenced by payouts or adjustments and cannot be deleted.",
  reimbursement_has_attachments: "Reimbursement still has active or finalizing Attachments; delete active Attachments before deleting the draft.",
  payout_exceeds_claimed: "Cumulative payout exceeds the Reimbursement Item's claimed_base_cents.",
  reimbursement_write_conflict: "Reimbursement or related record state changed concurrently during write.",
  adjustment_exceeds_over_reimbursed: "Adjustment amount exceeds the item's available unreserved over-reimbursed balance.",
  invalid_offset_target_status: "next_claim_offset target Reimbursement must be in draft or submitted status.",
  offset_self_reference: "A Reimbursement cannot offset against itself.",
  offset_cycle_detected: "next_claim_offset would create a circular offset cycle.",
  offset_exceeds_target_balance: "next_claim_offset amount exceeds the target Reimbursement's remaining available unpaid balance.",
  offset_target_mismatch: "The referenced offset adjustment is reserved for a different target Reimbursement.",
  offset_adjustment_not_reserved: "Only reserved next_claim_offset adjustments can be applied during payout.",
  offset_exceeds_adjustment_remaining: "Cumulative applied amount exceeds the reserved offset adjustment amount.",
  adjustment_not_cancellable: "Only reserved next_claim_offset adjustments with remaining unapplied balance can be cancelled or released.",
  reserved_offset_exceeds_target_balance: "Target Reimbursement unpaid balance cannot fall below remaining incoming reserved next_claim_offset totals.",
  reserved_offset_exceeds_over_reimbursed: "Allocation increase would drop over-reimbursed balance below existing reserved next_claim_offset amounts; cancel the reserved offset first.",
  invalid_attachment_target: "target_type must be payment, order, order_item, or reimbursement with a valid target_id.",
  attachment_target_not_found: "Target Payment, Order, Order Item, or Reimbursement was not found in the Space.",
  invalid_upload_ticket: "Upload ticket format is invalid.",
  upload_ticket_not_found: "Upload ticket was not found.",
  upload_ticket_forbidden: "Upload ticket belongs to another User.",
  upload_ticket_already_used: "Upload ticket has already been used.",
  upload_ticket_expired: "Upload ticket has expired; request a new ticket.",
  upload_ticket_unavailable: "Upload ticket is no longer available.",
  upload_ticket_metadata_mismatch: "Retry metadata (filename, mime_type, size_bytes) must match the already-claimed pending file.",
  invalid_filename: "filename must be 1 to 255 characters without path separators or control characters.",
  unsupported_mime_type: "Only image/jpeg, image/png, image/webp, image/heic, image/heif, and application/pdf are allowed.",
  invalid_file_size: "size_bytes must be a positive safe integer.",
  file_too_large: "Attachment size exceeds the 20 MiB per-file limit.",
  space_storage_quota_exceeded: "Space storage quota would be exceeded by this upload.",
  invalid_file_id: "file_id must be a non-empty string.",
  file_not_found: "Attachment was not found.",
  file_not_active: "Download URLs can only be issued for active confirmed Attachments.",
  file_not_confirmable: "Attachment is not in a confirmable pending state.",
  file_finalization_in_progress: "Attachment finalization is already in progress.",
  file_not_deletable: "Only active Attachments can be deleted.",
  file_confirm_conflict: "Attachment or Space state changed during confirmation.",
  file_delete_conflict: "Attachment or Space state changed during deletion.",
  upload_expired: "Presigned upload window has expired; request a new upload.",
  staging_object_not_found: "Uploaded staging object was not found in object storage.",
  staging_object_modified: "Staging object ETag changed before finalization completed.",
  file_size_mismatch: "Uploaded object byte size does not match declared size_bytes.",
  invalid_file_content: "Uploaded file header magic bytes do not match any allowed image or PDF format.",
  mime_magic_mismatch: "Uploaded file magic bytes do not match the declared mime_type.",
  storage_not_configured: "Object storage credentials are not configured in this environment.",
  storage_timeout: "Object storage request timed out.",
  storage_copy_timeout: "Object storage conditional copy timed out.",
  storage_copy_failed: "Object storage conditional copy failed.",
  storage_unavailable: "Object storage service is temporarily unavailable.",
  invalid_review_type: "type must be order_items, payments, or reimbursements.",
  invalid_title: "title must be a non-empty string up to 200 characters.",
  invalid_payment_id: "payment_id must be a non-empty string.",
  payment_not_found: "Payment was not found in the target Space.",
  payment_not_reconcilable: "Draft import Payments cannot be confirmed as reconciled.",
  order_item_not_resolvable: "Draft import Order Items cannot be resolved through the review queue.",
  frozen_allocation_requires_explicit_adjustment: "Order Item allocation is frozen; use action='adjust_frozen_allocation' with a mandatory reason.",
  reconcile_note_required: "Confirming a Payment requires a non-empty reason or note (up to 500 characters).",
  estimated_items_must_be_resolved_first: "Cannot confirm Payment as reconciled while estimated Order Items remain; resolve estimated items first via action='resolve_item'.",
  review_write_conflict: "Payment, Order, or Order Item state changed concurrently during review resolution.",
  category_archived: "Archived Categories cannot be assigned to an Order Item.",
};

function parseValidOrigin(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolvePublicOrigin(c: McpContext): string {
  const configured = c.env.PUBLIC_ORIGIN ? parseValidOrigin(c.env.PUBLIC_ORIGIN) : null;
  return configured ?? new URL(c.req.url).origin;
}

function allowedMcpOrigins(c: McpContext): Set<string> {
  const allowed = new Set<string>([resolvePublicOrigin(c)]);
  if (c.env.MCP_ALLOWED_ORIGINS) {
    for (const entry of c.env.MCP_ALLOWED_ORIGINS.split(",")) {
      const origin = parseValidOrigin(entry);
      if (origin) allowed.add(origin);
    }
  }
  return allowed;
}

function buildWwwAuthenticate(
  origin: string,
  options: { error?: "invalid_token" | "insufficient_scope"; scope?: LedgerScope } = {},
): string {
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource`;
  const parts = [`realm="ledger"`, `resource_metadata="${resourceMetadata}"`];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.scope) parts.push(`scope="${options.scope}"`);
  return `Bearer ${parts.join(", ")}`;
}

function parseBearerHeader(header: string | undefined): { present: boolean; token: string | null } {
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

function isJsonAcceptable(acceptHeader: string | undefined): boolean {
  if (!acceptHeader || !acceptHeader.trim()) return true;
  return acceptHeader
    .split(",")
    .map((part) => part.split(";")[0]?.trim().toLowerCase())
    .some((mediaType) => mediaType === "*/*" || mediaType === "application/*" || mediaType === "application/json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function jsonRpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function jsonRpcResult(id: JsonRpcId, result: Record<string, unknown>) {
  return { jsonrpc: "2.0" as const, id, result };
}

async function recordLastUsed(
  c: McpContext,
  db: D1Database,
  patId: string,
  nowIso: string,
): Promise<void> {
  const update = touchPatLastUsed(db, patId, nowIso).catch(() => {});
  try {
    c.executionCtx.waitUntil(update);
  } catch {
    // Direct app.fetch(req, env) invocations in tests do not attach an ExecutionContext.
    await update;
  }
}

export function createDefaultMcpRegistry(): McpToolRegistry {
  const registry = new McpToolRegistry();
  registerSpaceTools(registry);
  registerLedgerTools(registry);
  return registry;
}

export function registerMcpRoutes(
  app: Hono<WebEnv>,
  { clock }: AppDeps,
  registry: McpToolRegistry = createDefaultMcpRegistry(),
): void {
  app.use("/mcp", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const originHeader = c.req.header("Origin");
    if (originHeader !== undefined && !allowedMcpOrigins(c).has(originHeader)) {
      return c.json({ error: "invalid_origin" }, 403);
    }
    if (c.req.raw.method !== "POST") {
      c.header("Allow", "POST");
      if (c.req.raw.method === "HEAD") return c.body(null, 405);
      return c.json({ error: "method_not_allowed" }, 405);
    }
    await next();
  });

  app.use(
    "/mcp",
    bodyLimit({
      maxSize: MCP_MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "request_too_large" }, 413),
    }),
  );

  app.post("/mcp", async (c) => {
    const publicOrigin = resolvePublicOrigin(c);
    const bearer = parseBearerHeader(c.req.header("Authorization"));

    if (!bearer.present) {
      c.header("WWW-Authenticate", buildWwwAuthenticate(publicOrigin));
      return c.json({ error: "unauthorized" }, 401);
    }

    const pat = bearer.token ? await authenticatePat(c.env.DB, clock, bearer.token) : null;
    if (pat?.principal.scopes.includes(DRAFT_SCOPE)) {
      c.header("WWW-Authenticate", buildWwwAuthenticate(publicOrigin, { error: "insufficient_scope", scope: "ledger:read" }));
      return c.json({ error: "insufficient_scope" }, 403);
    }
    const auth = pat ? {
      principal: pat.principal,
      credentialGuard: () =>
        patWriteGuard(c.env.DB, pat.principal.credentialId, pat.principal.userId, clock.nowIso()),
    } : bearer.token ? await authenticateOAuthAccess(c.env, clock, bearer.token, c.req.url) : null;
    if (!auth) {
      c.header("WWW-Authenticate", buildWwwAuthenticate(publicOrigin, { error: "invalid_token" }));
      return c.json({ error: "invalid_token" }, 401);
    }

    if (pat?.shouldTouchLastUsed) {
      await recordLastUsed(c, c.env.DB, pat.principal.credentialId, clock.nowIso());
    }

    const protocolHeader = c.req.header("MCP-Protocol-Version");
    if (
      protocolHeader !== undefined &&
      !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protocolHeader)
    ) {
      return c.json({ error: "unsupported_protocol_version" }, 400);
    }

    if (!isJsonAcceptable(c.req.header("Accept"))) {
      return c.json({ error: "not_acceptable" }, 406);
    }

    const contentType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      return c.json({ error: "unsupported_media_type" }, 415);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    if (!isPlainObject(rawBody) || rawBody.jsonrpc !== "2.0" || typeof rawBody.method !== "string" || !rawBody.method) {
      return c.json(jsonRpcError(null, -32600, "Invalid Request"), 400);
    }

    const hasId = Object.prototype.hasOwnProperty.call(rawBody, "id") && rawBody.id !== undefined;
    if (hasId && !isValidJsonRpcId(rawBody.id)) {
      return c.json(jsonRpcError(null, -32600, "Invalid Request"), 400);
    }

    const method = rawBody.method;
    const params = rawBody.params;

    if (!hasId) {
      // JSON-RPC 2.0 notification (e.g. notifications/initialized)
      return c.body(null, 202);
    }

    const id = rawBody.id as JsonRpcId;

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : null;
      const negotiated =
        requestedVersion && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : LATEST_PROTOCOL_VERSION;
      c.header("MCP-Protocol-Version", negotiated);
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
        }),
        200,
      );
    }

    if (method === "ping") {
      return c.json(jsonRpcResult(id, {}), 200);
    }

    if (method === "tools/list") {
      return c.json(
        jsonRpcResult(id, {
          tools: registry.listDescriptors(),
        }),
        200,
      );
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: tool name is required"), 200);
      }

      const rawArgs = params.arguments;
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return c.json(jsonRpcError(id, -32602, "Invalid params: arguments must be an object"), 200);
      }

      const tool = registry.get(params.name);
      if (!tool) {
        return c.json(jsonRpcError(id, -32602, `Unknown tool: ${params.name}`), 200);
      }

      const requiredScope =
        typeof tool.requiredScope === "function"
          ? tool.requiredScope(rawArgs ?? {})
          : tool.requiredScope;

      if (!auth.principal.scopes.includes(requiredScope)) {
        c.header(
          "WWW-Authenticate",
          buildWwwAuthenticate(publicOrigin, {
            error: "insufficient_scope",
            scope: requiredScope,
          }),
        );
        return c.json(
          jsonRpcError(id, -32003, `Insufficient scope: requires ${requiredScope}`),
          403,
        );
      }

      try {
        const output = await tool.execute(rawArgs ?? {}, {
          db: c.env.DB,
          clock,
          principal: auth.principal,
          publicOrigin,
          credentialGuard: auth.credentialGuard,
        });
        return c.json(
          jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(output) }],
            structuredContent: output,
            isError: false,
          }),
          200,
        );
      } catch (error) {
        if (error instanceof AuthError) {
          const payload = {
            error: error.code,
            ...(error instanceof ImportRollbackConflict ? { conflicts: error.conflicts } : {}),
            message: TOOL_ERROR_MESSAGES[error.code] ?? error.code,
          };
          return c.json(
            jsonRpcResult(id, {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: true,
            }),
            200,
          );
        }
        return c.json(jsonRpcError(id, -32603, "Internal error"), 500);
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${method}`), 200);
  });
}
