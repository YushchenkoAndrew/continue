/**
 * Changes of the agent that wait for a yes or no, asked in the chat.
 *
 * The question used to be a notification alone. It has no place for what the change is, it can be
 * closed by accident, and it stayed on the screen when the task was stopped. The chat has a card
 * for it now. Each question belongs to one tool call and is answered once: the first answer counts,
 * from wherever it comes, and later ones find nothing.
 */
interface Question {
  answer: (yes: boolean) => void;
  /** Shows the diff again. */
  review: () => void;
}

export class Decisions {
  private readonly open = new Map<string, Question>();
  /**
   * Tells the chat. "gone": it does not have the call any more, or has stopped it. "nobody": no
   * chat answers.
   */
  notify: (
    toolCallId: string,
    waiting: boolean,
  ) => Promise<"asked" | "gone" | "nobody"> = async () => "nobody";

  /** The answer of the chat; undefined when the chat cannot ask. */
  async ask(
    toolCallId: string,
    review: () => void,
  ): Promise<{ answer: Promise<boolean>; done: () => void } | undefined> {
    this.open.get(toolCallId)?.answer(false);
    let answer!: (yes: boolean) => void;
    const answered = new Promise<boolean>((resolve) => (answer = resolve));
    const question = { answer, review };
    this.open.set(toolCallId, question);
    const done = () => {
      if (this.open.get(toolCallId) !== question) return;
      this.open.delete(toolCallId);
      void this.notify(toolCallId, false);
    };
    const told = await this.notify(toolCallId, true).catch(() => "nobody");
    if (told === "gone") answer(false);
    if (told === "nobody") {
      this.open.delete(toolCallId);
      return undefined;
    }
    return { answer: answered, done };
  }

  decide(toolCallId: string, yes: boolean): boolean {
    const question = this.open.get(toolCallId);
    if (!question) return false;
    this.open.delete(toolCallId);
    question.answer(yes);
    void this.notify(toolCallId, false);
    return true;
  }

  review(toolCallId: string): void {
    this.open.get(toolCallId)?.review();
  }

  /** For the keyboard: the one that waits, if it is the only one. */
  decideOnly(yes: boolean): boolean {
    const [id, ...more] = this.open.keys();
    return !!id && more.length === 0 && this.decide(id, yes);
  }
}

export const decisions = new Decisions();
