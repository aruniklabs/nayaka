(() => {
  if (window.__maoPick) window.__maoPick.cancel();
  const doc = document;
  const state = { state: "waiting", result: null, cancel: () => finish(null) };
  window.__maoPick = state;

  const box = doc.createElement("div");
  Object.assign(box.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", border: "2px solid #4fb3ab", background: "rgba(79,179,171,.18)", boxSizing: "border-box", borderRadius: "2px", display: "none", left: "0", top: "0", width: "0", height: "0" });
  const tag = doc.createElement("div");
  Object.assign(tag.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", background: "#111", color: "#fff", font: "12px/16px system-ui, sans-serif", padding: "2px 6px", borderRadius: "4px", display: "none", whiteSpace: "nowrap", maxWidth: "70vw", overflow: "hidden", textOverflow: "ellipsis" });
  const bar = doc.createElement("div");
  bar.textContent = "Click the element to send to the agent  ·  Esc to cancel";
  Object.assign(bar.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", left: "50%", bottom: "16px", transform: "translateX(-50%)", background: "#111", color: "#fff", font: "13px/18px system-ui, sans-serif", padding: "8px 14px", borderRadius: "8px", boxShadow: "0 4px 16px rgba(0,0,0,.4)" });
  const root = doc.documentElement;
  root.append(box, tag, bar);
  const prevCursor = root.style.cursor;
  root.style.cursor = "crosshair";

  let current = null;
  const mine = (el) => el === box || el === tag || el === bar;
  const at = (ev) => {
    const el = doc.elementFromPoint(ev.clientX, ev.clientY);
    return el && !mine(el) ? el : null;
  };
  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) s += "." + cls.join(".");
    const r = el.getBoundingClientRect();
    return s + "  " + Math.round(r.width) + "×" + Math.round(r.height);
  };
  const cssEscape = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, "\\$&"));
  const part = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id && doc.querySelectorAll("#" + cssEscape(el.id)).length === 1) return s + "#" + cssEscape(el.id);
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    for (const c of cls) s += "." + cssEscape(c);
    const p = el.parentElement;
    if (p) {
      const same = Array.from(p.children).filter((c) => c.tagName === el.tagName);
      if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";
    }
    return s;
  };
  const selectorOf = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 5; n = n.parentElement) {
      const p = part(n);
      parts.unshift(p);
      if (p.includes("#") || n === doc.body) break;
    }
    return parts.join(" > ");
  };
  const PROPS = ["display", "position", "width", "height", "margin", "padding", "color", "background-color", "background-image", "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "text-align", "border", "border-radius", "box-shadow", "opacity", "gap", "flex-direction", "justify-content", "align-items", "grid-template-columns", "overflow", "z-index", "transform"];
  const SKIP = new Set(["", "none", "normal", "auto", "0px", "rgba(0, 0, 0, 0)", "static", "visible", "0px none rgb(0, 0, 0)", "0", "1"]);
  const stylesOf = (el) => {
    const cs = getComputedStyle(el);
    const out = {};
    for (const k of PROPS) {
      const v = cs.getPropertyValue(k).trim();
      if (!SKIP.has(v) && !(k === "border" && /^0px/.test(v))) out[k] = v;
    }
    return out;
  };
  const collect = (el) => {
    const r = el.getBoundingClientRect();
    return {
      url: location.href,
      selector: selectorOf(el),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || "").trim().slice(0, 400),
      html: el.outerHTML.replace(/\s+/g, " ").slice(0, 4000),
      css: stylesOf(el),
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    };
  };

  const onMove = (ev) => {
    const el = at(ev);
    current = el;
    if (!el) {
      box.style.display = tag.style.display = "none";
      return;
    }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
    tag.textContent = label(el);
    tag.style.display = "block";
    tag.style.left = Math.max(4, Math.min(r.left, innerWidth - 200)) + "px";
    tag.style.top = (r.top > 26 ? r.top - 24 : r.bottom + 4) + "px";
  };
  const stop = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
  };
  const onClick = (ev) => {
    stop(ev);
    const el = at(ev) || current;
    finish(el ? collect(el) : null);
  };
  const onKey = (ev) => {
    if (ev.key === "Escape") {
      stop(ev);
      finish(null);
    }
  };
  const swallow = ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu", "auxclick", "submit"];
  function finish(result) {
    if (state.state === "done") return;
    state.state = "done";
    state.result = result;
    doc.removeEventListener("mousemove", onMove, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKey, true);
    for (const t of swallow) doc.removeEventListener(t, stop, true);
    box.remove();
    tag.remove();
    bar.remove();
    root.style.cursor = prevCursor;
  }
  doc.addEventListener("mousemove", onMove, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKey, true);
  for (const t of swallow) doc.addEventListener(t, stop, true);
  return "started";
})()
