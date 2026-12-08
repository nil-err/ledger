import type { ExternalIdentity, ExternalOAuthPort, OAuthProvider } from "../../src/auth/external-oauth";
import type { LedgerEnv } from "../../src/env";
import { hashToken } from "../../src/auth/crypto";

export class FakeExternalOAuth implements ExternalOAuthPort {
  private readonly codes = new Map<string, { identity: ExternalIdentity; redirectUri: string; challenge: string }>();

  constructor(private readonly providers: OAuthProvider[] = ["github", "google"]) {}

  supports(_env: LedgerEnv, provider: OAuthProvider): boolean {
    return this.providers.includes(provider);
  }

  authorizationUrl(_env: LedgerEnv, request: Parameters<ExternalOAuthPort["authorizationUrl"]>[1]): string {
    const url = new URL("https://idp.example.com/authorize");
    url.searchParams.set("redirect_uri", request.redirectUri);
    url.searchParams.set("state", request.state);
    url.searchParams.set("code_challenge", request.codeChallenge);
    if (request.nonce) url.searchParams.set("nonce", request.nonce);
    return url.href;
  }

  authorize(location: string, subject: string, nonceOverride?: string): URL {
    const request = new URL(location);
    const redirectUri = request.searchParams.get("redirect_uri")!;
    const challenge = request.searchParams.get("code_challenge")!;
    const code = crypto.randomUUID();
    this.codes.set(code, {
      redirectUri, challenge,
      identity: { subject, displayName: subject, nonce: nonceOverride ?? request.searchParams.get("nonce") },
    });
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", request.searchParams.get("state")!);
    return callback;
  }

  async exchange(_env: LedgerEnv, request: Parameters<ExternalOAuthPort["exchange"]>[1]): Promise<ExternalIdentity> {
    const grant = this.codes.get(request.code);
    this.codes.delete(request.code);
    if (!grant || grant.redirectUri !== request.redirectUri || grant.challenge !== await hashToken(request.codeVerifier)) {
      throw new Error("Invalid FakeExternalOAuth grant");
    }
    return grant.identity;
  }
}
