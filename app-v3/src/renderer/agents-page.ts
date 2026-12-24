/** Settings > Agents: the agents on this computer, how each one starts, and those that can be installed. */
import type { AgentInfo, AgentPatch, AgentUpdate, AppApi, MaoApi, RegistryAgentView, UpdateMode } from "../shared/types";
import { segments, settingRow, switchBox } from "./views/controls";
import { button, div, raw, toast } from "./views/dom";
import { enhanceSelect } from "./views/select";

type Api = AppApi & Pick<MaoApi, "listAgents" | "listRegistry" | "installRegistryAgent" | "removeCustomAgent" | "openExternal" | "onRegistryLog">;

export interface AgentsHost {
  agents(): AgentInfo[];
  /** The rest of the window uses the list too. */
  setAgents(all: AgentInfo[]): void;
  logo(id: string, svg?: string): HTMLElement;
  icon(name: string, size: number): SVGSVGElement;
  menu(anchor: HTMLElement, items: { label: string; run: () => void }[]): void;
  confirm(title: string, message: string, ok: string): Promise<boolean>;
  error(err: unknown): string;
  /** These open a terminal in which the official command runs. */
  install(a: AgentInfo): Promise<void>;
  login(a: AgentInfo): Promise<void>;
  update(a: AgentInfo): Promise<void>;
  addOwn(): Promise<void>;
  addSsh(): Promise<void>;
  openAccounts(): void;
}

export interface AgentsPage {
  /** Settings > Agents is on screen. */
  open(): void;
  /** The list of agents changed. */
  changed(): void;
  check(): Promise<void>;
}

const DAY = 24 * 60 * 60 * 1000;
const UPDATES: readonly (readonly [UpdateMode, string])[] = [["off", "Off"], ["remind", "Remind me"], ["auto", "Automatic"]];
const UPDATE_NOTE: Record<UpdateMode, string> = {
  off: "Nayaka does not look for new versions by itself.",
  remind: "Nayaka looks when it starts and once a day, and shows here what is new.",
  auto: "Nayaka looks when it starts and once a day, and updates the agents that no open session uses.",
};
const WITH_ACCOUNTS = ["claude", "codex", "antigravity"];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const domId = (agent: string, part: string) => `ag-${agent}-${part}`;

/** Also an agent whose own command is wrong: it can only be corrected in its row. */
const isMine = (a: AgentInfo) => a.installed || !!a.custom || !!a.ownCommand;

export function initAgentsPage(api: Api, host: AgentsHost): AgentsPage {
  const mine = $("ag-mine");
  const more = $("ag-more");
  const search = $<HTMLInputElement>("ag-search");
  const note = $("ag-updates-note");
  const updates = new Map<string, AgentUpdate>();
  const expanded = new Set<string>();
  /** Agents that are being downloaded, with the last line of the installer. */
  const busy = new Map<string, string>();
  const failed = new Map<string, string>();
  let registry: RegistryAgentView[] | null = null;
  let registryError = "";
  let mode: UpdateMode = "off";
  let timer: number | undefined;

  /** Draws a list again without losing the control that has the focus. */
  function draw(list: HTMLElement, rows: HTMLElement[]): void {
    const at = document.activeElement?.id;
    const had = !!at && list.contains(document.activeElement);
    list.replaceChildren(...rows);
    if (had) document.getElementById(at)?.focus({ preventScroll: true });
  }

  /** Runs a change and shows what came of it. False when it did not work. */
  async function change(run: () => Promise<AgentInfo[]>, problem?: HTMLElement): Promise<boolean> {
    try {
      host.setAgents(await run());
      return true;
    } catch (err) {
      if (problem) problem.textContent = host.error(err);
      else {
        toast(host.error(err), "err");
        drawMine();
      }
      return false;
    }
  }
  const set = (a: AgentInfo, patch: AgentPatch | null, problem?: HTMLElement) => change(() => api.setAgentSettings(a.id, patch), problem);

  // ---------- Installed ----------

  function badge(id: string, svg?: string): HTMLElement {
    const b = document.createElement("span");
    b.className = "ag-logo";
    b.setAttribute("aria-hidden", "true");
    b.append(host.logo(id, svg));
    return b;
  }

  function mineRow(a: AgentInfo): HTMLElement {
    const id = (part: string) => domId(a.id, part);
    const li = document.createElement("li");
    li.className = "ag-row";
    li.classList.toggle("is-off", !!a.off || !a.installed);
    const line = div("ag-line");
    const who = div("ag-who");
    const command = a.registry ? `ACP Registry · ${a.registry.version}` : a.ownCommand || a.command || "";
    who.append(raw(div("ag-name", a.name)), raw(div("ag-cmd", command)));
    line.append(badge(a.id, a.icon), who);
    if (!a.installed) line.append(div("ag-state is-warn", "Program not found"));
    if (a.full) line.append(div("ag-state is-warn", "Full access"));

    const update = updates.get(a.id);
    if (update) {
      const b = button(busy.has(a.id) ? "Updating…" : "Update", false, () => void runUpdate(a, update));
      b.classList.add("small");
      b.id = id("update");
      b.disabled = busy.has(a.id);
      b.title = `${update.from} to ${update.to}`;
      b.setAttribute("aria-label", `Update ${a.name} from ${update.from} to ${update.to}`);
      line.append(b);
    }

    if (a.installed && (a.chatMissing || (a.ways && a.ways.length > 1))) {
      const way = div("");
      way.id = id("way");
      way.setAttribute("aria-label", `How ${a.name} opens`);
      line.append(segments(way, [["chat", "Chat"], ["cli", "CLI"]], a.cli ? "cli" : "chat", (v) => void (a.chatMissing ? addChat(a) : set(a, { cli: v === "cli" }))));
    } else if (a.installed) {
      line.append(div("ag-state", a.ways?.[0] === "cli" ? "CLI only" : "Chat only"));
    }
    const on = switchBox(id("on"), `Offer ${a.name} for new sessions`, !a.off && a.installed, (v) => void set(a, { off: !v }));
    on.disabled = !a.installed;
    on.title = a.off ? "Off: not offered for new sessions" : "On: offered for new sessions";

    const menu = button("", false, () => host.menu(menu, actions(a)));
    menu.className = "icon-btn";
    menu.id = id("menu");
    menu.setAttribute("aria-label", `More for ${a.name}`);
    menu.setAttribute("aria-haspopup", "menu");
    menu.append(host.icon("more", 16));

    const isOpen = expanded.has(a.id);
    const toggle = button("", false, () => {
      if (!expanded.delete(a.id)) expanded.add(a.id);
      drawMine();
    });
    toggle.className = "icon-btn ag-toggle";
    toggle.id = id("toggle");
    toggle.setAttribute("aria-label", `Settings of ${a.name}`);
    toggle.setAttribute("aria-expanded", String(isOpen));
    toggle.setAttribute("aria-controls", id("details"));
    toggle.append(host.icon("chevron", 16));
    who.addEventListener("click", () => toggle.click());
    line.append(on, menu, toggle);
    li.append(line);
    if (busy.get(a.id)) li.append(raw(div("ag-status", busy.get(a.id))));
    if (failed.has(a.id)) {
      const problem = raw(div("ag-status is-warn", failed.get(a.id)));
      problem.setAttribute("role", "alert");
      li.append(problem);
    }
    if (isOpen) li.append(details(a));
    return li;
  }

  /** Claude Code and Codex need a small adapter for a chat. It is not part of Nayaka, so the user decides. */
  async function addChat(a: AgentInfo): Promise<void> {
    if (await host.confirm(`Chat with ${a.name}`, `A chat needs an adapter that connects ${a.name} to Nayaka. It is downloaded from npmjs.com into the data folder of Nayaka, in a terminal where you can follow it.`, "Download adapter")) {
      await host.install(a).catch((err) => toast(host.error(err), "err"));
    }
    drawMine();
  }

  /** What is less often needed, behind the three dots. */
  function actions(a: AgentInfo): { label: string; run: () => void }[] {
    const terminal = (run: () => Promise<void>) => () => void run().catch((err) => toast(host.error(err), "err"));
    const items: { label: string; run: () => void }[] = [];
    if (a.canLogin) items.push({ label: "Log in", run: terminal(() => host.login(a)) });
    if (WITH_ACCOUNTS.includes(a.id)) items.push({ label: "Manage accounts", run: host.openAccounts });
    if (a.canUpdate) items.push({ label: "Update in a terminal", run: terminal(() => host.update(a)) });
    const site = a.site ?? registry?.find((r) => r.id === a.registry?.id)?.website;
    if (site) items.push({ label: "Open website", run: () => void api.openExternal(site) });
    if (a.off || a.cli || a.full || a.ownCommand || a.args || a.env?.length || a.options?.some((o) => o.currentValue !== null)) {
      items.push({ label: "Reset settings", run: () => void reset(a) });
    }
    if (a.custom && !a.found) items.push({ label: a.registry ? "Uninstall" : "Remove from the list", run: () => void remove(a) });
    return items.length ? items : [{ label: "Show settings", run: () => { expanded.add(a.id); drawMine(); } }];
  }

  async function reset(a: AgentInfo): Promise<void> {
    if (!(await host.confirm(`Reset ${a.name}`, "The command, model, permissions, arguments and environment variables you set here go back to how they were at first.", "Reset"))) return;
    for (const o of a.options ?? []) {
      if (o.currentValue !== null && !(await change(() => api.setAgentDefault(a.id, o.id, null)))) return;
    }
    await set(a, null);
  }

  async function remove(a: AgentInfo): Promise<void> {
    const ok = a.registry
      ? await host.confirm(`Uninstall ${a.name}`, "This deletes the program that Nayaka downloaded, and its settings here. Your account and your projects stay as they are.", "Uninstall")
      : await host.confirm(`Remove ${a.name}`, "This removes the agent and its settings from Nayaka. The program itself stays on your computer.", "Remove");
    if (!ok) return;
    expanded.delete(a.id);
    updates.delete(a.id);
    if (await change(() => api.removeCustomAgent(a.id))) await loadRegistry(false);
  }

  function details(a: AgentInfo): HTMLElement {
    const id = (part: string) => domId(a.id, part);
    const box = div("ag-details");
    box.id = id("details");

    const textRow = (part: "command" | "args", name: string, about: string, value: string, hint: string) => {
      const input = document.createElement("input");
      input.type = "text";
      input.id = id(part);
      input.value = value;
      input.placeholder = hint;
      input.spellcheck = false;
      const row = settingRow(name, about, input, input.id);
      const problem = div("ag-problem");
      problem.setAttribute("role", "alert");
      input.addEventListener("input", () => (problem.textContent = ""));
      input.addEventListener("change", () => void set(a, { [part]: input.value }, problem));
      box.append(row.row, problem);
    };
    const selectRow = (part: string, name: string, about: string, options: [string, string][], value: string, pick: (v: string) => void) => {
      const select = document.createElement("select");
      select.id = id(part);
      select.setAttribute("aria-label", `${name} for ${a.name}`);
      select.append(...options.map(([v, label]) => new Option(label, v, false, v === value)));
      select.addEventListener("change", () => pick(select.value));
      box.append(settingRow(name, about, select).row);
      enhanceSelect(select);
    };

    if (!a.registry) textRow("command", "Command", a.custom && !a.found ? "Another program instead of the one you added. Its arguments stay the same." : "Leave it empty to use the copy Nayaka finds on this computer.", a.ownCommand ?? "", a.command ?? "");

    const chat = !a.ways || a.ways.includes("chat");
    if (chat && a.options) {
      for (const o of a.options) {
        const all: [string, string][] = o.type === "boolean" ? [["true", "On"], ["false", "Off"]] : o.options.map((x) => [x.value, x.name]);
        const model = o.category === "model";
        selectRow(o.id, model ? "Model" : o.category === "thought_level" ? "Effort" : o.name, model ? "For new chats. Choosing another model in a chat changes this too." : "For new chats.",
          [["", "Agent default"], ...all], o.currentValue === null ? "" : String(o.currentValue),
          (v) => void change(() => api.setAgentDefault(a.id, o.id, v === "" ? null : o.type === "boolean" ? v === "true" : v)));
      }
    } else if (chat) {
      box.append(settingRow("Model and effort", `${a.name} tells Nayaka which models it has when a chat starts. Start one chat, then choose here.`, null).row);
    }

    if (a.chatMissing) {
      const get = button("Download adapter", false, () => void addChat(a));
      get.classList.add("small");
      get.id = id("adapter");
      box.append(settingRow("Chat", `Not set up yet: a chat needs an adapter that connects ${a.name} to Nayaka.`, get).row);
    }

    if (chat || a.fullCli) {
      const where = !a.fullCli ? "In a terminal the setting of the agent itself counts." : !chat ? "For sessions in a terminal." : "For chats and terminals.";
      selectRow("full", "Permissions", a.full ? `Commands and file changes run without asking you. ${where}` : `You are asked before the agent acts. ${where}`,
        [["ask", "Ask first"], ["full", "Full access"]], a.full ? "full" : "ask", (v) => void setFull(a, v === "full"));
    }
    if (a.ways?.includes("cli")) textRow("args", "Arguments", "Added to the command when it opens in a terminal.", a.args ?? "", "None");
    box.append(environment(a));
    return box;
  }

  async function setFull(a: AgentInfo, full: boolean): Promise<void> {
    if (full && !(await host.confirm(`Full access for ${a.name}`,
      "The agent then changes files and runs commands without asking you, also outside the project folder. Use it only for work you can undo, for example in a separate copy.", "Allow full access"))) {
      drawMine();
      return;
    }
    await set(a, { full });
  }

  function environment(a: AgentInfo): HTMLElement {
    const id = (part: string) => domId(a.id, part);
    const names = a.env ?? [];
    const box = div("ag-env");
    box.append(settingRow("Environment", names.length ? "The agent gets these variables. The values are stored encrypted and not shown again." : "Variables that only this agent gets, for example an API key. The values are stored encrypted.", null).row);
    for (const name of names) {
      const row = div("ag-var");
      const b = button("Remove", false, () => void set(a, { env: { [name]: null } }));
      b.className = "ghost small";
      b.id = id(`env-${name}`);
      b.setAttribute("aria-label", `Remove ${name}`);
      row.append(raw(div("ag-var-name", name)), b);
      box.append(row);
    }
    const form = document.createElement("form");
    form.className = "ag-var-form";
    const field = (part: string, label: string, type: string) => {
      const input = document.createElement("input");
      input.type = type;
      input.id = id(part);
      input.placeholder = label;
      input.setAttribute("aria-label", `${label} for ${a.name}`);
      input.autocomplete = "off";
      input.spellcheck = false;
      form.append(input);
      return input;
    };
    const name = field("env-name", "Name", "text");
    const value = field("env-value", "Value", "password");
    const add = button("Add", false, () => undefined);
    add.type = "submit";
    add.classList.add("small");
    form.append(add);
    const problem = div("ag-problem");
    problem.setAttribute("role", "alert");
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      problem.textContent = "";
      if (!name.value.trim()) {
        problem.textContent = "Write a name for the variable.";
        name.focus();
        return;
      }
      add.disabled = true;
      void set(a, { env: { [name.value.trim()]: value.value } }, problem).finally(() => (add.disabled = false));
    });
    box.append(form, problem);
    return box;
  }

  function drawMine(): void {
    const all = host.agents().filter(isMine);
    const ready = all.filter((a) => a.installed).length;
    $("ag-mine-count").textContent = ready ? String(ready) : "";
    const empty = document.createElement("li");
    empty.className = "ag-empty";
    empty.textContent = "No agent was found on this computer. Install one from the list below, or choose Refresh if you just installed one yourself.";
    draw(mine, all.length ? all.map(mineRow) : [empty]);
    $("settings-summary").textContent = updates.size ? plural(updates.size, "agent update") : "";
  }

  // ---------- Available to install ----------

  /** Built-in agents that are missing, then the registry and the agents from their own website. */
  function available(): { id: string; name: string; about: string; facts: string[]; icon?: string; site?: string; can: boolean; install?: () => void }[] {
    const own = host.agents().filter((a) => !isMine(a)).map((a) => ({
      id: a.id, name: a.name, about: "", facts: ["Opens the official installer in a terminal"], icon: a.icon, site: a.site, can: true,
      install: () => void host.install(a).catch((err) => toast(host.error(err), "err")),
    }));
    const rest = (registry ?? []).filter((r) => !r.builtinName && !r.agentId && !r.installedVersion).map((r) => ({
      id: `acp:${r.id}`, name: r.name, about: r.description ?? "", icon: r.icon, site: r.website, can: !!r.method,
      facts: r.version ? [r.version, r.license ?? "", r.from ? `from ${r.from}` : "not available for this system"].filter(Boolean) : ["Installed from its own website"],
      install: r.version ? () => void installRegistry(r) : undefined,
    }));
    return [...own, ...rest];
  }

  function drawMore(): void {
    const all = available();
    const q = search.value.trim().toLowerCase();
    const shown = all.filter((a) => !q || `${a.name} ${a.id} ${a.about}`.toLowerCase().includes(q));
    $("ag-more-count").textContent = registry ? String(all.length) : "";
    const rows = shown.map((a) => {
      const li = document.createElement("li");
      li.className = "ag-row";
      const line = div("ag-line");
      const who = div("ag-who");
      who.append(raw(div("ag-name", a.name)));
      if (a.about) who.append(raw(div("ag-about", a.about)));
      const facts = div("ag-facts");
      for (const f of a.facts) facts.append(Object.assign(document.createElement("span"), { textContent: f }));
      who.append(facts);
      line.append(badge(a.id, a.icon), who);
      const site = a.site;
      if (site) {
        const b = button("Website", false, () => void api.openExternal(site));
        b.className = "ghost small";
        b.id = domId(a.id, "site");
        b.title = site;
        b.setAttribute("aria-label", `Website of ${a.name}`);
        line.append(b);
      }
      if (a.install) {
        const b = button(busy.has(a.id) ? "Installing…" : "Install", false, a.install);
        b.classList.add("small");
        b.id = domId(a.id, "install");
        b.disabled = busy.has(a.id) || !a.can;
        b.setAttribute("aria-label", `Install ${a.name}`);
        line.append(b);
      }
      li.append(line);
      const status = raw(div("ag-status", busy.get(a.id) ?? ""));
      status.id = domId(a.id, "status");
      status.setAttribute("role", "status");
      if (failed.has(a.id)) {
        status.classList.add("is-warn");
        status.textContent = failed.get(a.id)!;
      }
      li.append(status);
      return li;
    });
    const line = (text: string) => {
      const li = document.createElement("li");
      li.className = "ag-empty";
      li.textContent = text;
      return li;
    };
    if (registryError) {
      const li = line(registryError);
      const again = button("Try again", false, () => void loadRegistry(true));
      again.classList.add("small");
      li.append(again);
      rows.push(li);
    } else if (!registry) rows.push(line("Loading the list of agents…"));
    else if (!rows.length) rows.push(line(`No agent matches "${search.value.trim()}".`));
    draw(more, rows);
  }

  async function loadRegistry(fresh: boolean): Promise<void> {
    registryError = "";
    if (fresh) registry = null;
    drawMore();
    try {
      registry = await api.listRegistry(fresh);
      for (const r of registry) {
        if (r.agentId && r.installedVersion && r.version && r.version !== r.installedVersion && !updates.has(r.agentId)) {
          updates.set(r.agentId, { id: r.agentId, name: r.name, from: r.installedVersion, to: r.version, registry: r.id });
        }
      }
    } catch (err) {
      registryError = host.error(err);
    }
    drawMore();
    drawMine();
    const all = registry;
    if (!all?.some((r) => r.version && !r.icon)) return;
    try {
      const icons = await api.agentIcons(false);
      for (const r of all) r.icon ??= icons[r.id];
      drawMore();
    } catch {
      // Without a logo the first letter stands there.
    }
  }

  async function installRegistry(r: Pick<RegistryAgentView, "id" | "name">): Promise<void> {
    const id = `acp:${r.id}`;
    if (busy.has(id)) return;
    busy.set(id, "Downloading…");
    failed.delete(id);
    drawMore();
    drawMine();
    try {
      const all = await api.installRegistryAgent(r.id);
      updates.delete(id);
      toast(`${r.name} is ready. Choose it when you start a session.`, "ok");
      host.setAgents(all);
      registry = await api.listRegistry(false).catch(() => registry);
    } catch (err) {
      failed.set(id, host.error(err));
    }
    busy.delete(id);
    drawMore();
    drawMine();
  }

  api.onRegistryLog(({ id, text }) => {
    const line = text.trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 160);
    if (!line || !busy.has(`acp:${id}`)) return;
    busy.set(`acp:${id}`, line);
    const status = document.getElementById(domId(`acp:${id}`, "status"));
    if (status) status.textContent = line;
  });

  // ---------- Updates ----------

  async function runUpdate(a: AgentInfo, u: AgentUpdate): Promise<void> {
    if (u.registry) return installRegistry({ id: u.registry, name: a.name });
    await host.update(a).catch((err) => toast(host.error(err), "err"));
  }

  async function check(install: boolean, asked: boolean): Promise<void> {
    const b = $<HTMLButtonElement>("ag-check");
    if (b.disabled) return;
    b.disabled = true;
    note.textContent = "Looking for new versions…";
    try {
      const r = await api.checkAgentUpdates(install);
      updates.clear();
      for (const u of r.updates) {
        updates.set(u.id, u);
        if (u.error) failed.set(u.id, u.error);
        else failed.delete(u.id);
      }
      if (r.done.length) {
        toast(`Updated ${r.done.map((u) => `${u.name} to ${u.to}`).join(", ")}.`, "ok");
        host.setAgents(await api.listAgents());
      }
      const waiting = r.updates.filter((u) => u.inUse).length;
      note.textContent = !updates.size ? (asked ? "Every agent is up to date." : UPDATE_NOTE[mode])
        : install && waiting ? `${plural(updates.size, "update")} available. Agents in an open session are updated after you close it.`
        : `${plural(updates.size, "update")} available.`;
    } catch (err) {
      note.textContent = asked ? host.error(err) : UPDATE_NOTE[mode];
    }
    b.disabled = false;
    drawMine();
  }

  function schedule(): void {
    window.clearInterval(timer);
    if (mode !== "off") timer = window.setInterval(() => void check(mode === "auto", false), DAY);
  }

  function drawModes(): void {
    note.textContent = UPDATE_NOTE[mode];
    segments($("ag-updates"), UPDATES, mode, async (v) => {
      const before = mode;
      mode = v;
      note.textContent = UPDATE_NOTE[v];
      try {
        await api.setAgentUpdates(v);
        schedule();
        if (v !== "off") await check(v === "auto", false);
      } catch (err) {
        mode = before;
        drawModes();
        note.textContent = host.error(err);
      }
    });
  }

  $("ag-check").addEventListener("click", () => void check(false, true));
  $("ag-refresh").addEventListener("click", async () => {
    const b = $<HTMLButtonElement>("ag-refresh");
    b.disabled = true;
    await change(() => api.listAgents());
    b.disabled = false;
    b.focus();
  });
  $("ag-own").addEventListener("click", () => void host.addOwn());
  $("ag-ssh").addEventListener("click", () => void host.addSsh());
  search.addEventListener("input", drawMore);

  drawModes();
  void api.getAgentUpdates().then((v) => {
    mode = v;
    drawModes();
    schedule();
    if (v !== "off") void check(v === "auto", false);
  }).catch(() => undefined);

  return {
    open() {
      drawMine();
      // A chat may have told which models there are, or an agent was installed outside Nayaka.
      void api.listAgents().then(host.setAgents).catch(() => undefined);
      void loadRegistry(false);
    },
    changed() {
      drawMine();
      drawMore();
    },
    check: () => check(false, false),
  };
}
