import { button, div, ensureFoot, ensureHead, openLink, raw } from "./dom";

/** One diff line as the renderer already parses it (parseDiffRows). */
export interface ReviewDiffRow {
  cls: "hunk" | "add" | "del" | "ctx" | "meta";
  a: string;
  b: string;
  text: string;
}

export interface ReviewFile {
  path: string;
  added: number | null;
  removed: number | null;
}

export interface ReviewComment {
  path: string;
  line: number;
  text: string;
}

export interface ReviewModel {
  /** Sessions that have changes to review, newest first. */
  sessions: { key: string; title: string; branch?: string; files: number }[];
  key?: string;
  title?: string;
  branch?: string;
  into?: string;
  worktree: boolean;
  files: ReviewFile[];
  path?: string;
  /** Parsed diff of `path`, or a message while loading or on error. */
  rows?: ReviewDiffRow[];
  message?: string;
  /** Side by side, as chosen in Settings. A file with only new or only removed lines always gets one column. */
  split: boolean;
  comments: ReviewComment[];
  busy?: boolean;
}

export interface ReviewActions {
  selectSession(key: string): void;
  /** Narrow window: show the folded session sidebar. */
  showSidebar?(): void;
  selectFile(path: string): void;
  merge(): void;
  discard(): void;
  open(key: string): void;
}

const counts = (f: ReviewFile) => [f.added ? `+${f.added}` : "", f.removed ? `-${f.removed}` : ""].filter(Boolean).join(" ");

function diffLine(cls: string, no: string, sign: string, text: string): HTMLElement {
  const row = div(cls);
  const ln = document.createElement("span");
  ln.className = "ln";
  ln.textContent = no;
  row.append(ln, document.createTextNode(`${sign} ${text}`));
  return row;
}

/** One column: removed and added lines below each other. */
function diffUnified(rows: ReviewDiffRow[], base: string, branch: string): HTMLElement {
  const column = div("");
  column.append(div("mc-diff-head", `${base} → ${branch}`));
  const sign = { add: "+", del: "-", ctx: " ", hunk: " ", meta: " " };
  const cls = { add: "add", del: "del", ctx: "", hunk: "mc-help", meta: "mc-help" };
  for (const r of rows) column.append(diffLine(cls[r.cls], r.b || r.a, sign[r.cls], r.text));
  const one = raw(div("mc-diff-split mc-diff-one"));
  one.append(column);
  return one;
}

/** Side-by-side diff: old lines on the left, new lines on the right, context on both. */
function diffSplit(rows: ReviewDiffRow[], base: string, branch: string): HTMLElement {
  const split = raw(div("mc-diff-split"));
  const left = div("");
  const right = div("");
  left.append(div("mc-diff-head", base));
  right.append(div("mc-diff-head", branch));
  const line = diffLine;
  // Pair deletions with the additions that follow, so changed lines sit side by side.
  let dels: ReviewDiffRow[] = [];
  let adds: ReviewDiffRow[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) {
      left.append(dels[i] ? line("del", dels[i].a, "-", dels[i].text) : line("", "", " ", ""));
      right.append(adds[i] ? line("add", adds[i].b, "+", adds[i].text) : line("", "", " ", ""));
    }
    dels = [];
    adds = [];
  };
  for (const r of rows) {
    if (r.cls === "del") {
      if (adds.length) flush();
      dels.push(r);
    } else if (r.cls === "add") adds.push(r);
    else {
      flush();
      if (r.cls === "ctx") {
        left.append(line("", r.a, " ", r.text));
        right.append(line("", r.b, " ", r.text));
      } else {
        left.append(line("mc-help", "", " ", r.text));
        right.append(line("mc-help", "", " ", r.cls === "hunk" ? "" : r.text));
      }
    }
  }
  flush();
  split.append(left, right);
  return split;
}

/** Review and ship (Stitch v2): changed files, side-by-side diff with comments, ship panel. */
export function renderReview(host: HTMLElement, m: ReviewModel, actions: ReviewActions): void {
  const head = ensureHead(host, "Review");
  const headEl = host.querySelector<HTMLElement>(".mc-head");
  if (headEl && actions.showSidebar && !headEl.querySelector(".mc-show-sidebar")) {
    const peek = button("Sessions", false, () => actions.showSidebar?.());
    peek.classList.add("mc-show-sidebar");
    peek.setAttribute("aria-controls", "sidebar");
    headEl.append(peek);
  }
  head.title.textContent = m.title ?? "Review";
  if (m.title) raw(head.title);
  const total = m.files.reduce((n, f) => n + (f.added ?? 0), 0);
  const gone = m.files.reduce((n, f) => n + (f.removed ?? 0), 0);
  head.sub.textContent = m.key
    ? [m.branch, `${m.files.length} ${m.files.length === 1 ? "file" : "files"}`, total || gone ? `+${total} -${gone}` : ""].filter(Boolean).join(" · ")
    : "Nothing is ready to review.";

  let body = host.querySelector<HTMLElement>(".mc-split");
  if (!body) {
    body = div("mc-split");
    const foot = host.querySelector(".mc-foot");
    if (foot) host.insertBefore(body, foot);
    else host.append(body);
  }
  ensureFoot(host).note.textContent = m.sessions.length > 1 ? `${m.sessions.length} sessions have changes` : "";

  if (!m.key) {
    const empty = div("mc-empty");
    empty.append(div("mc-empty-title", "No changes to review"), div("", "Sessions with changed files show up here."));
    const page = div("mc-page");
    page.append(empty);
    body.replaceChildren(page);
    return;
  }

  const files = document.createElement("nav");
  files.className = "mc-panel mc-files";
  files.setAttribute("aria-label", "Changed files");
  files.append(div("mc-section-title mc-pad", "Changed files"));
  for (const f of m.files) {
    const row = raw(button("", false, () => actions.selectFile(f.path)));
    row.className = f.path === m.path ? "mc-row selected" : "mc-row";
    if (f.path === m.path) row.setAttribute("aria-current", "true");
    row.title = f.path;
    for (const [cls, text] of [["mc-cell mc-cell-text", f.path], ["mc-cell", counts(f)]]) {
      const part = document.createElement("span");
      part.className = cls;
      part.textContent = text;
      row.append(part);
    }
    files.append(row);
  }

  const page = div("mc-page");
  if (m.rows?.length) {
    const both = m.rows.some((r) => r.cls === "ctx") || (m.rows.some((r) => r.cls === "add") && m.rows.some((r) => r.cls === "del"));
    page.append((m.split && both ? diffSplit : diffUnified)(m.rows, m.into ?? "base", m.branch ?? "changes"));
    for (const c of m.comments.filter((x) => x.path === m.path)) {
      const box = div("mc-comment");
      const row = div("mc-actions mc-start");
      row.append(div("mc-help", `Sent with your next message as ${c.path.split("/").pop()}:${c.line}`), openLink("Open session", () => actions.open(m.key!)));
      box.append(div("", `You · line ${c.line}`), raw(div("", c.text)), row);
      page.append(box);
    }
  } else {
    const empty = div("mc-empty");
    empty.append(div("", m.message ?? (m.files.length ? "Pick a file to see its diff." : "No changed files.")));
    page.append(empty);
  }

  const ship = document.createElement("aside");
  ship.className = "mc-panel mc-ship";
  const shipSec = div("mc-section flat");
  shipSec.append(div("mc-section-title", "Ship"));
  const acts = div("mc-actions mc-start");
  if (m.worktree) {
    const merge = button(`Merge into ${m.into ?? "main"}`, false, actions.merge);
    const discard = button("Discard changes", false, actions.discard);
    discard.className = "ghost";
    merge.disabled = discard.disabled = !!m.busy || !m.files.length;
    acts.append(merge, discard);
  }
  acts.append(openLink("Open session", () => actions.open(m.key!)));
  shipSec.append(acts);
  shipSec.append(div("mc-help", m.worktree ? "Changes live in a separate worktree until you merge them." : "This session edits the folder directly; there is nothing to merge."));
  ship.append(shipSec);

  if (m.sessions.length > 1) {
    const list = div("mc-section flat");
    list.append(div("mc-section-title", "Other sessions with changes"));
    for (const s of m.sessions.filter((x) => x.key !== m.key)) {
      const field = div("mc-field");
      const label = div("");
      label.append(raw(div("mc-label", s.title)), div("mc-help", [s.branch, `${s.files} ${s.files === 1 ? "file" : "files"}`].filter(Boolean).join(" · ")));
      field.append(label, button("Review", false, () => actions.selectSession(s.key)));
      list.append(field);
    }
    ship.append(list);
  }
  body.replaceChildren(files, page, ship);
}
