import type { Hono } from "hono";
import { AuthError, LIVE_WEB_SESSION } from "../auth/identity";
import { patOnlyMiddleware } from "../auth/pat-middleware";
import { patWriteGuard } from "../auth/pat";
import { input, type WebContext, type WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { batchGuardStatement } from "../platform/d1";
import type { ActorContext } from "./dictionaries";
import { createImportBatch, ingestImportChunk, manageImportBatch } from "./import-batches";

export function registerImportRoutes(app: Hono<WebEnv>, { clock }: AppDeps) {
  const patPath = "/api/imports/batches";
  app.use("/api/imports/*", patOnlyMiddleware(clock));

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
  app.post(patPath, async (c) => c.json(await createImportBatch(actor(c, true), await input(c)), 201));
  app.post(patPath + "/:batchId/chunks", async (c) => {
    const body = await input(c);
    const spaceId = c.req.query("space_id");
    if (spaceId !== undefined && body.space_id !== undefined && spaceId !== body.space_id) {
      throw new AuthError(400, "invalid_space_id");
    }
    return c.json(await ingestImportChunk(actor(c, true), c.req.param("batchId")!, {
      ...body, space_id: spaceId ?? body.space_id,
    }));
  });
  for (const [path, pat] of [[patPath, true], ["/api/spaces/:spaceId/import-batches", false]] as const) {
    const spaceId = (c: WebContext) => pat ? c.req.query("space_id") : c.req.param("spaceId");
    app.get(path, async (c) => c.json(await manageImportBatch(actor(c, pat), {
      action: "list", space_id: spaceId(c), ...readArgs(c),
    })));
    app.get(path + "/:batchId", async (c) => c.json(await manageImportBatch(actor(c, pat), {
      action: "preview", space_id: spaceId(c), batch_id: c.req.param("batchId"),
    })));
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
