import { createPresetAccounts, openCreateAccountModal, PRESET_ACCOUNTS } from "./account-modal";
import type { LedgerApi } from "./bill-model";
import type { AccountItem } from "./dictionaries";
import { node } from "./ui";

export interface OnboardingSpace {
  readonly id: string;
  readonly name: string;
  readonly base_currency: string;
}

export function renderOnboardingCard(params: {
  api: LedgerApi;
  space: OnboardingSpace;
  accounts: readonly AccountItem[];
  onAccountsCreated: (message: string) => Promise<void>;
  onQuickRecord: () => void;
  onGoImports: () => void;
  inform: (text: string, isError?: boolean) => void;
}): HTMLElement {
  const { api, space, accounts, onAccountsCreated, onQuickRecord, onGoImports, inform } = params;
  const activeAccounts = accounts.filter((a) => !a.is_archived);
  const existingSet = new Set(
    accounts.map((a) => `${a.account_kind}:${a.name.trim().toLowerCase()}`),
  );
  const hasFunding = activeAccounts.some((a) => a.account_kind === "funding_account");
  const allPresetsReady = PRESET_ACCOUNTS.every((p) =>
    existingSet.has(`${p.account_kind}:${p.name.trim().toLowerCase()}`),
  );

  const card = node("section", undefined, "panel onboarding-card");
  const head = node("div", undefined, "onboarding-head");
  head.append(
    node("h2", "快速开始：60 秒记好第一笔账"),
    node("p", "当前空间还没有任何流水。先准备好常用账户，然后手记一笔或导入月账单即可开始使用。", "muted"),
  );
  card.append(head);

  const steps = node("ol", undefined, "onboarding-steps");

  // Step 1: Preset common accounts & payment channels
  const step1 = node("li", undefined, hasFunding ? "onboarding-step done" : "onboarding-step");
  const step1Title = node("div", undefined, "onboarding-step-head");
  step1Title.append(
    node("strong", "预置常用账户与支付渠道"),
    node(
      "span",
      hasFunding ? `已就绪 ${activeAccounts.length} 个账户` : "勾选常用项一键创建，之后随时可增改",
      hasFunding ? "badge badge-gain" : "badge badge-info",
    ),
  );
  step1.append(step1Title);

  if (!allPresetsReady) {
    const presetGrid = node("div", undefined, "preset-checklist");
    const boxes: Array<{ key: string; input: HTMLInputElement }> = [];
    for (const spec of PRESET_ACCOUNTS) {
      const exists = existingSet.has(`${spec.account_kind}:${spec.name.trim().toLowerCase()}`);
      const label = node("label", undefined, exists ? "preset-item exists" : "preset-item");
      const input = node("input");
      input.type = "checkbox";
      input.value = spec.key;
      input.checked = true;
      input.disabled = exists;
      const text = node("span");
      text.append(
        node("strong", spec.name),
        node("span", exists ? `${spec.hint} · 已存在` : spec.hint, "muted detail"),
      );
      label.append(input, text);
      presetGrid.append(label);
      if (!exists) boxes.push({ key: spec.key, input });
    }

    const step1Actions = node("div", undefined, "actions");
    const createBtn = node("button", "一键预置常用账户", "primary");
    createBtn.type = "button";
    createBtn.addEventListener("click", async () => {
      const keys = boxes.filter((b) => b.input.checked).map((b) => b.key);
      if (!keys.length) {
        inform("请至少勾选一个要创建的账户。", true);
        return;
      }
      createBtn.disabled = true;
      inform("");
      try {
        const res = await createPresetAccounts({
          api,
          spaceId: space.id,
          baseCurrency: space.base_currency,
          existingAccounts: accounts,
          selectedKeys: keys,
        });
        const msg = res.created.length > 0
          ? `已预置 ${res.created.length} 个常用账户与支付渠道。`
          : "选中的常用账户均已存在。";
        await onAccountsCreated(msg);
      } catch (error) {
        inform(error instanceof Error ? error.message : "预置账户失败，请重试。", true);
      } finally {
        createBtn.disabled = false;
      }
    });

    const customBtn = node("button", "+ 自定义新建账户");
    customBtn.type = "button";
    customBtn.addEventListener("click", () => {
      openCreateAccountModal({
        api,
        spaceId: space.id,
        baseCurrency: space.base_currency,
        onCreated: async (created) => {
          await onAccountsCreated(`账户「${created.name}」已创建。`);
        },
        onError: (msg) => inform(msg, true),
      });
    });

    step1Actions.append(createBtn, customBtn);
    step1.append(presetGrid, step1Actions);
  } else {
    const doneRow = node("div", undefined, "actions");
    doneRow.append(node("span", "常用账户与支付渠道已全部就绪。", "muted detail"));
    const customBtn = node("button", "+ 新建其他账户");
    customBtn.type = "button";
    customBtn.addEventListener("click", () => {
      openCreateAccountModal({
        api,
        spaceId: space.id,
        baseCurrency: space.base_currency,
        onCreated: async (created) => {
          await onAccountsCreated(`账户「${created.name}」已创建。`);
        },
        onError: (msg) => inform(msg, true),
      });
    });
    doneRow.append(customBtn);
    step1.append(doneRow);
  }

  // Step 2: Record first transaction or import first statement
  const step2 = node("li", undefined, "onboarding-step");
  const step2Title = node("div", undefined, "onboarding-step-head");
  step2Title.append(
    node("strong", "记录或导入第一笔账"),
    node("span", "任选其一即可", "muted detail"),
  );
  const step2Actions = node("div", undefined, "actions");
  const manualBtn = node("button", "+ 手记第一笔支出", hasFunding ? "primary" : "");
  manualBtn.type = "button";
  manualBtn.addEventListener("click", onQuickRecord);
  const importBtn = node("button", "导入第一份账单", hasFunding ? "" : "");
  importBtn.type = "button";
  importBtn.addEventListener("click", onGoImports);
  step2Actions.append(manualBtn, importBtn);
  step2.append(step2Title, step2Actions);

  // Step 3: Auto-hide reassurance
  const step3 = node("li", undefined, "onboarding-step onboarding-step-quiet");
  const step3Title = node("div", undefined, "onboarding-step-head");
  step3Title.append(
    node("strong", "记完自动进入收支总览"),
    node("span", "自动收起", "muted detail"),
  );
  step3.append(
    step3Title,
    node("p", "一旦产生任意 1 条支出、收入、流转或退款记录，本引导卡会自动收起并展示收支汇总。", "muted detail"),
  );

  steps.append(step1, step2, step3);
  card.append(steps);
  return card;
}
