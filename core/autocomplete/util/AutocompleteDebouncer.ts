import { v4 as uuidv4 } from "uuid";

export class AutocompleteDebouncer {
  private debounceTimeout: NodeJS.Timeout | undefined = undefined;
  private currentRequestId: string | undefined = undefined;
  private supersede: ((debounced: boolean) => void) | undefined = undefined;

  /**
   * A newer request was answered without waiting (from the cache): the one still waiting is
   * obsolete and must not start a model request.
   */
  cancelPending() {
    if (this.debounceTimeout) {
      clearTimeout(this.debounceTimeout);
      this.debounceTimeout = undefined;
    }
    this.currentRequestId = undefined;
    this.supersede?.(true);
    this.supersede = undefined;
  }

  async delayAndShouldDebounce(debounceDelay: number): Promise<boolean> {
    // Generate a unique ID for this request
    const requestId = uuidv4();
    this.currentRequestId = requestId;

    // Clear any existing timeout
    if (this.debounceTimeout) {
      clearTimeout(this.debounceTimeout);
    }
    // The request that was waiting is superseded: answer it now. Before, its timer was cleared and
    // its promise never settled, so every superseded keystroke left a request hanging (its
    // cleanup never ran).
    this.supersede?.(true);
    this.supersede = undefined;

    // Create a new promise that resolves after the debounce delay
    return new Promise<boolean>((resolve) => {
      this.supersede = resolve;
      this.debounceTimeout = setTimeout(() => {
        // When the timeout completes, check if this is still the most recent request
        const shouldDebounce = this.currentRequestId !== requestId;

        // If this is the most recent request, it shouldn't be debounced
        if (!shouldDebounce) {
          this.currentRequestId = undefined;
        }

        if (this.supersede === resolve) {
          this.supersede = undefined;
        }
        resolve(shouldDebounce);
      }, debounceDelay);
    });
  }
}
