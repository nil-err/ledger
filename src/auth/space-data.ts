import { strToU8, zipSync, type Zippable } from "fflate";
import type { ClockPort } from "../platform/clock";
import { deleteObjectIfUnreferenced, type FileObjectStore } from "../platform/object-store";
import type { LedgerDb } from "../platform/sqlite";
import { assertLiveWebSession, AuthError, type WebSession } from "./identity";
import { assertSpaceWrite } from "./spaces";

// Explicit export allowlist in child-before-parent deletion order. Never enumerate auth tables.
const tables = [
  "consumable_logs", "consumables",
  "source_record_links", "source_records", "fixed_asset_file_links", "fixed_assets", "file_links", "files",
  "reimbursement_cash_returns", "reimbursement_payouts", "reimbursement_items", "reimbursements",
  "allocation_adjustments", "refunds", "incomes", "transfers", "order_items", "orders",
  "payment_legs", "payments", "beneficiaries", "categories", "review_account_rules",
  "review_decisions", "accounts", "monthly_reports", "monthly_evidence_drafts",
  "import_mapping_profiles", "import_file_manifests", "idempotency_records", "import_batches",
  "space_members",
] as const;

function csvCell(value: unknown) {
  let text = String(value ?? "");
  if (typeof value === "string" && /^[=+@\t\r\n-]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function csv(header: string[], rows: Record<string, unknown>[]) {
  const lines = [header.join(",")];
  for (const row of rows) lines.push(header.map(key => csvCell(row[key])).join(","));
  return strToU8("\uFEFF" + lines.join("\r\n") + "\r\n");
}

export class SpaceData {
  constructor(
    private readonly db: LedgerDb,
    private readonly clock: ClockPort,
    private readonly session: WebSession,
    private readonly id: string,
  ) {}

  private owner(householdOnly = false) {
    const { db, clock, session, id } = this;
    assertLiveWebSession(db, clock, session.id, session.user.id, { kind: "web" });
    assertSpaceWrite(db, id, session.user.id, "owner", householdOnly ? "household" : null,
      new AuthError(403, "space_access_required"));
    return db.get<{ name: string }>("SELECT * FROM spaces WHERE id = ?", id)!;
  }

  export(format: "json" | "zip") {
    const space = this.owner();
    const counts: Record<string, number> = {};
    const data: Record<string, Record<string, unknown>[]> = {};
    const files: Zippable = {};
    if (format === "zip") files["spaces.csv"] = csv(Object.keys(space), [space]);
    for (const table of tables) {
      const query = this.db.raw.prepare(`SELECT * FROM ${table} WHERE space_id = ?`);
      const rows = query.all(this.id);
      counts[table] = rows.length;
      if (format === "json") data[table] = rows;
      else files[table + ".csv"] = csv(query.columns().map(column => column.name), rows);
    }
    return format === "zip"
      ? zipSync(files, { level: 1 })
      : JSON.stringify({ schema_version: 1, exported_at: this.clock.nowIso(), space, counts, ...data });
  }

  preview() {
    const space = this.owner(true);
    const counts: Record<string, number> = {};
    for (const table of ["payments", "orders", "order_items", "incomes", "refunds", "transfers",
      "reimbursements", "consumables", "fixed_assets", "files", "import_batches", "invite_codes", "space_members", "personal_access_tokens"]) {
      const key = table === "personal_access_tokens" ? "bound_space_id" : "space_id";
      counts[table] = this.db.value<number>(`SELECT count(*) AS n FROM ${table} WHERE ${key} = ?`, "n", this.id)!;
    }
    return { name: space.name, counts };
  }

  dissolve(confirmName: unknown, store: FileObjectStore | undefined) {
    const { db, id } = this;
    const digests = db.tx(() => {
      const space = this.owner(true);
      if (space.name !== confirmName) throw new AuthError(400, "space_name_mismatch");
      if (db.get("SELECT 1 FROM import_batches WHERE space_id = ? AND status = 'committing'", id)) {
        throw new AuthError(409, "import_committing");
      }
      const now = this.clock.nowIso();
      db.run("UPDATE spaces SET status = 'deleting', deleting_requested_at = ?, updated_at = ? WHERE id = ?", now, now, id);
      const objects = db.all<{ sha256: string }>(
        `SELECT sha256 FROM files WHERE space_id = ?
         UNION SELECT source_file_sha256 FROM import_batches WHERE space_id = ? AND source_file_sha256 IS NOT NULL`,
        id, id,
      );
      db.run("DELETE FROM import_draft_grants WHERE space_id = ?", id);
      db.run("DELETE FROM personal_access_tokens WHERE bound_space_id = ?", id);
      db.run("DELETE FROM invite_code_redemptions WHERE invite_code_id IN (SELECT id FROM invite_codes WHERE space_id = ?)", id);
      db.run("DELETE FROM invite_codes WHERE space_id = ?", id);
      db.run("DELETE FROM fixed_asset_upload_tickets WHERE space_id = ?", id);
      db.run("DELETE FROM upload_tickets WHERE space_id = ?", id);
      db.run("DELETE FROM reconciliation_day_grants WHERE space_id = ?", id);
      db.run(
        `UPDATE users SET default_space_id = (
           SELECT s.id FROM spaces s JOIN space_members m ON s.id = m.space_id
           WHERE s.kind = 'personal' AND s.status = 'active' AND m.user_id = users.id AND m.role = 'owner'
         ), updated_at = ? WHERE default_space_id = ?`, now, id,
      );
      for (const table of tables) {
        if (table === "categories") db.run("DELETE FROM categories WHERE space_id = ? AND level = 2", id);
        db.run(`DELETE FROM ${table} WHERE space_id = ?`, id);
      }
      db.run("DELETE FROM spaces WHERE id = ?", id);
      return objects;
    });

    for (const { sha256 } of digests) {
      try {
        if (!store) throw new Error("missing_object_store");
        deleteObjectIfUnreferenced(db, store, sha256);
      } catch (error) {
        console.warn(JSON.stringify({ level: "warn", event: "space_object_cleanup_failed",
          space_id: id, sha256, code: (error as NodeJS.ErrnoException)?.code ?? "unknown" }));
      }
    }
  }
}
