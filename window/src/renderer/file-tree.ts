// The tree of the session's working folder. Uses the built-in <details>; a folder is read when it is opened.
import type { DirEntry } from "../shared/types";

/** The main process no longer knows a closed session, so its terminal and Files tab cannot be used. */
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
        li.setAttribute("data-raw", ""); // file names as they are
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
