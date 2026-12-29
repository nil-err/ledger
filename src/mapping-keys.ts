export function hasCredentialKey(mapping: unknown): boolean {
  return !!mapping && typeof mapping === "object" && Object.keys(mapping).some(key =>
    /password|passphrase|secret|token|cookie|private[_-]?key|密码/i.test(key));
}
