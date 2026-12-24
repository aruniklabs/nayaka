import { sessionStatus, sessionToLane, type LaneId, type SessionViewInput, type StatusTone } from "./model";
import { button, div, ensureFoot, ensureHead, raw } from "./dom";

export type SessionFilter = "all" | "needs" | "working" | "review" | "finished" | "pinned" | "archived";

export interface SessionRow {
  key: string;
  title: string;
  agent: string;
  branch: string;
  folder: string;
  lane: LaneId;
  status: string;
  tone: StatusTone;
  updated: string;
  ageMs: number;
  cost: string;
  pinned: boolean;
  archived: boolean;
}

export interface SessionListActions {
  open(key: string): void;
  /** Narrow window: show the folded session sidebar. */
  showSidebar?(): void;
  pin(key: string, pinned: boolean): void;
  archive(key: string, archived: boolean): void;
  clearFinished(): void;
}

export interface RowGroup {
  label: string;
  rows: SessionRow[];
}

const FILTERS: { id: SessionFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "needs", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "review", label: "In review" },
  { id: "finished", label: "Done" },
  { id: "pinned", label: "Pinned" },
  { id: "archived", label: "Archived" },
];

export function shortAge(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function toRow(input: SessionViewInput, now = Date.now()): SessionRow {
  const lane = sessionToLane(input);
  const { status, tone } = sessionStatus(input);
  return {
    key: input.key,
    title: input.title || input.agentName,
    agent: input.agentName,
    branch: input.branch || "",
    folder: input.folder || "workspace",
    lane,
    status,
    tone,
    updated: shortAge(input.lastAt, now),
    ageMs: now - input.lastAt,
    cost: input.cost || "",
    pinned: !!input.pinned,
    archived: !!input.archived,
  };
}

export function rowMatches(row: SessionRow, filter: SessionFilter): boolean {
  if (filter === "archived") return row.archived;
  if (row.archived) return false;
  switch (filter) {
    case "all":
      return true;
    case "needs":
      return row.lane === "needs";
    case "working":
      return row.lane === "working";
    case "review":
      return row.lane === "review";
    case "finished":
      return row.lane === "done";
    case "pinned":
      return row.pinned;
  }
}

export function filterCounts(rows: SessionRow[]): Record<SessionFilter, number> {
  const counts = { all: 0, needs: 0, working: 0, review: 0, finished: 0, pinned: 0, archived: 0 };
  for (const row of rows) {
    for (const filter of FILTERS) if (rowMatches(row, filter.id)) counts[filter.id] += 1;
  }
  return counts;
}

export function searchRows(rows: SessionRow[], query: string): SessionRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => `${row.title} ${row.agent} ${row.branch} ${row.folder}`.toLowerCase().includes(q));
}

export function visibleRows(rows: SessionRow[], filter: SessionFilter, query: string): SessionRow[] {
  return searchRows(rows.filter((row) => rowMatches(row, filter)), query);
}

export function groupRows(rows: SessionRow[], byFolder: boolean): RowGroup[] {
  if (!byFolder) return [{ label: "", rows }];
  const groups = new Map<string, SessionRow[]>();
  for (const row of rows) groups.set(row.folder, [...(groups.get(row.folder) ?? []), row]);
  return [...groups.entries()]
    .map(([folder, list]) => ({
      label: `${folder} · ${list.length}`,
      rows: list,
      recent: Math.min(...list.map((row) => row.ageMs)),
    }))
    .sort((a, b) => a.recent - b.recent)
    .map(({ label, rows: list }) => ({ label, rows: list }));
}

interface Mounted {
  host: HTMLElement;
  toolbar: HTMLElement;
  search: HTMLInputElement;
  filters: HTMLElement;
  table: HTMLElement;
  footNote: HTMLElement;
  groupButton: HTMLButtonElement;
  clearButton: HTMLButtonElement;
  filter: SessionFilter;
  query: string;
  byFolder: boolean;
  selected: string | null;
}

let mounted: Mounted | null = null;

function filterButton(id: SessionFilter, label: string, count: number, run: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "mc-filter";
  node.dataset.filter = id;
  node.append(document.createTextNode(label));
  const tally = document.createElement("span");
  tally.className = "mc-filter-count";
  tally.textContent = String(count);
  node.append(tally);
  node.addEventListener("click", run);
  return node;
}

function cell(text: string, className = ""): HTMLTableCellElement {
  const td = document.createElement("td");
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

function linkButton(label: string, run: () => void): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "mc-link";
  node.textContent = label;
  node.tabIndex = -1;
  node.addEventListener("keydown", (event) => {
    // The button handles its own press; the row must not open the session as well.
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  });
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    run();
  });
  return node;
}

function applyFilterState(m: Mounted): void {
  for (const node of m.filters.querySelectorAll<HTMLElement>("[data-filter]")) {
    const on = node.dataset.filter === m.filter;
    node.classList.toggle("active", on);
    node.setAttribute("aria-pressed", String(on));
    node.tabIndex = on ? 0 : -1;
  }
}

function renderTable(m: Mounted, rows: SessionRow[], actions: SessionListActions): void {
  const list = visibleRows(rows, m.filter, m.query);
  const headRow = m.table.querySelector(".mc-table-head");
  m.table.replaceChildren();
  if (headRow) m.table.append(headRow);
  m.footNote.textContent =
    list.length === 0
      ? "No sessions match this filter."
      : `${list.length} ${list.length === 1 ? "session" : "sessions"} · ${m.filter === "archived" ? "archived" : "active"}`;

  if (list.length === 0) {
    m.table.append(div("mc-table-empty", "No sessions here yet."));
    return;
  }

  const rowNodes: HTMLElement[] = [];
  const select = (key: string) => {
    m.selected = key;
    for (const node of rowNodes) {
      const on = node.dataset.key === key;
      node.classList.toggle("selected", on);
      node.setAttribute("aria-selected", String(on));
      node.tabIndex = on ? 0 : -1;
    }
    syncActionTabs();
    rowNodes.find((node) => node.dataset.key === key)?.focus({ preventScroll: true });
  };

  // Pin and Archive join the Tab order only on the row that is itself the Tab stop.
  const syncActionTabs = () => {
    for (const node of rowNodes) {
      for (const link of node.querySelectorAll<HTMLElement>(".mc-link")) link.tabIndex = node.tabIndex;
    }
  };

  const groups = groupRows(list, m.byFolder);
  for (const group of groups) {
    const groupNode = document.createElement("div");
    groupNode.className = "mc-table-group";
    if (group.label) groupNode.append(raw(div("mc-group-label", group.label)));
    const body = document.createElement("div");
    body.className = "mc-table-body";
    body.setAttribute("role", "rowgroup");

    for (const row of group.rows) {
      const node = document.createElement("div");
      node.className = "mc-row";
      node.dataset.key = row.key;
      // Roving tabindex: only the selected row is a Tab stop, J/K moves inside the table.
      node.tabIndex = m.selected === row.key ? 0 : -1;
      node.setAttribute("role", "row");
      node.setAttribute("aria-selected", String(m.selected === row.key));
      if (m.selected === row.key) node.classList.add("selected");

      const title = div("mc-cell mc-cell-title");
      const name = document.createElement("span");
      name.className = "mc-cell-text";
      name.textContent = name.title = row.title;
      title.append(name);
      if (row.pinned) title.append(div("mc-badge", "Pinned"));
      node.append(title);

      const status = div("mc-cell mc-cell-status");
      const pill = div("mc-pill", row.status);
      pill.dataset.tone = row.tone;
      status.append(pill);
      node.append(
        cell(row.agent, "mc-cell mc-cell-agent"),
        raw(cell(row.branch, "mc-cell mc-cell-branch")),
        status,
        cell(row.updated, "mc-cell mc-cell-updated"),
        cell(row.cost, "mc-cell mc-cell-cost"),
      );

      const actionsCell = div("mc-cell mc-cell-actions");
      actionsCell.append(
        linkButton(row.pinned ? "Unpin" : "Pin", () => actions.pin(row.key, !row.pinned)),
        linkButton(row.archived ? "Restore" : "Archive", () => actions.archive(row.key, !row.archived)),
      );
      node.append(actionsCell);

      node.addEventListener("click", () => actions.open(row.key));
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          actions.open(row.key);
        } else if (event.key === "p") {
          event.preventDefault();
          actions.pin(row.key, !row.pinned);
        } else if (event.key === "e") {
          event.preventDefault();
          actions.archive(row.key, !row.archived);
        } else if (event.key === "j" || event.key === "ArrowDown" || event.key === "k" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "j" || event.key === "ArrowDown" ? 1 : -1;
          const index = rowNodes.indexOf(node);
          const next = rowNodes[index + step];
          if (next) select(next.dataset.key!);
        }
      });
      rowNodes.push(node);
      body.append(node);
    }
    groupNode.append(body);
    m.table.append(groupNode);
  }

  if (!m.selected || !rowNodes.some((node) => node.dataset.key === m.selected)) {
    m.selected = rowNodes[0]?.dataset.key ?? null;
    rowNodes[0]?.classList.add("selected");
    rowNodes[0]?.setAttribute("aria-selected", "true");
    if (rowNodes[0]) rowNodes[0].tabIndex = 0;
  }
  syncActionTabs();
}

function build(host: HTMLElement, actions: () => SessionListActions): Mounted {
  host.replaceChildren();
  const head = ensureHead(host, "Sessions");

  const toolbar = div("mc-toolbar");
  const searchWrap = div("mc-search");
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search sessions";
  search.setAttribute("aria-label", "Search sessions");
  const hint = document.createElement("kbd");
  hint.textContent = "/";
  searchWrap.append(search, hint);
  const groupButton = document.createElement("button");
  groupButton.type = "button";
  groupButton.className = "mc-btn";
  groupButton.tabIndex = -1;
  const clearButton = document.createElement("button");
  clearButton.type = "button";
  clearButton.className = "mc-btn";
  clearButton.tabIndex = -1;
  toolbar.append(searchWrap, groupButton, clearButton);

  const filters = div("mc-filters");
  const table = div("mc-table");
  const headRow = div("mc-table-head");
  headRow.setAttribute("role", "row");
  // Same column class as the row cells, so one container rule hides a column in head and rows.
  for (const label of ["Title", "Agent", "Branch", "Status", "Updated", "Cost", "Actions"]) {
    headRow.append(div(`mc-cell mc-cell-${label.toLowerCase()}`, label));
  }
  table.append(headRow);
  const body = div("mc-page-body");
  body.append(filters, table);

  const keys = div("mc-keys");
  for (const [keysText, label] of [
    ["J/K", "move"],
    ["Enter", "open"],
    ["P", "pin"],
    ["E", "archive"],
  ]) {
    const item = document.createElement("span");
    const kbd = document.createElement("kbd");
    kbd.textContent = keysText;
    item.append(kbd, document.createTextNode(label));
    keys.append(item);
  }

  host.append(toolbar, body, keys);
  const foot = ensureFoot(host);

  const m: Mounted = {
    host,
    toolbar,
    search,
    filters,
    table,
    footNote: foot.note,
    groupButton,
    clearButton,
    filter: "all",
    query: "",
    byFolder: true,
    selected: null,
  };

  search.addEventListener("input", () => {
    m.query = search.value;
    renderTable(m, state.rows, actions());
  });
  groupButton.addEventListener("click", () => {
    m.byFolder = !m.byFolder;
    renderTable(m, state.rows, actions());
  });
  clearButton.addEventListener("click", () => actions().clearFinished());
  host.addEventListener("keydown", (event) => {
    if (event.target === search) {
      if (event.key === "Escape") {
        search.value = "";
        m.query = "";
        renderTable(m, state.rows, actions());
      }
      return;
    }
    if (event.key === "/") {
      event.preventDefault();
      search.focus();
    }
  });

  head.sub.textContent = "";
  return m;
}

const state = { rows: [] as SessionRow[] };

export function renderSessions(host: HTMLElement, rows: SessionRow[], actions: SessionListActions): void {
  state.rows = rows;
  if (!mounted || mounted.host !== host || !host.contains(mounted.table)) {
    mounted = build(host, () => actions);
  }
  const m = mounted;
  const counts = filterCounts(rows);
  const chooseFilter = (id: SessionFilter) => {
    m.filter = id;
    applyFilterState(m);
    renderTable(m, rows, actions);
  };
  const chips = FILTERS.map((filter) =>
    filterButton(filter.id, filter.label, counts[filter.id], () => chooseFilter(filter.id)),
  );
  chips.forEach((chip, index) => {
    chip.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      const nextIndex = (index + step + chips.length) % chips.length;
      chips[nextIndex].focus();
      chooseFilter(FILTERS[nextIndex].id);
    });
  });
  m.filters.replaceChildren(...chips);
  applyFilterState(m);
  m.groupButton.textContent = m.byFolder ? "Group by folder" : "Group by time";
  m.groupButton.setAttribute("aria-pressed", String(m.byFolder));
  const finished = rows.filter((row) => !row.archived && row.lane === "done").length;
  m.clearButton.textContent = `Archive ${finished} done`;
  m.clearButton.hidden = finished === 0;

  const head = host.querySelector<HTMLElement>(".mc-head");
  if (head && actions.showSidebar && !head.querySelector(".mc-show-sidebar")) {
    const peek = button("Sessions", false, () => actions.showSidebar?.());
    peek.classList.add("mc-show-sidebar");
    peek.setAttribute("aria-controls", "sidebar");
    head.append(peek);
  }
  const sub = head?.querySelector<HTMLElement>(".mc-sub");
  if (sub) {
    const archived = counts.archived;
    sub.textContent = `${counts.all} active · ${archived} archived`;
  }
  renderTable(m, rows, actions);
}
