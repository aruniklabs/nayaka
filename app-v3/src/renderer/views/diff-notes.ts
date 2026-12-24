export interface DiffNote {
  path: string;
  line: number;
  side: "old" | "new";
  code: string;
  text: string;
  source: string;
  patch: string;
}

export function reviewText(notes: readonly DiffNote[]): string {
  return ["Review notes:", ...notes.map(n =>
    `- ${n.path}:${n.line}${n.side === "old" ? " (old)" : ""}${n.code.trim() ? ` · ${n.code.trim().slice(0, 160)}` : ""}\n  ${n.text.replace(/\n/g, "\n  ")}`
  )].join("\n");
}

export async function validateNotes(notes: readonly DiffNote[], source: string, read: (path: string) => Promise<string>): Promise<void> {
  const patches = new Map<string, string>();
  for (const n of notes) {
    if (source !== n.source) throw new Error("Return to the original diff or remove its notes.");
    if (!patches.has(n.path)) patches.set(n.path, await read(n.path));
    if (patches.get(n.path) !== n.patch) throw new Error(`Diff changed for ${n.path}. Remove the note and review the latest changes.`);
  }
}

export function noteChip(note: DiffNote, remove: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "diff-note-chip";
  button.dataset.noI18n = "";
  const ref = `${note.path}:${note.line}${note.side === "old" ? " (old)" : ""}`;
  button.title = `${ref}\n${note.text}`;
  button.setAttribute("aria-label", `Remove note on ${ref}: ${note.text}`);
  const label = document.createElement("span");
  label.textContent = ref;
  button.append(label, "×");
  button.onclick = remove;
  button.onkeydown = e => {
    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      remove();
    }
  };
  return button;
}
