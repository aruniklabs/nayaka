/**
 * Styled select: trigger button + listbox popup, ARIA combobox/listbox pattern.
 * Value and `change` event are compatible with a native <select> so wiring stays easy.
 * Pure helpers are exported separately for tests; render only touches the host it creates.
 */

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectInput {
  id?: string;
  label: string;
  options: SelectOption[];
  value?: string;
  className?: string;
}

export interface SelectActions {
  onChange?(value: string): void;
  onOpen?(): void;
  onClose?(): void;
}

export interface SelectHandle {
  element: HTMLElement;
  getValue(): string;
  setValue(value: string): void;
  setOptions(options: SelectOption[]): void;
  open(): void;
  close(): void;
}

/** First enabled option index, or -1. */
export function firstEnabled(options: SelectOption[]): number {
  return options.findIndex((o) => !o.disabled);
}

/** Last enabled option index, or -1. */
export function lastEnabled(options: SelectOption[]): number {
  for (let i = options.length - 1; i >= 0; i--) if (!options[i].disabled) return i;
  return -1;
}

/** Next enabled index from `current`, wrapping; stays put when nothing else is enabled. */
export function stepIndex(options: SelectOption[], current: number, delta: number): number {
  if (!options.length) return -1;
  let i = current;
  for (let n = 0; n < options.length; n++) {
    i = (i + delta + options.length) % options.length;
    if (!options[i].disabled) return i;
  }
  return current;
}

/** Typeahead: next option starting with `prefix`, searching after `from` and wrapping. */
export function typeahead(options: SelectOption[], prefix: string, from: number): number {
  const q = prefix.toLowerCase();
  if (!q) return -1;
  for (let n = 1; n <= options.length; n++) {
    const i = (from + n) % options.length;
    const o = options[i];
    if (!o.disabled && o.label.toLowerCase().startsWith(q)) return i;
  }
  return -1;
}

/** Keep a popup of `width`×`height` inside the viewport, flipping above the anchor when needed. */
export function placePopup(
  anchor: { left: number; top: number; right: number; bottom: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 4,
): { left: number; top: number } {
  let left = anchor.left;
  if (left + size.width > viewport.width - 8) left = viewport.width - size.width - 8;
  if (left < 8) left = 8;
  let top = anchor.bottom + gap;
  if (top + size.height > viewport.height - 8) {
    const above = anchor.top - size.height - gap;
    top = above >= 8 ? above : Math.max(8, viewport.height - size.height - 8);
  }
  return { left, top };
}

let seq = 0;

/** Build the styled select inside the given document. Returns a handle for value/options updates. */
export function renderSelect(input: SelectInput, actions: SelectActions = {}, doc: Document = document): SelectHandle {
  const id = input.id ?? `mc-select-${++seq}`;
  const listId = `${id}-listbox`;
  const options = input.options.map((o) => ({ ...o }));
  let value = input.value ?? options.find((o) => !o.disabled)?.value ?? "";
  let open = false;
  let active = Math.max(0, options.findIndex((o) => o.value === value));
  let typed = "";
  let typedAt = 0;

  const root = doc.createElement("div");
  root.className = `mc-select${input.className ? ` ${input.className}` : ""}`;

  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.id = id;
  trigger.className = "mc-select-trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", listId);
  trigger.setAttribute("aria-label", input.label);
  root.append(trigger);

  const list = doc.createElement("ul");
  list.id = listId;
  list.className = "mc-select-listbox";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", input.label);
  list.hidden = true;
  root.append(list);

  const labelOf = (v: string) => options.find((o) => o.value === v)?.label ?? "";
  const optionId = (i: number) => `${id}-option-${i}`;

  function syncTrigger(): void {
    trigger.textContent = labelOf(value);
    trigger.setAttribute("aria-activedescendant", open && active >= 0 ? optionId(active) : "");
  }

  function renderList(): void {
    list.replaceChildren();
    options.forEach((o, i) => {
      const li = doc.createElement("li");
      li.id = optionId(i);
      li.className = "mc-select-option";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(o.value === value));
      li.setAttribute("aria-disabled", String(!!o.disabled));
      if (i === active && open) li.setAttribute("data-active", "");
      li.textContent = o.label;
      li.addEventListener("click", () => {
        if (o.disabled) return;
        choose(o.value);
      });
      list.append(li);
    });
  }

  function choose(v: string): void {
    const changed = v !== value;
    value = v;
    syncTrigger();
    close(true);
    if (changed) {
      const EventCtor = (doc.defaultView as unknown as { Event?: typeof Event } | null)?.Event;
      if (EventCtor) trigger.dispatchEvent(new EventCtor("change", { bubbles: true }));
      actions.onChange?.(value);
    }
  }

  function openList(): void {
    if (open) return;
    open = true;
    typed = "";
    active = Math.max(0, options.findIndex((o) => o.value === value));
    list.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    renderList();
    syncTrigger();
    actions.onOpen?.();
  }

  function close(focus = false): void {
    if (!open) return;
    open = false;
    list.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-activedescendant", "");
    if (focus) trigger.focus();
    actions.onClose?.();
  }

  trigger.addEventListener("click", () => (open ? close() : openList()));

  trigger.addEventListener("keydown", (event: KeyboardEvent) => {
    const key = event.key;
    if (key === "Escape") { if (open) { event.preventDefault(); close(true); } return; }
    if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
      event.preventDefault();
      if (!open) { openList(); return; }
      if (key === "Enter") { const o = options[active]; if (o && !o.disabled) choose(o.value); return; }
      active = stepIndex(options, active, key === "ArrowUp" ? -1 : 1);
      renderList(); syncTrigger(); return;
    }
    if (key === "Home" || key === "End") {
      if (!open) return;
      event.preventDefault();
      active = key === "Home" ? firstEnabled(options) : lastEnabled(options);
      renderList(); syncTrigger(); return;
    }
    if (key.length === 1) {
      const now = Date.now();
      typed = now - typedAt > 600 ? key : typed + key;
      typedAt = now;
      const next = typeahead(options, typed, open ? active : Math.max(0, options.findIndex((o) => o.value === value)));
      if (next >= 0) {
        if (open) {
          active = next;
          renderList(); syncTrigger();
        } else {
          choose(options[next].value);
        }
      }
    }
  });

  const onDocClick = (event: Event) => {
    const target = event.target as Node | null;
    if (target && root.contains(target)) return;
    close();
  };
  const docWithListener = doc as Document & { addEventListener?: Document["addEventListener"]; removeEventListener?: Document["removeEventListener"] };
  if (docWithListener.addEventListener) docWithListener.addEventListener("mousedown", onDocClick, true);
  const onResize = () => close();
  (doc.defaultView as Window | null)?.addEventListener?.("resize", onResize);

  syncTrigger();

  return {
    element: root,
    getValue: () => value,
    setValue(v: string) {
      value = v;
      syncTrigger();
    },
    setOptions(next: SelectOption[]) {
      options.splice(0, options.length, ...next.map((o) => ({ ...o })));
      if (!options.some((o) => o.value === value)) value = options.find((o) => !o.disabled)?.value ?? "";
      active = Math.max(0, options.findIndex((o) => o.value === value));
      renderList();
      syncTrigger();
    },
    open: openList,
    close: () => close(),
  };
}

/** Options of a native <select>, as SelectOption rows. */
export function readNative(native: HTMLSelectElement): SelectOption[] {
  return Array.from(native.options, (o) => ({ value: o.value, label: o.textContent ?? o.value, disabled: o.disabled }));
}

/**
 * P7: show a native <select> as the styled listbox while the native element stays the source of truth.
 * Existing code keeps reading `.value`, setting `.value`, rebuilding options and listening for "change".
 * The native element is hidden; a pick writes it back and fires a real bubbling "change" on it.
 */
export function enhanceSelect(native: HTMLSelectElement, doc: Document = document): SelectHandle {
  const label = native.getAttribute("aria-label")
    ?? native.labels?.[0]?.firstChild?.textContent?.trim()
    ?? native.id;
  const handle = renderSelect(
    { id: `${native.id}-ui`, label, options: readNative(native), value: native.value },
    {
      onChange(v) {
        native.value = v;
        native.dispatchEvent(new Event("change", { bubbles: true }));
      },
    },
    doc,
  );
  // The styled trigger fires its own "change"; only the native one may reach page listeners.
  handle.element.addEventListener("change", (e) => { if (e.target !== native) e.stopPropagation(); });
  const sync = () => {
    handle.setOptions(readNative(native));
    handle.setValue(native.value);
  };
  // Programmatic `.value =` and `.selectedIndex =` fire no event: wrap both on this element only.
  const proto = HTMLSelectElement.prototype;
  for (const key of ["value", "selectedIndex"] as const) {
    const d = Object.getOwnPropertyDescriptor(proto, key)!;
    Object.defineProperty(native, key, {
      configurable: true,
      get() { return d.get!.call(native); },
      set(v) { d.set!.call(native, v); handle.setValue(native.value); },
    });
  }
  new MutationObserver(sync).observe(native, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled", "selected", "label"] });
  native.hidden = true;
  native.classList.add("mc-select-native");
  native.tabIndex = -1;
  native.after(handle.element);
  const trigger = handle.element.querySelector<HTMLButtonElement>(".mc-select-trigger")!;
  const syncDisabled = () => { trigger.disabled = native.disabled; };
  new MutationObserver(syncDisabled).observe(native, { attributes: true, attributeFilter: ["disabled"] });
  syncDisabled();
  return handle;
}
