import { node } from "./ui";
import {
  applyThemeMode,
  parseThemeMode,
  persistThemeMode,
  readThemeMode,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from "./ux-helpers";

export { THEME_STORAGE_KEY, type ThemeMode };

interface ThemeOption {
  readonly mode: ThemeMode;
  readonly label: string;
  readonly icon: string;
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    mode: "system",
    label: "跟随系统",
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="8.5" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/></svg>',
  },
  {
    mode: "light",
    label: "浅色",
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06"/></svg>',
  },
  {
    mode: "dark",
    label: "深色",
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 9.9A5.5 5.5 0 0 1 6.1 2.8a5.5 5.5 0 1 0 7.1 7.1Z"/></svg>',
  },
];

let storageBound = false;

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultRoot(): HTMLElement | null {
  return typeof document !== "undefined" ? document.documentElement : null;
}

function syncSwitcherElement(group: Element, current: ThemeMode): void {
  for (const btn of group.querySelectorAll<HTMLButtonElement>("[data-theme-option]")) {
    const active = btn.dataset.themeOption === current;
    btn.className = active ? "theme-switcher-btn active" : "theme-switcher-btn";
    btn.setAttribute("aria-pressed", String(active));
  }
}

function syncAllThemeSwitchers(current: ThemeMode): void {
  if (typeof document === "undefined") return;
  for (const group of document.querySelectorAll("[data-theme-switcher]")) {
    syncSwitcherElement(group, current);
  }
}

export function setThemeMode(mode: ThemeMode): ThemeMode {
  const normalized = persistThemeMode(mode, { storage: defaultStorage(), root: defaultRoot() });
  syncAllThemeSwitchers(normalized);
  return normalized;
}

export function initTheme(): ThemeMode {
  const mode = readThemeMode(defaultStorage());
  applyThemeMode(mode, defaultRoot());
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
      const next = parseThemeMode(event.newValue);
      applyThemeMode(next, defaultRoot());
      syncAllThemeSwitchers(next);
    });
  }
  return mode;
}

export function createThemeSwitcher(options?: { compact?: boolean; ariaLabel?: string }): HTMLElement {
  const compact = options?.compact ?? false;
  const group = node("div", undefined, compact ? "theme-switcher theme-switcher-compact" : "theme-switcher");
  group.dataset.themeSwitcher = "true";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", options?.ariaLabel ?? "外观主题");

  for (const opt of THEME_OPTIONS) {
    const btn = node("button", undefined, "theme-switcher-btn");
    btn.type = "button";
    btn.dataset.themeOption = opt.mode;
    btn.title = opt.label;
    btn.setAttribute("aria-label", opt.label);
    btn.innerHTML = compact ? opt.icon : `${opt.icon}<span>${opt.label}</span>`;
    btn.addEventListener("click", () => {
      setThemeMode(opt.mode);
    });
    group.append(btn);
  }

  syncSwitcherElement(group, readThemeMode(defaultStorage()));
  return group;
}
