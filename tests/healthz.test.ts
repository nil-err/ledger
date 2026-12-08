import { reset } from "cloudflare:test";
import { exports as workerExports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { createTestSeam } from "./helpers/seam";

describe("GET /healthz and static console shell", () => {
  afterEach(async () => {
    await reset();
  });

  it("returns 200 OK with D1 status and deterministic FakeClock timestamp", async () => {
    const seam = await createTestSeam({
      initialTime: "2026-06-15T16:30:00.123Z",
      upToPrefix: "0001",
    });

    const firstRes = await seam.fetch("/healthz");
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("cache-control")).toBe("no-store");
    expect(await firstRes.json()).toEqual({
      status: "ok",
      database: "ok",
      initialized: false,
      timestamp: "2026-06-15T16:30:00.123Z",
    });

    seam.clock.advanceBySeconds(90);
    await seam.db
      .prepare("INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)")
      .bind(seam.clock.nowIso())
      .run();

    const secondRes = await seam.fetch("/healthz");
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      status: "ok",
      database: "ok",
      initialized: true,
      timestamp: "2026-06-15T16:31:30.123Z",
    });
  });

  it("returns 503 when D1 schema is missing or unavailable without leaking internals", async () => {
    const seam = await createTestSeam({
      initialTime: "2026-06-15T16:30:00.000Z",
      applyMigrations: false,
    });

    const res = await seam.fetch("/healthz");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      status: "error",
      database: "unavailable",
      timestamp: "2026-06-15T16:30:00.000Z",
    });
  });

  it("serves the minimal static HTML entry at root via Workers Static Assets", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    const res = await seam.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<title>Ledger");
    expect(html).toContain("GET /healthz");
  });

  it("serves fallback HTML at root when ASSETS binding is absent", async () => {
    const seam = await createTestSeam({
      upToPrefix: "0001",
      envOverrides: { ASSETS: undefined as unknown as Fetcher },
    });

    const res = await seam.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("<title>Ledger</title>");
  });

  it("does not allow static assets to swallow reserved API/MCP/OAuth routes", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    for (const path of ["/api/not-implemented", "/mcp/not-implemented", "/oauth/authorize", "/.well-known/oauth-protected-resource"]) {
      const res = await seam.fetch(path);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  it("exposes default Worker entrypoint serving /healthz and / end-to-end", async () => {
    await createTestSeam({ upToPrefix: "0001" });

    const healthRes = await workerExports.default.fetch("https://ledger.example.com/healthz");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      status: string;
      database: string;
      initialized: boolean;
      timestamp: string;
    };
    expect(body.status).toBe("ok");
    expect(body.database).toBe("ok");
    expect(body.initialized).toBe(false);
    expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const rootRes = await workerExports.default.fetch("https://ledger.example.com/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
  });
});
