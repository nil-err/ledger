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
      includeArchived,
    });
    return c.json({ categories, tree });
  });

  app.post("/api/spaces/:spaceId/categories", async (c) => {
    const body = await parseJsonObject(c);
    const { category } = await createCategory(actorOf(c), c.req.param("spaceId"), body);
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
      body,
    );
    return c.json({ category });
  });

  app.delete("/api/spaces/:spaceId/categories/:categoryId", async (c) => {
    await deleteCategory(actorOf(c), c.req.param("spaceId"), c.req.param("categoryId"));
    return c.body(null, 204);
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
}
