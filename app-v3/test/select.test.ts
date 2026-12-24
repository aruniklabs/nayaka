import assert from "node:assert/strict";
import test from "node:test";
import { firstEnabled, lastEnabled, placePopup, renderSelect, stepIndex, typeahead, type SelectOption } from "../src/renderer/views/select";

// ---- Minimal DOM stub (same approach as test/views.test.ts; jsdom is not installed) ----
type Listener = (event: any) => void;

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  id = "";
  className = "";
  type = "";
  hidden = false;
  #text = "";
  constructor(tag: string) { this.tagName = tag; }
  get textContent(): string { return this.#text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.#text = v; this.children = []; }
  append(...nodes: FakeElement[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes: FakeElement[]) { this.children = []; this.append(...nodes); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  addEventListener(t: string, fn: Listener) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]); }
  dispatchEvent(event: any) { for (const fn of this.listeners.get(event.type) ?? []) fn(event); return true; }
  contains(node: FakeElement | null): boolean {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }
  focus() {}
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  target: FakeElement | null = null;
  defaultPrevented = false;
  constructor(type: string, init: { bubbles?: boolean } = {}) { this.type = type; this.bubbles = !!init.bubbles; }
  preventDefault() { this.defaultPrevented = true; }
}

const docListeners = new Map<string, Listener[]>();
const fakeDoc = {
  defaultView: { Event: FakeEvent, addEventListener() {} },
  createElement: (tag: string) => new FakeElement(tag),
  addEventListener: (t: string, fn: Listener) => docListeners.set(t, [...(docListeners.get(t) ?? []), fn]),
  removeEventListener() {},
} as unknown as Document;

const opts: SelectOption[] = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", disabled: true },
  { value: "c", label: "Charlie" },
];

test("pure helpers: enabled edges, wrapping step, typeahead", () => {
  assert.equal(firstEnabled(opts), 0);
  assert.equal(lastEnabled(opts), 2);
  assert.equal(stepIndex(opts, 0, 1), 2, "skips disabled and wraps");
  assert.equal(stepIndex(opts, 2, 1), 0);
  assert.equal(stepIndex(opts, 0, -1), 2);
  assert.equal(typeahead(opts, "c", 0), 2);
  assert.equal(typeahead(opts, "b", 0), -1, "disabled options are not typeahead hits");
  assert.equal(typeahead(opts, "z", 0), -1);
});

test("placePopup keeps the listbox on screen and flips above near the bottom", () => {
  const inView = placePopup({ left: 10, top: 20, right: 110, bottom: 40 }, { width: 120, height: 100 }, { width: 800, height: 600 });
  assert.deepEqual(inView, { left: 10, top: 44 });
  const clamped = placePopup({ left: 760, top: 20, right: 860, bottom: 40 }, { width: 200, height: 100 }, { width: 800, height: 600 });
  assert.equal(clamped.left, 592);
  const flipped = placePopup({ left: 10, top: 550, right: 110, bottom: 570 }, { width: 120, height: 100 }, { width: 800, height: 600 });
  assert.equal(flipped.top, 446);
});

test("renderSelect: native-like value, keyboard and change event", () => {
  const changes: string[] = [];
  const handle = renderSelect({ label: "Agent", options: opts, value: "a" }, { onChange: (v) => changes.push(v) }, fakeDoc);
  const trigger = (handle.element as unknown as FakeElement).children[0];
  assert.equal(trigger.textContent, "Alpha");
  assert.equal(trigger.getAttribute("role"), "combobox");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");

  trigger.dispatchEvent(new FakeEvent("click"));
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const list = (handle.element as unknown as FakeElement).children[1];
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 3);

  trigger.dispatchEvent(Object.assign(new FakeEvent("keydown"), { key: "ArrowDown" }));
  assert.equal(trigger.getAttribute("aria-activedescendant"), `${trigger.id}-option-2`, "skips disabled Beta");

  trigger.dispatchEvent(Object.assign(new FakeEvent("keydown"), { key: "Enter" }));
  assert.equal(handle.getValue(), "c");
  assert.equal(trigger.textContent, "Charlie");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.deepEqual(changes, ["c"]);

  trigger.dispatchEvent(new FakeEvent("click"));
  trigger.dispatchEvent(Object.assign(new FakeEvent("keydown"), { key: "Escape" }));
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
});

test("renderSelect: click option, typeahead, disabled ignored, setValue/setOptions", () => {
  const changes: string[] = [];
  const handle = renderSelect({ label: "Agent", options: opts }, { onChange: (v) => changes.push(v) }, fakeDoc);
  const trigger = (handle.element as unknown as FakeElement).children[0];

  trigger.dispatchEvent(Object.assign(new FakeEvent("keydown"), { key: "c" }));
  assert.equal(handle.getValue(), "c", "typeahead selects on open");

  trigger.dispatchEvent(new FakeEvent("click"));
  const list = (handle.element as unknown as FakeElement).children[1];
  list.children[1].dispatchEvent(new FakeEvent("click")); // disabled Beta
  assert.equal(handle.getValue(), "c");
  list.children[0].dispatchEvent(new FakeEvent("click"));
  assert.equal(handle.getValue(), "a");
  assert.deepEqual(changes, ["c", "a"], "typeahead commit and click each fire once");

  handle.setValue("c");
  assert.equal(trigger.textContent, "Charlie");
  handle.setOptions([{ value: "z", label: "Zulu" }]);
  assert.equal(handle.getValue(), "z", "unknown value falls back to first enabled");
  assert.equal(trigger.textContent, "Zulu");
});
