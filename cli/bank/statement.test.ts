import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { draft, preview, type Mapping } from "./statement.ts";
import { requestHash } from "../batches.ts";

const mapping: Mapping = {
  space_id: "demo", source_platform: "bank_demo", month: "2026-01", currency: "CNY",
  columns: { date: "日", account: "户", debit: "借", credit: "贷", balance: "余", reference: "号",
    event: "类", shared: "共同", original: "原", peer: "对端", currency: "币" },
  accounts: { A: { source_account_id: "source_a", funding_account_id: "card", kind: "credit_card",
    debit: "out", opening_cents: 0, closing_cents: 20000 } },
  events: { pay: "expense", back: "refund", repay: "credit_repayment", in: "income" },
};
const csv = (...lines: string[]) => Buffer.from(["\uFEFF日,户,借,贷,余,号,类,共同,原,对端,币,注", ...lines].join("\r\n"));
const charge = '2026-01-01,A,200,,200,001,pay,P,,,CNY,"demo,\n""label"""';
const known = { space_id: "demo", target: "payment_demo", funding_account_id: "card", currency: "CNY",
  date: "2026-01-01", amount_cents: 20000, event: "expense" as const, shared: "P" };

test("January purchase, February refund and mirrored repayment preserve both statements", () => {
  const jan = preview(csv(charge), mapping);
  assert.equal(jan.entries[0]?.row.raw_payload["注"], 'demo,\n"label"');
  assert.equal(jan.entries[0]?.row.bank_ref_no, "001");
  assert.equal(jan.summary.balances[0]?.movement_cents, 20000);
  const feb = structuredClone(mapping);
  feb.month = "2026-02";
  Object.assign(feb.accounts.A!, { opening_cents: 20000, closing_cents: 0 });
  feb.accounts.B = { source_account_id: "source_b", funding_account_id: "cash", kind: "deposit",
    debit: "in", opening_cents: 16000, closing_cents: 1000 };
  const rows = ["2026-02-01,A,,50,150,R,back,REF,P,,CNY,",
    "2026-02-02,A,,150,0,CA,repay,T,,B,CNY,", "2026-02-02,B,,150,10,DB,repay,T,,A,CNY,"];
  const bytes = csv(...rows);
  const view = preview(bytes, feb);
  assert.deepEqual(view.summary.balances.map(a => [a.movement_cents,a.difference_cents]), [[-20000,0],[-15000,0]]);
  const result = draft(bytes, feb, view.confirmation!);
  assert.equal(result.entries.length, 3);
  const [refund, transfer, extra] = JSON.parse(result.bodies[0]!).rows;
  assert.equal(extra, undefined);
  assert.equal(refund.direction, "refund");
  assert.equal(refund.external_refund_no, "R");
  assert.equal(refund.original_external_order_no, "P");
  assert.equal(jan.entries[0]!.row.amount_cents - refund.amount_cents, 15000);
  assert.equal(transfer.direction, "transfer");
  assert.equal(transfer.transfer_type, "credit_repayment");
  assert.deepEqual([transfer.from_account_id,transfer.to_account_id], ["cash","card"]);
  assert.equal(preview(csv(rows[0]!,rows[2]!,rows[1]!),feb).summary.proposed, 2);
  const mismatch = preview(csv(...rows.map(r => r.replace(",T,,A",",X,,A"))),feb);
  assert.equal(mismatch.confirmation, undefined);
  assert.equal(mismatch.summary.review.length, 2);
  assert.equal(preview(csv(...rows.map(r => r.replace(",T,,B",",T,,A"))),feb).confirmation, undefined);
});

test("cross-source identity reuses only one exact unlocked target, weak and conflicting hits stay local", () => {
  const linked = preview(csv(charge), { ...mapping, evidence: [known] });
  assert.equal(linked.entries[0]?.disposition, "linked");
  assert.equal(linked.summary.proposed, 0);
  const evidenceOnly = draft(csv(charge), { ...mapping, evidence: [known] }, linked.confirmation!);
  assert.equal(evidenceOnly.metadata, null);
  assert.deepEqual(evidenceOnly.bodies, []);
  assert.equal(linked.summary.balances[0]?.movement_cents, 20000);
  for (const evidence of [[known,{ ...known,target:"other" }], [{ ...known,locked:true }], [{ ...known,split:true }],
    [{ ...known,amount_cents:1 }], [{ ...known,funding_account_id:"other" }], [{ ...known,shared:"" }]]) {
    const view = preview(csv(charge), { ...mapping,evidence });
    assert.deepEqual(view.summary.review[0]?.reasons, ["candidate"]);
    assert.equal(view.confirmation, undefined);
  }
  assert.throws(() => preview(csv(charge), { ...mapping,evidence:[{ ...known,space_id:"other" }] }));
});

test("same date and amount preserve separate purchases, duplicate and conflicting source versions differ", () => {
  const map = structuredClone(mapping);
  map.accounts.A!.closing_cents = 40000;
  const other = charge.replace("200,001,pay,P", "400,002,pay,Q");
  const result = preview(csv(charge, charge, other), map);
  assert.ok(result.confirmation);
  assert.equal(result.summary.proposed, 2);
  assert.equal(result.entries[1]?.disposition, "duplicate");
  assert.equal(preview(csv(charge,other.replace("002","001")),map).summary.review.length, 2);
  assert.equal(preview(csv(charge,other.replace(",Q,",",P,")),map).summary.review.length, 2);
});

test("unknowns and conflicts stop the entire batch, missing balance is never zero", () => {
  const invalid = preview(csv(charge.replace("200,,200","200,1,200")),mapping);
  assert.equal(invalid.summary.balances[0]?.movement_cents, null);
  for (const bad of [",,200,200",",200,1,200",",0,,200",",-200,,200",",200,,201",",200,,"]) {
    assert.equal(preview(csv(charge.replace(",200,,200",bad)),mapping).confirmation, undefined);
  }
  for (const bad of ["pay","001","CNY","A","2026-01-01"]) {
    assert.equal(preview(csv(charge.replace(bad,"")),mapping).confirmation, undefined);
  }
  const map = structuredClone(mapping);
  delete map.accounts.A!.opening_cents;
  assert.equal(preview(csv(charge),map).summary.balances[0]?.difference_cents, null);
  map.accounts.A!.opening_cents = 1;
  assert.equal(preview(csv(charge),map).summary.balances[0]?.difference_cents, -1);
  for (const bad of ["0.001","1e2","9999999999999999"]) assert.throws(() => preview(csv(charge.replace("200",bad)),mapping));
  assert.throws(() => preview(csv(charge + ",extra"),mapping));
  assert.throws(() => preview(csv(charge),{ ...mapping, columns:{ ...mapping.columns, debit:"贷" } }));
});

test("scoped local confirmation binds raw file, mapping, operation and ordered chunk manifest", () => {
  const map = structuredClone(mapping);
  map.accounts.A = { ...map.accounts.A!, kind:"deposit", closing_cents:51 };
  const bytes = csv(...Array.from({length:51},(_,i) =>
    "2026-01-01,A,,0.01,0." + String(i+1).padStart(2,"0") + ",n"+ i +",in,,,,CNY,"));
  const code = preview(bytes,map).confirmation!;
  assert.ok(code);
  const result = draft(bytes,map,code);
  assert.ok(result.metadata);
  assert.equal(result.metadata.source_layer,"bank_statement");
  assert.deepEqual(result.bodies.map(b => JSON.parse(b).rows.length),[50,1]);
  assert.deepEqual(result.metadata.chunk_hashes,result.bodies.map(b => requestHash(JSON.parse(b).rows)));
  assert.equal(result.request_hash,requestHash(result.metadata));
  assert.deepEqual(result,draft(bytes,map,code));
  assert.throws(() => draft(bytes,map,result.request_hash!));
  assert.throws(() => draft(bytes,{ ...map,space_id:"other" },code));
  assert.throws(() => draft(Buffer.concat([bytes,Buffer.from("\n")]),map,code));
  map.accounts.A.funding_account_id = "other";
  assert.throws(() => draft(bytes,map,code));
});

test("CLI default preview hides raw fields, draft is exclusive and private", () => {
  const dir = mkdtempSync(tmpdir() + "/demo-");
  const file = dir+"/demo.csv", config = dir+"/demo.json", output = dir+"/draft.json";
  writeFileSync(file,csv(charge));
  writeFileSync(config,JSON.stringify(mapping));
  function run(action:string,...args:string[]) {
    return spawnSync(process.execPath,["cli/bank/import.ts",action,file,config,...args],{encoding:"utf8",env:{}});
  }
  const view = run("preview");
  assert.equal(view.status,0);
  assert.ok(!view.stdout.includes("label"));
  assert.equal(run("preview","--details").status,1);
  const origin = "https://example.com";
  const confirmation = JSON.parse(run("upload-preview", origin).stdout).upload_confirmation;
  assert.ok(confirmation);
  const missing = run("upload", origin, confirmation);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr.trim(), "请提供该批专用的 LEDGER_DRAFT_PAT");
  const code = JSON.parse(view.stdout).confirmation;
  assert.equal(run("draft","invalid",output).status,1);
  assert.equal(run("draft",code,output).status,0);
  assert.equal(statSync(output).mode & 0o777,0o600);
  assert.equal(JSON.parse(readFileSync(output,"utf8")).status,"local_draft");
  assert.equal(run("draft",code,output).status,1);
});
