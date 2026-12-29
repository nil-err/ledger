import type { Hono } from "hono";
import { recordSecurityEvent } from "../auth/audit";
import { assertLiveWebSession, AuthError } from "../auth/identity";
import { assertPatActive, DRAFT_SCOPE, INGEST_SCOPE } from "../auth/pat";
import { patOnlyMiddleware } from "../auth/pat-middleware";
import { input, type WebContext, type WebEnv } from "../auth/routes";
import type { AppDeps } from "../env";
import { mailBase } from "../letterroost-url";
import type { ActorContext } from "./dictionaries";
import { createImportBatch, importOriginal, ingestImportChunk, manageImportBatch } from "./import-batches";

export function registerImportRoutes(app: Hono<WebEnv>, { clock }: AppDeps) {
  const patPath = "/api/imports/batches";
  const upload = patOnlyMiddleware(clock, { allowDraft: true, allowIngest: true });

  function actor(c: WebContext, pat: boolean): ActorContext {
    if (pat) {
      const principal = c.get("patPrincipal")!;
      return {
        db: c.env.DB,
        clock,
        userId: principal.userId,
        credentialNamespace: "pat",
        assertCredential: () => assertPatActive(c.env.DB, principal.credentialId, principal.userId, clock.nowIso()),
      };
    }
    const session = c.get("session");
    return {
      db: c.env.DB,
      clock,
      userId: session.user.id,
      credentialNamespace: "web",
      assertCredential: () => assertLiveWebSession(c.env.DB, clock, session.id, session.user.id),
    };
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
    if (
      (c.req.queries("space_id")?.length ?? 0) > 1 ||
      (spaceId !== undefined && body.space_id !== undefined && spaceId !== body.space_id)
    ) {
      throw new AuthError(400, "invalid_space_id");
    }
    const principal = c.get("patPrincipal")!;
    const draftPatId = principal.scopes.includes(DRAFT_SCOPE) ? principal.credentialId : null;
    const isIngestPat = principal.scopes.includes(INGEST_SCOPE);
    const resolvedSpaceId = spaceId ?? body.space_id;
    if ((draftPatId || isIngestPat) && typeof resolvedSpaceId !== "string") {
      throw new AuthError(400, "invalid_space_id");
    }
    if (isIngestPat && principal.boundSpaceId !== resolvedSpaceId) {
      throw new AuthError(403, "space_access_required");
    }
    return { args: { ...body, space_id: resolvedSpaceId } as Record<string, unknown>, draftPatId };
  }

  app.post(patPath, upload, async (c) => {
    const { args, draftPatId } = await uploadInput(c);
    if (
      draftPatId &&
      args.source_layer === "bank_statement" &&
      (!c.env.PUBLIC_ORIGIN || args.origin !== c.env.PUBLIC_ORIGIN || args.origin !== new URL(c.req.url).origin)
    ) {
      throw new AuthError(403, "invalid_origin");
    }
    const ingest = c.get("patPrincipal")!.scopes.includes(INGEST_SCOPE);
    return c.json(createImportBatch(actor(c, true), args, draftPatId, c.req.header("Idempotency-Key"), ingest), 201);
  });

  app.post(patPath + "/:batchId/chunks", upload, async (c) => {
    const { args, draftPatId } = await uploadInput(c);
    return c.json(ingestImportChunk(actor(c, true), c.req.param("batchId")!, args, draftPatId, c.env.OBJECTS));
  });

  app.put(patPath + "/:batchId/original", upload, async (c) => {
    const principal = c.get("patPrincipal")!;
    if (c.req.queries("space_id")?.length !== 1) throw new AuthError(400, "invalid_space_id");
    const spaceId = c.req.query("space_id")!;
    if (principal.scopes.includes(INGEST_SCOPE) && principal.boundSpaceId !== spaceId) {
      throw new AuthError(403, "space_access_required");
    }
    return importOriginal(actor(c, true), c.env.OBJECTS, spaceId, c.req.param("batchId")!, {
      request: c.req.raw,
      draftPatId: principal.scopes.includes(DRAFT_SCOPE) ? principal.credentialId : null,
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

  app.post(web, async (c) =>
    c.json(createImportBatch(actor(c, false), await webInput(c), null, c.req.header("Idempotency-Key")), 201),
  );
  app.put(web + "/:batchId/original", async (c) =>
    importOriginal(actor(c, false), c.env.OBJECTS, c.req.param("spaceId")!, c.req.param("batchId")!, {
      request: c.req.raw,
      draftPatId: null,
    }),
  );
  app.post(web + "/:batchId/chunks", async (c) =>
    c.json(ingestImportChunk(actor(c, false), c.req.param("batchId")!, await webInput(c), null, c.env.OBJECTS)),
  );

  // Draft-only and imports:ingest credentials cannot read originals, list, review, commit, or roll back.
  app.use("/api/imports/*", patOnlyMiddleware(clock));
  // Hard boundary: formal import commit is strictly restricted to manual Web Session confirmation.
  app.post(patPath + "/:batchId/commit", () => {
    throw new AuthError(403, "web_session_required");
  });
  for (const [path, pat] of [
    [patPath, true],
    [web, false],
  ] as const) {
    const spaceId = (c: WebContext) => (pat ? c.req.query("space_id") : c.req.param("spaceId"));
    app.get(path, (c) =>
      c.json(
        manageImportBatch(actor(c, pat), {
          action: "list",
          space_id: spaceId(c),
          ...readArgs(c),
        }),
      ),
    );
    app.get(path + "/:batchId", (c) =>
      c.json(
        manageImportBatch(actor(c, pat), {
          action: "preview",
          space_id: spaceId(c),
          batch_id: c.req.param("batchId"),
        }),
      ),
    );
    app.get(path + "/:batchId/original", (c) =>
      importOriginal(actor(c, pat), c.env.OBJECTS, spaceId(c)!, c.req.param("batchId")!),
    );
    app.get(path + "/:batchId/records", (c) => {
      const records = manageImportBatch(actor(c, pat), {
        action: "list_records",
        space_id: spaceId(c),
        batch_id: c.req.param("batchId"),
        ...readArgs(c),
      });
      return c.json(pat ? records : { ...records, letterroost_base_url: mailBase(c.env.LETTERROOST_BASE_URL) });
    });
    const actions = pat ? (["rollback"] as const) : (["commit", "rollback"] as const);
    for (const action of actions) {
      app.post(path + "/:batchId/" + action, async (c) => {
        const body = (await c.req.text()).trim() ? await input(c) : {};
        const selected = spaceId(c);
        if (
          Object.keys(body).some((key) => key !== "batch_size" && key !== "space_id") ||
          (selected !== undefined && body.space_id !== undefined && body.space_id !== selected)
        ) {
          throw new AuthError(400, "invalid_arguments");
        }
        const result = manageImportBatch(
          actor(c, pat),
          {
            action,
            space_id: selected ?? body.space_id,
            batch_id: c.req.param("batchId"),
            batch_size: body.batch_size,
          },
          c.env.OBJECTS,
        );
        // Mobile sessions share the `web` idempotency namespace; record the real channel separately.
        const session = pat ? undefined : c.get("session");
        recordSecurityEvent(c.env.DB, clock, {
          ...(session
            ? { actorKind: session.kind, actorId: session.user.id, sessionId: session.id }
            : { actorKind: "pat" as const, actorId: c.get("patPrincipal")?.userId ?? null }),
          event: "import_" + action,
          targetType: "import_batch",
          targetId: c.req.param("batchId"),
          outcome: "ok",
          userAgent: c.req.header("User-Agent") ?? null,
        });
        return c.json(result);
      });
    }
  }
}
