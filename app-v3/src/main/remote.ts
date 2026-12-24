import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Akses jarak jauh (HP atau komputer lain): halaman web kecil untuk memantau sesi, mengirim prompt,
 * menghentikan agent, dan menjawab permintaan izin. Mati secara bawaan. Semua permintaan data wajib
 * membawa token (header Authorization: Bearer). Tanpa HTTPS, jadi untuk di luar jaringan rumah
 * pakai VPN pribadi (mis. Tailscale), bukan membuka port ke internet.
 */

export interface RemoteSession {
  key: string;
  title: string;
  agent: string;
  state: "busy" | "idle";
  pending: number;
}

export interface RemoteMessage {
  role: "user" | "agent";
  text: string;
}

export interface RemotePermission {
  id: string;
  title: string;
  options: { id: string; name: string }[];
}

export interface RemoteHandlers {
  list(): RemoteSession[];
  messages(key: string, limit: number): RemoteMessage[];
  permissions(key: string): RemotePermission[];
  send(key: string, text: string): Promise<void>;
  cancel(key: string): Promise<void>;
  answer(key: string, requestId: string, optionId: string | null): void;
}

export interface RemoteOptions {
  port: number;
  /** true: reachable from other devices on the same network. */
  lan: boolean;
}

/** One-time pairing code: exchanged for a browser session token, then burned. */
export interface PairingCode {
  code: string;
  expiresAt: number;
}

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 50_000;
const PAIRING_TTL_MS = 2 * 60_000;
const MAX_PAIRED = 20;

export function newToken(): string {
  return randomBytes(24).toString("hex");
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Membatasi percobaan token salah per alamat: 10 kali per menit. */
export class FailLimiter {
  private fails = new Map<string, number[]>();
  constructor(private readonly max = 10, private readonly windowMs = 60_000) {}
  blocked(ip: string, now = Date.now()): boolean {
    return this.recent(ip, now).length >= this.max;
  }
  record(ip: string, now = Date.now()): void {
    this.fails.set(ip, [...this.recent(ip, now), now]);
  }
  private recent(ip: string, now: number): number[] {
    const l = (this.fails.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    if (l.length) this.fails.set(ip, l);
    else this.fails.delete(ip);
    return l;
  }
}

/** Halaman hanya memakai textContent (tidak pernah innerHTML), jadi isi percakapan tidak bisa menyisipkan skrip. */
export const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Nayaka</title>
<style>
:root{color-scheme:dark light}*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,sans-serif;background:#161a24;color:#f4eeec}
header{position:sticky;top:0;display:flex;gap:8px;align-items:center;padding:10px 12px;background:#12151e;border-bottom:1px solid #282e3d}
h1{font-size:16px;margin:0;flex:1}button{font:inherit;padding:8px 12px;border-radius:8px;border:1px solid #353d50;background:#1c2233;color:inherit}
button.p{background:#c24a2e;border-color:#c24a2e;color:#fff}main{padding:12px;max-width:760px;margin:auto}
.s{display:block;width:100%;text-align:left;margin:0 0 8px;padding:12px}.s small{display:block;color:#a8adb8}
.m{margin:8px 0;padding:10px 12px;border-radius:10px;white-space:pre-wrap;word-break:break-word}.m.user{background:#242b3f}.m.agent{background:#1c2233}
.perm{border:1px solid #d4ad62;border-radius:10px;padding:10px;margin:8px 0}.perm button{margin:6px 6px 0 0}
form{display:flex;gap:8px;position:sticky;bottom:0;padding:10px 12px;background:#12151e;border-top:1px solid #282e3d}
textarea{flex:1;font:inherit;padding:8px;border-radius:8px;border:1px solid #353d50;background:#161a24;color:inherit;min-height:44px;max-height:30vh}
.err{color:#e5534b;padding:12px}
@media(prefers-color-scheme:light){body{background:#f7f4f2;color:#1f2a44}header,form{background:#fff;border-color:#dfd9d5}.s,button{background:#fff;border-color:#ccc4be}.m.user{background:#e8e2de}.m.agent{background:#fff}textarea{background:#fff}}
[hidden]{display:none!important}
body{min-height:100dvh;display:flex;flex-direction:column}
header{min-height:52px;z-index:1;padding-inline:16px}
main{flex:1;width:100%;padding:16px;margin:0 auto}
header h1{letter-spacing:-.3px}
.s{border-radius:12px;min-height:60px;font-weight:600}
.s small{margin-top:4px;font-size:12px;font-weight:400}
.perm{border-radius:12px}.m.user{margin-left:12%}
button:focus-visible,textarea:focus-visible{outline:2px solid #c24a2e;outline-offset:2px}
@media(prefers-color-scheme:light){.s small{color:#4a5468}}
#host-status{font-size:12px;font-weight:600;color:#a8adb8;white-space:nowrap}
#host-status.off{color:#e5534b}
.triage{margin:0 0 16px}
.triage h2{font-size:13px;letter-spacing:.4px;text-transform:uppercase;margin:0 0 8px;color:#a8adb8}
.need{border:1px solid #353d50;border-radius:12px;padding:12px;margin:0 0 8px;background:#1c2233}
.need-title{font-size:15px;font-weight:600}
.need-sub{font-size:13px;color:#a8adb8;margin:2px 0 10px}
.row{display:flex;gap:8px}
.row button{flex:1;min-height:44px;font-weight:600}
@media(prefers-color-scheme:light){#host-status{color:#4a5468}#host-status.off{color:#b3261e}.triage h2{color:#4a5468}.need{background:#fff;border-color:#ccc4be}.need-sub{color:#4a5468}}
</style></head><body>
<header><button id="back" hidden>←</button><h1 id="title">Nayaka</h1><span id="host-status" class="off">Host: offline</span><button id="stop" hidden>Stop</button></header>
<main id="main"></main>
<form id="form" hidden><textarea id="text" placeholder="Write a prompt…"></textarea><button class="p" type="submit">Send</button></form>
<script>
const $=(i)=>document.getElementById(i);
let tok=sessionStorage.getItem("t")||localStorage.getItem("nayaka-paired");const q=new URLSearchParams(location.search).get("t");
if(q){tok=q;sessionStorage.setItem("t",q);history.replaceState(null,"",location.pathname)}
let cur=null,timer=null;
const pair=/(?:^|[#&])pair=([^&]+)/.exec(location.hash.slice(1));
async function init(){
if(pair){history.replaceState(null,"",location.pathname);
try{const r=await fetch("/api/pair",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:decodeURIComponent(pair[1])})});const j=await r.json();if(!j.ok)throw new Error(j.error||"Pairing code is invalid or expired.");tok=j.data.token;sessionStorage.setItem("t",tok);localStorage.setItem("nayaka-paired",tok)}catch(e){$("main").replaceChildren(Object.assign(document.createElement("div"),{className:"err",textContent:e.message||"Pairing code is invalid or expired."}));return}}
timer=setInterval(()=>{(cur?refresh():showList()).catch(()=>{})},3000);showList().catch(()=>{})}
async function api(path,body){const r=await fetch(path,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+tok,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
if(r.status===401){localStorage.removeItem("nayaka-paired");$("main").replaceChildren(Object.assign(document.createElement("div"),{className:"err",textContent:"Token is wrong or expired. Open the link from Nayaka again."}));throw new Error("auth")}
const j=await r.json();if(!j.ok)throw new Error(j.error||"Failed");return j.data}
function el(t,c,x){const e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e}
function host(on,n){const h=$("host-status");h.classList.toggle("off",!on);h.textContent=on?"Host: online · "+n+" active":"Host: offline"}
async function answer(key,id,option,btn){btn.disabled=true;btn.textContent="Sending…";try{await api("/api/answer",{key,id,option})}catch(e){}showList()}
async function showList(){cur=null;$("back").hidden=true;$("stop").hidden=true;$("form").hidden=true;$("title").textContent="Nayaka";
let l;try{l=await api("/api/sessions");host(true,l.filter(s=>s.state==="busy").length)}catch(e){host(false,0);throw e}
const m=$("main");m.replaceChildren();
const needs=await api("/api/needs");
if(needs.length){const w=el("section","triage");w.append(el("h2","","Needs you"));
for(const s of needs)for(const p of s.permissions){const c=el("div","need");c.append(el("div","need-title",p.title),el("div","need-sub",s.title));
const r=el("div","row");const a=el("button","p","Allow");a.onclick=()=>answer(s.key,p.id,p.options[0]?.id??null,a);
const d=el("button","","Deny");d.onclick=()=>answer(s.key,p.id,null,d);r.append(a,d);c.append(r);w.append(c)}
m.append(w)}
if(!l.length)m.append(el("div","err","No sessions yet."));
for(const s of l){const b=el("button","s",s.title);b.append(el("small","",s.agent+" · "+(s.pending?s.pending+" waiting for permission":s.state==="busy"?"working":"ready")));b.onclick=()=>open(s);m.append(b)}}
async function open(s){cur=s.key;$("back").hidden=false;$("stop").hidden=false;$("form").hidden=false;$("title").textContent=s.title;await refresh(true)}
async function refresh(scroll){if(!cur)return;const d=await api("/api/session/"+encodeURIComponent(cur));if(!cur)return;const m=$("main");const near=scroll||innerHeight+scrollY>=document.body.scrollHeight-80;m.replaceChildren();
for(const x of d.messages)m.append(el("div","m "+x.role,x.text));
for(const p of d.permissions){const b=el("div","perm");b.append(el("div","",p.title));for(const o of p.options){const k=el("button","",o.name);k.onclick=async()=>{await api("/api/answer",{key:cur,id:p.id,option:o.id});refresh()};b.append(k)}const n=el("button","","Deny");n.onclick=async()=>{await api("/api/answer",{key:cur,id:p.id,option:null});refresh()};b.append(n);m.append(b)}
if(near)scrollTo(0,document.body.scrollHeight)}
$("back").onclick=()=>showList();$("stop").onclick=async()=>{if(cur){await api("/api/cancel",{key:cur});refresh()}};
$("form").onsubmit=async(e)=>{e.preventDefault();const t=$("text").value.trim();if(!t||!cur)return;try{await api("/api/send",{key:cur,text:t});$("text").value="";refresh(true)}catch(err){alert(err.message)}};
init();
</script></body></html>`;

export class RemoteServer {
  private server?: Server;
  private readonly limiter = new FailLimiter();
  private pairing?: PairingCode;
  /** Browser session tokens created by pairing (not the main token in remote.json). */
  private readonly paired = new Set<string>();

  constructor(private readonly handlers: RemoteHandlers, private token: string) {}

  setToken(t: string): void {
    this.token = t;
    this.paired.clear();
  }

  /** Create a one-time pairing code; any previous code is burned immediately. */
  createPairing(ttlMs = PAIRING_TTL_MS, now = Date.now()): PairingCode {
    this.pairing = { code: randomBytes(16).toString("hex"), expiresAt: now + ttlMs };
    return { ...this.pairing };
  }

  get running(): boolean {
    return !!this.server;
  }

  async start(opts: RemoteOptions): Promise<void> {
    await this.stop();
    const server = createServer((req, res) => void this.onRequest(req, res, opts));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port, opts.lan ? "0.0.0.0" : "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", () => undefined);
    this.server = server;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    this.pairing = undefined;
    this.paired.clear();
    if (s) await new Promise<void>((r) => (s.closeAllConnections?.(), s.close(() => r())));
  }

  private authorized(given: string): boolean {
    return same(given, this.token) || this.paired.has(given);
  }

  private pair(res: ServerResponse, ip: string, code: string): void {
    const p = this.pairing;
    if (!p || Date.now() >= p.expiresAt || !code || !same(code, p.code)) {
      if (p && Date.now() >= p.expiresAt) this.pairing = undefined;
      this.limiter.record(ip);
      this.reply(res, 401, { ok: false, error: "Pairing code is invalid or expired." });
      return;
    }
    this.pairing = undefined;
    const token = randomBytes(24).toString("hex");
    this.paired.add(token);
    if (this.paired.size > MAX_PAIRED) this.paired.delete(this.paired.values().next().value as string);
    this.reply(res, 200, { ok: true, data: { token } });
  }

  private reply(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
    res.writeHead(status, {
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse, opts: RemoteOptions): Promise<void> {
    const ip = req.socket.remoteAddress ?? "?";
    // Mode lokal: tolak Host selain localhost (melawan DNS rebinding dari halaman web lain).
    if (!opts.lan && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? "")) return this.reply(res, 403, { ok: false, error: "Host rejected." });
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/") return this.reply(res, 200, PAGE, "text/html");
    if (!url.pathname.startsWith("/api/")) return this.reply(res, 404, { ok: false, error: "Not found." });

    if (this.limiter.blocked(ip)) return this.reply(res, 429, { ok: false, error: "Too many attempts. Wait a minute." });
    if (req.method === "POST" && url.pathname === "/api/pair") {
      try {
        const body = await readJson(req);
        return this.pair(res, ip, typeof body.code === "string" ? body.code : "");
      } catch (err) {
        return this.reply(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const auth = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
    if (!auth || !this.authorized(auth[1])) {
      this.limiter.record(ip);
      return this.reply(res, 401, { ok: false, error: "Invalid token." });
    }
    try {
      const h = this.handlers;
      if (req.method === "GET" && url.pathname === "/api/sessions") return this.reply(res, 200, { ok: true, data: h.list() });
      // Triage: session title and permission titles only. Prompt text never leaves the desktop here.
      if (req.method === "GET" && url.pathname === "/api/needs")
        return this.reply(res, 200, {
          ok: true,
          data: h
            .list()
            .filter((s) => s.pending > 0)
            .map((s) => ({ key: s.key, title: s.title, permissions: h.permissions(s.key) })),
        });
      if (req.method === "GET" && url.pathname.startsWith("/api/session/")) {
        const key = decodeURIComponent(url.pathname.slice("/api/session/".length));
        return this.reply(res, 200, { ok: true, data: { messages: h.messages(key, 40), permissions: h.permissions(key) } });
      }
      if (req.method !== "POST") return this.reply(res, 405, { ok: false, error: "Method not allowed." });
      const body = await readJson(req);
      const key = typeof body.key === "string" ? body.key : "";
      switch (url.pathname) {
        case "/api/send": {
          const text = typeof body.text === "string" ? body.text.slice(0, MAX_TEXT) : "";
          if (!text.trim()) throw new Error("Prompt is empty.");
          await h.send(key, text);
          return this.reply(res, 200, { ok: true });
        }
        case "/api/cancel":
          await h.cancel(key);
          return this.reply(res, 200, { ok: true });
        case "/api/answer":
          if (typeof body.id !== "string") throw new Error("Invalid request.");
          h.answer(key, body.id, typeof body.option === "string" ? body.option : null);
          return this.reply(res, 200, { ok: true });
        default:
          return this.reply(res, 404, { ok: false, error: "Not found." });
      }
    } catch (err) {
      return this.reply(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(v && typeof v === "object" ? (v as Record<string, unknown>) : {});
      } catch {
        reject(new Error("Body is not JSON."));
      }
    });
    req.on("error", reject);
  });
}
