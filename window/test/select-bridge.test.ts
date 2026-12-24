import assert from "node:assert/strict";
import test from "node:test";

// Minimal DOM for enhanceSelect: a native <select> whose value lives on the prototype, like the browser.
type Fn = (e: { type: string; target?: unknown; key?: string; stopPropagation(): void; preventDefault(): void }) => void;
class Node0 {
  children: Node0[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Fn[]>();
  className = "";
  classList = { add: (c: string) => { this.className = `${this.className} ${c}`.trim(); } };
  id = "";
  hidden = false;
  tabIndex = 0;
  disabled = false;
  type = "";
  text = "";
  parent?: Node0;
  constructor(public tagName: string) {}
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = v; this.children = []; }
  append(...n: Node0[]) { for (const c of n) { c.parent = this; this.children.push(c); } }
  get firstChild(): Node0 | null { return this.children[0] ?? null; }
  replaceChildren(...n: Node0[]) { this.children = []; this.append(...n); }
  after(n: Node0) { const p = this.parent!; n.parent = p; p.children.splice(p.children.indexOf(this) + 1, 0, n); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  addEventListener(t: string, f: Fn) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]); }
  dispatchEvent(e: { type: string; bubbles?: boolean }) {
    let stopped = false;
    const ev = { ...e, target: this, stopPropagation: () => { stopped = true; }, preventDefault() {} };
    for (let n: Node0 | undefined = this; n && !stopped; n = e.bubbles ? n.parent : undefined) for (const f of n.listeners.get(e.type) ?? []) f(ev);
    return true;
  }
  focus() {}
  contains(n: Node0) { for (let x: Node0 | undefined = n; x; x = x.parent) if (x === this) return true; return false; }
  querySelector(sel: string): Node0 | null {
    const cls = sel.slice(1);
    for (const c of this.children) { if (c.className.split(" ").includes(cls)) return c; const r = c.querySelector(sel); if (r) return r; }
    return null;
  }
}
class FakeOption extends Node0 { constructor(public value: string, label: string, public disabledOpt = false) { super("option"); this.text = label; } }
class FakeSelect extends Node0 {
  _index = 0;
  labels: Node0[] = [];
  get options(): FakeOption[] { return this.children as FakeOption[]; }
}
Object.defineProperty(FakeSelect.prototype, "value", {
  configurable: true,
  get(this: FakeSelect) { return this.options[this._index]?.value ?? ""; },
  set(this: FakeSelect, v: string) { this._index = this.options.findIndex((o) => o.value === v); },
});
Object.defineProperty(FakeSelect.prototype, "selectedIndex", {
  configurable: true,
  get(this: FakeSelect) { return this._index; },
  set(this: FakeSelect, i: number) { this._index = i; },
});
const observers: (() => void)[] = [];
const g = globalThis as Record<string, unknown>;
g.HTMLSelectElement = FakeSelect;
g.MutationObserver = class { constructor(private cb: () => void) {} observe() { observers.push(this.cb); } };
g.Event = class { constructor(public type: string, init?: { bubbles?: boolean }) { Object.assign(this, init); } };
const doc = { createElement: (t: string) => new Node0(t), defaultView: null } as unknown as Document;

test("select bridge: styled pick writes the native value and fires one native change", async () => {
  const { enhanceSelect } = await import("../src/renderer/views/select");
  const label = new Node0("label");
  label.append(Object.assign(new Node0("#text"), { text: "Theme\n" }));
  const native = new FakeSelect("select");
  native.id = "set-theme";
  native.append(new FakeOption("dark", "Dark"), new FakeOption("light", "Light"));
  native.labels = [label];
  label.append(native);
  const seen: string[] = [];
  label.addEventListener("change", (e) => seen.push((e.target as Node0).tagName));

  const handle = enhanceSelect(native as unknown as HTMLSelectElement, doc);
  assert.equal(native.hidden, true, "native element hidden");
  assert.equal(label.children[2], handle.element as unknown as Node0, "styled control sits right after it");
  const trigger = (handle.element as unknown as Node0).children[0];
  assert.equal(trigger.getAttribute("aria-label"), "Theme");
  assert.equal(trigger.textContent, "Dark");

  trigger.dispatchEvent({ type: "click" });
  (handle.element as unknown as Node0).children[1].children[1].dispatchEvent({ type: "click" });
  assert.equal((native as unknown as { value: string }).value, "light");
  assert.deepEqual(seen, ["select"], "only the native change reaches page listeners");
});

test("select bridge: programmatic value and option rebuilds update the styled control", async () => {
  const { enhanceSelect } = await import("../src/renderer/views/select");
  const host = new Node0("div");
  const native = new FakeSelect("select");
  native.id = "diff-source";
  native.setAttribute("aria-label", "Change source");
  host.append(native);
  const handle = enhanceSelect(native as unknown as HTMLSelectElement, doc);
  const trigger = (handle.element as unknown as Node0).children[0];
  assert.equal(trigger.textContent, "");

  native.append(new FakeOption("all", "All changes"), new FakeOption("uncommitted", "Uncommitted"));
  for (const cb of observers) cb();
  assert.equal(trigger.textContent, "All changes");

  (native as unknown as { value: string }).value = "uncommitted";
  assert.equal(handle.getValue(), "uncommitted");
  assert.equal(trigger.textContent, "Uncommitted");
  (native as unknown as { selectedIndex: number }).selectedIndex = 0;
  assert.equal(trigger.textContent, "All changes");
});
