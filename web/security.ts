import {
  createRecoveryModalController,
  formatCountdownMmSs,
  type ReauthResponse,
  type SessionPlatform,
} from "./security-logic";
import { field, node, textInput } from "./ui";

export * from "./security-logic";

export function createPlatformIcon(platform: SessionPlatform): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  if (platform === "ios") {
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", "5.5");
    rect.setAttribute("y", "2.2");
    rect.setAttribute("width", "9");
    rect.setAttribute("height", "15.6");
    rect.setAttribute("rx", "2");
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", "8.8");
    line.setAttribute("y1", "15.2");
    line.setAttribute("x2", "11.2");
    line.setAttribute("y2", "15.2");
    svg.append(rect, line);
  } else if (platform === "macos") {
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", "3");
    rect.setAttribute("y", "3.5");
    rect.setAttribute("width", "14");
    rect.setAttribute("height", "10");
    rect.setAttribute("rx", "1.5");
    const base = document.createElementNS(ns, "path");
    base.setAttribute("d", "M1.8 15.8h16.4");
    svg.append(rect, base);
  } else {
    const circle = document.createElementNS(ns, "circle");
    circle.setAttribute("cx", "10");
    circle.setAttribute("cy", "10");
    circle.setAttribute("r", "7.2");
    const h = document.createElementNS(ns, "path");
    h.setAttribute("d", "M2.8 10h14.4");
    const v = document.createElementNS(ns, "path");
    v.setAttribute("d", "M10 2.8a11 11 0 0 1 0 14.4a11 11 0 0 1 0-14.4Z");
    svg.append(circle, h, v);
  }
  return svg;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }
  return copied;
}

export interface ReauthModalParams {
  submitReauth: (password: string) => Promise<ReauthResponse>;
  createCancelError: () => Error;
  classifyError: (error: unknown) => {
    message: string;
    isRateLimited: boolean;
    retryAfterSeconds?: number;
    isSessionExpired: boolean;
  };
}

export function openReauthModal(params: ReauthModalParams): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const dialog = node("dialog", undefined, "modal-dialog reauth-dialog");
    dialog.setAttribute("aria-label", "安全复验");
    dialog.setAttribute("aria-modal", "true");

    const head = node("div", undefined, "modal-head");
    const titleWrap = node("div");
    titleWrap.append(
      node("h2", "安全复验"),
      node("p", "此敏感操作需要先验证当前密码，验证通过后 10 分钟内有效。", "muted detail"),
    );
    const closeBtn = node("button", "✕", "ghost-btn");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "关闭复验窗口");
    head.append(titleWrap, closeBtn);

    const form = node("form", undefined, "modal-form");
    const pwInput = textInput("reauth_password", "", "password");
    pwInput.autocomplete = "current-password";
    pwInput.required = true;
    pwInput.minLength = 12;
    pwInput.maxLength = 256;
    pwInput.placeholder = "请输入当前账号密码";

    const errorBox = node("p", "", "modal-error");
    errorBox.setAttribute("role", "alert");
    errorBox.hidden = true;

    const countdownBox = node("p", "", "reauth-countdown ds-num");
    countdownBox.setAttribute("role", "status");
    countdownBox.hidden = true;

    const actions = node("div", undefined, "modal-actions");
    const cancelBtn = node("button", "取消");
    cancelBtn.type = "button";
    const submitBtn = node("button", "验证并继续", "primary");
    submitBtn.type = "submit";
    actions.append(cancelBtn, submitBtn);

    form.append(field("当前密码", pwInput), errorBox, countdownBox, actions);
    dialog.append(head, form);
    document.body.append(dialog);

    let settled = false;
    let submitting = false;
    let cooldownTimer: number | null = null;
    let cooldownUntil = 0;

    function clearCooldown() {
      if (cooldownTimer !== null) {
        window.clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
      cooldownUntil = 0;
      countdownBox.hidden = true;
      countdownBox.textContent = "";
      if (!submitting) submitBtn.disabled = false;
    }

    function startCooldown(seconds: number) {
      clearCooldown();
      cooldownUntil = Date.now() + seconds * 1000;
      const tick = () => {
        const remaining = cooldownUntil - Date.now();
        if (remaining <= 0) {
          clearCooldown();
          return;
        }
        submitBtn.disabled = true;
        countdownBox.hidden = false;
        countdownBox.textContent = `尝试次数过多，请等待 ${formatCountdownMmSs(remaining)} 后重试。`;
      };
      tick();
      cooldownTimer = window.setInterval(tick, 1000);
    }

    function cleanup() {
      clearCooldown();
      dialog.remove();
    }

    function finishCancel(error?: Error) {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      cleanup();
      reject(error ?? params.createCancelError());
    }

    closeBtn.addEventListener("click", () => {
      if (!submitting) finishCancel();
    });
    cancelBtn.addEventListener("click", () => {
      if (!submitting) finishCancel();
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (!submitting) finishCancel();
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submitting || cooldownUntil > Date.now()) return;
      errorBox.hidden = true;
      errorBox.textContent = "";
      submitting = true;
      pwInput.disabled = true;
      cancelBtn.disabled = true;
      closeBtn.disabled = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "验证中…";

      void params
        .submitReauth(pwInput.value)
        .then((res) => {
          pwInput.value = "";
          if (settled) return;
          settled = true;
          if (dialog.open) dialog.close();
          cleanup();
          resolve(res.reauth_expires_at);
        })
        .catch((error: unknown) => {
          const info = params.classifyError(error);
          if (info.isSessionExpired) {
            finishCancel(error instanceof Error ? error : new Error(info.message));
            return;
          }
          submitting = false;
          pwInput.disabled = false;
          cancelBtn.disabled = false;
          closeBtn.disabled = false;
          submitBtn.textContent = "验证并继续";
          if (info.isRateLimited) {
            errorBox.hidden = true;
            startCooldown(info.retryAfterSeconds ?? 60);
          } else {
            submitBtn.disabled = false;
            errorBox.textContent = info.message;
            errorBox.hidden = false;
            pwInput.focus();
            pwInput.select();
          }
        });
    });

    dialog.showModal();
    pwInput.focus();
  });
}

export function openRecoveryCodesModal(params: {
  title: string;
  subtitle?: string;
  codes: readonly string[];
  inform: (text: string, isError?: boolean) => void;
  onConfirmClose?: () => Promise<void> | void;
}): void {
  const dialog = node("dialog", undefined, "modal-dialog modal-wide recovery-modal");
  dialog.setAttribute("aria-label", params.title);
  dialog.setAttribute("aria-modal", "true");

  const head = node("div", undefined, "modal-head");
  const titleWrap = node("div");
  titleWrap.append(
    node("h2", params.title),
    node(
      "p",
      params.subtitle ?? "每组恢复码仅可使用一次。离线妥善保管，避免截图上传公共云盘。",
      "muted detail",
    ),
  );
  head.append(titleWrap);

  const warn = node(
    "div",
    "以下 8 组一次性恢复码仅展示这一次，关闭后无法再次查看。",
    "inline-callout",
  );

  const grid = node("div", undefined, "recovery-grid");
  for (const code of params.codes) {
    grid.append(node("code", code, "recovery-chip ds-num"));
  }

  const copyStatus = node("p", "", "muted detail");
  copyStatus.setAttribute("role", "status");

  const copyBtn = node("button", "一键复制全部 8 组");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => {
    void copyToClipboard(params.codes.join("\n")).then((ok) => {
      copyStatus.textContent = ok ? "已复制全部 8 组恢复码到剪贴板。" : "复制失败，请手动选中复制。";
    });
  });

  const confirmCheckbox = textInput("recovery_saved", "yes", "checkbox");
  const confirmLabel = node("label", undefined, "checkbox-field");
  confirmLabel.append(confirmCheckbox, node("span", "我已妥善保存这 8 组一次性恢复码"));

  const doneBtn = node("button", "我已保存，完成", "primary");
  doneBtn.type = "button";
  doneBtn.disabled = true;
  confirmCheckbox.addEventListener("change", () => {
    doneBtn.disabled = !confirmCheckbox.checked;
  });

  const actions = node("div", undefined, "modal-actions");
  actions.append(copyBtn, doneBtn);

  const controller = createRecoveryModalController({
    isConfirmed: () => confirmCheckbox.checked,
    onUnconfirmedCancel: () => {
      copyStatus.textContent = "请先复制并勾选「我已妥善保存这 8 组一次性恢复码」后再关闭。";
    },
    closeAndRemove: () => {
      doneBtn.disabled = true;
      if (dialog.open) dialog.close();
      dialog.replaceChildren();
      dialog.remove();
    },
    ...(params.onConfirmClose ? { onDone: params.onConfirmClose } : {}),
    onError: (error: unknown) => {
      params.inform(error instanceof Error ? error.message : "刷新状态失败，请刷新页面。", true);
    },
  });

  dialog.addEventListener("cancel", (event) => {
    controller.handleCancel(event);
  });

  doneBtn.addEventListener("click", () => {
    controller.handleDone();
  });

  const body = node("div", undefined, "modal-form");
  body.append(warn, grid, copyStatus, confirmLabel, actions);
  dialog.append(head, body);
  document.body.append(dialog);
  dialog.showModal();
  copyBtn.focus();
}

export function openOneTimeTokenModal(params: {
  title: string;
  token: string;
  tokenName?: string;
  inform: (text: string, isError?: boolean) => void;
}): void {
  const dialog = node("dialog", undefined, "modal-dialog modal-wide token-reveal-modal");
  dialog.setAttribute("aria-label", params.title);
  dialog.setAttribute("aria-modal", "true");

  const head = node("div", undefined, "modal-head");
  const titleWrap = node("div");
  titleWrap.append(
    node("h2", params.title),
    ...(params.tokenName ? [node("p", `令牌名称：${params.tokenName}`, "muted detail")] : []),
  );
  head.append(titleWrap);

  const warn = node("div", "明文令牌仅显示这一次，关闭后无法再次查看。", "inline-callout");
  const tokenInput = textInput("revealed_token", params.token);
  tokenInput.readOnly = true;
  tokenInput.className = "token-reveal-input ds-num";

  const copyStatus = node("p", "", "muted detail");
  copyStatus.setAttribute("role", "status");

  const copyBtn = node("button", "一键复制令牌");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => {
    tokenInput.select();
    void copyToClipboard(params.token).then((ok) => {
      copyStatus.textContent = ok ? "明文令牌已复制到剪贴板。" : "复制失败，请手动选中复制。";
      if (ok) params.inform("令牌已复制。");
    });
  });

  const doneBtn = node("button", "我已妥善保存", "primary");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => {
    dialog.close();
    dialog.remove();
  });

  dialog.addEventListener("close", () => dialog.remove());

  const actions = node("div", undefined, "modal-actions");
  actions.append(copyBtn, doneBtn);

  const body = node("div", undefined, "modal-form");
  body.append(warn, field("明文令牌（只读）", tokenInput), copyStatus, actions);
  dialog.append(head, body);
  document.body.append(dialog);
  dialog.showModal();
  tokenInput.select();
}

export function openDangerConfirmModal(params: {
  title: string;
  target: string;
  consequence: string;
  fallback: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
}): void {
  const dialog = node("dialog", undefined, "modal-dialog danger-confirm-dialog");
  dialog.setAttribute("aria-label", params.title);
  dialog.setAttribute("aria-modal", "true");

  const head = node("div", undefined, "modal-head");
  head.append(node("h2", params.title));

  const list = node("dl", undefined, "confirm-facts");
  const appendFact = (term: string, desc: string) => {
    list.append(node("dt", term), node("dd", desc));
  };
  appendFact("操作对象", params.target);
  appendFact("影响后果", params.consequence);
  appendFact("留存说明", params.fallback);

  const errorBox = node("p", "", "modal-error");
  errorBox.setAttribute("role", "alert");
  errorBox.hidden = true;

  const actions = node("div", undefined, "modal-actions");
  const cancelBtn = node("button", "取消");
  cancelBtn.type = "button";
  const confirmBtn = node("button", params.confirmLabel, "danger-fill");
  confirmBtn.type = "button";
  actions.append(cancelBtn, confirmBtn);

  let busy = false;
  cancelBtn.addEventListener("click", () => {
    if (!busy) {
      dialog.close();
      dialog.remove();
    }
  });
  dialog.addEventListener("cancel", (event) => {
    if (busy) {
      event.preventDefault();
    } else {
      dialog.remove();
    }
  });
  dialog.addEventListener("close", () => dialog.remove());

  confirmBtn.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    errorBox.hidden = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = "处理中…";

    void params
      .onConfirm()
      .then(() => {
        if (dialog.open) dialog.close();
        dialog.remove();
      })
      .catch((error: unknown) => {
        busy = false;
        cancelBtn.disabled = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = params.confirmLabel;
        errorBox.textContent = error instanceof Error ? error.message : "操作失败，请稍后重试。";
        errorBox.hidden = false;
      });
  });

  const body = node("div", undefined, "modal-form");
  body.append(list, errorBox, actions);
  dialog.append(head, body);
  document.body.append(dialog);
  dialog.showModal();
  cancelBtn.focus();
}
