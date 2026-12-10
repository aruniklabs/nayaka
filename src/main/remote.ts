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
  /** true: bisa dibuka dari perangkat lain di jaringan yang sama. */
  lan: boolean;
}

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 50_000;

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
export const PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Nayaka</title>
<style>
:root{color-scheme:dark light}*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,sans-serif;background:#14171a;color:#e8eaec}
header{position:sticky;top:0;display:flex;gap:8px;align-items:center;padding:10px 12px;background:#1c2024;border-bottom:1px solid #2c3238}
h1{font-size:16px;margin:0;flex:1}button{font:inherit;padding:8px 12px;border-radius:8px;border:1px solid #3a424a;background:#262c32;color:inherit}
button.p{background:#2f8f87;border-color:#2f8f87;color:#fff}main{padding:12px;max-width:760px;margin:auto}
.s{display:block;width:100%;text-align:left;margin:0 0 8px;padding:12px}.s small{display:block;color:#9aa4ad}
.m{margin:8px 0;padding:10px 12px;border-radius:10px;white-space:pre-wrap;word-break:break-word}.m.user{background:#24404a}.m.agent{background:#1f2428}
.perm{border:1px solid #d4a72c;border-radius:10px;padding:10px;margin:8px 0}.perm button{margin:6px 6px 0 0}
form{display:flex;gap:8px;position:sticky;bottom:0;padding:10px 12px;background:#1c2024;border-top:1px solid #2c3238}
textarea{flex:1;font:inherit;padding:8px;border-radius:8px;border:1px solid #3a424a;background:#14171a;color:inherit;min-height:44px;max-height:30vh}
.err{color:#e5534b;padding:12px}
@media(prefers-color-scheme:light){body{background:#f6f7f8;color:#1b1f23}header,form{background:#fff;border-color:#d8dde2}.s,button{background:#fff;border-color:#c8cfd6}.m.user{background:#dff1f0}.m.agent{background:#fff}textarea{background:#fff}}
</style></head><body>
<header><button id="back" hidden>←</button><h1 id="title">Nayaka</h1><button id="stop" hidden>Hentikan</button></header>
<main id="main"></main>
<form id="form" hidden><textarea id="text" placeholder="Tulis perintah…"></textarea><button class="p" type="submit">Kirim</button></form>
<script>
const $=(i)=>document.getElementById(i);
let tok=sessionStorage.getItem("t");const q=new URLSearchParams(location.search).get("t");
if(q){tok=q;sessionStorage.setItem("t",q);history.replaceState(null,"",location.pathname)}
let cur=null,timer=null;
async function api(path,body){const r=await fetch(path,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+tok,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
if(r.status===401){$("main").replaceChildren(Object.assign(document.createElement("div"),{className:"err",textContent:"Token salah atau kedaluwarsa. Buka lagi tautan dari Nayaka."}));throw new Error("auth")}
const j=await r.json();if(!j.ok)throw new Error(j.error||"Gagal");return j.data}
function el(t,c,x){const e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e}
async function showList(){cur=null;$("back").hidden=true;$("stop").hidden=true;$("form").hidden=true;$("title").textContent="Nayaka";
const l=await api("/api/sessions");const m=$("main");m.replaceChildren();if(!l.length)m.append(el("div","err","Belum ada sesi."));
for(const s of l){const b=el("button","s",s.title);b.append(el("small","",s.agent+" · "+(s.pending?s.pending+" menunggu izin":s.state==="busy"?"bekerja":"siap")));b.onclick=()=>open(s);m.append(b)}}
async function open(s){cur=s.key;$("back").hidden=false;$("stop").hidden=false;$("form").hidden=false;$("title").textContent=s.title;await refresh(true)}
async function refresh(scroll){if(!cur)return;const d=await api("/api/session/"+encodeURIComponent(cur));if(!cur)return;const m=$("main");const near=scroll||innerHeight+scrollY>=document.body.scrollHeight-80;m.replaceChildren();
for(const x of d.messages)m.append(el("div","m "+x.role,x.text));
for(const p of d.permissions){const b=el("div","perm");b.append(el("div","",p.title));for(const o of p.options){const k=el("button","",o.name);k.onclick=async()=>{await api("/api/answer",{key:cur,id:p.id,option:o.id});refresh()};b.append(k)}const n=el("button","","Tolak");n.onclick=async()=>{await api("/api/answer",{key:cur,id:p.id,option:null});refresh()};b.append(n);m.append(b)}
if(near)scrollTo(0,document.body.scrollHeight)}
$("back").onclick=()=>showList();$("stop").onclick=async()=>{if(cur){await api("/api/cancel",{key:cur});refresh()}};
$("form").onsubmit=async(e)=>{e.preventDefault();const t=$("text").value.trim();if(!t||!cur)return;try{await api("/api/send",{key:cur,text:t});$("text").value="";refresh(true)}catch(err){alert(err.message)}};
timer=setInterval(()=>{(cur?refresh():showList()).catch(()=>{})},3000);showList().catch(()=>{});
</script></body></html>`;

export class RemoteServer {
  private server?: Server;
  private readonly limiter = new FailLimiter();

  constructor(private readonly handlers: RemoteHandlers, private token: string) {}

  setToken(t: string): void {
    this.token = t;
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
    if (s) await new Promise<void>((r) => (s.closeAllConnections?.(), s.close(() => r())));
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
    if (!opts.lan && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? "")) return this.reply(res, 403, { ok: false, error: "Host ditolak." });
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/") return this.reply(res, 200, PAGE, "text/html");
    if (!url.pathname.startsWith("/api/")) return this.reply(res, 404, { ok: false, error: "Tidak ada." });

    if (this.limiter.blocked(ip)) return this.reply(res, 429, { ok: false, error: "Terlalu banyak percobaan. Tunggu semenit." });
    const auth = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
    if (!auth || !same(auth[1], this.token)) {
      this.limiter.record(ip);
      return this.reply(res, 401, { ok: false, error: "Token salah." });
    }
    try {
      const h = this.handlers;
      if (req.method === "GET" && url.pathname === "/api/sessions") return this.reply(res, 200, { ok: true, data: h.list() });
      if (req.method === "GET" && url.pathname.startsWith("/api/session/")) {
        const key = decodeURIComponent(url.pathname.slice("/api/session/".length));
        return this.reply(res, 200, { ok: true, data: { messages: h.messages(key, 40), permissions: h.permissions(key) } });
      }
      if (req.method !== "POST") return this.reply(res, 405, { ok: false, error: "Metode tidak didukung." });
      const body = await readJson(req);
      const key = typeof body.key === "string" ? body.key : "";
      switch (url.pathname) {
        case "/api/send": {
          const text = typeof body.text === "string" ? body.text.slice(0, MAX_TEXT) : "";
          if (!text.trim()) throw new Error("Prompt kosong.");
          await h.send(key, text);
          return this.reply(res, 200, { ok: true });
        }
        case "/api/cancel":
          await h.cancel(key);
          return this.reply(res, 200, { ok: true });
        case "/api/answer":
          if (typeof body.id !== "string") throw new Error("Permintaan tidak valid.");
          h.answer(key, body.id, typeof body.option === "string" ? body.option : null);
          return this.reply(res, 200, { ok: true });
        default:
          return this.reply(res, 404, { ok: false, error: "Tidak ada." });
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
        reject(new Error("Isi terlalu besar."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(v && typeof v === "object" ? (v as Record<string, unknown>) : {});
      } catch {
        reject(new Error("Isi bukan JSON."));
      }
    });
    req.on("error", reject);
  });
}
