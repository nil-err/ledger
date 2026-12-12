import { monthlyHistory, monthlyReport } from "./monthly";
import { applyReview, refundTarget, reviewHistory, reviewSources } from "./review-center";
import { createBeneficiary, deleteBeneficiary, listBeneficiaries, updateBeneficiary } from "./beneficiaries";
import { listIncomes, recordIncome } from "./incomes";
import type { Context, Hono } from "hono";
import { AuthError, LIVE_WEB_SESSION } from "../auth/identity";
import type { WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { batchGuardStatement } from "../platform/d1";
import {
  createAccount,
  createCategory,
  deleteAccount,
  deleteCategory,
  listAccounts,
  listCategories,
  seedDefaultCategories,
  updateAccount,
  updateCategory,
  type AccountKind,
  type ActorContext,
} from "./dictionaries";
import { listTransfers, recordTransfer } from "./transfers";
import { recordPurchase } from "./purchases";
import { adjustFrozenAllocation, recordRefund } from "./refunds";
import { getSpendingSummary, queryLedger } from "./queries";
import {
  cancelReimbursement,
  cancelReimbursementAdjustment,
  createReimbursement,
  deleteReimbursement,
  getReimbursement,
  listReimbursements,
  recordReimbursementAdjustment,
  recordReimbursementPayout,
  returnReimbursementToDraft,
  submitReimbursement,
  updateReimbursement,
} from "./reimbursements";
import { listReviewQueue, resolveReviewItem } from "./review-queue";

type WebContext = Context<WebEnv>;

async function parseJsonObject(c: WebContext): Promise<Record<string, unknown>> {
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AuthError(400, "invalid_json");
  }
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError(400, "invalid_json");
  }
  return body as Record<string, unknown>;
}

async function parseOptionalJsonObject(c: WebContext): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AuthError(400, "invalid_json");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new AuthError(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError(400, "invalid_json");
  }
  return body as Record<string, unknown>;
}

function assertOnlyOptionalKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) throw new AuthError(400, "invalid_arguments");
  }
}

function parseIncludeArchivedQuery(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new AuthError(400, "invalid_arguments");
}

function parseAccountKindQuery(value: string | undefined): AccountKind | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "payment_channel" || value === "funding_account") return value;
  throw new AuthError(400, "invalid_account_kind");
}

function parseOptionalBooleanQuery(value: string | undefined, errorCode: string): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new AuthError(400, errorCode);
}

function parseOptionalIntQuery(value: string | undefined, errorCode: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^-?\d+$/.test(value)) throw new AuthError(400, errorCode);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new AuthError(400, errorCode);
  return parsed;
}

function withDirection(c: WebContext, body: Record<string, unknown>) {
  const direction = c.req.query("direction");
  if (direction === undefined) return body;
  if (body.direction !== undefined && body.direction !== direction) throw new AuthError(400, "invalid_direction");
  return { ...body, direction };
}

function withIdempotencyHeader(c: WebContext, body: Record<string, unknown>) {
  const key = c.req.header("Idempotency-Key")?.trim();
  if (!key) return body;
  if (body.idempotency_key !== undefined && body.idempotency_key !== key) throw new AuthError(400, "invalid_idempotency_key");
  return { ...body, idempotency_key: key };
}

export function registerLedgerRoutes(app: Hono<WebEnv>, { clock }: AppDeps): void {
  const actorOf = (c: WebContext): ActorContext => {
    const session = c.get("session");
    return {
      db: c.env.DB,
      clock,
      userId: session.user.id,
      credentialNamespace: "web",
      credentialGuard: () =>
        batchGuardStatement(
          c.env.DB,
          `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ?)`,
          [clock.nowIso(), session.id, session.user.id],
        ),
    };
  };

  const monthly = "/api/spaces/:spaceId/monthly/:month";
  app.get(monthly, async c => c.json(await monthlyHistory(actorOf(c),
    c.req.param("spaceId"), c.req.param("month"), c.req.query("version"))));
  for (const action of ["preview", "confirm"] as const) {
    app.post(monthly + "/" + action, async c => {
      const body = await parseJsonObject(c);
      assertOnlyOptionalKeys(body, action === "preview" ? ["sources", "statements"] : ["sources", "statements", "preview_hash"]);
      return c.json(await monthlyReport(actorOf(c), c.req.param("spaceId")!, c.req.param("month")!, body, action === "confirm"));
    });
  }

  app.get("/api/spaces/:spaceId/accounts", async (c) => {
    const includeArchived = parseIncludeArchivedQuery(c.req.query("include_archived"));
    const accountKind = parseAccountKindQuery(c.req.query("account_kind"));
    const { accounts } = await listAccounts(actorOf(c), c.req.param("spaceId"), {
      includeArchived,
      ...(accountKind !== undefined ? { accountKind } : {}),
    });
    return c.json({ accounts });
  });

  app.post("/api/spaces/:spaceId/accounts", async (c) => {
    const body = await parseJsonObject(c);
    const { account } = await createAccount(actorOf(c), c.req.param("spaceId"), body);
    return c.json({ account }, 201);
  });

  app.patch("/api/spaces/:spaceId/accounts/:accountId", async (c) => {
    const body = await parseJsonObject(c);
    const { account } = await updateAccount(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("accountId"),
      body,
    );
    return c.json({ account });
  });

  app.delete("/api/spaces/:spaceId/accounts/:accountId", async (c) => {
    await deleteAccount(actorOf(c), c.req.param("spaceId"), c.req.param("accountId"));
    return c.body(null, 204);
  });

  app.get("/api/spaces/:spaceId/categories", async (c) => {
    const includeArchived = parseIncludeArchivedQuery(c.req.query("include_archived"));
    const { categories, tree } = await listCategories(actorOf(c), c.req.param("spaceId"), {
      includeArchived, direction: c.req.query("direction"),
    });
    return c.json({ categories, tree });
  });

  app.post("/api/spaces/:spaceId/categories", async (c) => {
    const body = await parseJsonObject(c);
    const { category } = await createCategory(actorOf(c), c.req.param("spaceId"), withDirection(c, body));
    return c.json({ category }, 201);
  });

  app.post("/api/spaces/:spaceId/categories/seed-defaults", async (c) => {
    const seeded = await seedDefaultCategories(actorOf(c), c.req.param("spaceId"));
    return c.json({
      seeded_count: seeded.seeded_count,
      categories: seeded.categories,
      tree: seeded.tree,
    });
  });

  app.patch("/api/spaces/:spaceId/categories/:categoryId", async (c) => {
    const body = await parseJsonObject(c);
    const { category } = await updateCategory(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("categoryId"),
      withDirection(c, body),
    );
    return c.json({ category });
  });

  app.delete("/api/spaces/:spaceId/categories/:categoryId", async (c) => {
    await deleteCategory(actorOf(c), c.req.param("spaceId"), c.req.param("categoryId"), c.req.query("direction"));
    return c.body(null, 204);
  });

  app.get("/api/spaces/:spaceId/beneficiaries", async (c) => {
    const { beneficiaries } = await listBeneficiaries(actorOf(c), c.req.param("spaceId"),
      parseIncludeArchivedQuery(c.req.query("include_archived")));
    return c.json({ beneficiaries });
  });

  app.post("/api/spaces/:spaceId/beneficiaries", async (c) => {
    const { beneficiary } = await createBeneficiary(actorOf(c), c.req.param("spaceId"), await parseJsonObject(c));
    return c.json({ beneficiary }, 201);
  });

  app.patch("/api/spaces/:spaceId/beneficiaries/:beneficiaryId", async (c) => {
    const { beneficiary } = await updateBeneficiary(actorOf(c), c.req.param("spaceId"),
      c.req.param("beneficiaryId"), await parseJsonObject(c));
    return c.json({ beneficiary });
  });

  app.delete("/api/spaces/:spaceId/beneficiaries/:beneficiaryId", async (c) => {
    await deleteBeneficiary(actorOf(c), c.req.param("spaceId"), c.req.param("beneficiaryId"));
    return c.body(null, 204);
  });

  app.get("/api/spaces/:spaceId/incomes", async (c) => {
    const payload = Object.fromEntries(["from_on", "to_on", "income_type", "category_id", "channel_account_id",
      "destination_account_id", "beneficiary_id", "recipient_user_id"].map((key) => [key, c.req.query(key)]));
    const result = await listIncomes(actorOf(c), { ...payload, space_id: c.req.param("spaceId"),
      exclude_needs_review: parseOptionalBooleanQuery(c.req.query("exclude_needs_review"), "invalid_exclude_needs_review"),
      limit: parseOptionalIntQuery(c.req.query("limit"), "invalid_limit"),
      offset: parseOptionalIntQuery(c.req.query("offset"), "invalid_offset"),
    });
    return c.json(result);
  });

  app.post("/api/spaces/:spaceId/incomes", async (c) => {
    const body = withIdempotencyHeader(c, await parseJsonObject(c));
    const spaceId = c.req.param("spaceId");
    if (body.space_id !== undefined && body.space_id !== spaceId) throw new AuthError(400, "invalid_space_id");
    const result = await recordIncome(actorOf(c), { ...body, space_id: spaceId });
    return c.json(result, result.idempotent_replay ? 200 : 201);
  });

  app.get("/api/spaces/:spaceId/transfers", async (c) => {
    const { transfers } = await listTransfers(actorOf(c), c.req.param("spaceId"), {
      fromOn: c.req.query("from_on"),
      toOn: c.req.query("to_on"),
      accountId: c.req.query("account_id"),
      limit: c.req.query("limit"),
    });
    return c.json({ transfers });
  });

  app.post("/api/spaces/:spaceId/transfers", async (c) => {
    const body = await parseJsonObject(c);
    const headerKey = c.req.header("Idempotency-Key")?.trim();
    if (headerKey) {
      if (body.idempotency_key !== undefined && body.idempotency_key !== headerKey) {
        throw new AuthError(400, "invalid_idempotency_key");
      }
      if (body.idempotency_key === undefined) {
        body.idempotency_key = headerKey;
      }
    }
    const recorded = await recordTransfer(actorOf(c), c.req.param("spaceId"), body);
    return c.json(
      {
        transfer: recorded.transfer,
        idempotent_replay: recorded.idempotent_replay,
      },
      recorded.idempotent_replay ? 200 : 201,
    );
  });

  app.post("/api/spaces/:spaceId/purchases", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const headerKey = c.req.header("Idempotency-Key")?.trim();
    if (headerKey) {
      if (body.idempotency_key !== undefined && body.idempotency_key !== headerKey) {
        throw new AuthError(400, "invalid_idempotency_key");
      }
      if (body.idempotency_key === undefined) {
        body.idempotency_key = headerKey;
      }
    }
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    const recorded = await recordPurchase(actorOf(c), { ...body, space_id: spaceId });
    return c.json(recorded, recorded.idempotent_replay ? 200 : 201);
  });

  app.post("/api/spaces/:spaceId/refunds", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const headerKey = c.req.header("Idempotency-Key")?.trim();
    if (headerKey) {
      if (body.idempotency_key !== undefined && body.idempotency_key !== headerKey) {
        throw new AuthError(400, "invalid_idempotency_key");
      }
      if (body.idempotency_key === undefined) {
        body.idempotency_key = headerKey;
      }
    }
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    const recorded = await recordRefund(actorOf(c), { ...body, space_id: spaceId });
    return c.json(recorded, recorded.idempotent_replay ? 200 : 201);
  });

  app.post("/api/spaces/:spaceId/order-items/:orderItemId/allocation-adjustments", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const orderItemId = c.req.param("orderItemId");
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    if (body.order_item_id !== undefined && body.order_item_id !== orderItemId) {
      throw new AuthError(400, "invalid_order_item_id");
    }
    const adjusted = await adjustFrozenAllocation(actorOf(c), {
      ...body,
      space_id: spaceId,
      order_item_id: orderItemId,
    });
    return c.json(adjusted, 201);
  });

  app.get("/api/spaces/:spaceId/ledger", async (c) => {
    const spaceId = c.req.param("spaceId");
    const excludeNeedsReview = parseOptionalBooleanQuery(
      c.req.query("exclude_needs_review"),
      "invalid_exclude_needs_review",
    );
    const limit = parseOptionalIntQuery(c.req.query("limit"), "invalid_limit");
    const offset = parseOptionalIntQuery(c.req.query("offset"), "invalid_offset");
    const payload: Record<string, unknown> = {
      space_id: spaceId,
      settlement_role: c.req.query("settlement_role"),
      beneficiary_id: c.req.query("beneficiary_id"),
      detail_status: c.req.query("detail_status"),
      record_type: c.req.query("record_type"),
      ...(c.req.query("date_from") !== undefined ? { date_from: c.req.query("date_from") } : {}),
      ...(c.req.query("date_to") !== undefined ? { date_to: c.req.query("date_to") } : {}),
      ...(c.req.query("category_id") !== undefined ? { category_id: c.req.query("category_id") } : {}),
      ...(c.req.query("funding_account_id") !== undefined
        ? { funding_account_id: c.req.query("funding_account_id") }
        : {}),
      ...(c.req.query("channel_account_id") !== undefined
        ? { channel_account_id: c.req.query("channel_account_id") }
        : {}),
      ...(c.req.query("payer_user_id") !== undefined ? { payer_user_id: c.req.query("payer_user_id") } : {}),
      ...(c.req.query("accounting_type") !== undefined
        ? { accounting_type: c.req.query("accounting_type") }
        : {}),
      ...(c.req.query("reconcile_status") !== undefined
        ? { reconcile_status: c.req.query("reconcile_status") }
        : {}),
      ...(excludeNeedsReview !== undefined ? { exclude_needs_review: excludeNeedsReview } : {}),
      ...(c.req.query("reimbursement_basis") !== undefined
        ? { reimbursement_basis: c.req.query("reimbursement_basis") }
        : {}),
      ...(c.req.query("search") !== undefined ? { search: c.req.query("search") } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    };
    const result = await queryLedger(actorOf(c), payload);
    return c.json(result);
  });

  app.get("/api/spaces/:spaceId/summary", async (c) => {
    const spaceId = c.req.param("spaceId");
    const excludeNeedsReview = parseOptionalBooleanQuery(
      c.req.query("exclude_needs_review"),
      "invalid_exclude_needs_review",
    );
    const payload: Record<string, unknown> = {
      space_id: spaceId,
      settlement_role: c.req.query("settlement_role"),
      beneficiary_id: c.req.query("beneficiary_id"),
      detail_status: c.req.query("detail_status"),
      ...(c.req.query("date_from") !== undefined ? { date_from: c.req.query("date_from") } : {}),
      ...(c.req.query("date_to") !== undefined ? { date_to: c.req.query("date_to") } : {}),
      ...(c.req.query("category_id") !== undefined ? { category_id: c.req.query("category_id") } : {}),
      ...(c.req.query("funding_account_id") !== undefined
        ? { funding_account_id: c.req.query("funding_account_id") }
        : {}),
      ...(c.req.query("channel_account_id") !== undefined
        ? { channel_account_id: c.req.query("channel_account_id") }
        : {}),
      ...(c.req.query("payer_user_id") !== undefined ? { payer_user_id: c.req.query("payer_user_id") } : {}),
      ...(c.req.query("accounting_type") !== undefined
        ? { accounting_type: c.req.query("accounting_type") }
        : {}),
      ...(excludeNeedsReview !== undefined ? { exclude_needs_review: excludeNeedsReview } : {}),
      ...(c.req.query("reimbursement_basis") !== undefined
        ? { reimbursement_basis: c.req.query("reimbursement_basis") }
        : {}),
    };
    const result = await getSpendingSummary(actorOf(c), payload);
    return c.json(result);
  });

  app.get("/api/spaces/:spaceId/reimbursements", async (c) => {
    const spaceId = c.req.param("spaceId");
    const claimExcessFlagged = parseOptionalBooleanQuery(
      c.req.query("claim_excess_flagged"),
      "invalid_claim_excess_flagged",
    );
    const limit = parseOptionalIntQuery(c.req.query("limit"), "invalid_limit");
    const offset = parseOptionalIntQuery(c.req.query("offset"), "invalid_offset");
    const result = await listReimbursements(actorOf(c), {
      space_id: spaceId,
      ...(c.req.query("status") !== undefined ? { status: c.req.query("status") } : {}),
      ...(c.req.query("claimant_user_id") !== undefined
        ? { claimant_user_id: c.req.query("claimant_user_id") }
        : {}),
      ...(claimExcessFlagged !== undefined ? { claim_excess_flagged: claimExcessFlagged } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
    return c.json(result);
  });

  app.get("/api/spaces/:spaceId/reimbursements/:reimbursementId", async (c) => {
    const result = await getReimbursement(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("reimbursementId"),
    );
    return c.json(result);
  });

  app.post("/api/spaces/:spaceId/reimbursements", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    const result = await createReimbursement(actorOf(c), { ...body, space_id: spaceId });
    return c.json(result, 201);
  });

  app.patch("/api/spaces/:spaceId/reimbursements/:reimbursementId", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const reimbursementId = c.req.param("reimbursementId");
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    if (body.reimbursement_id !== undefined && body.reimbursement_id !== reimbursementId) {
      throw new AuthError(400, "invalid_reimbursement_id");
    }
    const result = await updateReimbursement(actorOf(c), reimbursementId, {
      ...body,
      space_id: spaceId,
    });
    return c.json(result);
  });

  app.delete("/api/spaces/:spaceId/reimbursements/:reimbursementId", async (c) => {
    const expectedVersion = parseOptionalIntQuery(
      c.req.query("expected_version"),
      "invalid_expected_version",
    );
    const result = await deleteReimbursement(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("reimbursementId"),
      expectedVersion,
    );
    if (result.audit_retained) {
      return c.json(result, 200);
    }
    return c.body(null, 204);
  });

  app.post("/api/spaces/:spaceId/reimbursements/:reimbursementId/cancel", async (c) => {
    const body = await parseOptionalJsonObject(c);
    assertOnlyOptionalKeys(body, ["expected_version"]);
    const result = await cancelReimbursement(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("reimbursementId"),
      body.expected_version,
    );
    return c.json(result);
  });

  app.post("/api/spaces/:spaceId/reimbursements/:reimbursementId/submit", async (c) => {
    const body = await parseOptionalJsonObject(c);
    assertOnlyOptionalKeys(body, ["expected_version"]);
    const result = await submitReimbursement(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("reimbursementId"),
      body.expected_version,
    );
    return c.json(result);
  });

  app.post("/api/spaces/:spaceId/reimbursements/:reimbursementId/return-to-draft", async (c) => {
    const body = await parseOptionalJsonObject(c);
    assertOnlyOptionalKeys(body, ["expected_version"]);
    const result = await returnReimbursementToDraft(
      actorOf(c),
      c.req.param("spaceId"),
      c.req.param("reimbursementId"),
      body.expected_version,
    );
    return c.json(result);
  });

  app.post("/api/spaces/:spaceId/reimbursements/:reimbursementId/payouts", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const reimbursementId = c.req.param("reimbursementId");
    const headerKey = c.req.header("Idempotency-Key")?.trim();
    if (headerKey) {
      if (body.idempotency_key !== undefined && body.idempotency_key !== headerKey) {
        throw new AuthError(400, "invalid_idempotency_key");
      }
      if (body.idempotency_key === undefined) {
        body.idempotency_key = headerKey;
      }
    }
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    if (body.reimbursement_id !== undefined && body.reimbursement_id !== reimbursementId) {
      throw new AuthError(400, "invalid_reimbursement_id");
    }
    const result = await recordReimbursementPayout(actorOf(c), {
      ...body,
      space_id: spaceId,
      reimbursement_id: reimbursementId,
    });
    return c.json(result, result.idempotent_replay ? 200 : 201);
  });

  app.post("/api/spaces/:spaceId/reimbursements/:reimbursementId/adjustments", async (c) => {
    const body = await parseJsonObject(c);
    const spaceId = c.req.param("spaceId");
    const reimbursementId = c.req.param("reimbursementId");
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    if (body.reimbursement_id !== undefined && body.reimbursement_id !== reimbursementId) {
      throw new AuthError(400, "invalid_reimbursement_id");
    }
    const result = await recordReimbursementAdjustment(actorOf(c), {
      ...body,
      space_id: spaceId,
      reimbursement_id: reimbursementId,
    });
    return c.json(result, 201);
  });

  app.post(
    "/api/spaces/:spaceId/reimbursements/:reimbursementId/adjustments/:adjustmentId/cancel",
    async (c) => {
      const body = await parseOptionalJsonObject(c);
      assertOnlyOptionalKeys(body, ["expected_version"]);
      const result = await cancelReimbursementAdjustment(actorOf(c), {
        space_id: c.req.param("spaceId"),
        reimbursement_id: c.req.param("reimbursementId"),
        adjustment_id: c.req.param("adjustmentId"),
        ...(body.expected_version !== undefined ? { expected_version: body.expected_version } : {}),
      });
      return c.json(result);
    },
  );

  app.get("/api/spaces/:spaceId/review-queue", async (c) => {
    const spaceId = c.req.param("spaceId");
    const typeQuery = c.req.query("type");
    const result = await listReviewQueue(actorOf(c), {
      space_id: spaceId,
      ...(typeQuery !== undefined ? { type: typeQuery } : {}),
    });
    return c.json(c.req.query("sources") === "1" ? await reviewSources(c.env.DB, result) : result);
  });

  app.get("/api/spaces/:spaceId/review-queue/history", async (c) =>
    c.json(await reviewHistory(actorOf(c), c.req.param("spaceId"), c.req.query("before"))));

  app.get("/api/spaces/:spaceId/review-queue/target", async (c) =>
    c.json(await refundTarget(actorOf(c), c.req.param("spaceId"), c.req.query("order_item_id"))));

  app.post("/api/spaces/:spaceId/review-queue/confirm", async (c) => {
    const body = withIdempotencyHeader(c, await parseJsonObject(c));
    return c.json(await applyReview(actorOf(c), c.req.param("spaceId"), body));
  });

  app.post("/api/spaces/:spaceId/review-queue/resolve", async (c) => {
    const body = withIdempotencyHeader(c, await parseJsonObject(c));
    const spaceId = c.req.param("spaceId");
    if (body.space_id !== undefined && body.space_id !== spaceId) {
      throw new AuthError(400, "invalid_space_id");
    }
    const result = await resolveReviewItem(actorOf(c), {
      ...body,
      space_id: spaceId,
    });
    return c.json(result);
  });
}
