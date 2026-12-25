import type { PermissionOptionView } from "../../shared/types";

/** Order on screen and for Tab: the main Allow on the left, all Deny on the right. */
export function orderPermissionOptions(options: PermissionOptionView[]): PermissionOptionView[] {
  const allow = options.filter((o) => o.kind.startsWith("allow"));
  const reject = options.filter((o) => o.kind.startsWith("reject"));
  const other = options.filter((o) => !o.kind.startsWith("allow") && !o.kind.startsWith("reject"));
  const primary = allow.find((o) => o.kind === "allow_once") ?? allow[0];
  return [...(primary ? [primary] : []), ...allow.filter((o) => o !== primary), ...other, ...reject];
}

/** First index of the roving tabindex: the active installed choice, then the first installed agent. */
export function initialRovingIndex(checked: boolean[], installed: boolean[]): number {
  const checkedInstalled = checked.findIndex((on, i) => on && installed[i]);
  if (checkedInstalled >= 0) return checkedInstalled;
  const firstInstalled = installed.findIndex(Boolean);
  return firstInstalled >= 0 ? firstInstalled : 0;
}

/** Arrow, Home, and End keys for the horizontal agent row, going around at the ends. */
export function rovingIndex(length: number, current: number, key: string): number {
  if (length <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  const at = Math.max(0, Math.min(current, length - 1));
  if (key === "ArrowRight" || key === "ArrowDown") return (at + 1) % length;
  if (key === "ArrowLeft" || key === "ArrowUp") return (at - 1 + length) % length;
  return at;
}
