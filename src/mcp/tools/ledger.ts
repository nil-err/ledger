import { AuthError } from "../../auth/identity";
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
import { listTransfers, recordTransfer, TRANSFER_TYPES } from "../../ledger/transfers";
import { purchaseInputSchema, recordPurchase } from "../../ledger/purchases";
import { recordRefund, refundInputSchema } from "../../ledger/refunds";
import {
  getSpendingSummary,
  queryLedger,
  queryLedgerInputSchema,
  spendingSummaryInputSchema,
} from "../../ledger/queries";
import {
  manageReimbursement,
  manageReimbursementInputSchema,
} from "../../ledger/reimbursements";
import {
  createUploadTicket,
  listAttachments,
  requestAttachmentUploadInputSchema,
} from "../../ledger/attachments";
import {
  executeReviewQueueCommand,
  resolveReviewItemInputSchema,
} from "../../ledger/review-queue";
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
    credentialGuard: () => ctx.credentialGuard(),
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
    "List, create, update, archive, unarchive, or delete Payment Channel and Funding Account dictionaries (including credit card billing/due days and optional balance snapshots) and two-level Category dictionaries within an active Space. Defaults to the User's default Space when space_id is omitted.",
  requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...DICTIONARY_ACTIONS],
        description: "Dictionary operation to perform.",
      },
      space_id: {
        type: "string",
        minLength: 1,
        description: "Optional target Space identifier; defaults to the User's default Space.",
      },
      include_archived: {
        type: "boolean",
        description: "For action='list', whether to include archived Accounts and Categories (default true).",
      },
      account_id: {
        type: "string",
        minLength: 1,
        description: "Target Account identifier for update_account, archive_account, unarchive_account, or delete_account.",
      },
      account_kind: {
        type: "string",
        enum: [...ACCOUNT_KINDS],
        description: "Account layer: 'payment_channel' (checkout rail) or 'funding_account' (source/destination of money).",
      },
      funding_subtype: {
        type: "string",
        enum: [...FUNDING_SUBTYPES],
        description: "Required for Funding Account: debit_card, credit_card, cash, stored_value, or other.",
      },
      name: {
        type: "string",
        minLength: 1,
        maxLength: 120,
        description: "Display name for an Account or Category.",
      },
      currency: {
        type: "string",
        pattern: "^[A-Z]{3}$",
        description: "3-letter uppercase ISO currency code (defaults to the Space Base Currency).",
      },
      billing_day: {
        type: ["integer", "null"],
        minimum: 1,
        maximum: 31,
        description: "Optional monthly statement day (1-31) for credit_card Funding Accounts.",
      },
      due_day: {
        type: ["integer", "null"],
        minimum: 1,
        maximum: 31,
        description: "Optional monthly repayment due day (1-31) for credit_card Funding Accounts.",
      },
      balance_snapshot_cents: {
        type: ["integer", "null"],
        description: "Optional calibrated balance snapshot in integer minor units (cents) for a Funding Account; null clears the snapshot.",
      },
      balance_snapshot_at: {
        type: ["string", "null"],
        description: "Optional UTC ISO-8601 millisecond timestamp for the balance snapshot; defaults to current UTC time when balance_snapshot_cents is set.",
      },
      is_archived: {
        type: "boolean",
        description: "Archive state flag when updating an Account or Category.",
      },
      category_id: {
        type: "string",
        minLength: 1,
        description: "Target Category identifier for update_category, archive_category, unarchive_category, or delete_category.",
      },
      level: {
        type: "integer",
        enum: [1, 2],
        description: "Category depth: 1 for top-level Category, 2 for child Category under a level-1 parent.",
      },
      parent_id: {
        type: ["string", "null"],
        description: "Level-1 parent Category identifier in the same Space (required for level 2, null for level 1).",
      },
      sort_order: {
        type: "integer",
        description: "Display ordering integer for a Category.",
      },
      upsert: {
        type: "boolean",
        description: "When true on create_category, matches the (space_id, parent, name) unique constraint and updates sort_order/unarchives instead of failing on conflict.",
      },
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
  async execute(args, ctx) {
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
        const [accountsRes, categoriesRes] = await Promise.all([
          listAccounts(actor, spaceId, {
            includeArchived,
            ...(accountKind !== undefined ? { accountKind } : {}),
          }),
          listCategories(actor, spaceId, { includeArchived }),
        ]);
        return {
          space_id: accountsRes.space.id,
          base_currency: accountsRes.space.base_currency,
          timezone: accountsRes.space.timezone,
          accounts: accountsRes.accounts,
          categories: categoriesRes.categories,
          category_tree: categoriesRes.tree,
        };
      }
      case "create_account": {
        const { space, account } = await createAccount(actor, spaceId, args);
        const { accounts } = await listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "update_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = await updateAccount(actor, spaceId, accountId, args);
        const { accounts } = await listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "archive_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = await updateAccount(actor, spaceId, accountId, { is_archived: true });
        const { accounts } = await listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "unarchive_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space, account } = await updateAccount(actor, spaceId, accountId, { is_archived: false });
        const { accounts } = await listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, account, accounts };
      }
      case "delete_account": {
        const accountId = requireStringArg(args.account_id, "invalid_account_id");
        const { space } = await deleteAccount(actor, spaceId, accountId);
        const { accounts } = await listAccounts(actor, space.id, { includeArchived: true });
        return { space_id: space.id, deleted_account_id: accountId, accounts };
      }
      case "create_category": {
        const { space, category } = await createCategory(actor, spaceId, args);
        const { categories, tree } = await listCategories(actor, space.id, { includeArchived: true });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "update_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = await updateCategory(actor, spaceId, categoryId, args);
        const { categories, tree } = await listCategories(actor, space.id, { includeArchived: true });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "archive_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = await updateCategory(actor, spaceId, categoryId, { is_archived: true });
        const { categories, tree } = await listCategories(actor, space.id, { includeArchived: true });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "unarchive_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space, category } = await updateCategory(actor, spaceId, categoryId, { is_archived: false });
        const { categories, tree } = await listCategories(actor, space.id, { includeArchived: true });
        return { space_id: space.id, category, categories, category_tree: tree };
      }
      case "delete_category": {
        const categoryId = requireStringArg(args.category_id, "invalid_category_id");
        const { space } = await deleteCategory(actor, spaceId, categoryId);
        const { categories, tree } = await listCategories(actor, space.id, { includeArchived: true });
        return { space_id: space.id, deleted_category_id: categoryId, categories, category_tree: tree };
      }
      case "seed_default_categories": {
        const seeded = await seedDefaultCategories(actor, spaceId);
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
    "Record an internal Transfer between two distinct Funding Accounts in the same Space (excluded from income/expense totals) with command-level idempotency and Space timezone date fallback, or list recorded Transfers with action='list'.",
  requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["record", "list"],
        description: "Defaults to 'record'. Set to 'list' to query recorded Transfers in the Space.",
      },
      space_id: {
        type: "string",
        minLength: 1,
        description: "Optional target Space identifier; defaults to the User's default Space.",
      },
      idempotency_key: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        description: "Required for recording a Transfer: caller-provided command idempotency key.",
      },
      from_account_id: {
        type: "string",
        minLength: 1,
        description: "Source Funding Account identifier in the same Space.",
      },
      to_account_id: {
        type: "string",
        minLength: 1,
        description: "Destination Funding Account identifier in the same Space (must differ from from_account_id).",
      },
      transfer_type: {
        type: "string",
        enum: [...TRANSFER_TYPES],
        description: "Transfer kind: bank_transfer, credit_repayment, top_up, withdrawal, or other.",
      },
      currency: {
        type: "string",
        pattern: "^[A-Z]{3}$",
        description: "3-letter uppercase ISO currency code (defaults to the Space Base Currency).",
      },
      amount_cents: {
        type: "integer",
        minimum: 1,
        description: "Positive transfer amount in integer minor units (cents).",
      },
      base_amount_cents: {
        type: "integer",
        minimum: 1,
        description: "Optional converted amount in Space Base Currency minor units (required for cross-currency actual_settlement when fx_rate_num/den are omitted).",
      },
      fx_rate_num: {
        type: "integer",
        minimum: 1,
        description: "Optional exact integer numerator for manual_ratio FX conversion.",
      },
      fx_rate_den: {
        type: "integer",
        minimum: 1,
        description: "Optional exact integer denominator for manual_ratio FX conversion.",
      },
      transferred_on: {
        type: "string",
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "Optional local Gregorian date (YYYY-MM-DD); defaults to today in the Space timezone.",
      },
      note: {
        type: ["string", "null"],
        maxLength: 500,
        description: "Optional memo note for the Transfer.",
      },
      from_on: {
        type: "string",
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "For action='list': inclusive lower bound YYYY-MM-DD.",
      },
      to_on: {
        type: "string",
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "For action='list': inclusive upper bound YYYY-MM-DD.",
      },
      account_id: {
        type: "string",
        minLength: 1,
        description: "For action='list': filter Transfers involving this Funding Account.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "For action='list': maximum number of Transfers to return (default 50).",
      },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async execute(args, ctx) {
    assertNoExtraKeys(args, TRANSFER_ALLOWED_KEYS);
    const action = args.action ?? "record";
    if (action !== "record" && action !== "list") {
      throw new AuthError(400, "invalid_action");
    }

    const actor = toActorContext(ctx);
    if (action === "list") {
      const listed = await listTransfers(actor, args.space_id, {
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

    const recorded = await recordTransfer(actor, args.space_id, args);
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
  registry.register({
    name: "record_purchase",
    title: "Record Purchase",
    description:
      "Record a single or combined-checkout Payment, Order, and Order Items atomically. Reuses an existing Payment in-place when external_payment_no matches within the Space and Payment Channel, deterministically reallocating unfrozen Order Items. All amounts and ratios use currency minor units.",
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
      "Record a full or partial Order Item Refund atomically with command-level idempotency. Enforces the Order currency refund cap, computes Space Base Currency principal via anchor residual-pool cumulative difference, records explicit FX gain/loss, and freezes the Order Item's allocation.",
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
      "Query Order Items within an active Space with multi-dimensional filters (date range on paid_on, Category with level-1 auto-expanding level-2 children, Funding Account, Payment Channel, payer User, Accounting Type, Reconciliation Status, keyword search, and pagination). Returns full Payment/Order/Order Item context, integer minor-unit amounts, and associated Refunds.",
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
      "Aggregate Space Base Currency Net Expense strictly from Order Items (excluding internal Transfers and separating Fixed Asset purchases from daily spending). Includes needs_review items by default with explicit count/amount warnings (or excludes them when exclude_needs_review=true), reports Refund FX gain/loss separately, breaks down by Accounting Type, two-level Category, Funding Account, Payment Channel, and payer, and computes active credit card billing cycle spending.",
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
      "Create, edit, delete, submit, return to draft, query, record partial/split payouts (with cash + reserved next_claim_offset atomic application), and record/cancel over-reimbursement adjustments (cash_return or next_claim_offset) within an active Space.",
    requiredScope: (args) =>
      args.action === "list" || args.action === "get" ? "ledger:read" : "ledger:write",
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
    name: "request_attachment_upload",
    title: "Request Attachment Upload",
    description:
      "Issue a short-lived single-use Web upload link (/upload?ticket=...) for attaching a receipt or invoice to a Payment, Order, Order Item, or Reimbursement in an active Space (action='create_ticket', default), or list active Attachments linked to that target (action='list'). Binary payloads never traverse MCP, and tickets are never cached in idempotency records.",
    requiredScope: (args) => (args.action === "list" ? "ledger:read" : "ledger:write"),
    inputSchema: requestAttachmentUploadInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(args, ctx) {
      assertNoExtraKeys(args, ["action", "space_id", "target_type", "target_id"]);
      const action = args.action ?? "create_ticket";
      if (action === "list") {
        const res = await listAttachments(toActorContext(ctx), args);
        return { ...res };
      }
      if (action === "create_ticket") {
        const res = await createUploadTicket(toActorContext(ctx), ctx.publicOrigin, args);
        return { ...res };
      }
      throw new AuthError(400, "invalid_action");
    },
  });
  registry.register({
    name: "resolve_review_item",
    title: "Resolve Review Queue Item",
    description:
      "List the aggregated review queue (action='list', requires ledger:read; excludes draft_import) or resolve pending review items (requires ledger:write): confirm/edit estimated or needs_review Order Items ('resolve_item'), perform explicit audited allocation adjustments on frozen Order Items ('adjust_frozen_allocation'), confirm combined-Payment discrepancies with a note ('confirm_payment_reconciled'), or update/guide excess Reimbursements ('resolve_reimbursement_excess_hint').",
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
