/**
 * Ready-made choices on the Plugins page.
 * A connector opens the MCP server form, already filled in, to review before saving;
 * a skill collection opens the import preview of its Git repo.
 */
export interface CatalogEntry {
  id: string;
  name: string;
  desc: string;
  /** The maker or owner of the repo, shown as the source. */
  by: string;
  kind: "mcp" | "skills";
  /** Connector: what goes into the MCP server form. */
  mcp?: { transport: "stdio" | "http"; command?: string; args?: string[]; url?: string; envHint?: string; headerHint?: string };
  /** Skill collection: address of the Git repo. */
  repo?: string;
  /** Base color of the icon tile (HSL hue). */
  hue: number;
}

export interface CatalogGroup {
  title: string;
  desc: string;
  items: CatalogEntry[];
}

export const CATALOG: CatalogGroup[] = [
  {
    title: "Skill collections",
    desc: "Ready-made skills shared with every agent at once.",
    items: [
      { id: "superpowers", name: "Superpowers", by: "obra/superpowers", kind: "skills", repo: "https://github.com/obra/superpowers", hue: 210, desc: "Core skills for coding agents: TDD, systematic debugging, planning, and code review." },
      { id: "anthropic-skills", name: "Anthropic Skills", by: "anthropics/skills", kind: "skills", repo: "https://github.com/anthropics/skills", hue: 22, desc: "Official example skills: documents, design, web app testing, and creating new skills." },
    ],
  },
  {
    title: "Docs and research",
    desc: "Give agents up-to-date docs and web access.",
    items: [
      { id: "context7", name: "Context7", by: "Upstash", kind: "mcp", mcp: { transport: "http", url: "https://mcp.context7.com/mcp" }, hue: 150, desc: "Up-to-date library and framework docs, right in the conversation." },
      { id: "fetch", name: "Fetch", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, hue: 190, desc: "Fetches web pages and turns them into text. Needs uv (uvx)." },
      { id: "cloudflare-docs", name: "Cloudflare Docs", by: "Cloudflare", kind: "mcp", mcp: { transport: "http", url: "https://docs.mcp.cloudflare.com/mcp" }, hue: 28, desc: "Searches the Cloudflare docs: Workers, Pages, R2, D1, and more." },
      { id: "huggingface", name: "Hugging Face", by: "Hugging Face", kind: "mcp", mcp: { transport: "http", url: "https://huggingface.co/mcp" }, hue: 45, desc: "Searches models, datasets, Spaces, and papers on Hugging Face." },
    ],
  },
  {
    title: "Browser and testing",
    desc: "Let agents open, click through, and inspect web apps.",
    items: [
      { id: "playwright", name: "Playwright", by: "Microsoft", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"] }, hue: 120, desc: "Controls a browser: opens pages, fills in forms, and takes screenshots." },
      { id: "chrome-devtools", name: "Chrome DevTools", by: "Google", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] }, hue: 220, desc: "Debugging, performance traces, and network inspection through Chrome." },
    ],
  },
  {
    title: "Work and productivity",
    desc: "Connect your team's tools. Sign-in happens through the agent on first use.",
    items: [
      { id: "github", name: "GitHub", by: "GitHub", kind: "mcp", mcp: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headerHint: "Authorization: Bearer <token GitHub>" }, hue: 260, desc: "Issues, pull requests, and repo contents. Needs a GitHub personal access token." },
      { id: "notion", name: "Notion", by: "Notion", kind: "mcp", mcp: { transport: "http", url: "https://mcp.notion.com/mcp" }, hue: 0, desc: "Searches, reads, and updates Notion pages and databases." },
      { id: "linear", name: "Linear", by: "Linear", kind: "mcp", mcp: { transport: "http", url: "https://mcp.linear.app/mcp" }, hue: 235, desc: "Creates and updates issues, projects, and cycles in Linear." },
      { id: "figma", name: "Figma", by: "Figma", kind: "mcp", mcp: { transport: "http", url: "https://mcp.figma.com/mcp" }, hue: 330, desc: "Reads Figma designs to produce more accurate code." },
      { id: "sentry", name: "Sentry", by: "Sentry", kind: "mcp", mcp: { transport: "http", url: "https://mcp.sentry.dev/mcp" }, hue: 280, desc: "Looks at Sentry errors and issues, then traces their cause." },
    ],
  },
  {
    title: "Databases and cloud",
    desc: "Manage backend services and payments.",
    items: [
      { id: "supabase", name: "Supabase", by: "Supabase", kind: "mcp", mcp: { transport: "http", url: "https://mcp.supabase.com/mcp" }, hue: 155, desc: "Tables, migrations, and queries in a Supabase project." },
      { id: "vercel", name: "Vercel", by: "Vercel", kind: "mcp", mcp: { transport: "http", url: "https://mcp.vercel.com" }, hue: 200, desc: "Projects, deployments, and logs on Vercel." },
      { id: "stripe", name: "Stripe", by: "Stripe", kind: "mcp", mcp: { transport: "http", url: "https://mcp.stripe.com" }, hue: 250, desc: "Customers, products, and payments in a Stripe account." },
    ],
  },
  {
    title: "Thinking aids",
    desc: "Small servers that run on this computer.",
    items: [
      { id: "memory", name: "Memory", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }, hue: 175, desc: "A knowledge graph that persists between sessions." },
      { id: "sequential-thinking", name: "Sequential Thinking", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] }, hue: 95, desc: "Breaks hard problems into revisable steps of thought." },
    ],
  },
];

/** Key to compare names: lower case, without spaces and punctuation. */
export function nameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Tile hue for a name that is not in the catalog, so its color is the same every time. */
export function hueFor(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
