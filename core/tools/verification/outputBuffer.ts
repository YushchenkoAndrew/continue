/** Characters that are kept of the beginning, and as many of the end. */
const HALF = 1_000_000;

/**
 * Output of a process, bounded: of a very long one the beginning and the end are kept. The end is
 * where a test runner writes its result.
 */
export class OutputBuffer {
  private head = "";
  private rest: string[] = [];
  private restSize = 0;
  private dropped = 0;

  constructor(private readonly half = HALF) {}

  add(text: string): void {
    const room = this.half - this.head.length;
    if (room > 0) {
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    if (!text) return;
    this.rest.push(text);
    this.restSize += text.length;
    while (this.restSize - this.rest[0].length >= this.half) {
      const gone = this.rest.shift()!.length;
      this.restSize -= gone;
      this.dropped += gone;
    }
  }

  get truncated(): boolean {
    return this.dropped > 0;
  }

  text(): string {
    return `${this.head}${this.dropped ? `\n… [${this.dropped} characters left out here] …\n` : ""}${this.rest.join("")}`;
  }

  /** Its last characters, without putting all of it together. */
  end(chars: number): string {
    let out = "";
    for (let i = this.rest.length - 1; i >= 0 && out.length < chars; i--)
      out = this.rest[i] + out;
    if (out.length < chars) out = this.head.slice(out.length - chars) + out;
    return out.slice(-chars);
  }
}
