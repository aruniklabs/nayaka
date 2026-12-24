/** On a Mac the app shortcuts use Cmd: Ctrl+K, Ctrl+N and Ctrl+B already edit text there. */
export const IS_MAC = typeof navigator !== "undefined" && /^Mac/.test(navigator.platform);

/** The modifier for app shortcuts. Elsewhere the Windows key keeps working like Ctrl, as before. */
export function modKey(ev: Pick<KeyboardEvent, "ctrlKey" | "metaKey">, mac = IS_MAC): boolean {
  return ev.metaKey || (!mac && ev.ctrlKey);
}

/**
 * Shortcut text as shown on screen. Ctrl+C stays: it is the real terminal key on a Mac too.
 * Paste as plain text has its own keys in the Mac menu of Electron.
 */
export function keyText(text: string, mac = IS_MAC): string {
  return mac ? text.replace("Ctrl+Shift+V", "Cmd+Option+Shift+V").replace(/\bCtrl(?=[+ ](?!C\b))/g, "Cmd") : text;
}
