import assert from "node:assert/strict";
import test from "node:test";
import { renderNeeds } from "../src/renderer/views/needs";

class FakeText {
  nodeType = 3 as const;
  constructor(public text: string) {}
  get textContent() { return this.text; }
}

class FakeElement {
  nodeType = 1 as const;
  children: (FakeElement | FakeText)[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event: FakeEvent) => void)[]>();
  hidden = false;
  tabIndex = -1;
  #text = "";
  constructor(public tagName: string) {}

  get className() { return this.attributes.get("class") ?? ""; }
  set className(value: string) { this.attributes.set("class", value); }
  get textContent() { return this.#text + this.children.map((c) => c.textContent).join(""); }
  set textContent(value: string) { this.#text = value; this.children = []; }
  append(...nodes: (FakeElement | FakeText)[]) { this.children.push(...nodes); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  addEventListener(type: string, fn: (event: FakeEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatchEvent(event: FakeEvent) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }
  querySelectorAll(selector: string): FakeElement[] {
    const classes = selector.replace(/^\./, "").split(".");
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue;
        const el = child as FakeElement;
        if (classes.every((c) => el.className.split(/\s+/).includes(c))) out.push(el);
        walk(el);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

type FakeEvent = { type: string; key?: string; prevented?: boolean; preventDefault?: () => void };

const fakeDocument = {
  createElement: (tag: string) => new FakeElement(tag),
  createTextNode: (text: string) => new FakeText(text),
};
(globalThis as { document?: unknown }).document = fakeDocument;

test("two items show a badge with the count", () => {
  const host = new FakeElement("div") as unknown as HTMLElement;
  renderNeeds(host, [{ id: "s1", title: "one" }, { id: "s2", title: "two" }], { openSession: () => {} });
  const el = host as unknown as FakeElement;
  assert.equal(el.hidden, false);
  assert.equal(el.querySelector(".attention-count")!.textContent, "2");
  assert.equal(el.querySelectorAll(".mc-needs-item").length, 2);
});

test("click opens the matching session", () => {
  const host = new FakeElement("div") as unknown as HTMLElement;
  const opened: string[] = [];
  renderNeeds(host, [{ id: "s1", title: "one" }], { openSession: (id) => opened.push(id) });
  const row = (host as unknown as FakeElement).querySelector(".mc-needs-item")!;
  row.dispatchEvent({ type: "click" });
  assert.deepEqual(opened, ["s1"]);
});

test("Enter opens the matching session", () => {
  const host = new FakeElement("div") as unknown as HTMLElement;
  const opened: string[] = [];
  renderNeeds(host, [{ id: "s1", title: "one" }], { openSession: (id) => opened.push(id) });
  const row = (host as unknown as FakeElement).querySelector(".mc-needs-item")!;
  row.dispatchEvent({ type: "keydown", key: "Enter", preventDefault: () => {} });
  assert.deepEqual(opened, ["s1"]);
});

test("empty list hides the group", () => {
  const host = new FakeElement("div") as unknown as HTMLElement;
  renderNeeds(host, [], { openSession: () => {} });
  assert.equal((host as unknown as FakeElement).hidden, true);
  assert.equal((host as unknown as FakeElement).querySelector(".mc-nav-group"), null);
});
