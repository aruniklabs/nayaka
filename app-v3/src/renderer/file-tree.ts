// Pohon folder kerja sesi. Memakai <details> bawaan, isi folder dimuat saat dibuka.
import type { DirEntry } from "../shared/types";

/** Sesi yang sudah ditutup tidak lagi dikenal proses utama, jadi terminal dan tab Files tidak bisa dipakai. */
export const hasFolder = (s: { state: string; term?: unknown }): boolean => s.state !== "closed" || !!s.term;

export function fileTree(list: (rel: string) => Promise<DirEntry[]>, open: (rel: string) => void, fail: (err: unknown) => void): HTMLElement {
  const load = async (into: HTMLElement, rel: string): Promise<boolean> => {
    let entries: DirEntry[];
    try {
      entries = await list(rel);
    } catch (err) {
      fail(err);
      return false;
    }
    into.replaceChildren(
      ...entries.map((e) => {
        const li = document.createElement("li");
        li.setAttribute("data-no-i18n", ""); // nama file apa adanya
        if (e.dir) {
          const details = document.createElement("details");
          const summary = document.createElement("summary");
          summary.textContent = e.name;
          const children = document.createElement("ul");
          let loaded = false;
          details.addEventListener("toggle", async () => {
            if (details.open && !loaded) loaded = await load(children, e.path);
          });
          details.append(summary, children);
          li.append(details);
        } else {
          const file = document.createElement("button");
          file.type = "button";
          file.textContent = e.name;
          file.addEventListener("click", () => open(e.path));
          li.append(file);
        }
        return li;
      }),
    );
    return true;
  };
  const root = document.createElement("ul");
  root.className = "file-tree";
  void load(root, "");
  return root;
}
