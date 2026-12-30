/**
 * A diff is drawn in the active editor, and there is only one. So whatever opens a file and then
 * writes to it goes through here, one after the other: with two at once, the second takes the focus
 * while the first still writes, and the change of one file ends up in the other or nowhere.
 */
export class EditorQueue {
  private last: Promise<unknown> = Promise.resolve();

  /** Runs `work` when everything before it has ended, however it ended. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.last.then(work, work);
    this.last = mine.catch(() => {});
    return mine;
  }
}

export const editorQueue = new EditorQueue();
