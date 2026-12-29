/**
 * Identity of a text snapshot. Two strings with the same identity are treated as the same
 * document content: length plus two independent 32-bit hashes. The VS Code extension and core
 * both use this function, so a language server's answer can be tied to the exact text a tool read.
 */
export function hashText(text: string): string {
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a ^= c;
    a = Math.imul(a, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) ^ c) >>> 0;
  }
  return `${text.length}:${a.toString(16)}:${b.toString(16)}`;
}

/** VS Code's document text never includes the byte-order mark; file reads can. */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** A few characters that tell one version of a text from another, for people and models. */
export function shortVersion(text: string): string {
  const [, a, b] = hashText(withoutBom(text)).split(":");
  return `${a}${b}`.slice(0, 8);
}
