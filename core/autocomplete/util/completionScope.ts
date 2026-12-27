/** 32-bit FNV-1a: a short, deterministic fingerprint for cache scopes (not a security hash). */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * What must be the same for a cached or still-running completion to be valid for a new request:
 * the model, the language, whether multiline is allowed, the prompt format and settings, and the
 * code after the cursor.
 * (The prefix is compared separately: a longer prefix may continue an earlier completion.)
 */
export function completionScope(
  model: string,
  language: string,
  multiline: boolean,
  suffix: string,
  /** The prompt format and generation settings (see promptSettingsKey): a completion made with
   *  another format or other settings must not be reused. */
  settings = "",
): string {
  return `${model}|${language}|${multiline ? "m" : "s"}|${suffix.length}.${fingerprint(suffix)}${settings ? `|${settings}` : ""}`;
}
