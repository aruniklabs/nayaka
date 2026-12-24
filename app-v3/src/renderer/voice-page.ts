/** Settings > Voice: dictation, the speech models on this computer, and the choice between them and the cloud. */
import type { AppApi, DictationMode, DictationSettings, DictationView, MaoApi, SpeechModel } from "../shared/types";
import { segments, settingRow, switchBox } from "./views/controls";
import { button, div, raw } from "./views/dom";
import { enhanceSelect } from "./views/select";

type Api = Pick<AppApi, "getDictation" | "setDictation" | "downloadSpeechModel" | "cancelSpeechModel" | "deleteSpeechModel" | "onSpeechModel"> &
  Pick<MaoApi, "getVoice" | "openExternal">;

export interface VoiceHost {
  /** The view is new: the microphone button follows it. */
  changed(v: DictationView): void;
  shortcutText(): string;
  /** Waits for the new keys, or stops waiting. */
  chooseShortcut(): void;
  choosing(): boolean;
  confirm(title: string, message: string, ok: string): Promise<boolean>;
  error(err: unknown): string;
}

export interface VoicePage {
  open(): void;
  /** The shortcut changed, or the user is choosing it. */
  draw(): void;
}

const MODES: readonly (readonly [DictationMode, string])[] = [["auto", "Auto"], ["hold", "Hold"], ["toggle", "Toggle"]];
const GRADES: readonly (readonly [number, string])[] = [[4.2, "Excellent"], [6, "Very good"], [10, "Good"], [20, "Fair"], [Infinity, "Poor"]];

/** From the percent of errors: 0 is the best. */
export const grade = (error: number): number => GRADES.findIndex(([most]) => error <= most);

/**
 * The model to try first for a language: the best grade, and the fastest of those. Parakeet v3 goes before models that
 * are a little better but know only English.
 */
export function recommended(models: SpeechModel[], language: string): string | undefined {
  const l = language || "en";
  const known = models.filter((m) => typeof m.languages[l] === "number");
  const wide = known.find((m) => m.id === "parakeet-v3" && grade(m.languages[l]!) <= 1);
  return (wide ?? known.sort((a, b) => grade(a.languages[l]!) - grade(b.languages[l]!) || b.speed - a.speed)[0])?.id;
}

const names = new Intl.DisplayNames(["en"], { type: "language" });
export const languageName = (code: string): string => names.of(code) ?? code;
const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initVoicePage(api: Api, host: VoiceHost): VoicePage {
  const failed = new Map<string, string>();
  let view: DictationView | undefined;
  let provider = "the voice service";
  let problem = "";

  async function change(run: Promise<DictationView>): Promise<void> {
    problem = "";
    try {
      view = await run;
      host.changed(view);
    } catch (err) {
      problem = host.error(err);
    }
    draw();
  }
  const set = (patch: Partial<DictationSettings>) => change(api.setDictation(patch));

  // ---------- Dictation ----------

  function about(v: DictationView): string {
    if (v.source === "cloud") return v.ready ? `The recording goes to ${provider}, which sends back the text.` : "Add the API key of the cloud voice service below to turn this on.";
    return v.ready ? "The recording stays on this computer." : "Download a speech model below. The recording then stays on this computer.";
  }

  function keys(): HTMLElement {
    const at = div("set-actions");
    if (host.choosing()) at.append(div("ag-state", "Press the new keys, or Esc"));
    else {
      const caps = div("voice-keys");
      const text = host.shortcutText();
      caps.append(...(text ? text.split("+") : ["None"]).map((k) => raw(Object.assign(document.createElement("kbd"), { textContent: k }))));
      at.append(caps);
    }
    const b = button(host.choosing() ? "Cancel" : "Change", false, host.chooseShortcut);
    b.className = "ghost small";
    b.id = "voice-shortcut";
    b.setAttribute("aria-label", host.choosing() ? "Keep the old shortcut" : "Change the dictation shortcut");
    at.append(b);
    return at;
  }

  function language(v: DictationView): HTMLSelectElement {
    const select = document.createElement("select");
    select.id = "voice-language";
    const all = [...new Set(v.speech.models.flatMap((m) => Object.keys(m.languages)))].map((l) => [l, languageName(l)] as const);
    all.sort((a, b) => a[1].localeCompare(b[1]));
    select.append(new Option("Auto-detect", ""), ...all.map(([code, name]) => new Option(name, code)));
    select.value = v.language;
    select.addEventListener("change", () => void set({ language: select.value }));
    return select;
  }

  function drawDictation(v: DictationView): void {
    const on = switchBox("voice-on", "Dictation", v.on && v.ready, (x) => void set({ on: x }));
    on.disabled = !v.ready;
    const mode = div("");
    mode.id = "voice-mode";
    mode.setAttribute("aria-label", "What the shortcut does");
    const k = host.shortcutText() || "the shortcut";
    const does: Record<DictationMode, string> = {
      auto: `Tap ${k} to start and stop, or hold it while you talk.`,
      hold: `Hold ${k} while you talk.`,
      toggle: `Tap ${k} to start, and again to stop.`,
    };
    const used = v.speech.models.find((m) => m.id === v.model);
    const lost = v.source === "local" && used?.installed && v.language && !(v.language in used.languages);
    const select = language(v);
    const spoken = settingRow("Language", lost ? `${used.name} does not know ${languageName(v.language)}. Choose another model below.` : "The language you speak. The quality below is rated for it.", select, "voice-language");
    spoken.about.classList.toggle("is-warn", !!lost);
    const rows = [
      settingRow("Dictation", about(v), on, "voice-on").row,
      settingRow("Shortcut", "Works where the cursor is.", keys()).row,
      settingRow("Mode", does[v.mode], segments(mode, MODES, v.mode, (m) => void set({ mode: m }))).row,
      spoken.row,
    ];
    if (problem) rows.push(raw(div("ag-problem", problem)));
    redraw($("voice-dictation"), rows);
    enhanceSelect(select);
  }

  // ---------- Speech models ----------

  function quality(m: SpeechModel, l: string): HTMLElement {
    const cell = document.createElement("td");
    const error = m.languages[l];
    cell.append(div("", error === undefined ? "Not supported" : error === null ? "Not measured" : GRADES[grade(error)][1]));
    if (typeof error === "number") cell.append(div("voice-error", `${error.toFixed(1)}% errors`));
    else cell.className = "is-unknown";
    return cell;
  }

  function progress(m: SpeechModel): HTMLElement[] {
    const percent = Math.floor((m.done / m.size) * 100);
    const bar = document.createElement("progress");
    bar.max = m.size;
    bar.value = m.done;
    bar.setAttribute("aria-label", `Download of ${m.name}`);
    return [bar, div("voice-percent", m.done >= m.size ? "Checking" : `${percent}%`)];
  }

  function act(m: SpeechModel, part: string, label: string, name: string, run: () => void, quiet = true): HTMLButtonElement {
    const b = button(label, false, run);
    b.classList.add("small");
    b.classList.toggle("ghost", quiet);
    b.id = `voice-${part}-${m.id}`;
    b.setAttribute("aria-label", name);
    return b;
  }

  function actions(v: DictationView, m: SpeechModel): HTMLElement {
    const at = div("voice-actions");
    const start = () => {
      failed.delete(m.id);
      void change(api.downloadSpeechModel(m.id));
    };
    if (m.loading) {
      at.id = `voice-progress-${m.id}`;
      at.append(...progress(m), act(m, "cancel", "Cancel", `Cancel the download of ${m.name}`, () => void change(api.cancelSpeechModel(m.id))));
    } else if (m.installed) {
      at.append(
        m.id === v.model ? div("ag-state", "In use") : act(m, "use", "Use", `Use ${m.name}`, () => void set({ model: m.id }), false),
        act(m, "delete", "Delete", `Delete ${m.name}`, () => void remove(m)),
      );
    } else if (m.done) {
      at.append(
        act(m, "discard", "Discard", `Throw away the started download of ${m.name}`, () => {
          failed.delete(m.id);
          void change(api.cancelSpeechModel(m.id));
        }),
        act(m, "download", `Continue at ${Math.floor((m.done / m.size) * 100)}%`, `Continue the download of ${m.name}`, start, false),
      );
    } else {
      const b = act(m, "download", "Download", `Download ${m.name}, ${megabytes(m.size)}`, start, false);
      b.disabled = !!v.speech.problem;
      at.append(b);
    }
    return at;
  }

  async function remove(m: SpeechModel): Promise<void> {
    if (await host.confirm(`Delete ${m.name}?`, `This frees ${megabytes(m.size)}. You can download it again later.`, "Delete")) await change(api.deleteSpeechModel(m.id));
  }

  function drawModels(v: DictationView): void {
    const lead = $("voice-models-lead");
    const at = $("voice-models");
    if (v.source === "cloud") {
      lead.textContent = v.ready ? `${provider} turns your speech into text. Set it up below.` : "The cloud voice service below turns your speech into text. It needs an API key.";
      return redraw(at, []);
    }
    const l = v.language || "en";
    lead.textContent = v.speech.problem ?? "Nothing is downloaded until you choose Download. The file then comes straight from its page on Hugging Face, and Nayaka checks that it arrived unchanged.";
    lead.classList.toggle("is-warn", !!v.speech.problem);
    const first = recommended(v.speech.models, v.language);
    const table = document.createElement("table");
    table.className = "voice-table";
    table.innerHTML = '<thead><tr><th scope="col">Model</th><th scope="col">Quality</th><th scope="col" class="is-size">Size</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>';
    const body = table.createTBody();
    for (const m of v.speech.models) {
      const row = body.insertRow();
      row.classList.toggle("is-used", m.installed && m.id === v.model);
      const who = document.createElement("th");
      who.scope = "row";
      const name = div("ag-name");
      name.append(raw(Object.assign(document.createElement("span"), { textContent: m.name })));
      if (m.id === first) name.append(Object.assign(document.createElement("span"), { className: "voice-first", textContent: "Recommended" }));
      const facts = div("ag-facts");
      const source = document.createElement("a");
      source.href = m.source;
      source.textContent = "Source";
      source.title = m.source;
      source.setAttribute("aria-label", `Source of ${m.name}`);
      source.addEventListener("click", (ev) => {
        ev.preventDefault();
        void api.openExternal(m.source);
      });
      for (const f of [m.about, m.license]) facts.append(Object.assign(document.createElement("span"), { textContent: f }));
      const link = document.createElement("span");
      link.append(source);
      facts.append(link);
      who.append(name, facts);
      if (failed.has(m.id)) {
        const why = div("ag-problem", failed.get(m.id));
        why.setAttribute("role", "alert");
        who.append(why);
      }
      const size = document.createElement("td");
      size.className = "is-size";
      size.textContent = megabytes(m.size);
      const last = document.createElement("td");
      last.append(actions(v, m));
      row.append(who, quality(m, l), size, last);
    }
    const note = document.createElement("p");
    note.className = "dialog-note";
    note.textContent = `Rated for ${languageName(l)}: the share of errors in the FLEURS test, published by Handy for these files.`;
    redraw(at, [table, note]);
  }

  // ---------- Page ----------

  /** Draws again without losing the control that has the focus. */
  function redraw(at: HTMLElement, rows: HTMLElement[]): void {
    const id = at.contains(document.activeElement) ? document.activeElement!.id : "";
    at.replaceChildren(...rows);
    if (!id) return;
    // "Download" becomes "Cancel", and that "Download" again.
    const model = /^voice-(?:download|cancel|use|delete|discard)-(.+)$/.exec(id)?.[1];
    const next = document.getElementById(id) ?? (model ? at.querySelector<HTMLElement>(`[id^="voice-"][id$="-${model}"]:is(button)`) : null);
    next?.focus({ preventScroll: true });
  }

  function draw(): void {
    if (!view) return;
    segments($("voice-source"), [["local", "On this computer"], ["cloud", "Cloud"]], view.source, (s) => void set({ source: s }));
    drawDictation(view);
    drawModels(view);
  }

  async function open(): Promise<void> {
    const voice = await api.getVoice().catch(() => undefined);
    if (voice) provider = voice.provider === "gemini" ? "Google Gemini" : voice.url.replace(/^https?:\/\/([^/]+).*$/, "$1");
    await change(api.getDictation());
  }

  api.onSpeechModel(({ id, done, end, error }) => {
    if (end) {
      if (error) failed.set(id, error);
      return void change(api.getDictation());
    }
    const m = view?.speech.models.find((x) => x.id === id);
    if (!m || done === undefined) return;
    m.done = done;
    const at = document.getElementById(`voice-progress-${id}`);
    const [bar, text] = progress(m);
    at?.querySelector("progress")?.replaceWith(bar);
    at?.querySelector(".voice-percent")?.replaceWith(text);
  });
  void open();
  return {
    open: () => void open(),
    draw() {
      // The microphone button names the shortcut too.
      if (view) host.changed(view);
      draw();
    },
  };
}
