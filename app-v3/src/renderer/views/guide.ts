import { button, div } from "./dom";

/** The first steps in Nayaka, shown on the Board until each has been done once. */
export const GUIDE_STEPS = [
  { id: "agent", title: "Connect an agent", text: "Install one here. It uses your own account and asks you to sign in when its first session starts.", action: "Choose an agent" },
  { id: "folder", title: "Choose your project folder", text: "Pick the folder the agent should work in. Nothing runs until you start a session.", action: "Choose folder" },
  { id: "session", title: "Start a session", text: "If the folder uses Git, keep \"Work in a separate copy\" on. Your own files then stay as they are until you merge.", action: "Start session" },
  { id: "task", title: "Send your first task", text: "Say what should change, where, and how to check it. The example only asks the agent to read the project.", action: "Use the example" },
  { id: "review", title: "Review the result", text: "See every changed line, send notes back to the agent, then merge or discard.", action: "Open Review" },
] as const;

export type GuideStep = (typeof GUIDE_STEPS)[number]["id"];

export const FIRST_TASK = "Explain this project: what it does, how to run it and test it. Change no files.";

export interface GuideActions {
  run(step: GuideStep): void;
  hide(): void;
}

/** Draws the guide in `host`. Nothing is touched when it would look the same, so a focused button keeps the focus. */
export function renderGuide(host: HTMLElement, done: ReadonlySet<GuideStep>, actions: GuideActions): void {
  const state = GUIDE_STEPS.filter((s) => done.has(s.id)).map((s) => s.id).join();
  if (host.dataset.state === state) return;
  host.dataset.state = state;
  host.className = "mc-guide";
  host.setAttribute("aria-label", "Getting started");

  const head = div("mc-guide-head");
  const title = document.createElement("h2");
  title.className = "mc-guide-title";
  title.textContent = "Getting started";
  const hide = button("Hide", false, actions.hide);
  hide.classList.add("ghost", "small");
  hide.title = "Show it again from Search: Show getting started";
  head.append(title, div("mc-guide-count", `${GUIDE_STEPS.filter((s) => done.has(s.id)).length} of ${GUIDE_STEPS.length} done`), hide);

  const next = GUIDE_STEPS.find((s) => !done.has(s.id));
  const list = document.createElement("ol");
  list.className = "mc-guide-steps";
  GUIDE_STEPS.forEach((step, i) => {
    const row = document.createElement("li");
    row.className = "mc-guide-step";
    row.dataset.step = done.has(step.id) ? "done" : step === next ? "next" : "later";
    const mark = div("mc-guide-mark", String(i + 1));
    if (done.has(step.id)) mark.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>';
    mark.setAttribute("aria-hidden", "true");
    const body = div("mc-guide-body");
    body.append(div("mc-guide-name", step.title));
    if (done.has(step.id)) {
      const said = document.createElement("span");
      said.className = "sr-only";
      said.textContent = "Done";
      body.append(said);
    } else {
      body.append(div("mc-guide-text", step.text));
    }
    row.append(mark, body);
    if (step === next) {
      row.setAttribute("aria-current", "step");
      row.append(button(step.action, true, () => actions.run(step.id)));
    }
    list.append(row);
  });
  host.replaceChildren(head, list);
}
