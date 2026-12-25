import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { assertKeys, optionalText, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";

export interface ImportMappingProfile {
  readonly space_id: string;
  readonly source_platform: string;
  readonly source_account_id: string;
  readonly mapping: Record<string, unknown>;
  readonly updated_by_user_id: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ProfileRow {
  space_id: string;
  source_platform: string;
  source_account_id: string;
  mapping_json: string;
  updated_by_user_id: string;
  created_at: string;
  updated_at: string;
}

const SECRET_KEY_RE = /(?:password|passphrase|secret|token|cookie|private[_-]?key|密码)/i;
const MAX_MAPPING_JSON_BYTES = 256 * 1024;

function assertSafeMappingValue(value: unknown): void {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      for (const child of item) stack.push(child);
      continue;
    }
    for (const [key, child] of Object.entries(item as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) {
        throw new AuthError(400, "invalid_mapping_profile");
      }
      if (child && typeof child === "object") stack.push(child);
    }
  }
}

function toProfile(row: ProfileRow): ImportMappingProfile {
  return {
    space_id: row.space_id,
    source_platform: row.source_platform,
    source_account_id: row.source_account_id,
    mapping: JSON.parse(row.mapping_json) as Record<string, unknown>,
    updated_by_user_id: row.updated_by_user_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listImportMappingProfiles(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  filters: { sourcePlatform?: unknown; sourceAccountId?: unknown } = {},
): { space_id: string; profiles: ImportMappingProfile[] } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const platform = optionalText(filters.sourcePlatform, "source_platform", 64);
  const account = optionalText(filters.sourceAccountId, "source_account_id", 128);

  const rows = ctx.db.all<ProfileRow>(
    `SELECT space_id, source_platform, source_account_id, mapping_json, updated_by_user_id, created_at, updated_at
     FROM import_mapping_profiles
     WHERE space_id = ?
       AND (? IS NULL OR source_platform = ?)
       AND (? IS NULL OR source_account_id = ?)
     ORDER BY source_platform ASC, source_account_id ASC`,
    space.id,
    platform,
    platform,
    account,
    account,
  );
  return {
    space_id: space.id,
    profiles: rows.map(toProfile),
  };
}

export function upsertImportMappingProfile(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
): { space_id: string; profile: ImportMappingProfile } {
  assertKeys(input, ["space_id", "source_platform", "source_account_id", "mapping"]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const sourcePlatform = readText(input.source_platform, "source_platform", 64);
  const sourceAccountId = readText(input.source_account_id, "source_account_id", 128);
  const mapping = input.mapping;
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    throw new AuthError(400, "invalid_mapping_profile");
  }
  assertSafeMappingValue(mapping);
  const serialized = JSON.stringify(mapping);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MAPPING_JSON_BYTES) {
    throw new AuthError(400, "invalid_mapping_profile");
  }

  const nowIso = ctx.clock.nowIso();
  const saved = ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    ctx.db.run(
      `INSERT INTO import_mapping_profiles (
         space_id, source_platform, source_account_id, mapping_json, updated_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_id, source_platform, source_account_id) DO UPDATE SET
         mapping_json = excluded.mapping_json,
         updated_by_user_id = excluded.updated_by_user_id,
         updated_at = excluded.updated_at`,
      space.id,
      sourcePlatform,
      sourceAccountId,
      serialized,
      ctx.userId,
      nowIso,
      nowIso,
    );
    return ctx.db.get<ProfileRow>(
      `SELECT space_id, source_platform, source_account_id, mapping_json, updated_by_user_id, created_at, updated_at
       FROM import_mapping_profiles
       WHERE space_id = ? AND source_platform = ? AND source_account_id = ?`,
      space.id,
      sourcePlatform,
      sourceAccountId,
    )!;
  });

  return {
    space_id: space.id,
    profile: toProfile(saved),
  };
}

export function deleteImportMappingProfile(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  sourcePlatformRaw: unknown,
  sourceAccountIdRaw: unknown,
): { space_id: string } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const sourcePlatform = readText(sourcePlatformRaw, "source_platform", 64);
  const sourceAccountId = readText(sourceAccountIdRaw, "source_account_id", 128);

  ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const res = ctx.db.run(
      `DELETE FROM import_mapping_profiles
       WHERE space_id = ? AND source_platform = ? AND source_account_id = ?`,
      space.id,
      sourcePlatform,
      sourceAccountId,
    );
    if (res.changes !== 1) throw new AuthError(404, "import_mapping_not_found");
  });

  return { space_id: space.id };
}
