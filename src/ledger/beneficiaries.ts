import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { sqliteErrorMessage } from "../platform/sqlite";
import { assertBillReferences, assertKeys, optionalText, readText } from "./bill-model";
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

export function listBeneficiaries(ctx: ActorContext, requestedSpaceId?: unknown, includeArchived = true) {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const results = ctx.db.all<BeneficiaryRow>(
    `SELECT ${COLUMNS} FROM beneficiaries WHERE space_id = ? AND (? = 1 OR is_archived = 0)
     ORDER BY is_archived, name, id`,
    space.id,
    Number(includeArchived),
  );
  return { space, beneficiaries: results.map(toBeneficiary) };
}

export function createBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, input: Record<string, unknown>) {
  return writeBeneficiary(ctx, requestedSpaceId, input, null);
}

export function updateBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, id: string, input: Record<string, unknown>) {
  return writeBeneficiary(ctx, requestedSpaceId, input, readText(id, "beneficiary_id"));
}

function writeBeneficiary(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
  id: string | null,
) {
  assertKeys(input, MUTABLE_KEYS);
  const { db, userId } = ctx;
  const space = resolveActiveSpace(db, userId, requestedSpaceId);
  const now = ctx.clock.nowIso();
  const values: Record<string, string | number | null> = {};
  if (!id || input.name !== undefined) values.name = readText(input.name, "beneficiary_name");
  if (!id || input.linked_user_id !== undefined) values.linked_user_id = optionalText(input.linked_user_id, "linked_user_id");
  if (!id || input.default_category_id !== undefined) {
    values.default_category_id = optionalText(input.default_category_id, "default_category_id");
  }
  if (input.is_archived !== undefined && typeof input.is_archived !== "boolean") {
    throw new AuthError(400, "invalid_archive_flag");
  }
  if (!id || input.is_archived !== undefined) values.is_archived = Number(input.is_archived ?? false);
  if (!Object.keys(values).length) throw new AuthError(400, "missing_beneficiary_updates");

  try {
    const row = db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(db, space.id, userId);

      if (values.default_category_id !== undefined && values.default_category_id !== null) {
        assertBillReferences(db, space.id, {
          direction: "expense",
          categoryId: String(values.default_category_id),
        });
      }
      if (values.linked_user_id) {
        const isMember = db.get(
          "SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?",
          space.id,
          values.linked_user_id,
        );
        if (!isMember) throw new AuthError(400, "invalid_linked_user_id");
      }

      if (id) {
        const saved = db.get<BeneficiaryRow>(
          `UPDATE beneficiaries SET ${Object.keys(values).map((key) => `${key} = ?`).join(", ")}, updated_at = ?
           WHERE space_id = ? AND id = ? RETURNING ${COLUMNS}`,
          ...Object.values(values),
          now,
          space.id,
          id,
        );
        if (!saved) throw new AuthError(404, "beneficiary_not_found");
        return saved;
      }

      const newId = crypto.randomUUID();
      const saved = db.get<BeneficiaryRow>(
        `INSERT INTO beneficiaries (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
        newId,
        space.id,
        values.name ?? null,
        values.linked_user_id ?? null,
        values.default_category_id ?? null,
        values.is_archived ?? 0,
        now,
        now,
      );
      if (!saved) throw new AuthError(409, "space_access_changed");
      return saved;
    });

    return { space, beneficiary: toBeneficiary(row) };
  } catch (error) {
    const msg = sqliteErrorMessage(error);
    if (msg.includes("UNIQUE constraint failed")) throw new AuthError(409, "beneficiary_already_exists");
    if (msg.includes("FOREIGN KEY constraint failed")) throw new AuthError(400, "invalid_default_category_id");
    throw error;
  }
}

export function deleteBeneficiary(ctx: ActorContext, requestedSpaceId: unknown, id: string) {
  const { db, userId } = ctx;
  const space = resolveActiveSpace(db, userId, requestedSpaceId);
  const beneficiaryId = readText(id, "beneficiary_id");
  try {
    db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(db, space.id, userId);
      const deleted = db.run("DELETE FROM beneficiaries WHERE space_id = ? AND id = ?", space.id, beneficiaryId);
      if (deleted.changes !== 1) throw new AuthError(404, "beneficiary_not_found");
    });
    return { space };
  } catch (error) {
    if (sqliteErrorMessage(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(409, "beneficiary_in_use");
    }
    throw error;
  }
}
