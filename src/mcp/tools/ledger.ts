import { AuthError } from "../../auth/identity";
import {
  createUploadTicket,
  listAttachments,
  requestAttachmentUploadInputSchema,
} from "../../ledger/attachments";
import { createBeneficiary, deleteBeneficiary, listBeneficiaries, updateBeneficiary } from "../../ledger/beneficiaries";
import { CATEGORY_DIRECTIONS } from "../../ledger/bill-model";
import {
  ACCOUNT_KINDS,
  createAccount,
  createCategory,
  deleteAccount,
  deleteCategory,
  FUNDING_SUBTYPES,
  listAccounts,
  listCategories,
  seedDefaultCategories,
  updateAccount,
  updateCategory,
  type AccountKind,
  type ActorContext,
} from "../../ledger/dictionaries";
import { manageImportBatch, mcpImportBatchInputSchema } from "../../ledger/import-batches";
import { incomeInputSchema, listIncomes, recordIncome } from "../../ledger/incomes";
import { purchaseInputSchema, recordPurchase } from "../../ledger/purchases";
import {
  getSpendingSummary,
  queryLedger,
  queryLedgerInputSchema,
  spendingSummaryInputSchema,
} from "../../ledger/queries";
import { recordRefund, refundInputSchema } from "../../ledger/refunds";
import { manageConsumable, consumableSchema } from "../../ledger/consumables";
import { manageFixedAsset, fixedAssetSchema } from "../../ledger/fixed-assets";
import { manageReimbursement, manageReimbursementInputSchema } from "../../ledger/reimbursements";
import { executeReviewQueueCommand, resolveReviewItemInputSchema } from "../../ledger/review-queue";
import { listTransfers, recordTransfer, TRANSFER_TYPES } from "../../ledger/transfers";
import type { McpToolContext, McpToolDefinition, McpToolRegistry } from "../types";

const DICTIONARY_ACTIONS = [
  "list",
  "create_account",
  "update_account",
  "archive_account",
  "unarchive_account",
  "delete_account",
  "create_category",
  "update_category",
  "archive_category",
  "unarchive_category",
  "delete_category",
  "seed_default_categories",
  "create_beneficiary",
  "update_beneficiary",
  "archive_beneficiary",
  "unarchive_beneficiary",
  "delete_beneficiary",
] as const;

type DictionaryAction = (typeof DICTIONARY_ACTIONS)[number];

const DICTIONARY_ALLOWED_KEYS = [
  "action",
  "space_id",
  "include_archived",
  "account_id",
  "account_kind",
  "funding_subtype",
  "name",
  "currency",
  "billing_day",
  "due_day",
  "balance_snapshot_cents",
  "balance_snapshot_at",
  "is_archived",
  "category_id",
  "level",
  "parent_id",
  "sort_order",
  "upsert",
  "direction",
  "beneficiary_id",
  "linked_user_id",
  "default_category_id",
] as const;

const TRANSFER_ALLOWED_KEYS = [
  "action",
  "space_id",
  "idempotency_key",
  "from_account_id",
  "to_account_id",
  "transfer_type",
  "currency",
  "amount_cents",
  "base_amount_cents",
  "fx_rate_num",
  "fx_rate_den",
  "transferred_on",
  "note",
  "from_on",
  "to_on",
  "account_id",
  "limit",
] as const;

function assertNoExtraKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new AuthError(400, "invalid_arguments");
    }
  }
}

function toActorContext(ctx: McpToolContext): ActorContext {
  return {
    db: ctx.db,
    clock: ctx.clock,
    userId: ctx.principal.userId,
    credentialNamespace: ctx.principal.credentialNamespace,
    assertCredential: () => ctx.assertCredential(),
  };
}

function requireStringArg(value: unknown, errorCode: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) {
    throw new AuthError(400, errorCode);
  }
  return value.trim();
}

function parseOptionalAccountKind(value: unknown): AccountKind | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== "payment_channel" && value !== "funding_account") {
    throw new AuthError(400, "invalid_account_kind");
  }
  return value;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new AuthError(400, "invalid_arguments");
  return value;
}

export const manageLedgerDictionariesTool: McpToolDefinition = {
  name: "manage_ledger_dictionaries",
  title: "Manage Ledger Dictionaries",
  description:
    "Manage Accounts, two-level Categories and Beneficiaries in the selected Space (default: the User's default Space). " +
    "list includes archived entries by default and can filter Accounts by account_kind. " +
    "create_account requires name and account_kind, plus funding_subtype for a Funding Account. Currency defaults to the Space Base Currency. " +
    "Only credit_card Funding Accounts accept billing_day and due_day. Funding Account balance snapshots use signed minor units and a UTC timestamp. " +
    "create_category requires name and a same-direction level-1 parent_id for level 2. Default direction is expense. Set upsert to update sort_order and unarchive a matching Category. " +
    "create_beneficiary requires name and accepts linked_user_id and default_category_id. Updates, archive/unarchive and deletes require the applicable ID. seed_default_categories restores defaults.",
  requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...DICTIONARY_ACTIONS] },
      space_id: { type: "string" },
      include_archived: { type: "boolean" },
      account_id: { type: "string" },
      account_kind: { type: "string", enum: [...ACCOUNT_KINDS] },
      funding_subtype: { type: "string", enum: [...FUNDING_SUBTYPES] },
      name: { type: "string" },
      currency: { type: "string" },
      billing_day: { type: ["integer", "null"] },
      due_day: { type: ["integer", "null"] },
      balance_snapshot_cents: { type: ["integer", "null"] },
      balance_snapshot_at: { type: ["string", "null"] },
      is_archived: { type: "boolean" },
      category_id: { type: "string" },
      level: { type: "integer", enum: [1, 2] },
      parent_id: { type: ["string", "null"] },
      sort_order: { type: "integer" },
      upsert: { type: "boolean" },
      direction: { type: "string", enum: CATEGORY_DIRECTIONS },
      beneficiary_id: { type: "string" },
      linked_user_id: { type: ["string", "null"] },
      default_category_id: { type: ["string", "null"] },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  execute(args, ctx) {
    assertNoExtraKeys(args, DICTIONARY_ALLOWED_KEYS);
    const rawAction = args.action;
    if (typeof rawAction !== "string" || !(DICTIONARY_ACTIONS as readonly string[]).includes(rawAction)) {
      throw new AuthError(400, "invalid_action");
    }
    const action = rawAction as DictionaryAction;
    const actor = toActorContext(ctx);
    const spaceId = args.space_id;

    switch (action) {
      case "list": {
        const includeArchived = parseOptionalBoolean(args.include_archived) ?? true;
        const accountKind = parseOptionalAccountKind(args.account_kind);
        const accountsRes = listAccounts(actor, spaceId, {
          includeArchived,
          ...(accountKind !== undefined ? { accountKind } : {}),
        });
        const categoriesRes = listCategories(actor, spaceId, { includeArchived, direction: args.direction });
        const incomeCategories =
          args.direction === undefined ? listCategories(actor, spaceId, { includeArchived, direction: "income" }) : null;
        const beneficiariesRes = listBeneficiaries(actor, spaceId, includeArchived);
        return {
          space_id: accountsRes.space.id,
          base_currency: accountsRes.space.base_currency,
          timezone: accountsRes.space.timezone,
          accounts: accountsRes.accounts,
          categories: [...categoriesRes.categories, ...(incomeCategories?.categories ?? [])],
          category_tree: [...categoriesRes.tree, ...(incomeCategories?.tree ?? [])],
          beneficiaries: beneficiariesRes.beneficiaries,
        };
      }
      case "create_account": {
        const { space, account } = createAccount(actor, spaceId, args);
        const { accounts } = listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "update_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = updateAccount(actor, spaceId, accountId, args);
        const { accounts } = listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "archive_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = updateAccount(actor, spaceId, accountId, { is_archived: true });
        const { accounts } = listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "unarchive_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = updateAccount(actor, spaceId, accountId, { is_archived: false });
        const { accounts } = listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "delete_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space } = deleteAccount(actor, spaceId, accountId);
        const { accounts } = listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, deleted_account_id: accountId, accounts };
      }
      case "create_category": {
        const { space, category } = createCategory(actor, spaceId, args);
        const { categories, tree } = listCategories(actor, space.id, {
          includeArchived: true,
          direction: args.direction ?? category.direction,
        });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "update_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = updateCategory(actor, spaceId, categoryId, args);
        const { categories, tree } = listCategories(actor, space.id, {
          includeArchived: true,
          direction: args.direction ?? category.direction,
        });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "archive_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = updateCategory(actor, spaceId, categoryId, { is_archived: true });
        const { categories, tree } = listCategories(actor, space.id, {
          includeArchived: true,
          direction: args.direction ?? category.direction,
        });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "unarchive_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = updateCategory(actor, spaceId, categoryId, { is_archived: false });
        const { categories, tree } = listCategories(actor, space.id, {
          includeArchived: true,
          direction: args.direction ?? category.direction,
        });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "delete_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space } = deleteCategory(actor, spaceId, categoryId, args.direction);
        const { categories, tree } = listCategories(actor, space.id, {
          includeArchived: true,
          direction: args.direction,
        });
        return { space_id: space.id, deleted_category_id: categoryId, categories, category_tree: tree };
      }
      case "create_beneficiary":
      case "update_beneficiary":
      case "archive_beneficiary":
      case "unarchive_beneficiary":
      case "delete_beneficiary": {
        const fields = Object.fromEntries(
          ["name", "linked_user_id", "default_category_id", "is_archived"]
            .filter((key) => Object.hasOwn(args, key))
            .map((key) => [key, args[key]]),
        );
        if (action === "create_beneficiary") {
          const { space, beneficiary } = createBeneficiary(actor, spaceId, fields);
          return { space_id: space.id, beneficiary };
        }
        const id = requireStringArg(args.beneficiary_id, "invalid_beneficiary_id");
        if (action === "delete_beneficiary") {
          const { space } = deleteBeneficiary(actor, spaceId, id);
          return { space_id: space.id, deleted_beneficiary_id: id };
        }
        const updates = action === "update_beneficiary" ? fields : { is_archived: action === "archive_beneficiary" };
        const { space, beneficiary } = updateBeneficiary(actor, spaceId, id, updates);
        return { space_id: space.id, beneficiary };
      }
      case "seed_default_categories": {
        const seeded = seedDefaultCategories(actor, spaceId);
        return {
          space_id: seeded.space.id,
          seeded_count: seeded.seeded_count,
          categories: seeded.categories,
          category_tree: seeded.tree,
        };
      }
    }
  },
};

export const recordTransferTool: McpToolDefinition = {
  name: "record_transfer",
  title: "Record Transfer",
  description:
    "Record an internal Transfer (default action, excluded from income/expense totals). Requires idempotency_key, distinct " +
    "from_account_id and to_account_id for Funding Accounts, transfer_type and a positive amount_cents. Currency defaults to the Space Base Currency. " +
    "For cross-currency Transfers supply base_amount_cents or the fx_rate_num/den pair. transferred_on defaults to today in the Space timezone. " +
    "list accepts inclusive from_on/to_on dates (YYYY-MM-DD), account_id and limit (default 50).",
  requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["record", "list"] },
      space_id: { type: "string" },
      idempotency_key: { type: "string" },
      from_account_id: { type: "string" },
      to_account_id: { type: "string" },
      transfer_type: { type: "string", enum: [...TRANSFER_TYPES] },
      currency: { type: "string" },
      amount_cents: { type: "integer" },
      base_amount_cents: { type: "integer" },
      fx_rate_num: { type: "integer" },
      fx_rate_den: { type: "integer" },
      transferred_on: { type: "string" },
      note: { type: ["string", "null"] },
      from_on: { type: "string" },
      to_on: { type: "string" },
      account_id: { type: "string" },
      limit: { type: "integer" },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  execute(args, ctx) {
    assertNoExtraKeys(args, TRANSFER_ALLOWED_KEYS);
    const action = args.action ?? "record";
    if (action !== "record" && action !== "list") {
      throw new AuthError(400, "invalid_action");
    }

    const actor = toActorContext(ctx);
    if (action === "list") {
      if (args.limit !== undefined && typeof args.limit !== "number") {
        throw new AuthError(400, "invalid_limit");
      }
      const listed = listTransfers(actor, args.space_id, {
        fromOn: args.from_on,
        toOn: args.to_on,
        accountId: args.account_id,
        limit: args.limit,
      });
      return {
        space_id: listed.space.id,
        transfers: listed.transfers,
      };
    }

    const recorded = recordTransfer(actor, args.space_id, args);
    return {
      space_id: recorded.space.id,
      idempotent_replay: recorded.idempotent_replay,
      transfer: recorded.transfer,
    };
  },
};

export function registerLedgerTools(registry: McpToolRegistry): void {
  registry.register(manageLedgerDictionariesTool);
  registry.register(recordTransferTool);
  // L-11: MCP cannot commit import batches; final commit requires human confirmation in the Web UI.
  registry.register({
    name: "manage_import_batch",
    title: "Manage Import Batch",
    description:
      "List or preview import batches and Source Records, or roll back a draft batch in bounded steps. " +
      "Committing an import batch via MCP is disabled and must be confirmed manually in the Web UI.",
    requiredScope: (args) => (args.action === "commit" || args.action === "rollback" ? "ledger:write" : "ledger:read"),
    inputSchema: mcpImportBatchInputSchema,
    execute(args, ctx) {
      if (args.action === "commit") {
        throw new AuthError(403, "mcp_import_commit_forbidden");
      }
      return manageImportBatch(toActorContext(ctx), args, ctx.objects) as Record<string, unknown>;
    },
  });
  registry.register({
    name: "record_income",
    title: "Record Income",
    description:
      "Record or list external Income. record requires idempotency_key, income_type, category_id, counterparty_name, title and amount_cents. " +
      "Only shared_recovery can link an Order Item. Without destination_account_id the Income enters review. " +
      "For foreign currency supply base_amount_cents or fx_rate_num/den. list accepts inclusive from_on/to_on, filters and pagination.",
    requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
    inputSchema: incomeInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execute(args, ctx) {
      const { action, ...input } = args;
      if (action === "record") return recordIncome(toActorContext(ctx), input);
      if (action === "list") return listIncomes(toActorContext(ctx), input);
      throw new AuthError(400, "invalid_action");
    },
  });
  registry.register({
    name: "record_purchase",
    title: "Record Purchase",
    description:
      "Record a Payment, Order and Order Items. Matching external_payment_no in the same Space and Payment Channel reuses the Payment and reallocates unfrozen Order Items. " +
      "Without items, supply category_id and either subtotal_cents or amount_cents to generate one Order Item. " +
      "For consumable_purchase optionally set consumable_id or new_consumable_name and quantity per line (top level without items). Each items object requires gross_order_cents (whole line total) and may include title, category_id, beneficiary_id, accounting_type, create_fixed_asset (defaults true for asset_purchase), quantity, is_estimated and note. " +
      "A single funding_account_id generates a Payment Leg. Explicit payment_legs objects require leg_type and amount_cents and accept base_amount_cents and label. " +
      "Funding Account legs require funding_account_id. Other leg types are channel_promo, bank_promo, prepaid_benefit and third_party_covered. " +
      "Each Order Item needs a Category. When supplied, subtotal_cents must equal the sum of item gross amounts. " +
      "Currencies default from Order to Payment to Space Base Currency. A cross-currency Order needs order_to_payment_rate_num/den. " +
      "A new Payment in foreign currency needs base_amount_cents or fx_rate_num/den. Dates use YYYY-MM-DD and default to the Space's local date for new records.",
    requiredScope: "ledger:write",
    inputSchema: purchaseInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: (args, ctx) => recordPurchase(toActorContext(ctx), args),
  });
  registry.register({
    name: "record_refund",
    title: "Record Refund",
    description:
      "Record a full or partial Refund with idempotency. With order_item_id, match immediately, compute FX gain/loss and freeze the allocation. " +
      "Without it, record an unmatched Refund or use candidate_order_item_id to send a match for review. " +
      "Use a positive amount_cents in the parent Order currency, up to the remaining refundable amount. For foreign currency supply " +
      "base_amount_cents or fx_rate_num/den. refunded_on uses YYYY-MM-DD and defaults to today in the Space timezone.",
    requiredScope: "ledger:write",
    inputSchema: refundInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: (args, ctx) => recordRefund(toActorContext(ctx), args),
  });
  registry.register({
    name: "query_ledger",
    title: "Query Ledger",
    description:
      "Query expenses by Payment date, incomes by received_on or orphan_refunds by refunded_on using record_type. Date filters are inclusive (YYYY-MM-DD). " +
      "A level-1 Category includes its children. search matches title, merchant or notes case-insensitively. " +
      "Pagination defaults to limit 50 (max 500) and offset 0. Reimbursement deductions default to submitted_and_reimbursed.",
    requiredScope: "ledger:read",
    inputSchema: queryLedgerInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: (args, ctx) => queryLedger(toActorContext(ctx), args),
  });
  registry.register({
    name: "get_spending_summary",
    title: "Get Spending Summary",
    description:
      "Summarize Income, Net Expense and balance in Space Base Currency. Unmatched Refunds reduce Net Expense in their refund period. " +
      "date_from/date_to are inclusive local dates (YYYY-MM-DD). A level-1 Category includes its children. " +
      "Use exclude_needs_review to omit flagged items from totals. Reimbursement deductions default to submitted_and_reimbursed.",
    requiredScope: "ledger:read",
    inputSchema: spendingSummaryInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: (args, ctx) => getSpendingSummary(toActorContext(ctx), args),
  });
  registry.register({
    name: "manage_reimbursement",
    title: "Manage Reimbursement",
    description:
      "Manage personal Reimbursements in an active Space (statuses: draft, submitted, paid, cancelled; each Order Item may belong to at most one active Reimbursement). " +
      "create requires title and optional items [{ order_item_id, claimed_base_cents }]. " +
      "submit locks items; return_to_draft reverts unpaid submitted claims; cancel marks a draft/submitted unpaid claim as cancelled. " +
      "record_payout requires idempotency_key, reimbursement_id, paid_on (YYYY-MM-DD), optional reimbursed_account_id, and either payout_base_cents (whole-claim or single-item) or payouts [{ order_item_id, payout_base_cents }]. " +
      "record_cash_return records money returned to the company after a post-payout refund (requires reimbursement_id, order_item_id, amount_base_cents, optional return_account_id and returned_on).",
    requiredScope: (args) => (args.action === "list" || args.action === "get" ? "ledger:read" : "ledger:write"),
    inputSchema: manageReimbursementInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: (args, ctx) => manageReimbursement(toActorContext(ctx), args),
  });
  registry.register({
    name: "manage_consumable",
    title: "Manage Consumables",
    description: "List active Consumables and unclaimed purchases (status all includes archived), or get by consumable_id with logs. " +
      "Writes require idempotency_key. Create with name and optional unopened_stock. Claim order_item_id or order_item_ids " +
      "with consumable_id or new_consumable_name. Use consumable_id to open/finish (optional occurred_on), restock by quantity, " +
      "calibrate to counted unopened_stock, archive or restore.",
    requiredScope: (args) => args.action === "list" || args.action === "get" ? "ledger:read" : "ledger:write",
    inputSchema: consumableSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    execute: (args, ctx) => manageConsumable(toActorContext(ctx), args),
  });
  registry.register({
    name: "manage_fixed_asset",
    title: "Manage Fixed Assets",
    description: "List or get Fixed Assets. Create with name, purchased_on and original_cost_cents (null for unknown). " +
      "Update metadata or active/idle status. Dispose with sold/scrapped/returned and disposed_on. " +
      "For a sale, record_income with destination_account_id posts disposal_proceeds_cents as asset_sale_proceeds.",
    requiredScope: (args) => args.action === "list" || args.action === "get" ? "ledger:read" : "ledger:write",
    inputSchema: fixedAssetSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    execute: (args, ctx) => manageFixedAsset(toActorContext(ctx), args),
  });
  registry.register({
    name: "request_attachment_upload",
    title: "Request Attachment Upload",
    description:
      "Issue a short-lived single-use Web upload link (/upload?ticket=...) for attaching a receipt or invoice to a Payment, Order, Order Item, Fixed Asset, or Reimbursement in an active Space (action='create_ticket', default), or list active Attachments linked to that target (action='list'). Binary payloads never traverse MCP, and tickets are never cached in idempotency records.",
    requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
    inputSchema: requestAttachmentUploadInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute(args, ctx) {
      assertNoExtraKeys(args, ["action", "space_id", "target_type", "target_id", "fixed_asset_id"]);
      const action = args.action ?? "create_ticket";
      if (action === "list") {
        return { ...listAttachments(toActorContext(ctx), args) };
      }
      if (action === "create_ticket") {
        return { ...createUploadTicket(toActorContext(ctx), ctx.publicOrigin, args) };
      }
      throw new AuthError(400, "invalid_action");
    },
  });
  registry.register({
    name: "resolve_review_item",
    title: "Resolve Review Queue Item",
    description:
      "list reads the review queue with an optional type filter. For consumable_purchase, resolve_item may include consumable_id or new_consumable_name with idempotency_key. resolve_item requires order_item_id and can edit Order Item metadata and unfrozen allocations. " +
      "adjust_frozen_allocation requires order_item_id, reason and at least one allocation amount. " +
      "confirm_payment_reconciled requires payment_id and a reason or note. " +
      "resolve_reimbursement_excess_hint requires reimbursement_id and can replace draft claims via items with order_item_id and claimed_base_cents. " +
      "Refund actions require refund_id. link_orphan_refund accepts order_item_id or the existing candidate and optional idempotency_key. " +
      "complete_income_account requires income_id and destination_account_id. complete_payment_funding requires payment_id and funding_account_id or payment_legs as in record_purchase.",
    requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
    inputSchema: resolveReviewItemInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: (args, ctx) => executeReviewQueueCommand(toActorContext(ctx), args),
  });
}
