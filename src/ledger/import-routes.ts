import type { Hono } from "hono";
import { AuthError, LIVE_WEB_SESSION } from "../auth/identity";
import { patOnlyMiddleware } from "../auth/pat-middleware";
import { DRAFT_SCOPE, patWriteGuard } from "../auth/pat";
import { input, type WebContext, type WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { batchGuardStatement } from "../platform/d1";
import type { ActorContext } from "./dictionaries";
import { originalStorage } from "./import-storage";
import { createImportBatch, importOriginal, ingestImportChunk, manageImportBatch } from "./import-batches";

export function registerImportRoutes(app: Hono<WebEnv>, { clock, objectStorage }: AppDeps) {
  const patPath = "/api/imports/batches";
  const upload = patOnlyMiddleware(clock, true);

  function actor(c: WebContext, pat: boolean): ActorContext {
    if (pat) {
      const principal = c.get("patPrincipal")!;
      return { db: c.env.DB, clock, userId: principal.userId, credentialNamespace: "pat",
        credentialGuard: () => patWriteGuard(c.env.DB, principal.credentialId, principal.userId, clock.nowIso()) };
    }
    const session = c.get("session");
    return { db: c.env.DB, clock, userId: session.user.id, credentialNamespace: "web",
      credentialGuard: () => batchGuardStatement(c.env.DB,
        `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ?)`,
        [clock.nowIso(), session.id, session.user.id]) };
  }
  function readArgs(c: WebContext) {
    const { limit, offset, disposition } = c.req.query();
    return {
      ...(limit === undefined ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : NaN }),
      ...(offset === undefined ? {} : { offset: /^\d+$/.test(offset) ? Number(offset) : NaN }),
      ...(disposition === undefined ? {} : { disposition }),
    };
  }
  async function uploadInput(c: WebContext) {
    const body = await input(c);
    const spaceId = c.req.query("space_id");
    if ((c.req.queries("space_id")?.length ?? 0) > 1 ||
        (spaceId !== undefined && body.space_id !== undefined && spaceId !== body.space_id)) {
      throw new AuthError(400, "invalid_space_id");
    }
    const principal = c.get("patPrincipal")!;
    const draftPatId = principal.scopes.includes(DRAFT_SCOPE) ? principal.credentialId : null;
    if (draftPatId && typeof (spaceId ?? body.space_id) !== "string") throw new AuthError(400, "invalid_space_id");
    return { args: { ...body, space_id: spaceId ?? body.space_id } as Record<string, unknown>, draftPatId };
  }
  app.post(patPath, upload, async (c) => {
    const { args, draftPatId } = await uploadInput(c);
    if (draftPatId && args.source_layer === "bank_statement" &&
        (!c.env.PUBLIC_ORIGIN || args.origin !== c.env.PUBLIC_ORIGIN || args.origin !== new URL(c.req.url).origin)) {
      throw new AuthError(403, "invalid_origin");
    }
    return c.json(await createImportBatch(actor(c, true), args, draftPatId, c.req.header("Idempotency-Key")), 201);
  });
  app.post(patPath + "/:batchId/chunks", upload, async (c) => {
    const { args, draftPatId } = await uploadInput(c);
    return c.json(await ingestImportChunk(actor(c, true), c.req.param("batchId")!, args, draftPatId));
  });
  app.put(patPath + "/:batchId/original", upload, async c => {
    const principal = c.get("patPrincipal")!;
    if (c.req.queries("space_id")?.length !== 1) throw new AuthError(400, "invalid_space_id");
    return importOriginal(actor(c, true), originalStorage(c.env, objectStorage), c.req.query("space_id")!, c.req.param("batchId")!, {
      request: c.req.raw, draftPatId: principal.scopes.includes(DRAFT_SCOPE) ? principal.credentialId : null,
    });
  });
  const web = "/api/spaces/:spaceId/import-batches";
  async function webInput(c: WebContext) {
    const body = await input(c);
    const space_id = c.req.param("spaceId")!;
    if (body.space_id !== undefined && body.space_id !== space_id) throw new AuthError(400, "invalid_space_id");
    if (body.origin !== undefined && body.origin !== c.env.PUBLIC_ORIGIN) throw new AuthError(403, "invalid_origin");
    return { ...body, space_id };
  }
  app.post(web, async c => c.json(await createImportBatch(actor(c, false), await webInput(c), null,
    c.req.header("Idempotency-Key")), 201));
  app.put(web + "/:batchId/original", async c => importOriginal(actor(c, false), originalStorage(c.env, objectStorage),
    c.req.param("spaceId")!, c.req.param("batchId")!, { request: c.req.raw, draftPatId: null }));
  app.post(web + "/:batchId/chunks", async c => c.json(await ingestImportChunk(actor(c, false),
    c.req.param("batchId")!, await webInput(c), null)));
  // Draft-only credentials cannot read originals, review or commit.
  app.use("/api/imports/*", patOnlyMiddleware(clock));
  for (const [path, pat] of [[patPath, true], [web, false]] as const) {
    const spaceId = (c: WebContext) => pat ? c.req.query("space_id") : c.req.param("spaceId");
    app.get(path, async (c) => c.json(await manageImportBatch(actor(c, pat), {
      action: "list", space_id: spaceId(c), ...readArgs(c),
    })));
    app.get(path + "/:batchId", async (c) => c.json(await manageImportBatch(actor(c, pat), {
      action: "preview", space_id: spaceId(c), batch_id: c.req.param("batchId"),
    })));
    app.get(path + "/:batchId/original", async c => importOriginal(actor(c, pat), originalStorage(c.env, objectStorage),
      spaceId(c)!, c.req.param("batchId")!));
    app.get(path + "/:batchId/records", async (c) => c.json(await manageImportBatch(actor(c, pat), {
      action: "list_records", space_id: spaceId(c), batch_id: c.req.param("batchId"), ...readArgs(c),
    })));
    for (const action of ["commit", "rollback"] as const) {
      app.post(path + "/:batchId/" + action, async (c) => {
        const body = (await c.req.text()).trim() ? await input(c) : {};
        const selected = spaceId(c);
        if (Object.keys(body).some((key) => key !== "batch_size" && key !== "space_id") ||
          (selected !== undefined && body.space_id !== undefined && body.space_id !== selected)) {
          throw new AuthError(400, "invalid_arguments");
        }
        return c.json(await manageImportBatch(actor(c, pat), {
          action, space_id: selected ?? body.space_id, batch_id: c.req.param("batchId"), batch_size: body.batch_size,
        }));
      });
    }
  }
}
