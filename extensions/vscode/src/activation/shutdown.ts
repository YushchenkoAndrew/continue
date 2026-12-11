/**
 * Work that has to finish before the extension host exits. extension.ts returns the promise from
 * deactivate(), which VS Code awaits (for a limited time) before it stops the extension host.
 */
const hooks: (() => Promise<void>)[] = [];

export function onShutdown(hook: () => Promise<void>) {
  hooks.push(hook);
}

export async function runShutdown(): Promise<void> {
  await Promise.allSettled(hooks.map((hook) => hook()));
}
