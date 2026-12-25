import type { ActorContext } from "./dictionaries";

export function recordDecisionInTx(
  ctx: ActorContext,
  spaceId: string,
  action: string,
  target: string,
  details: object,
): void {
  ctx.db.run(
    `INSERT INTO review_decisions(space_id, user_id, action, target_id, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    spaceId,
    ctx.userId,
    action,
    target,
    JSON.stringify(details),
    ctx.clock.nowIso(),
  );
}

// A partially committed import can already contain posted rows.
export function posted(alias: "p" | "o" | "i" | "r") {
  return `${alias}.reconcile_status != 'draft_import' AND (${alias}.import_batch_id IS NULL OR EXISTS (
    SELECT 1 FROM import_batches b WHERE b.space_id=${alias}.space_id AND b.id=${alias}.import_batch_id AND b.status='committed'))`;
}
