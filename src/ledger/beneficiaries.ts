import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { batchGuardStatement } from "../platform/d1";
import { assertKeys, checkBillReferences, hasBillModel, optionalText, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";

type BeneficiaryRow = {
  id: string;
  space_id: string;
  name: string;
  linked_user_id: string | null;
  default_category_id: string | null;
  is_archived: number;
  created_at: string;
  updated_at: string;
};

const COLUMNS = "id, space_id, name, linked_user_id, default_category_id, is_archived, created_at, updated_at";
const MUTABLE_KEYS = ["name", "linked_user_id", "default_category_id", "is_archived"] as const;

function toBeneficiary(row: BeneficiaryRow) {
  return { ...row, is_archived: row.is_archived === 1 };
}

export async function listBeneficiaries(ctx: ActorContext, requestedSpaceId?: unknown, includeArchived = true) {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  if (!await hasBillModel(ctx.db)) return { space, beneficiaries: [] };
  const { results } = await ctx.db.prepare(
    `SELECT ${COLUMNS} FROM beneficiaries WHERE space_id = ? AND (? = 1 OR is_archived = 0)
     ORDER BY is_archived, name, id`,
  ).bind(space.id, Number(includeArchived)).all<BeneficiaryRow>();
  return { space, beneficiaries: results.map(toBeneficiary) };
}

export function createBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, input: Record<string, unknown>) {
  return writeBeneficiary(ctx, requestedSpaceId, input, null);
}

export function updateBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, id: string, input: Record<string, unknown>) {
  return writeBeneficiary(ctx, requestedSpaceId, input, readText(id, "beneficiary_id"));
}

async function writeBeneficiary(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
  id: string | null,
) {
  assertKeys(input, MUTABLE_KEYS);
  const { db, userId } = ctx;
  const space = await resolveActiveSpace(db, userId, requestedSpaceId);
  if (!await hasBillModel(db)) throw new AuthError(400, "beneficiaries_unavailable");
  const now = ctx.clock.nowIso();
  const values: Record<string, string | number | null> = {};
  if (!id || input.name !== undefined) values.name = readText(input.name, "beneficiary_name");
  if (!id || input.linked_user_id !== undefined) values.linked_user_id = optionalText(input.linked_user_id, "linked_user_id");
  if (!id || input.default_category_id !== undefined) {
    const categoryId = optionalText(input.default_category_id, "default_category_id");
    await checkBillReferences(db, space.id, { direction: "expense", categoryId });
    values.default_category_id = categoryId;
  }
  if (input.is_archived !== undefined && typeof input.is_archived !== "boolean") {
    throw new AuthError(400, "invalid_archive_flag");
  }
  if (!id || input.is_archived !== undefined) values.is_archived = Number(input.is_archived ?? false);
  if (!Object.keys(values).length) throw new AuthError(400, "missing_beneficiary_updates");

  const write = id
    ? db.prepare(`UPDATE beneficiaries SET ${Object.keys(values).map((key) => `${key} = ?`).join(", ")}, updated_at = ?
       WHERE space_id = ? AND id = ? RETURNING ${COLUMNS}`).bind(...Object.values(values), now, space.id, id)
    : db.prepare(`INSERT INTO beneficiaries (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`)
      .bind(crypto.randomUUID(), space.id, ...Object.values(values), now, now);
  const memberGuard = values.linked_user_id
    ? [batchGuardStatement(db, "EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)",
      [space.id, values.linked_user_id])]
    : [];
  if (values.linked_user_id && !await db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?")
    .bind(space.id, values.linked_user_id).first()) {
    throw new AuthError(400, "invalid_linked_user_id");
  }

  try {
    const results = await guardedBatch(db, [ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId), ...memberGuard, write],
      new AuthError(409, "space_access_changed"));
    const row = results.at(-1)?.results[0] as BeneficiaryRow | undefined;
    if (!row) throw new AuthError(404, "beneficiary_not_found");
    return { space, beneficiary: toBeneficiary(row) };
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed")) throw new AuthError(409, "beneficiary_already_exists");
    if (String(error).includes("FOREIGN KEY constraint failed")) throw new AuthError(400, "invalid_default_category_id");
    throw error;
  }
}

export async function deleteBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, id: string) {
  const { db, userId } = ctx;
  const space = await resolveActiveSpace(db, userId, requestedSpaceId);
  if (!await hasBillModel(db)) throw new AuthError(404, "beneficiary_not_found");
  try {
    const results = await guardedBatch(db, [
      ctx.credentialGuard(),
      spaceWriteGuard(db, space.id, userId),
      db.prepare("DELETE FROM beneficiaries WHERE space_id = ? AND id = ? RETURNING id")
        .bind(space.id, readText(id, "beneficiary_id")),
    ], new AuthError(409, "space_access_changed"));
    if (!results.at(-1)?.results.length) throw new AuthError(404, "beneficiary_not_found");
    return { space };
  } catch (error) {
    if (String(error).includes("FOREIGN KEY constraint failed")) throw new AuthError(409, "beneficiary_in_use");
    throw error;
  }
}
