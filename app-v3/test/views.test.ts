import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promptFailure } from "../src/renderer/activity";
import { sessionToLane, toCard, toTile, type SessionViewInput } from "../src/renderer/views/model";
import { filterCounts, groupRows, rowMatches, shortAge, toRow, visibleRows } from "../src/renderer/views/sessions";
import { renderBoard, type BoardActions } from "../src/renderer/views/board";
import { GUIDE_STEPS, renderGuide, type GuideStep } from "../src/renderer/views/guide";
import { renderGrid, type GridLayout } from "../src/renderer/views/grid";
import { renderReview, type ReviewActions, type ReviewDiffRow, type ReviewModel } from "../src/renderer/views/review";
import { keyText, modKey } from "../src/renderer/keys";
import { toast } from "../src/renderer/views/dom";
import { initialRovingIndex, orderPermissionOptions, rovingIndex } from "../src/renderer/views/picker";

const base: SessionViewInput = {
  key: "s1",
  title: "Fix checkout",
  agentName: "Claude Code",
  agentId: "claude",
  folder: "proyek-toko",
  state: "ready",
  lastAt: 1_000,
};

test("permission, held prompt, and error all need the user", () => {
  assert.equal(
    sessionToLane({
      ...base,
      state: "busy",
      permission: {
        requestId: "p1",
        title: "Write src/cart.ts",
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
      },
    }),
    "needs",
  );
  assert.equal(sessionToLane({ ...base, held: { id: 3, text: "Run tests" } }), "needs");
  assert.equal(sessionToLane({ ...base, state: "error", error: "Agent crashed" }), "needs");
});

test("a failed prompt needs the user until the next turn starts", () => {
  const failed = { ...base, failed: "usage limit" };
  const card = toCard(failed);
  assert.deepEqual([card.lane, card.state, card.status, card.detail], ["needs", "failed", "Prompt failed", "usage limit"]);
  assert.equal(toRow(failed).status, "Prompt failed");
  assert.equal(sessionToLane({ ...failed, state: "busy" }), "working");
  assert.equal(promptFailure("Prompt failed: usage limit"), "usage limit");
  assert.equal(promptFailure("Codex: Prompt failed: usage limit"), "usage limit");
  assert.equal(promptFailure("Action test failed (code 1)"), undefined);
});

test("a session waiting for permission still counts as live", () => {
  const permission = { requestId: "p", title: "x", options: [] };
  assert.equal(toTile({ ...base, state: "busy", permission }).live, true);
  assert.equal(toTile(base).live, false);
});

test("board and grid put Allow before Deny, like the chat card", () => {
  for (const f of ["board", "grid"]) {
    const code = readFileSync(join(process.cwd(), `src/renderer/views/${f}.ts`), "utf8");
    assert.ok(code.indexOf('button("Allow once"') < code.indexOf('button("Deny"'), f);
  }
});

test("starting and busy sessions are working", () => {
  assert.equal(sessionToLane({ ...base, state: "starting" }), "working");
  assert.equal(sessionToLane({ ...base, state: "busy" }), "working");
});

test("finished work with changes is in review, otherwise done", () => {
  assert.equal(sessionToLane({ ...base, changedFiles: 2 }), "review");
  assert.equal(sessionToLane({ ...base }), "done");
  assert.equal(sessionToLane({ ...base, state: "closed" }), "done");
});

test("card keeps the permission choices and progress", () => {
  const card = toCard(
    {
      ...base,
      state: "busy",
      progress: { step: 3, total: 6 },
      permission: {
        requestId: "p1",
        title: "Write src/cart.ts",
        options: [
          { optionId: "deny", name: "Deny", kind: "reject_once" },
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
        ],
      },
    },
    61_000,
  );
  assert.equal(card.lane, "needs");
  assert.equal(card.state, "permission");
  assert.equal(card.command, "Write src/cart.ts");
  assert.equal(card.allowOptionId, "allow");
  assert.equal(card.denyOptionId, "deny");
  assert.equal(card.progress?.total, 6);
  assert.equal(card.age, "1m ago");
});

test("tiles keep only the latest log lines", () => {
  const tile = toTile({ ...base, state: "busy", logs: ["1", "2", "3", "4", "5", "6", "7"] });
  assert.deepEqual(tile.logs, ["3", "4", "5", "6", "7"]);
  assert.equal(tile.state, "working");
});

test("a saved session that is not loaded yet does not claim to have no output", () => {
  assert.equal(toTile({ ...base, state: "closed", saved: true }).saved, true);
  assert.equal(toTile({ ...base, state: "closed" }).saved, false);
});

const rowsAt = 1_700_000_000_000;

test("session rows carry status, branch, cost and age", () => {
  const row = toRow(
    {
      ...base,
      key: "r1",
      state: "busy",
      branch: "feat/auth-v2",
      cost: "$0.42",
      lastAt: rowsAt - 2 * 60_000,
      pinned: true,
    },
    rowsAt,
  );
  assert.equal(row.status, "Working");
  assert.equal(row.tone, "accent");
  assert.equal(row.branch, "feat/auth-v2");
  assert.equal(row.cost, "$0.42");
  assert.equal(row.updated, "2m");
  assert.equal(row.pinned, true);
  assert.equal(shortAge(rowsAt - 3 * 3_600_000, rowsAt), "3h");
});

test("Board and Sessions use one word and one colour per state", () => {
  const permission = { requestId: "p", title: "Write file", options: [] };
  const states = [{ permission }, { held: { id: 1, text: "Run tests" } }, { error: "x" }, { failed: "limit" }, { state: "busy" as const }, { changedFiles: 2 }, {}];
  const words = states.map((s) => {
    const [card, row] = [toCard({ ...base, ...s }), toRow({ ...base, ...s })];
    assert.deepEqual([row.status, row.tone], [card.status, card.tone]);
    return row.status;
  });
  assert.deepEqual(words, ["Needs approval", "Prompt interrupted", "Could not continue", "Prompt failed", "Working", "In review", "Done"]);
});

test("filters separate active lanes from archive", () => {
  const rows = [
    toRow({ ...base, key: "a", state: "busy" }, rowsAt),
    toRow({ ...base, key: "b", held: { id: 1, text: "Run tests" } }, rowsAt),
    toRow({ ...base, key: "c", changedFiles: 2 }, rowsAt),
    toRow({ ...base, key: "d" }, rowsAt),
    toRow({ ...base, key: "e", archived: true }, rowsAt),
  ];
  const counts = filterCounts(rows);
  assert.deepEqual(counts, { all: 4, needs: 1, working: 1, review: 1, finished: 1, pinned: 0, archived: 1 });
  assert.deepEqual(
    rows.filter((row) => rowMatches(row, "archived")).map((row) => row.key),
    ["e"],
  );
  assert.equal(rows.filter((row) => rowMatches(row, "all")).some((row) => row.archived), false);
});

test("search and folder grouping narrow the table", () => {
  const rows = [
    toRow({ ...base, key: "a", folder: "proyek-toko", branch: "feat/auth", lastAt: rowsAt }, rowsAt),
    toRow({ ...base, key: "b", folder: "dokumentasi", branch: "docs/api" }, rowsAt - 60_000),
    toRow({ ...base, key: "c", folder: "dokumentasi", branch: "chore/logs", lastAt: rowsAt }, rowsAt),
  ];
  assert.deepEqual(visibleRows(rows, "all", "docs").map((row) => row.key), ["b"]);
  const groups = groupRows(rows, true);
  assert.deepEqual(groups.map((group) => group.label), ["proyek-toko · 1", "dokumentasi · 2"]);
  assert.equal(groupRows(rows, false).length, 1);
});

// ---- Stub DOM minimum ----
// jsdom tidak ada di node_modules dan registry npm read-only, jadi test render
// memakai stub lokal. Cakupan: API yang dipakai views/{dom,board,grid,review}.ts.

class FakeText {
  nodeType = 3 as const;
  parentNode: FakeElement | null = null;
  constructor(public text: string) {}
  get textContent() {
    return this.text;
  }
}

type FakeNode = FakeElement | FakeText;
type FakeEvent = { key?: string; preventDefault(): void; stopPropagation?(): void };

class FakeElement {
  nodeType = 1 as const;
  children: FakeNode[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, ((event: FakeEvent) => void)[]>();
  id = "";
  tabIndex = -1;
  title = "";
  type = "";
  href = "";
  disabled = false;
  #style: Record<string, string> = {};
  constructor(public tagName: string) {}
  focus() {}

  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  get style() {
    return this.#style;
  }
  get classList() {
    const self = this;
    const all = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add(...cs: string[]) {
        self.className = [...new Set([...all(), ...cs])].join(" ");
      },
      remove(...cs: string[]) {
        self.className = all().filter((c) => !cs.includes(c)).join(" ");
      },
      toggle(c: string, on?: boolean) {
        const has = all().includes(c);
        const want = on ?? !has;
        if (want && !has) self.classList.add(c);
        else if (!want && has) self.classList.remove(c);
        return want;
      },
      contains(c: string) {
        return all().includes(c);
      },
    };
  }
  get firstElementChild(): FakeElement | null {
    return (this.children.find((c): c is FakeElement => c.nodeType === 1) as FakeElement | undefined) ?? null;
  }
  get textContent() {
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [new FakeText(value)];
  }
  append(...nodes: FakeNode[]) {
    for (const n of nodes) {
      n.parentNode = this;
      this.children.push(n);
    }
  }
  prepend(node: FakeNode) {
    node.parentNode = this;
    this.children.unshift(node);
  }
  insertBefore(node: FakeNode, ref: FakeNode | null) {
    node.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at === -1) this.children.push(node);
    else this.children.splice(at, 0, node);
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const at = this.parentNode.children.indexOf(this);
    if (at !== -1) this.parentNode.children.splice(at, 1);
    this.parentNode = null;
  }
  contains(node: FakeNode | null): boolean {
    let cur: FakeNode | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.nodeType === 1 ? (cur as FakeElement).parentNode : null;
    }
    return false;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(type: string, fn: (event: FakeEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const c of el.children) {
        if (c.nodeType === 1) {
          const hit = c as FakeElement;
          if (matches(hit, selector)) out.push(hit);
          walk(hit);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const camelAttr = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

function attrValue(el: FakeElement, name: string): string | undefined {
  return name.startsWith("data-") ? el.dataset[camelAttr(name.slice(5))] : el.attributes.get(name) ?? undefined;
}

function matches(el: FakeElement, selector: string): boolean {
  const tokens = selector.match(/[#.]?[A-Za-z_][\w-]*|\[[^\]=]+(?:=[^\]]+)?\]/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith("#")) {
      if (el.id !== token.slice(1)) return false;
    } else if (token.startsWith(".")) {
      if (!el.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith("[")) {
      const body = token.slice(1, -1);
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);
      const value = eq === -1 ? undefined : body.slice(eq + 1).replace(/^["']|["']$/g, "");
      const current = attrValue(el, name);
      if (current === undefined) return false;
      if (value !== undefined && current !== value) return false;
    } else if (token.toLowerCase() !== el.tagName.toLowerCase()) return false;
  }
  return true;
}

function descendants(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (el: FakeElement) => {
    for (const c of el.children) {
      if (c.nodeType === 1) {
        out.push(c as FakeElement);
        walk(c as FakeElement);
      }
    }
  };
  walk(root);
  return out;
}

function fire(node: FakeElement, type: string, event: FakeEvent) {
  for (const fn of node.listeners.get(type) ?? []) fn(event);
}

const clickNode = (node: FakeElement) => fire(node, "click", { preventDefault() {}, stopPropagation() {} });
const pressKey = (node: FakeElement, key: string) => fire(node, "keydown", { key, preventDefault() {} });

const findByText = (root: FakeElement, tag: string, text: string) =>
  descendants(root).find((n) => n.tagName.toLowerCase() === tag && n.textContent === text) ?? null;

const fakeDocument = {
  body: new FakeElement("body"),
  createElement: (tag: string) => new FakeElement(tag),
  createTextNode: (text: string) => new FakeText(text),
  getElementById(id: string): FakeElement | null {
    const walk = (el: FakeElement): FakeElement | null => {
      for (const c of el.children) {
        if (c.nodeType === 1) {
          const hit = c as FakeElement;
          if (hit.id === id) return hit;
          const deep = walk(hit);
          if (deep) return deep;
        }
      }
      return null;
    };
    return walk(this.body);
  },
};
(globalThis as { document?: unknown }).document = fakeDocument;

const asHost = (node: FakeElement) => node as unknown as HTMLElement;

function recorder() {
  const calls: Record<string, string[]> = {};
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      (calls[name] ??= []).push(args.join("|"));
    };
  return { calls, rec };
}

function boardActions() {
  const { calls, rec } = recorder();
  const actions: BoardActions = {
    allow: rec("allow"),
    deny: rec("deny"),
    resend: rec("resend"),
    cancelHeld: rec("cancelHeld"),
    retry: rec("retry"),
    open: rec("open"),
    showSidebar: rec("showSidebar"),
  };
  return { calls, actions };
}

function reviewActions() {
  const { calls, rec } = recorder();
  const actions: ReviewActions = {
    selectSession: rec("selectSession"),
    selectFile: rec("selectFile"),
    merge: rec("merge"),
    discard: rec("discard"),
    open: rec("open"),
  };
  return { calls, actions };
}

const diffRows: ReviewDiffRow[] = [
  { cls: "ctx", a: "1", b: "1", text: "const a = 1;" },
  { cls: "del", a: "2", b: "2", text: "const b = 2;" },
  { cls: "add", a: "2", b: "3", text: "const b = 3;" },
  { cls: "ctx", a: "3", b: "4", text: "return b;" },
];

function reviewModel(over: Partial<ReviewModel> = {}): ReviewModel {
  return {
    sessions: [{ key: "a", title: "Auth", branch: "feat/auth", files: 2 }],
    key: "a",
    title: "Auth",
    branch: "feat/auth",
    into: "main",
    split: true,
    worktree: true,
    files: [
      { path: "src/a.ts", added: 3, removed: 1 },
      { path: "src/b.ts", added: null, removed: 2 },
    ],
    path: "src/a.ts",
    rows: diffRows,
    comments: [],
    ...over,
  };
}

test("review: empty state says No changes to review", () => {
  const host = new FakeElement("div");
  renderReview(
    asHost(host),
    reviewModel({ key: undefined, files: [], path: undefined, rows: undefined, sessions: [] }),
    reviewActions().actions,
  );
  const empty = host.querySelector(".mc-empty");
  assert.ok(empty);
  assert.match(empty!.textContent, /No changes to review/);
});

test("review: file list marks the selected file and clicking another selects it", () => {
  const host = new FakeElement("div");
  const { calls, actions } = reviewActions();
  renderReview(asHost(host), reviewModel(), actions);
  const rows = host.querySelectorAll(".mc-row");
  assert.equal(rows.length, 2);
  assert.equal(host.querySelectorAll(".mc-row.selected").length, 1);
  assert.equal(rows[0]!.tagName.toLowerCase(), "button");
  assert.match(host.querySelectorAll(".mc-row.selected")[0]!.textContent, /src\/a\.ts/);
  const other = rows.find((row) => row.textContent.includes("src/b.ts"))!;
  clickNode(other);
  assert.deepEqual(calls.selectFile, ["src/b.ts"]);
});

test("review: diff pairs deletions on the left with additions on the right", () => {
  const host = new FakeElement("div");
  renderReview(asHost(host), reviewModel(), reviewActions().actions);
  const split = host.querySelector(".mc-diff-split")!;
  const [left, right] = split.children as FakeElement[];
  assert.match(left.querySelectorAll(".del")[0]!.textContent, /- const b = 2;/);
  assert.match(right.querySelectorAll(".add")[0]!.textContent, /\+ const b = 3;/);
});

test("review: unbalanced del/add keeps both columns the same height", () => {
  const host = new FakeElement("div");
  renderReview(
    asHost(host),
    reviewModel({
      rows: [
        { cls: "del", a: "1", b: "1", text: "one" },
        { cls: "del", a: "2", b: "2", text: "two" },
        { cls: "add", a: "1", b: "3", text: "replaced" },
      ],
    }),
    reviewActions().actions,
  );
  const split = host.querySelector(".mc-diff-split")!;
  const [left, right] = split.children as FakeElement[];
  assert.equal(left.querySelectorAll(".del").length, 2);
  assert.equal(right.querySelectorAll(".add").length, 1);
  const lastRight = right.children[right.children.length - 1] as FakeElement;
  assert.equal(lastRight.className, "");
});

test("review: one column by default and for a file with only new lines", () => {
  const rows: ReviewModel["rows"] = [
    { cls: "hunk", a: "", b: "", text: "@@ -0,0 +1,2 @@" },
    { cls: "add", a: "", b: "1", text: "one" },
    { cls: "add", a: "", b: "2", text: "two" },
  ];
  for (const model of [reviewModel({ split: false }), reviewModel({ split: true, rows })]) {
    const host = new FakeElement("div");
    renderReview(asHost(host), model, reviewActions().actions);
    assert.equal(host.querySelector(".mc-diff-split")!.children.length, 1);
    assert.ok(host.querySelectorAll(".add").length > 0);
  }
});

test("review: comments show as You · line N for the open file only", () => {
  const host = new FakeElement("div");
  renderReview(
    asHost(host),
    reviewModel({
      comments: [
        { path: "src/a.ts", line: 3, text: "Needs a null check." },
        { path: "src/b.ts", line: 9, text: "Wrong file." },
      ],
    }),
    reviewActions().actions,
  );
  const comments = host.querySelectorAll(".mc-comment");
  assert.equal(comments.length, 1);
  assert.equal((comments[0]!.children[0] as FakeElement).textContent, "You · line 3");
  assert.match(comments[0]!.textContent, /Needs a null check\./);
});

test("review: Merge and Discard are disabled while busy or without files", () => {
  const busyHost = new FakeElement("div");
  renderReview(asHost(busyHost), reviewModel({ busy: true }), reviewActions().actions);
  const busyShip = busyHost.querySelector(".mc-ship")!;
  const busyMerge = findByText(busyShip, "button", "Merge into main");
  assert.ok(busyMerge);
  assert.equal(busyMerge!.disabled, true);
  assert.equal(findByText(busyShip, "button", "Discard changes")!.disabled, true);

  const emptyHost = new FakeElement("div");
  renderReview(asHost(emptyHost), reviewModel({ files: [], path: undefined, rows: undefined }), reviewActions().actions);
  assert.equal(findByText(emptyHost.querySelector(".mc-ship")!, "button", "Merge into main")!.disabled, true);

  const readyHost = new FakeElement("div");
  renderReview(asHost(readyHost), reviewModel(), reviewActions().actions);
  assert.equal(findByText(readyHost.querySelector(".mc-ship")!, "button", "Merge into main")!.disabled, false);
});

test("review: other sessions with changes offer Review which calls selectSession", () => {
  const host = new FakeElement("div");
  const { calls, actions } = reviewActions();
  renderReview(
    asHost(host),
    reviewModel({
      sessions: [
        { key: "a", title: "Auth", files: 2 },
        { key: "b", title: "Billing", branch: "feat/bill", files: 5 },
      ],
    }),
    actions,
  );
  const review = findByText(host.querySelector(".mc-ship")!, "button", "Review");
  assert.ok(review);
  clickNode(review!);
  assert.deepEqual(calls.selectSession, ["b"]);
});

const permInput: SessionViewInput = {
  ...base,
  key: "t1",
  state: "busy",
  logs: ["installing"],
  permission: {
    requestId: "p1",
    title: "Write src/cart.ts",
    options: [
      { optionId: "deny", name: "Deny", kind: "reject_once" },
      { optionId: "allow", name: "Allow once", kind: "allow_once" },
    ],
  },
};
const workInput: SessionViewInput = { ...base, key: "t2", state: "busy", logs: ["step 1", "step 2"] };

test("grid: terminal layout renders mc-term-grid with a state per term", () => {
  const host = new FakeElement("div");
  const setLayoutCalls: GridLayout[] = [];
  renderGrid(asHost(host), [toTile(workInput), toTile(permInput)], boardActions().actions, "terminal", (l) =>
    setLayoutCalls.push(l),
  );
  assert.ok(host.querySelector(".mc-term-grid"));
  assert.equal(host.querySelector(".mc-grid"), null);
  const terms = host.querySelectorAll(".mc-term");
  assert.equal(terms.length, 2);
  assert.equal(terms[0]!.dataset.state, "working");
  assert.equal(terms[1]!.dataset.state, "permission");
  assert.ok(terms[1]!.querySelector(".mc-term-ask"));
  assert.equal(terms[0]!.querySelector(".mc-term-ask"), null);
});

test("grid: permission term answers Enter with allow and Escape with deny", () => {
  const host = new FakeElement("div");
  const { calls, actions } = boardActions();
  renderGrid(asHost(host), [toTile(permInput)], actions, "terminal");
  const ask = host.querySelector(".mc-term-ask")!;
  pressKey(ask, "Enter");
  assert.deepEqual(calls.allow, ["t1|p1|allow"]);
  pressKey(ask, "Escape");
  assert.deepEqual(calls.deny, ["t1|p1|deny"]);
});

test("grid: Tiles/Terminal segment reflects the layout and fires setLayout", () => {
  const host = new FakeElement("div");
  const setLayoutCalls: GridLayout[] = [];
  renderGrid(asHost(host), [toTile(workInput)], boardActions().actions, "terminal", (l) => setLayoutCalls.push(l));
  const seg = host.querySelector(".mc-seg")!;
  const segButtons = seg.querySelectorAll("[data-layout]");
  assert.equal(segButtons[0]!.dataset.layout, "tiles");
  assert.equal(segButtons[1]!.dataset.layout, "terminal");
  assert.equal(segButtons[0]!.getAttribute("aria-checked"), "false");
  assert.equal(segButtons[1]!.getAttribute("aria-checked"), "true");
  clickNode(segButtons[0]!);
  assert.deepEqual(setLayoutCalls, ["tiles"]);
});

test("toast: stack is a polite live region and carries the tone", () => {
  fakeDocument.body = new FakeElement("body");
  const node = toast("Session archived", "ok", undefined, 50) as unknown as FakeElement;
  const stack = fakeDocument.getElementById("mc-toasts");
  assert.ok(stack);
  assert.equal(stack!.getAttribute("role"), "status");
  assert.equal(stack!.getAttribute("aria-live"), "polite");
  assert.equal(node.className, "mc-toast");
  assert.equal(node.dataset.tone, "ok");
  assert.ok(stack!.children.includes(node));
});

test("toast: action button runs its callback and removes the toast", () => {
  fakeDocument.body = new FakeElement("body");
  let ran = 0;
  const node = toast("Merge failed", "err", { label: "Retry", run: () => (ran += 1) }, 50) as unknown as FakeElement;
  const retry = findByText(node, "button", "Retry");
  assert.ok(retry);
  clickNode(retry!);
  assert.equal(ran, 1);
  assert.equal(node.parentNode, null);
});

test("board: Sessions button in the head calls showSidebar", () => {
  const host = new FakeElement("div");
  const { calls, actions } = boardActions();
  renderBoard(asHost(host), [toCard(base)], actions);
  const peek = host.querySelector(".mc-head")!.querySelector(".mc-show-sidebar");
  assert.ok(peek);
  clickNode(peek!);
  assert.deepEqual(calls.showSidebar, [""]);
});

test("getting started: only the next open step has a button, and it runs that step", () => {
  const host = new FakeElement("section");
  const ran: string[] = [];
  const draw = (...done: GuideStep[]) => renderGuide(asHost(host), new Set(done), { run: (s) => void ran.push(s), hide: () => void ran.push("hide") });
  const buttons = () => host.querySelectorAll("button").map((b) => b.textContent);
  draw();
  assert.deepEqual(buttons(), ["Hide", "Choose an agent"]);
  draw("agent", "session");
  assert.deepEqual(buttons(), ["Hide", "Choose folder"], "the first step that is still open");
  assert.match(host.textContent, /2 of 5 done/);
  host.querySelectorAll("button").forEach(clickNode);
  assert.deepEqual(ran, ["hide", "folder"]);
  const same = host.querySelector("button");
  draw("session", "agent");
  assert.equal(host.querySelector("button"), same, "no redraw, so the focus stays");
  draw(...GUIDE_STEPS.map((s) => s.id));
  assert.deepEqual(buttons(), ["Hide"]);
  assert.match(host.textContent, /5 of 5 done/);
});

test("sessions: head and row cells share column classes, so narrow rules hide the same column", async () => {
  const { renderSessions } = await import("../src/renderer/views/sessions");
  const host = new FakeElement("div");
  fakeDocument.body.append(host);
  const noop = () => {};
  renderSessions(asHost(host), [toRow(base, 2_000)], { open: noop, pin: noop, archive: noop, clearFinished: noop });
  const col = (n: FakeElement) => n.className.split(/\s+/).find((c) => c.startsWith("mc-cell-")) ?? "";
  const head = host.querySelector(".mc-table-head")!;
  const row = host.querySelector(".mc-row")!;
  const headCols = head.children.filter((c) => c.nodeType === 1).map((c) => col(c as FakeElement));
  const rowCols = row.children.filter((c) => c.nodeType === 1).map((c) => col(c as FakeElement));
  assert.deepEqual(headCols, ["mc-cell-title", "mc-cell-agent", "mc-cell-branch", "mc-cell-status", "mc-cell-updated", "mc-cell-cost", "mc-cell-actions"]);
  assert.deepEqual(rowCols, headCols);
  host.remove();
});

test("sessions: one row is a Tab stop and it follows J/K", async () => {
  const { renderSessions } = await import("../src/renderer/views/sessions");
  const host = new FakeElement("div");
  fakeDocument.body.append(host);
  const noop = () => {};
  renderSessions(asHost(host), [toRow({ ...base, key: "a" }, 2_000), toRow({ ...base, key: "b" }, 2_000)], { open: noop, pin: noop, archive: noop, clearFinished: noop });
  const stops = () => host.querySelectorAll(".mc-row").map((r) => r.tabIndex);
  assert.deepEqual(stops(), [0, -1]);
  pressKey(host.querySelectorAll(".mc-row")[0]!, "j");
  assert.deepEqual(stops(), [-1, 0]);
  host.remove();
});

test("sessions: filters are one Tab stop and arrow keys move between chips", async () => {
  const { renderSessions } = await import("../src/renderer/views/sessions");
  const host = new FakeElement("div");
  fakeDocument.body.append(host);
  const noop = () => {};
  renderSessions(asHost(host), [toRow(base, 2_000)], { open: noop, pin: noop, archive: noop, clearFinished: noop });
  const chips = host.querySelectorAll(".mc-filter");
  const stops = () => chips.map((chip) => chip.tabIndex);
  assert.equal(chips.length, 7);
  assert.deepEqual(stops(), [0, -1, -1, -1, -1, -1, -1]);
  const toolbar = host.querySelector(".mc-toolbar")!.querySelectorAll(".mc-btn");
  assert.deepEqual(toolbar.map((node) => node.tabIndex), [-1, -1]);
  pressKey(chips[0]!, "ArrowRight");
  assert.deepEqual(stops(), [-1, 0, -1, -1, -1, -1, -1]);
  assert.equal(chips[1]!.classList.contains("active"), true);
  assert.equal(chips[1]!.getAttribute("aria-pressed"), "true");
  pressKey(chips[1]!, "ArrowLeft");
  assert.deepEqual(stops(), [0, -1, -1, -1, -1, -1, -1]);
  pressKey(chips[0]!, "ArrowLeft");
  assert.deepEqual(stops(), [-1, -1, -1, -1, -1, -1, 0]);
  assert.equal(chips[6]!.classList.contains("active"), true);
  host.remove();
});

test("sessions: row actions are Tab stops only on the selected row", async () => {
  const { renderSessions } = await import("../src/renderer/views/sessions");
  const host = new FakeElement("div");
  fakeDocument.body.append(host);
  const { calls, rec } = recorder();
  renderSessions(asHost(host), [toRow({ ...base, key: "a" }, 2_000), toRow({ ...base, key: "b" }, 2_000)], {
    open: rec("open"),
    pin: rec("pin"),
    archive: rec("archive"),
    clearFinished: rec("clearFinished"),
  });
  const [row, other] = host.querySelectorAll(".mc-row") as [FakeElement, FakeElement];
  const buttons = row.querySelectorAll(".mc-link");
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((node) => node.tabIndex), [0, 0]);
  assert.deepEqual(other.querySelectorAll(".mc-link").map((node) => node.tabIndex), [-1, -1]);
  clickNode(buttons[0]!);
  clickNode(buttons[1]!);
  assert.deepEqual(calls.pin, ["a|true"]);
  assert.deepEqual(calls.archive, ["a|true"]);
  pressKey(row, " ");
  assert.deepEqual(calls.open, ["a"]);
  host.remove();
});

test("permission choices put primary allow left and all deny right", () => {
  const ordered = orderPermissionOptions([
    { optionId: "deny", name: "Deny", kind: "reject_once" },
    { optionId: "always", name: "Allow always", kind: "allow_always" },
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "deny-always", name: "Deny always", kind: "reject_always" },
  ]);
  assert.deepEqual(ordered.map((o) => o.optionId), ["allow", "always", "deny", "deny-always"]);
  assert.equal(ordered[0]!.kind, "allow_once");
  assert.equal(ordered.at(-1)!.kind.startsWith("reject"), true);
});

test("agent picker roving tabindex wraps and prefers the active installed agent", () => {
  assert.equal(initialRovingIndex([false, false, false], [true, true, true]), 0);
  assert.equal(initialRovingIndex([false, true, false], [true, true, true]), 1);
  assert.equal(initialRovingIndex([false, true, false], [true, false, true]), 0);
  assert.equal(initialRovingIndex([true, false], [false, true]), 1);
  assert.equal(rovingIndex(6, 5, "ArrowRight"), 0);
  assert.equal(rovingIndex(6, 0, "ArrowLeft"), 5);
  assert.equal(rovingIndex(6, 2, "Home"), 0);
  assert.equal(rovingIndex(6, 2, "End"), 5);
});

test("r18 layout keeps picker icons horizontal and compact", () => {
  const root = join(__dirname, "..");
  const css = readFileSync(join(root, "src/renderer/styles.css"), "utf8");
  const html = readFileSync(join(root, "src/renderer/index.html"), "utf8");
  const renderer = readFileSync(join(root, "src/renderer/renderer.ts"), "utf8");
  assert.match(css, /#agent-picker \{[^}]*flex-direction: row; flex-wrap: nowrap;/);
  assert.match(css, /\.agent-option \{ position: relative; flex: 0 0 34px; width: 34px; height: 34px;/);
  assert.match(css, /#new-session-box #start \{[^}]*height: 36px;/);
  assert.match(css, /#new-session-box \.folder-btn \{ flex-direction: row;/);
  assert.equal(html.includes('class="mode-row"'), true);
  assert.equal(html.includes('id="agent-add"'), true);
  assert.equal(renderer.includes("orderPermissionOptions(e.options)"), true);
  assert.equal(renderer.includes("opt.disabled = !a.installed"), false);
  assert.equal(renderer.includes('opt.setAttribute("aria-disabled"'), true);
});

test("on a Mac shortcuts use Cmd and leave Ctrl to text fields and the terminal", () => {
  const ctrl = { ctrlKey: true, metaKey: false };
  const cmd = { ctrlKey: false, metaKey: true };
  assert.deepEqual([modKey(ctrl, false), modKey(ctrl, true), modKey(cmd, true)], [true, false, true]);
  assert.equal(keyText("Search (Ctrl+K)", false), "Search (Ctrl+K)");
  assert.equal(keyText("Search (Ctrl+K), Ctrl 1, Ctrl+Comma", true), "Search (Cmd+K), Cmd 1, Cmd+Comma");
  assert.equal(keyText("Send Ctrl+C to the program", true), "Send Ctrl+C to the program");
  assert.equal(keyText("Press Ctrl+Shift+V to paste", true), "Press Cmd+Option+Shift+V to paste");
});
