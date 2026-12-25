import { describe, expect, it } from "vitest";
import { createTestSeam } from "./helpers/seam";

describe("GET /healthz and static console shell", () => {
  it("returns 200 OK with SQLite status and deterministic FakeClock timestamp", async () => {
    const seam = await createTestSeam({
      initialTime: "2026-06-15T16:30:00.123Z",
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
    seam.db.run("INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)", seam.clock.nowIso());

    const secondRes = await seam.fetch("/healthz");
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      status: "ok",
      database: "ok",
      initialized: true,
      timestamp: "2026-06-15T16:31:30.123Z",
    });
  });

  it("returns 503 when SQLite schema is missing or unavailable without leaking internals", async () => {
    const seam = await createTestSeam({
      initialTime: "2026-06-15T16:30:00.000Z",
      applyMigrations: false,
    });

    const res = await seam.fetch("/healthz");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      status: "error",
      database: "unavailable",
      timestamp: "2026-06-15T16:30:00.000Z",
    });
  });

  it("serves static HTML entry at root when ASSETS handler is present", async () => {
    const seam = await createTestSeam();
    const res = await seam.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<title>Ledger");
  });

  it("serves fallback HTML at root when ASSETS handler is absent", async () => {
    const seam = await createTestSeam({
      envOverrides: { ASSETS: undefined },
    });

    const res = await seam.fetch("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("<title>Ledger</title>");
  });

  it("does not allow static assets to swallow reserved API/MCP/OAuth routes", async () => {
    const seam = await createTestSeam();

    for (const path of [
      "/api/not-implemented",
      "/mcp/not-implemented",
      "/oauth/not-implemented",
      "/.well-known/not-implemented",
    ]) {
      const res = await seam.fetch(path);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });
});
