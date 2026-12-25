import assert from "node:assert/strict";
import test from "node:test";
import { memberStatus, renderMembers, type MemberRow } from "../src/renderer/views/members";
import type { GroupMemberView } from "../src/shared/types";

// Minimal DOM: enough for renderMembers (elements, dataset, listeners, focus).
type Listener = (e: { key?: string; target?: Fake; preventDefault(): void }) => void;
class Fake {
  children: Fake[] = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Listener[]>();
  className = "";
  tabIndex = -1;
  text = "";
  parent?: Fake;
  constructor(public tagName: string) {}
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = v; this.children = []; }
  append(...nodes: Fake[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  addEventListener(t: string, fn: Listener) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]); }
  fire(t: string, e: { key?: string; target?: Fake }) {
    let defaulted = false;
    for (const fn of this.listeners.get(t) ?? []) fn({ ...e, preventDefault: () => { defaulted = true; } });
    return defaulted;
  }
  focus() { doc.activeElement = this; }
  closest(sel: string): Fake | null {
    const cls = sel.replace(/^\./, "");
    for (let n: Fake | undefined = this; n; n = n.parent) if (n.className.split(/\s+/).includes(cls)) return n;
    return null;
  }
  all(cls: string): Fake[] {
    return this.children.flatMap((c) => [...(c.className.split(/\s+/).includes(cls) ? [c] : []), ...c.all(cls)]);
  }
}
const doc = { activeElement: null as Fake | null, createElement: (t: string) => new Fake(t) };
(globalThis as unknown as { document: typeof doc }).document = doc;

const member = (id: string, agentId: string, name: string, state: GroupMemberView["state"]): GroupMemberView =>
  ({ id, agentId, name, state }) as GroupMemberView;
const rows: MemberRow[] = [
  { member: member("m1", "claude", "Claude Code", "busy"), needsPermission: false },
  { member: member("m2", "codex", "Codex", "ready"), needsPermission: true },
];

test("members: one row per member, English status, permission marked", () => {
  const panel = renderMembers(rows) as unknown as Fake;
  const cards = panel.all("mc-member-card");
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map((c) => c.dataset.state), ["busy", "permission"]);
  assert.match(panel.textContent, /Working/);
  assert.match(panel.textContent, /Needs permission/);
  assert.equal(cards[1].attributes.get("aria-label"), "Codex, Needs permission");
  assert.equal(panel.all("mc-member-list")[0].tagName, "ul");
});

test("members: logos are mask marks, custom agents get a letter", () => {
  const panel = renderMembers([{ member: member("m1", "acp:zed", "Zed", "ready"), needsPermission: false }]) as unknown as Fake;
  const logo = panel.all("logo")[0];
  assert.equal(logo.dataset.agent, "custom");
  assert.equal(logo.textContent, "Z");
  assert.equal(logo.attributes.get("aria-hidden"), "true");
});

test("members: roving tabindex, arrows move focus, Enter opens", () => {
  const opened: string[] = [];
  const panel = renderMembers(rows, (id) => opened.push(id)) as unknown as Fake;
  const list = panel.all("mc-member-list")[0];
  const [a, b] = panel.all("mc-member-card");
  assert.deepEqual([a.tabIndex, b.tabIndex], [0, -1]);
  a.focus();
  assert.equal(list.fire("keydown", { key: "ArrowDown" }), true);
  assert.equal(doc.activeElement, b);
  assert.deepEqual([a.tabIndex, b.tabIndex], [-1, 0]);
  list.fire("keydown", { key: "Enter" });
  assert.deepEqual(opened, ["m2"]);
  list.fire("keydown", { key: "Home" });
  assert.equal(doc.activeElement, a);
  list.fire("click", { target: b.children[1] });
  assert.deepEqual(opened, ["m2", "m2"]);
});

test("members: empty and status labels", () => {
  assert.match((renderMembers([]) as unknown as Fake).textContent, /No agents in this group/);
  assert.equal(memberStatus({ member: member("m", "pi", "Pi", "needs_auth"), needsPermission: false }), "Needs sign-in");
});

test("members CSS: accent only on the permission status", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("src/renderer/views.css", "utf8");
  const block = css.slice(css.indexOf(".mc-members-panel {"));
  const accentLines = block.split("\n").filter((l) => l.includes("--accent"));
  assert.deepEqual(accentLines.map((l) => l.split("{")[0].trim()), ['.mc-member-card[data-state="permission"] .mc-member-status']);
  assert.doesNotMatch(block, /box-shadow|\/\*[^*]*$/);
});
