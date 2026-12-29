export function hasCredentialKey(mapping: unknown): boolean {
  return !!mapping && typeof mapping === "object" && Object.keys(mapping).some(key =>
    /password|passphrase|secret|token|cookie|private[_-]?key|密码/i.test(key));
}

export function normalizeWalletAccounts(mapping: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(mapping, "account_map")) return mapping;
  const { account_map, ...current } = mapping;
  return { ...current, accounts: current.accounts ?? account_map };
}
