const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Without the escape codes a terminal uses for colours and the cursor. */
export function stripAnsi(s: string): string {
  return s.includes("\u001b") ? s.replace(ANSI, "") : s;
}
