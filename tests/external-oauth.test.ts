import { env as workerEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderOAuth } from "../src/auth/external-oauth";
import type { LedgerEnv } from "../src/env";
import { FakeClock } from "../src/platform/clock";

const GITHUB_REDIRECT_URI = "https://ledger.example.com/oauth/external/github/callback";
const GOOGLE_REDIRECT_URI = "https://ledger.example.com/oauth/external/google/callback";

interface RecordedFetch {
  readonly request: Request;
  readonly init: RequestInit | undefined;
  readonly bodyText: string;
}

function oauthEnv(overrides: Partial<LedgerEnv> = {}): LedgerEnv {
  return {
    DB: workerEnv.DB,
    PUBLIC_ORIGIN: "https://ledger.example.com",
    OAUTH_GITHUB_ENABLED: "true",
    GITHUB_OAUTH_CLIENT_ID: "demo-github-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "demo-github-client-secret",
    OAUTH_GOOGLE_ENABLED: "true",
    GOOGLE_OAUTH_CLIENT_ID: "demo-google-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "demo-google-client-secret",
    ...overrides,
  };
}

function stubWorkerFetch(
  handler: (request: Request, init: RequestInit | undefined, callIndex: number) => Response | Promise<Response>,
) {
  const calls: RecordedFetch[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // Construct a real workerd Request so invalid RequestInit options (such as redirect: "error")
    // fail here identically to Cloudflare Workers production runtime.
    const request = new Request(input, init);
    const bodyText = request.method === "GET" || request.method === "HEAD" ? "" : await request.clone().text();
    const callIndex = calls.length;
    calls.push({ request, init, bodyText });
    return handler(request, init, callIndex);
  });
  return { calls, spy };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ProviderOAuth in workerd runtime", () => {
  it.each([
    { label: "non-empty string", name: "Demo User", expectedDisplayName: "Demo User" },
    { label: "padded string", name: "  Demo User  ", expectedDisplayName: "Demo User" },
    { label: "null", name: null, expectedDisplayName: "demo-login" },
    { label: "whitespace only", name: "   ", expectedDisplayName: "demo-login" },
  ])("exchanges GitHub code and resolves displayName when user.name is $label", async ({ name, expectedDisplayName }) => {
    const { calls } = stubWorkerFetch((request) => {
      if (request.url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "demo-access-token", token_type: "bearer" });
      }
      if (request.url === "https://api.github.com/user") {
        return Response.json({ id: 123456, login: "demo-login", name });
      }
      throw new Error("Unexpected outbound URL: " + request.url);
    });

    const oauth = new ProviderOAuth(new FakeClock("2026-06-15T16:30:00.000Z"));
    const identity = await oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "demo-auth-code",
      codeVerifier: "demo-pkce-verifier",
    });

    expect(identity).toEqual({
      subject: "123456",
      displayName: expectedDisplayName,
      nonce: null,
    });

    expect(calls).toHaveLength(2);

    const tokenCall = calls[0]!;
    expect(tokenCall.request.url).toBe("https://github.com/login/oauth/access_token");
    expect(tokenCall.request.method).toBe("POST");
    expect(tokenCall.init?.redirect).toBe("manual");
    expect(tokenCall.request.redirect).toBe("manual");
    expect(tokenCall.request.headers.get("Accept")).toBe("application/json");
    expect(tokenCall.request.headers.get("User-Agent")).toBe("ledger");
    expect(Object.fromEntries(new URLSearchParams(tokenCall.bodyText).entries())).toEqual({
      client_id: "demo-github-client-id",
      client_secret: "demo-github-client-secret",
      code: "demo-auth-code",
      code_verifier: "demo-pkce-verifier",
      redirect_uri: GITHUB_REDIRECT_URI,
      grant_type: "authorization_code",
    });

    const userCall = calls[1]!;
    expect(userCall.request.url).toBe("https://api.github.com/user");
    expect(userCall.request.method).toBe("GET");
    expect(userCall.init?.redirect).toBe("manual");
    expect(userCall.request.redirect).toBe("manual");
    expect(userCall.request.headers.get("Authorization")).toBe("Bearer demo-access-token");
    expect(userCall.request.headers.get("Accept")).toBe("application/vnd.github+json");
    expect(userCall.request.headers.get("User-Agent")).toBe("ledger");
  });

  it("rejects 302 redirect responses from token and user endpoints without following them", async () => {
    const tokenRedirect = stubWorkerFetch(() =>
      new Response(null, { status: 302, headers: { Location: "https://redirect.example.com/token" } }),
    );
    const oauth = new ProviderOAuth(new FakeClock("2026-06-15T16:30:00.000Z"));

    await expect(oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "demo-auth-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("OAuth provider rejected the request");
    expect(tokenRedirect.calls).toHaveLength(1);
    expect(tokenRedirect.calls[0]!.request.redirect).toBe("manual");

    vi.restoreAllMocks();

    const userRedirect = stubWorkerFetch((request) => {
      if (request.url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "demo-access-token" });
      }
      return new Response(null, { status: 302, headers: { Location: "https://redirect.example.com/user" } });
    });

    await expect(oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "demo-auth-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("OAuth provider rejected the request");
    expect(userRedirect.calls).toHaveLength(2);
    expect(userRedirect.calls[1]!.request.redirect).toBe("manual");
  });

  it("rejects 200 responses missing access_token and 500 responses from provider", async () => {
    const missingToken = stubWorkerFetch(() =>
      Response.json({
        error: "bad_verification_code",
        error_description: "The code passed is incorrect or expired.",
      }),
    );
    const oauth = new ProviderOAuth(new FakeClock("2026-06-15T16:30:00.000Z"));

    await expect(oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "expired-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("Missing GitHub access token");
    expect(missingToken.calls).toHaveLength(1);

    vi.restoreAllMocks();

    const tokenServerError = stubWorkerFetch(() => new Response("upstream failure", { status: 500 }));
    await expect(oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "demo-auth-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("OAuth provider rejected the request");
    expect(tokenServerError.calls).toHaveLength(1);

    vi.restoreAllMocks();

    const userServerError = stubWorkerFetch((request) => {
      if (request.url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "demo-access-token" });
      }
      return new Response("upstream failure", { status: 500 });
    });
    await expect(oauth.exchange(oauthEnv(), {
      provider: "github",
      redirectUri: GITHUB_REDIRECT_URI,
      code: "demo-auth-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("OAuth provider rejected the request");
    expect(userServerError.calls).toHaveLength(2);
  });

  it("uses redirect manual and User-Agent on Google token exchange and rejects 302/missing id_token", async () => {
    const googleRedirect = stubWorkerFetch(() =>
      new Response(null, { status: 302, headers: { Location: "https://redirect.example.com/google" } }),
    );
    const oauth = new ProviderOAuth(new FakeClock("2026-06-15T16:30:00.000Z"));

    await expect(oauth.exchange(oauthEnv(), {
      provider: "google",
      redirectUri: GOOGLE_REDIRECT_URI,
      code: "demo-google-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("OAuth provider rejected the request");

    expect(googleRedirect.calls).toHaveLength(1);
    const tokenCall = googleRedirect.calls[0]!;
    expect(tokenCall.request.url).toBe("https://oauth2.googleapis.com/token");
    expect(tokenCall.request.method).toBe("POST");
    expect(tokenCall.init?.redirect).toBe("manual");
    expect(tokenCall.request.redirect).toBe("manual");
    expect(tokenCall.request.headers.get("Accept")).toBe("application/json");
    expect(tokenCall.request.headers.get("User-Agent")).toBe("ledger");

    vi.restoreAllMocks();

    stubWorkerFetch(() => Response.json({ error: "invalid_grant" }));
    await expect(oauth.exchange(oauthEnv(), {
      provider: "google",
      redirectUri: GOOGLE_REDIRECT_URI,
      code: "demo-google-code",
      codeVerifier: "demo-pkce-verifier",
    })).rejects.toThrow("Missing Google ID token");
  });
});
