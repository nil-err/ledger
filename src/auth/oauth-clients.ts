import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { AuthError } from "./identity";

export const OAUTH_GRANTS = ["authorization_code", "refresh_token"] as const;
export type OAuthGrant = (typeof OAUTH_GRANTS)[number];
const DAY_MS = 86_400_000;
const MAX_REDIRECT_URIS = 20;

interface ClientMetadata {
  client_name: string;
  redirect_uris: string[];
  grant_types: OAuthGrant[];
  response_types: "code"[];
  token_endpoint_auth_method: "none";
}

interface ClientRow {
  client_id: string;
  client_name: string;
  redirect_uris_json: string;
  grant_types_json: string;
  token_endpoint_auth_method: "none";
  registration_type: "dynamic" | "preregistered";
  created_at: string;
  last_used_at: string | null;
}

function clientFromRow({ redirect_uris_json, grant_types_json, ...row }: ClientRow) {
  return {
    ...row,
    redirect_uris: JSON.parse(redirect_uris_json) as ClientMetadata["redirect_uris"],
    grant_types: JSON.parse(grant_types_json) as ClientMetadata["grant_types"],
  };
}

function validRedirectUri(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^[\x21-\x7E]+$/.test(value) ||
    /[\\*#]/.test(value) ||
    /%(?![a-f\d]{2})/i.test(value)
  ) {
    return false;
  }
  const uri = URL.parse(value);
  if (!uri || !uri.hostname || uri.username || uri.password) return false;
  if (uri.protocol === "https:") return /^https:\/\/[^/@?]+(?:[/?]|$)/.test(value);
  return (
    uri.protocol === "http:" &&
    /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?]|$)/.test(value)
  );
}

function readMetadata(input: Record<string, unknown>): ClientMetadata {
  const redirects = input.redirect_uris;
  if (
    !Array.isArray(redirects) ||
    redirects.length < 1 ||
    redirects.length > MAX_REDIRECT_URIS ||
    !redirects.every(validRedirectUri) ||
    new Set(redirects).size !== redirects.length
  ) {
    throw new AuthError(400, "invalid_redirect_uri");
  }

  const name = input.client_name === undefined ? "OAuth Client" : input.client_name;
  const grants = input.grant_types === undefined ? [...OAUTH_GRANTS] : input.grant_types;
  const responses = input.response_types;
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 120 ||
    (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none") ||
    !Array.isArray(grants) ||
    !grants.length ||
    !grants.every((grant) => OAUTH_GRANTS.includes(grant)) ||
    new Set(grants).size !== grants.length
  ) {
    throw new AuthError(400, "invalid_client_metadata");
  }
  const responseTypes: "code"[] = grants.includes("authorization_code") ? ["code"] : [];
  if (
    responses !== undefined &&
    (!Array.isArray(responses) ||
      responses.length !== responseTypes.length ||
      !responses.every((type) => responseTypes.includes(type)))
  ) {
    throw new AuthError(400, "invalid_client_metadata");
  }
  return {
    client_name: name.trim(),
    redirect_uris: redirects,
    grant_types: grants,
    response_types: responseTypes,
    token_endpoint_auth_method: "none",
  };
}

const CLIENT_COLUMNS = `client_id, client_name, redirect_uris_json, grant_types_json,
  token_endpoint_auth_method, registration_type, created_at, last_used_at`;

export function findOAuthClient(db: LedgerDb, id: string) {
  const row = db.get<ClientRow>(`SELECT ${CLIENT_COLUMNS} FROM oauth_clients WHERE client_id = ?`, id);
  return row ? clientFromRow(row) : null;
}

export function listOAuthClients(db: LedgerDb) {
  const results = db.all<ClientRow>(`SELECT ${CLIENT_COLUMNS} FROM oauth_clients ORDER BY created_at, client_id`);
  return results.map(clientFromRow);
}

export function registerOAuthClient(
  db: LedgerDb,
  clock: ClockPort,
  input: Record<string, unknown>,
  dynamicLimit?: number,
) {
  const metadata = readMetadata(input);
  const clientId = crypto.randomUUID();
  const createdAt = clock.nowIso();
  const type = dynamicLimit === undefined ? "preregistered" : "dynamic";

  db.tx(() => {
    if (dynamicLimit !== undefined) {
      const count = db.value<number>(
        "SELECT count(*) AS n FROM oauth_clients WHERE registration_type = 'dynamic'",
        "n",
      ) ?? 0;
      if (count >= dynamicLimit) {
        throw new AuthError(409, "registration_capacity_reached");
      }
    }
    db.run(
      `INSERT INTO oauth_clients
         (client_id, client_name, redirect_uris_json, grant_types_json, registration_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      clientId,
      metadata.client_name,
      JSON.stringify(metadata.redirect_uris),
      JSON.stringify(metadata.grant_types),
      type,
      createdAt,
    );
  });

  return {
    ...metadata,
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
    registration_type: type,
  };
}

/** Run from the admin endpoint or the periodic self-hosted maintenance timer. */
export function cleanupOAuthCredentials(db: LedgerDb, clock: ClockPort) {
  const now = clock.nowMs();
  const nowIso = new Date(now).toISOString();
  const retentionCutoff = new Date(now - 7 * DAY_MS).toISOString();
  const idleCutoff = new Date(now - 30 * DAY_MS).toISOString();

  return db.tx(() => {
    const r0 = db.run(
      `UPDATE oauth_refresh_families AS f SET revoke_reason = 'expired',
        revoked_at = COALESCE((SELECT MAX(t.expires_at) FROM oauth_refresh_tokens t
          WHERE t.family_id = f.family_id), f.created_at)
       WHERE f.revoked_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM oauth_refresh_tokens t WHERE t.family_id = f.family_id AND t.consumed_at IS NULL
           AND t.revoked_at IS NULL AND t.expires_at > ?
       )`,
      nowIso,
    );
    const r1 = db.run(
      `DELETE FROM oauth_auth_codes WHERE (used_at IS NULL AND expires_at <= ?)
        OR (used_at <= ? AND issued_family_id IS NULL)
        OR (used_at <= ? AND issued_family_id IN (
          SELECT family_id FROM oauth_refresh_families WHERE revoked_at <= ?
        ))`,
      retentionCutoff,
      retentionCutoff,
      retentionCutoff,
      retentionCutoff,
    );
    db.run(
      `UPDATE oauth_refresh_tokens SET parent_token_id = NULL WHERE parent_token_id IS NOT NULL AND family_id IN
        (SELECT family_id FROM oauth_refresh_families WHERE revoked_at IS NOT NULL)`,
    );
    const r3 = db.run(
      `DELETE FROM oauth_refresh_tokens WHERE family_id IN
        (SELECT family_id FROM oauth_refresh_families WHERE revoked_at IS NOT NULL)`,
    );
    const r4 = db.run(
      `DELETE FROM oauth_refresh_families AS f WHERE f.revoked_at <= ?
        AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes c WHERE c.issued_family_id = f.family_id)`,
      retentionCutoff,
    );
    const r5 = db.run(
      `DELETE FROM oauth_clients AS c WHERE c.registration_type = 'dynamic'
        AND c.created_at < ? AND (c.last_used_at IS NULL OR c.last_used_at < ?)
        AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes a WHERE a.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens t WHERE t.client_id = c.client_id)
        AND NOT EXISTS (SELECT 1 FROM oauth_refresh_families f WHERE f.client_id = c.client_id)`,
      idleCutoff,
      idleCutoff,
    );

    return {
      revoked_expired_families: r0.changes,
      deleted_codes: r1.changes,
      deleted_tokens: r3.changes,
      deleted_families: r4.changes,
      deleted_clients: r5.changes,
    };
  });
}
