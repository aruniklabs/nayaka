import { execFile } from "node:child_process";

/**
 * Pull request lewat CLI resmi layanan Git: GitHub CLI (gh) atau GitLab CLI (glab).
 * Login-nya milik CLI itu sendiri (gh auth login / glab auth login); Nayaka tidak menyimpan token.
 */

function run(cmd: string, args: string[], cwd: string, timeout = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export type Forge = "github" | "gitlab";

/** Layanan Git dari alamat remote origin. */
export function forgeOf(remoteUrl: string): Forge | null {
  if (/github\.com[/:]/i.test(remoteUrl)) return "github";
  if (/gitlab\./i.test(remoteUrl)) return "gitlab";
  return null;
}

export async function remoteUrl(dir: string): Promise<string | null> {
  const r = await run("git", ["remote", "get-url", "origin"], dir);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Membuat pull request (GitHub) atau merge request (GitLab) dari branch `head` ke `base`. Mengembalikan alamatnya. */
export async function createPullRequest(dir: string, head: string, base: string, title: string, body: string): Promise<string> {
  const url = await remoteUrl(dir);
  if (!url) throw new Error("This repo does not have an \"origin\" remote yet.");
  const forge = forgeOf(url);
  if (forge === "github") {
    const r = await run("gh", ["pr", "create", "--head", head, "--base", base, "--title", title, "--body", body], dir);
    if (r.code === 127) throw new Error("GitHub CLI (gh) is not installed. Install it from https://cli.github.com and run: gh auth login");
    if (r.code !== 0) throw new Error(`gh pr create failed: ${(r.stderr || r.stdout).trim()}`);
    return lastUrl(r.stdout) ?? r.stdout.trim();
  }
  if (forge === "gitlab") {
    const r = await run("glab", ["mr", "create", "--source-branch", head, "--target-branch", base, "--title", title, "--description", body, "--yes"], dir);
    if (r.code === 127) throw new Error("GitLab CLI (glab) is not installed. Install it from https://gitlab.com/gitlab-org/cli and run: glab auth login");
    if (r.code !== 0) throw new Error(`glab mr create failed: ${(r.stderr || r.stdout).trim()}`);
    return lastUrl(r.stdout) ?? r.stdout.trim();
  }
  throw new Error("Automatic pull requests are only available for repos on GitHub or GitLab.");
}

function lastUrl(text: string): string | null {
  const all = text.match(/https?:\/\/\S+/g);
  return all ? all[all.length - 1] : null;
}

// ---------- Isu, PR, dan CI (GitHub) ----------



import type { CiState } from "../shared/types";
export type { CiState };
export interface PrView {
  number: number;
  title: string;
  url: string;
  branch: string;
  author: string;
  draft: boolean;
  ci: CiState;
  review: string;
}

export interface IssueView {
  number: number;
  title: string;
  url: string;
  author: string;
  labels: string[];
}

export interface GithubOverview {
  repo: string;
  prs: PrView[];
  issues: IssueView[];
}

const s = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : "");

/** Ringkasan CI dari statusCheckRollup milik gh: gagal kalau ada yang gagal, menunggu kalau ada yang berjalan. */
export function ciOf(rollup: unknown): CiState {
  if (!Array.isArray(rollup) || rollup.length === 0) return "none";
  let pending = false;
  for (const c of rollup) {
    if (!c || typeof c !== "object") continue;
    const o = c as Record<string, unknown>;
    const status = String(o.status ?? "").toUpperCase();
    const result = String(o.conclusion ?? o.state ?? "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(result)) return "failure";
    if ((status && status !== "COMPLETED") || result === "PENDING" || result === "EXPECTED" || result === "") pending = true;
  }
  return pending ? "pending" : "success";
}

function list(json: string): Record<string, unknown>[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
  } catch {
    return [];
  }
}

export function parsePrs(json: string): PrView[] {
  return list(json).map((o) => ({
    number: Number(o.number) || 0,
    title: s(o.title),
    url: s(o.url, 400),
    branch: s(o.headRefName, 100),
    author: s((o.author as Record<string, unknown> | undefined)?.login, 60),
    draft: o.isDraft === true,
    ci: ciOf(o.statusCheckRollup),
    review: s(o.reviewDecision, 30),
  })).filter((p) => p.number > 0 && /^https:\/\//.test(p.url));
}

export function parseIssues(json: string): IssueView[] {
  return list(json).map((o) => ({
    number: Number(o.number) || 0,
    title: s(o.title),
    url: s(o.url, 400),
    author: s((o.author as Record<string, unknown> | undefined)?.login, 60),
    labels: Array.isArray(o.labels) ? o.labels.map((l) => s((l as Record<string, unknown>)?.name, 40)).filter(Boolean).slice(0, 5) : [],
  })).filter((i) => i.number > 0 && /^https:\/\//.test(i.url));
}

export async function githubOverview(dir: string): Promise<GithubOverview> {
  const url = await remoteUrl(dir);
  if (!url || forgeOf(url) !== "github") throw new Error("This panel is only for repos on GitHub (origin remote).");
  const [prs, issues] = await Promise.all([
    run("gh", ["pr", "list", "--state", "open", "--limit", "20", "--json", "number,title,url,headRefName,author,isDraft,statusCheckRollup,reviewDecision"], dir),
    run("gh", ["issue", "list", "--state", "open", "--limit", "20", "--json", "number,title,url,author,labels"], dir),
  ]);
  for (const r of [prs, issues]) {
    if (r.code === 127) throw new Error("GitHub CLI (gh) is not installed. Install it from https://cli.github.com and run: gh auth login");
    if (r.code !== 0) throw new Error(`gh failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  }
  const m = url.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return { repo: m ? m[1] : "", prs: parsePrs(prs.stdout), issues: parseIssues(issues.stdout) };
}
