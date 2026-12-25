import { node, field, formatBytes, textInput } from "./ui";
import { activeAccountOptions, beneficiaryOptions, type LedgerApi } from "./bill-model";
import type { AccountItem, BeneficiaryItem } from "./dictionaries";
import { centsToDecimalString, parseDecimalToCents } from "./account-payload";
import { ImportError, maxInput } from "../statements/archive";
import { mapping, prepareFile, mapRecords, type Mapping } from "../statements/statement";
import { draft, sendDraft, digest, requestHash, type FilePlan } from "../statements/batches";
import { bankTable, uploadPlan, type Mapping as Bank } from "../statements/bank/statement";

type Choice = { label: string; value: string };
const choices = (labels: Record<string,string>) => Object.entries(labels).map(([value,label]) => ({ value,label }));
function select(options: Choice[], placeholder = "请选择") {
  const el = node("select");
  if (placeholder) el.add(new Option(placeholder, ""));
  for (const { label, value } of options) el.add(new Option(label, value));
  return el;
}
function line(parent: HTMLElement, fields: Record<string, HTMLInputElement | HTMLSelectElement>) {
  const row = node("div", undefined, "toolbar");
  for (const [label, input] of Object.entries(fields)) {
    input.setAttribute("aria-label", label);
    row.append(field(label, input));
  }
  parent.append(row);
}
function required(input: HTMLInputElement | HTMLSelectElement) {
  const value = input.value.trim();
  if (!value) {
    input.focus();
    throw new ImportError("请填写" + input.labels?.[0]?.firstChild?.textContent);
  }
  return value;
}
function alias(name: string) {
  const input = textInput(name);
  input.placeholder = "跨月沿用的别名，如日常钱包";
  input.maxLength = 128;
  return input;
}
const directions = { expense: "支出", income: "收入", refund: "退款", neutral: "忽略" };
const routes = { top_up: "充值", withdrawal: "提现", credit_repayment: "信用卡还款",
  investment_purchase: "理财申购", investment_redeem: "理财赎回", bank_transfer: "银行转账" };

type Wallet = Awaited<ReturnType<typeof prepareFile>>;
function walletPreview(mapped: Wallet, space: string) {
  const held = mapped.review.filter(r => r.held).length;
  const footerNote = mapped.truncated_footer_lines > 0 ? ` · 已忽略表尾 ${mapped.truncated_footer_lines} 行` : "";
  return {
    plan: mapped.rows.length ? draft(mapped, location.origin, space) : undefined,
    summary: `${mapped.platform} · ${mapped.source ?? ""} · ${mapped.details.length} 行 · 边界待核 ${held} · 需补账户 ${mapped.review.length - held}${footerNote}`,
    details: mapped.details,
  };
}

function walletFields(parent: HTMLElement, bill: Wallet, accounts: AccountItem[],
  people: BeneficiaryItem[], space: string) {
  const funding = activeAccountOptions(accounts, "funding_account");
  const channel = select(activeAccountOptions(accounts, "payment_channel"), "暂不指定");
  const source = alias("wallet-source");
  const wx = bill.platform === "wechat";
  parent.append(node("h4", (wx ? "微信" : "支付宝") + " · " + bill.period.first + " 至 " + bill.period.last));
  line(parent, { "来源账户别名": source, "支付渠道": channel });
  const methods = new Map<string, HTMLSelectElement>(), beneficiaries = new Map<string, HTMLSelectElement>();
  const rules: ((config: Mapping) => void)[] = [];
  for (const { line: number, row, reason } of bill.details) {
    const raw = row.raw_payload;
    const method = raw[wx ? "支付方式" : "收/付款方式"]!.trim().replace(/^\/$/, "");
    for (const part of [method, ...method.split(/[&＆+＋\n]/)]) {
      const key = part.trim().replace(/\s*[¥￥]\d+(?:\.\d+)?$/, "");
      if (!key || methods.has(key) || (part === method && /[&＆+＋\n]/.test(part)) || /立减|红包|优惠|券/.test(key)) continue;
      const account = select(funding, "暂不指定，稍后待核");
      methods.set(key, account);
      line(parent, { ["资金账户 · " + key]: account });
    }
    const person = raw["交易对方"]!.trim();
    if ("settlement_role" in row && person && !beneficiaries.has(person)) {
      const target = select(beneficiaryOptions(people), "暂不指定");
      beneficiaries.set(person, target);
      line(parent, { ["受益人 · " + person]: target });
    }
    if (reason !== "transfer_mapping" && reason !== "unknown_direction") continue;
    const trade = raw[wx ? "交易单号" : "交易订单号"]!.trim();
    const rowKey = trade || row.source_row_key;
    const action = select(choices(reason === "transfer_mapping" ? routes : { ...directions, ...routes }), "入库待核（不阻塞）");
    const from = select(funding), to = select(funding);
    parent.append(node("p", `第 ${number} 行 · ${raw["交易时间"]} · ${raw[wx ? "商品" : "商品说明"]} · ${method}`));
    line(parent, { "流水方向": action, "流转转出": from, "流转转入": to });
    rules.push(config => {
      if (!action.value) return;
      if (Object.hasOwn(directions, action.value)) {
        config.decisions![rowKey] = action.value as keyof typeof directions;
      } else config.routes!.push({ type: action.value as keyof typeof routes, method,
        from: required(from), to: required(to), trade: rowKey });
    });
  }
  return () => {
    const selected = (options: Map<string, HTMLSelectElement>) =>
      Object.fromEntries([...options].filter(([,el]) => el.value).map(([name,el]) => [name,el.value]));
    const config: Mapping = { source_account_id: required(source), accounts: selected(methods),
      beneficiaries: selected(beneficiaries), routes: [], decisions: Object.create(null),
      ...(channel.value ? { channel_account_id: channel.value } : {}) };
    for (const apply of rules) apply(config);
    const mapped = mapRecords(bill.platform, bill.original, bill.records, mapping(config), bill.truncated_footer_lines);
    return walletPreview(mapped, space);
  };
}

function bankFields(parent: HTMLElement, bytes: Uint8Array, accounts: AccountItem[], space: string) {
  const { header, records } = bankTable(bytes);
  const platform = alias("bank-source"), month = textInput("bank-month", "", "month");
  line(parent, { "银行名称": platform, "账期": month });
  const labels = { date: "日期", account: "账户", debit: "借方", credit: "贷方", reference: "流水号",
    event: "交易类型", balance: "余额", currency: "币种", shared: "共同编号", original: "原单号", peer: "对端" };
  const requiredColumns = ["date","account","debit","credit","reference","event"];
  const columns = node("div"), details = node("div");
  parent.append(columns, details);
  const selectors = Object.entries(labels).map(([key, label]) => {
    const input = select(header.map(value => ({ label:value, value })), requiredColumns.includes(key) ? "请选择" : "可选");
    input.value = header.find(name => name === key || name === label) ?? "";
    line(columns, { [label + "列"]: input });
    return { key, input };
  });
  const cards = accounts.filter(a => ["debit_card","credit_card"].includes(a.funding_subtype ?? ""));
  const rules: ((map: Bank) => void)[] = [];
  function update() {
    rules.length = 0;
    details.replaceChildren();
    const values = (key: string) => {
      const i = header.indexOf(selectors.find(item => item.key === key)!.input.value);
      return new Set(records.map(row => row[i]?.trim()).filter(Boolean));
    };
    for (const value of values("account")) {
      const account = select(activeAccountOptions(cards, "funding_account"));
      const source = alias("bank-alias"), debit = select(choices({ out:"流出", in:"流入" }), "");
      const start = textInput("opening"), end = textInput("closing");
      details.append(node("h4","账户 · " + value));
      line(details, { "对应银行卡": account, "来源账户别名": source, "借方方向": debit,
        "期初（元）": start, "期末（元）": end });
      rules.push(map => {
        map.accounts[value!] = { source_account_id: required(source), funding_account_id: required(account),
          kind: cards.find(a => a.id === account.value)?.funding_subtype === "credit_card" ? "credit_card" : "deposit",
          debit: debit.value as "out" | "in", opening_cents: parseDecimalToCents(required(start), true)!,
          closing_cents: parseDecimalToCents(required(end), true)! };
      });
    }
    for (const value of values("event")) {
      const input = select(choices({ expense:"支出", income:"收入", refund:"退款", credit_repayment:"信用卡还款" }));
      line(details, { ["交易类型 · " + value]: input });
      rules.push(map => { map.events[value!] = required(input) as Bank["events"][string]; });
    }
  }
  for (const {key,input} of selectors) if (key === "event" || key === "account") input.onchange = update;
  update();
  return () => {
    const map: Bank = { space_id: space, source_platform: required(platform), month: required(month), currency:"CNY",
      columns: Object.fromEntries(selectors.filter(s => requiredColumns.includes(s.key) || s.input.value)
        .map(({key,input}) => [key,required(input)])) as Bank["columns"],
      accounts: Object.create(null), events: Object.create(null) };
    for (const apply of rules) apply(map);
    return bankPreview(bytes, map);
  };
}

function bankPreview(bytes: Uint8Array, map: Bank) {
  const { upload, summary, entries } = uploadPlan(bytes, map, location.origin);
  return { plan: upload, summary: map.source_platform + " · " + map.month + " · " + summary.total +
    " 行 · 重复 " + summary.duplicates + " · " + summary.balances.map(b => b.source_account_id + " 差额 " +
      (b.difference_cents == null ? "未知" : centsToDecimalString(b.difference_cents) + " 元") +
      (b.issues.length ? " " + b.issues.join("、") : "")).join(" · "), details: entries };
}

async function savedMapping(config: File, file: File, bytes: Uint8Array, passwords: {zip:string; xlsx:string},
  bank: boolean, space: string, accounts: AccountItem[], people: BeneficiaryItem[]) {
  if (config.size > 1024 * 1024) throw new ImportError("映射文件不能超过 1 MiB。");
  const parsed: unknown = JSON.parse(await config.text(), (key, value) => {
    if (/password|passphrase|secret|token|密码/i.test(key)) throw new ImportError("映射不能包含密码或凭据。");
    return value;
  });
  const account = (id: string, kind: AccountItem["account_kind"] = "funding_account") => {
    if (!accounts.some(a => a.id === id && a.account_kind === kind && !a.is_archived))
      throw new ImportError("映射中的账户在当前空间不可用。");
  };
  if (bank) {
    const map = parsed as Bank;
    if (map?.space_id !== space) throw new ImportError("银行映射与当前空间不匹配。");
    for (const entry of Object.values(map.accounts)) account(entry.funding_account_id);
    const result = bankPreview(bytes, map);
    return () => result;
  }
  const map = mapping(parsed);
  for (const id of Object.values(map.accounts ?? {})) account(id);
  for (const route of map.routes ?? []) {
    account(route.from);
    account(route.to);
  }
  if (map.channel_account_id) account(map.channel_account_id, "payment_channel");
  for (const id of Object.values(map.beneficiaries ?? {})) {
    if (!people.some(p => p.id === id && !p.is_archived)) throw new ImportError("映射中的受益人在当前空间不可用。");
  }
  const result = walletPreview(await prepareFile(file.name, bytes, map, passwords), space);
  return () => result;
}

type PreviewRow = {
  line: number;
  reason?: string | undefined;
  review?: string[];
  row: { raw_payload: Record<string,string>; amount_cents?: number; direction?: string | undefined };
};
function rowsPreview(details: PreviewRow[]) {
  const rows = node("details");
  rows.open = true;
  rows.append(node("summary", "查看原始字段、映射和待核原因"));
  const body = node("ol");
  let start = 0;
  const previous = node("button","上 20 行"), next = node("button","下 20 行");
  function show() {
    body.replaceChildren();
    body.start = start + 1;
    const labels: Record<string,string> = { ...directions, transfer:"内部流转" };
    const reasons: Record<string,string> = { missing_account:"缺资金账户", missing_destination:"缺入账账户",
      transfer_mapping:"请指定两端账户", unknown_direction:"方向待核", unsplit_payment:"组合支付待核",
      conflicting_rules:"映射冲突", invalid_period:"账期不符", unknown_event:"交易类型待核" };
    for (const item of details.slice(start, start + 20)) {
      const raw = item.row.raw_payload;
      const direction = labels[item.row.direction ?? ""] ?? "暂缓";
      const issues = (item.review ?? (item.reason ? [item.reason] : [])).map(r => reasons[r] ?? r);
      const title = [direction, item.row.amount_cents === undefined ? "" : centsToDecimalString(item.row.amount_cents) + " 元",
        raw["交易时间"], raw["交易对方"], ...issues].filter(Boolean).join(" · ");
      const record = node("details");
      record.append(node("summary", title), node("pre", JSON.stringify(item, null, 2)));
      const entry = node("li");
      entry.append(record);
      body.append(entry);
    }
    previous.disabled = start === 0;
    next.disabled = start + 20 >= details.length;
  }
  previous.onclick = () => { start -= 20; show(); };
  next.onclick = () => { start += 20; show(); };
  rows.append(previous, next, body);
  show();
  return rows;
}

export async function uploadPanel(api: LedgerApi, space: string, name: string, opened: (id: string) => void) {
  const base = "/api/spaces/" + encodeURIComponent(space);
  const [{ accounts }, { beneficiaries }] = await Promise.all([
    api<{accounts: AccountItem[]}>(base + "/accounts?include_archived=false"),
    api<{beneficiaries: BeneficiaryItem[]}>(base + "/beneficiaries?include_archived=false"),
  ]);
  const available = accounts.filter(account => account.currency === "CNY");
  const path = base + "/import-batches";
  const panel = node("section", undefined, "panel statement-upload");
  const controls = node("fieldset"), mappingFields = node("div"), view = node("div"), status = node("p");
  status.setAttribute("role","status");
  const type = select(choices({ wallet: "微信 / 支付宝", bank: "银行 CSV" }), "");
  const file = textInput("statement", "", "file");
  file.accept = ".xlsx,.csv,.zip";
  const config = textInput("statement-mapping", "", "file");
  config.accept = ".json";
  const zip = textInput("", "", "password"), xlsx = textInput("", "", "password");
  zip.autocomplete = xlsx.autocomplete = "off";
  const read = node("button", "读取文件"), preview = node("button", "预览映射", "primary");
  const approve = node("button","确认上传原件和草稿","primary");
  panel.append(node("h3","导入账单"), node("p","每次选择一份文件，最多 32 MiB。密码仅用于本次浏览器解密。", "muted"), controls, status);
  line(controls, { "账单类型": type, "账单文件": file, "ZIP 密码（可选）": zip, "工作簿密码（可选）": xlsx });
  const advanced = node("details");
  advanced.append(node("summary", "高级：复用已有映射 JSON（可选）"));
  line(advanced, { "复用已有映射 JSON（可选）": config });
  controls.append(advanced, read, mappingFields, preview, view, approve);
  let review: ReturnType<typeof walletFields> | ReturnType<typeof bankFields> | undefined;
  let plan: FilePlan | undefined;
  function invalidate() {
    plan = undefined;
    approve.hidden = true;
    status.textContent = "";
    view.replaceChildren();
  }
  function reset() {
    invalidate();
    review = undefined;
    mappingFields.replaceChildren();
    preview.hidden = true;
    zip.value = xlsx.value = "";
  }
  reset();
  file.onchange = type.onchange = () => { config.value = ""; reset(); };
  config.onchange = reset;
  zip.oninput = xlsx.oninput = () => {
    review = undefined;
    mappingFields.replaceChildren();
    preview.hidden = true;
    invalidate();
  };
  mappingFields.oninput = mappingFields.onchange = invalidate;
  read.onclick = async () => {
    const selected = file.files?.[0];
    const passwords = { zip: zip.value, xlsx: xlsx.value };
    reset();
    if (!selected?.size || selected.size > maxInput) {
      status.textContent = "请选择不超过 32 MiB 的非空账单。";
      return;
    }
    controls.disabled = true;
    status.textContent = "正在本地读取…";
    try {
      const bytes = new Uint8Array(await selected.arrayBuffer());
      const saved = config.files?.[0];
      if (saved) {
        review = await savedMapping(saved, selected, bytes, passwords, type.value === "bank", space, available, beneficiaries);
        mappingFields.append(node("p", "使用本地映射 " + saved.name + "，请核对预览。清空映射文件后可重新手动选择。"));
      } else {
        review = type.value === "bank" ? bankFields(mappingFields, bytes, available, space) :
          walletFields(mappingFields, await prepareFile(selected.name, bytes, {}, passwords), available, beneficiaries, space);
      }
      preview.hidden = false;
      status.textContent = "请核对账户映射。来源别名应跨月保持一致，不要使用卡号或文件名。";
    } catch (e) {
      status.textContent = e instanceof ImportError ? e.message : "读取失败，请核对格式、编码、大小或密码。";
    } finally {
      passwords.zip = passwords.xlsx = "";
      controls.disabled = false;
    }
  };
  preview.onclick = () => {
    invalidate();
    if (!review) return;
    try {
      const result = review();
      const selected = file.files![0]!;
      view.append(node("h4", name + " · " + selected.name + " · " + formatBytes(selected.size)),
        node("p", result.summary), rowsPreview(result.details));
      if (!result.plan) {
        status.textContent = "暂缓上传，请检查流水方向、账户与余额差异。";
        return;
      }
      plan = result.plan;
      view.append(node("p", "原件（含加密外层）及逐笔原文将保存到本空间，成员可下载。草稿需另行确认提交后才入账。"));
      approve.hidden = false;
    } catch (e) {
      status.textContent = e instanceof Error ? e.message : "请检查账户映射。";
    }
  };
  approve.onclick = async () => {
    const selected = file.files?.[0];
    if (!plan || !selected) return;
    controls.disabled = true;
    status.textContent = "正在创建草稿…";
    try {
      const metadata = { ...plan.metadata, filename: selected.name.trim() };
      const key = digest("web", plan.key, requestHash(metadata));
      const result = await sendDraft(space, { ...plan, key, metadata },
        (suffix, body, idempotency) => api(path + suffix, "POST", JSON.parse(body), idempotency),
        id => api<void>(path + "/" + id + "/original", "PUT", selected),
        () => { status.textContent = "正在上传原件和分片…"; });
      reset();
      config.value = file.value = "";
      status.textContent = result.status === "committed" ? "原批次已提交，无需再次提交。" : "草稿已上传，请核对后确认提交。";
      opened(result.id);
    } catch (e) {
      status.textContent = (e instanceof Error ? e.message : "上传中断。") + " 请核验批次，使用原文件及相同映射重试。";
    } finally {
      controls.disabled = false;
    }
  };
  return panel;
}
