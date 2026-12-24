/** Dictation: the microphone button and the shortcut, and where the words go. */
import type { AppApi, DictationMode, DictationView } from "../shared/types";
import { fixNames } from "./voice";

type Api = Pick<AppApi, "getDictation" | "prepareSpeech" | "startRecording" | "recordingState" | "finishRecording" | "cancelRecording">;

export interface DictationHost {
  /** As in the settings, for example "Ctrl+E"; empty: none. */
  shortcut(): string;
  /** The same text as it is shown on this system. */
  shortcutText(): string;
  comboOf(ev: KeyboardEvent): string | null;
  /** The user is choosing a new shortcut. */
  choosing(): boolean;
  /** The terminal or message box of the open session, when nothing else has the focus. */
  fallback(): HTMLElement | null;
  openSettings(): void;
  /** Voice chat has the microphone. */
  talking(): boolean;
  error(err: unknown): string;
}

export interface Dictation {
  view(): DictationView | undefined;
  /** The settings changed. */
  set(v: DictationView): void;
  /** Dictation has the microphone. */
  busy(): boolean;
}

/** Shorter than this a press is a tap. */
const HOLD_MS = 400;

/** What letting go of the shortcut does. */
export const endsOnRelease = (mode: DictationMode, heldMs: number): boolean => mode === "hold" || (mode === "auto" && heldMs >= HOLD_MS);

/** A space where the words would stick to those before them. */
export const spaced = (before: string, text: string): string => (before && !/\s$/.test(before) ? ` ${text}` : text);

const TYPES = ["text", "search", "url", ""];

/** The place that has the focus, when text can be typed there. Never a password. */
function focused(): HTMLElement | null {
  const at = document.activeElement;
  if (at instanceof HTMLTextAreaElement) return at.readOnly || at.disabled ? null : at;
  if (at instanceof HTMLInputElement) return TYPES.includes(at.getAttribute("type") ?? "") && !at.readOnly && !at.disabled ? at : null;
  return at instanceof HTMLElement && at.isContentEditable ? at : null;
}

/** Types the words as the user would. False when the place is gone. */
export function put(at: HTMLElement, text: string): boolean {
  if (!at.isConnected) return false;
  at.focus();
  if (at.closest(".xterm")) {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    at.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  } else if (at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement) {
    const start = at.selectionStart ?? at.value.length;
    at.setRangeText(spaced(at.value.slice(0, start), text), start, at.selectionEnd ?? start, "end");
    at.dispatchEvent(new Event("input", { bubbles: true }));
  } else document.execCommand("insertText", false, text);
  return true;
}

export function initDictation(api: Api, host: DictationHost, prompt: HTMLTextAreaElement, inComposer: HTMLElement): Dictation {
  interface Run {
    at: HTMLElement;
    state: "starting" | "recording" | "text";
    /** Finished, or cancelled, before the microphone was ready. */
    stop: boolean;
    gone: boolean;
  }
  let view: DictationView | undefined;
  let run: Run | undefined;
  let timer = 0;
  /** When the shortcut was pressed; it is still down. */
  let down: { at: number; code: string; began: boolean } | undefined;

  const mic = document.createElement("button");
  mic.type = "button";
  mic.id = "mic-btn";
  mic.className = "icon-btn";
  mic.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="5.8" y="1.8" width="4.4" height="7.8" rx="2.2"/><path d="M3.2 7.5a4.8 4.8 0 0 0 9.6 0M8 12.3v2"/></svg>';
  mic.addEventListener("click", () => {
    if (run) return void finish(run);
    if (!view?.ready) return host.openSettings();
    void start(prompt);
  });

  /** For words that go anywhere but into the message box. */
  const bar = document.createElement("div");
  bar.id = "dictation-bar";
  bar.setAttribute("role", "status");
  bar.hidden = true;
  document.body.append(bar);

  function say(at: HTMLElement, text: string, live = false): void {
    const box = at === prompt ? inComposer : bar;
    for (const other of [inComposer, bar]) if (other !== box && other.classList.contains("is-dictation")) clear(other);
    if (box === bar) (at.closest("dialog[open]") ?? document.body).append(bar);
    // Only when it changes: this is read aloud by screen readers.
    if (box.textContent !== text) box.textContent = text;
    box.hidden = !text;
    box.classList.toggle("is-dictation", !!text);
    box.classList.toggle("is-live", live);
    window.clearTimeout(timer);
    if (text && !run) timer = window.setTimeout(() => clear(box), 6000);
  }

  function clear(box: HTMLElement): void {
    box.textContent = "";
    box.hidden = true;
    box.classList.remove("is-dictation", "is-live");
  }

  function show(): void {
    const recording = !!run && run.state !== "text";
    mic.hidden = view?.on === false;
    mic.disabled = run?.state === "text";
    mic.classList.toggle("recording", recording);
    const keys = host.shortcut() && view?.ready ? ` (${host.shortcutText()})` : "";
    mic.title = recording ? "Stop recording"
      : !view?.ready ? "Set up dictation"
      : `Dictate${keys}. ${view.source === "local" ? "The sound stays on this computer." : "The sound goes to the voice service."}`;
    mic.setAttribute("aria-label", recording ? "Stop recording" : view?.ready ? "Dictate a message" : "Set up dictation");
  }

  async function start(at: HTMLElement): Promise<void> {
    if (host.talking()) return say(at, "End voice chat first.");
    const mine: Run = (run = { at, state: "starting", stop: false, gone: false });
    show();
    say(at, "");
    // A model that cannot start says so when the words are asked for.
    void api.prepareSpeech().catch(() => undefined);
    try {
      await api.startRecording();
      if (mine.gone) await api.cancelRecording();
      else mine.state = "recording";
    } catch (err) {
      run = undefined;
      show();
      return say(at, mine.gone ? "" : host.error(err));
    }
    if (mine.gone) {
      run = undefined;
      return show();
    }
    const how = down && view?.mode !== "toggle" ? "let go to finish" : host.shortcut() ? `${host.shortcutText()} to finish` : "click the microphone to finish";
    say(at, `Recording: ${how}, Esc to cancel.`, true);
    if (mine.stop) return finish(mine);
    void watch(mine);
  }

  async function watch(mine: Run): Promise<void> {
    let told = false;
    for (;;) {
      await new Promise((r) => window.setTimeout(r, 500));
      if (run !== mine || mine.state !== "recording") return;
      try {
        const now = await api.recordingState();
        if (now?.full) return finish(mine);
        if (told || !now?.silent || now.seconds < 3 || run !== mine) continue;
        told = true;
        say(mine.at, "The microphone is silent. Check it in the sound settings of your system.", true);
      } catch (err) {
        if (run !== mine) return;
        // The microphone went away.
        cancel();
        return say(mine.at, host.error(err));
      }
    }
  }

  async function finish(mine: Run): Promise<void> {
    if (run !== mine || mine.state === "text") return;
    if (mine.state === "starting") return void (mine.stop = true);
    const { at } = mine;
    mine.state = "text";
    show();
    say(at, "Turning speech into text…");
    let message = "";
    try {
      const heard = await api.finishRecording();
      if (run !== mine) return;
      const text = fixNames(heard ?? "");
      if (heard === null) message = view?.mode === "hold" ? `Hold ${host.shortcutText()} while you talk.` : "That was too short.";
      else if (!text) message = "No speech was heard.";
      else if (!put(at, text)) {
        await navigator.clipboard.writeText(text);
        message = "The place for the words was closed. They are on the clipboard.";
      }
    } catch (err) {
      message = host.error(err);
    }
    if (run !== mine) return;
    run = undefined;
    show();
    say(at, message);
  }

  function cancel(): void {
    const { at, state } = run!;
    say(at, "");
    // The microphone is just being opened: it is closed right after that, before the next recording.
    if (state === "starting") return void (run!.gone = true);
    void api.cancelRecording();
    run = undefined;
    show();
  }

  const take = (ev: KeyboardEvent) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  // Before the terminal and everything else sees the keys.
  window.addEventListener("keydown", (ev) => {
    if (host.choosing()) return;
    if (run && ev.key === "Escape") {
      take(ev);
      return cancel();
    }
    if (!view?.on || !view.ready || !host.shortcut() || host.comboOf(ev) !== host.shortcut()) return;
    take(ev);
    // The system repeats a key that is held.
    if (down) return;
    const at = run ? null : focused() ?? host.fallback();
    down = { at: Date.now(), code: ev.code, began: !!at };
    if (at) void start(at);
    else if (run) {
      if (view.mode !== "hold") void finish(run);
    } else say(document.body, "Click a text field or terminal first.");
  }, true);

  function released(): void {
    const was = down;
    down = undefined;
    if (was?.began && run && endsOnRelease(view?.mode ?? "auto", Date.now() - was.at)) void finish(run);
    else if (run?.state === "recording") say(run.at, `Recording: ${host.shortcutText()} to finish, Esc to cancel.`, true);
  }
  window.addEventListener("keyup", (ev) => {
    if (!down || (ev.code !== down.code && !["Control", "Meta", "Alt", "Shift"].includes(ev.key))) return;
    take(ev);
    released();
  }, true);
  // The key is let go in another window, where nobody tells us.
  window.addEventListener("blur", () => down && released());

  show();
  prompt.form!.querySelector("#send")!.before(mic);
  void api.getDictation().then((v) => {
    view ??= v;
    show();
  }, () => undefined);
  return {
    view: () => view,
    set(v) {
      view = v;
      show();
    },
    busy: () => !!run,
  };
}
