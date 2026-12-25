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
  /** The maker's logo: a name in brand-icons/. */
  icon: string;
}

export interface CatalogGroup {
  title: string;
  /** Only when the person has to know something first. */
  desc?: string;
  items: CatalogEntry[];
}

export const CATALOG: CatalogGroup[] = [
  {
    title: "Skill collections",
    items: [
      { id: "superpowers", name: "Superpowers", by: "obra/superpowers", kind: "skills", repo: "https://github.com/obra/superpowers", icon: "superpowers", desc: "Core skills for coding agents: TDD, systematic debugging, planning, and code review." },
      { id: "anthropic-skills", name: "Anthropic Skills", by: "anthropics/skills", kind: "skills", repo: "https://github.com/anthropics/skills", icon: "anthropic", desc: "Official example skills: documents, design, web app testing, and creating new skills." },
    ],
  },
  {
    title: "Docs and research",
    items: [
      { id: "context7", name: "Context7", by: "Upstash", kind: "mcp", mcp: { transport: "http", url: "https://mcp.context7.com/mcp" }, icon: "context7", desc: "Up-to-date library and framework docs, right in the conversation." },
      { id: "fetch", name: "Fetch", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, icon: "mcp", desc: "Fetches web pages and turns them into text. Needs uv (uvx)." },
      { id: "cloudflare-docs", name: "Cloudflare Docs", by: "Cloudflare", kind: "mcp", mcp: { transport: "http", url: "https://docs.mcp.cloudflare.com/mcp" }, icon: "cloudflare", desc: "Searches the Cloudflare docs: Workers, Pages, R2, D1, and more." },
      { id: "huggingface", name: "Hugging Face", by: "Hugging Face", kind: "mcp", mcp: { transport: "http", url: "https://huggingface.co/mcp" }, icon: "huggingface", desc: "Searches models, datasets, Spaces, and papers on Hugging Face." },
    ],
  },
  {
    title: "Browser and testing",
    items: [
      { id: "playwright", name: "Playwright", by: "Microsoft", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"] }, icon: "playwright", desc: "Controls a browser: opens pages, fills in forms, and takes screenshots." },
      { id: "chrome-devtools", name: "Chrome DevTools", by: "Google", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] }, icon: "chrome", desc: "Debugging, performance traces, and network inspection through Chrome." },
    ],
  },
  {
    title: "Work and productivity",
    desc: "Sign-in happens through the agent on first use.",
    items: [
      { id: "github", name: "GitHub", by: "GitHub", kind: "mcp", mcp: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headerHint: "Authorization: Bearer <GitHub token>" }, icon: "github", desc: "Issues, pull requests, and repo contents. Needs a GitHub personal access token." },
      { id: "notion", name: "Notion", by: "Notion", kind: "mcp", mcp: { transport: "http", url: "https://mcp.notion.com/mcp" }, icon: "notion", desc: "Searches, reads, and updates Notion pages and databases." },
      { id: "linear", name: "Linear", by: "Linear", kind: "mcp", mcp: { transport: "http", url: "https://mcp.linear.app/mcp" }, icon: "linear", desc: "Creates and updates issues, projects, and cycles in Linear." },
      { id: "figma", name: "Figma", by: "Figma", kind: "mcp", mcp: { transport: "http", url: "https://mcp.figma.com/mcp" }, icon: "figma", desc: "Reads Figma designs to produce more accurate code." },
      { id: "sentry", name: "Sentry", by: "Sentry", kind: "mcp", mcp: { transport: "http", url: "https://mcp.sentry.dev/mcp" }, icon: "sentry", desc: "Looks at Sentry errors and issues, then traces their cause." },
    ],
  },
  {
    title: "Databases and cloud",
    items: [
      { id: "supabase", name: "Supabase", by: "Supabase", kind: "mcp", mcp: { transport: "http", url: "https://mcp.supabase.com/mcp" }, icon: "supabase", desc: "Tables, migrations, and queries in a Supabase project." },
      { id: "vercel", name: "Vercel", by: "Vercel", kind: "mcp", mcp: { transport: "http", url: "https://mcp.vercel.com" }, icon: "vercel", desc: "Projects, deployments, and logs on Vercel." },
      { id: "stripe", name: "Stripe", by: "Stripe", kind: "mcp", mcp: { transport: "http", url: "https://mcp.stripe.com" }, icon: "stripe", desc: "Customers, products, and payments in a Stripe account." },
    ],
  },
  {
    title: "Thinking aids",
    items: [
      { id: "memory", name: "Memory", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] }, icon: "mcp", desc: "A knowledge graph that persists between sessions." },
      { id: "sequential-thinking", name: "Sequential Thinking", by: "Model Context Protocol", kind: "mcp", mcp: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] }, icon: "mcp", desc: "Breaks hard problems into revisable steps of thought." },
    ],
  },
];

/** Key to compare names: lower case, without spaces and punctuation. */
export function nameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The files in brand-icons/: name, ".tile" when the picture has its own background, and the kind of file. */
const LOGOS = [
  "adobe.tile.png", "ahrefs.png", "airbnb.svg", "airtable.tile.png", "algolia.svg", "amplitude.tile.png", "angular.svg", "anthropic.svg",
  "apify.svg", "arxiv.svg", "asana.tile.png", "astro.svg", "atlassian.tile.png", "attio.tile.png", "auth0.svg", "aws.png", "azure.svg",
  "bigquery.png", "bitbucket.svg", "blender.svg", "box.tile.png", "brave.svg", "brightdata.tile.png", "browserbase.tile.png", "buffer.tile.png",
  "buildkite.svg", "bun.svg", "cal.svg", "calendly.png", "canva.tile.png", "chroma.tile.png", "chrome.svg", "circleci.svg", "claude.svg",
  "clay.tile.png", "clerk.svg", "clickhouse.svg", "clickup.tile.png", "cloudflare.tile.png", "cloudinary.svg", "cockroachdb.svg", "coinbase.png",
  "confluence.svg", "consensus.svg", "contentful.svg", "context7.tile.png", "convex.svg", "couchbase.svg", "cursor.svg", "cypress.svg", "dart.svg",
  "databricks.svg", "datadog.tile.png", "deepseek.svg", "deno.svg", "desktop-commander.png", "discord.svg", "django.svg", "docker.svg",
  "docusign.svg", "dropbox.tile.png", "duckduckgo.svg", "e2b.tile.png", "elasticsearch.svg", "electron.svg", "elevenlabs.tile.png", "evernote.png",
  "exa.tile.png", "excalidraw.tile.png", "expo.tile.png", "fastapi.svg", "fathom.tile.png", "ffmpeg.svg", "figma.tile.png", "firebase.svg",
  "firecrawl.svg", "fireflies.tile.png", "flutter.svg", "framer.tile.png", "gamma.svg", "gemini.svg", "github.svg", "gitlab.svg", "glean.svg",
  "gmail.svg", "godaddy.svg", "gong.tile.png", "google-ads.svg", "google-analytics.svg", "google-calendar.svg", "google-chat.svg",
  "google-classroom.svg", "google-cloud.svg", "google-docs.svg", "google-drive.svg", "google-maps.png", "google-meet.svg", "google-sheets.svg",
  "google-slides.svg", "google.svg", "grafana.svg", "granola.tile.svg", "graphify.tile.png", "groq.tile.svg", "heroku.svg", "hex.tile.png",
  "home-assistant.svg", "hostinger.tile.png", "hubspot.tile.png", "huggingface.tile.png", "hyperframes.tile.png", "incident-io.tile.svg",
  "instagram.tile.svg", "intercom.tile.png", "javascript.tile.svg", "jetbrains.svg", "jira.svg", "kafka.svg", "klaviyo.png", "kong.svg",
  "kubernetes.svg", "langchain.svg", "laravel.svg", "line.svg", "linear.svg", "linkedin.tile.svg", "lovable.svg", "lucid.svg", "mailchimp.tile.png",
  "make.tile.svg", "mapbox.svg", "mcp.svg", "metabase.tile.png", "microsoft-365.svg", "microsoft-excel.svg", "microsoft-onedrive.svg",
  "microsoft-outlook.svg", "microsoft-powerpoint.svg", "microsoft-sharepoint.svg", "microsoft-teams.svg", "microsoft-word.svg", "miro.tile.svg",
  "mistral.svg", "mixpanel.svg", "monday.tile.png", "mongodb.svg", "mysql.svg", "n8n.svg", "neo4j.svg", "neon.tile.svg", "netlify.tile.png",
  "newrelic.svg", "nextjs.svg", "nodejs.svg", "notion.svg", "nuxt.svg", "obsidian.svg", "okta.svg", "ollama.svg", "openai.svg", "openrouter.svg",
  "opentelemetry.svg", "opik.png", "otter.tile.png", "outline.svg", "parallel.tile.png", "paypal.tile.png", "perplexity.svg", "pinecone.tile.png",
  "pipedrive.png", "playwright.svg", "postgresql.svg", "posthog.tile.svg", "postman.tile.png", "prisma.svg", "prometheus.svg", "proton.svg",
  "proxmox.svg", "pubmed.svg", "pulumi.svg", "puppeteer.svg", "python.svg", "quickbooks.svg", "railway.tile.png", "raycast.svg", "razorpay.svg",
  "react.svg", "reddit.svg", "redis.svg", "remotion.svg", "render.svg", "replicate.svg", "replit.tile.png", "resend.tile.svg", "rust.svg",
  "salesforce.tile.svg", "sanity.tile.svg", "selenium.svg", "semgrep.png", "semrush.tile.svg", "sentry.tile.png", "servicenow.tile.svg",
  "shadcn.svg", "shopify.tile.png", "singlestore.svg", "slack.svg", "smartsheet.svg", "snowflake.tile.png", "snyk.svg", "sonarqube.svg",
  "spotify.svg", "sqlite.svg", "square.tile.png", "squarespace.svg", "steam.svg", "storybook.svg", "strapi.tile.svg", "strava.svg",
  "stripe.tile.png", "supabase.svg", "supermetrics.png", "superpowers.svg", "svelte.svg", "swift.tile.svg", "tailwind.svg", "tauri.svg",
  "tavily.tile.svg", "telegram.svg", "temporal.svg", "terraform.svg", "threejs.svg", "todoist.svg", "trello.tile.png", "turso.svg",
  "twilio.tile.png", "typefully.tile.png", "typescript.tile.svg", "unity.svg", "unreal.svg", "unsplash.png", "upstash.svg", "vanta.png",
  "vercel.tile.png", "vite.svg", "vscode.svg", "vue.svg", "webflow.tile.svg", "whatsapp.svg", "whimsical.tile.svg", "wikipedia.svg", "wix.tile.png",
  "wolfram-alpha.svg", "wordpress.png", "workato.tile.png", "wrike.tile.svg", "x.svg", "youtube.svg", "zapier.tile.png", "zendesk.svg",
  "zoho.tile.png", "zoom.tile.png",
];
const FILES = new Map(LOGOS.map((f) => [f.split(".")[0], f]));

/** Other names of the same product. */
const ALIASES: Record<string, string> = {
  gdrive: "google-drive", gcal: "google-calendar", gcp: "google-cloud", "hugging-face": "huggingface", hf: "huggingface", "three-js": "threejs", r3f: "threejs",
  postgres: "postgresql", dockerhub: "docker", wolfram: "wolfram-alpha", node: "nodejs", "node-js": "nodejs", caldotcom: "cal", "cal-com": "cal", mongo: "mongodb", k8s: "kubernetes", elastic: "elasticsearch", "next-js": "nextjs", next: "nextjs", tailwindcss: "tailwind", "vs-code": "vscode",
  docx: "microsoft-word", word: "microsoft-word", xlsx: "microsoft-excel", excel: "microsoft-excel", pptx: "microsoft-powerpoint", powerpoint: "microsoft-powerpoint", outlook: "microsoft-outlook",
  onedrive: "microsoft-onedrive", sharepoint: "microsoft-sharepoint", "microsoft-learn": "microsoft-365", "microsoft-docs": "microsoft-365", microsoft: "microsoft-365", m365: "microsoft-365",
  awslabs: "aws", amazon: "aws", "unreal-engine": "unreal", twitter: "x", modelcontextprotocol: "mcp", "model-context-protocol": "mcp", firefly: "adobe", photoshop: "adobe",
};

/** These are also ordinary words ("make-pdf" is not Make), so the whole name has to be the product. */
const ONLY_WHOLE = new Set("astro box buffer clay clerk consensus convex cursor exa excel expo fathom framer gamma glean gong groq hex linear lucid make miro monday neon next parallel proton railway render replicate resend sanity square steam unity word x line dart temporal outline cal chroma opik bun".split(" "));
/** The small servers of the Model Context Protocol project itself. */
const REFERENCE_SERVERS = new Set(["fetch", "filesystem", "git", "memory", "time", "everything", "sequential-thinking", "sequentialthinking"]);
/** Often only the place a plugin comes from ("claude.ai Gmail"), so these count last. */
const LAST = ["react", "google", "openai", "anthropic", "claude", "mcp"];
const NAMES = [...FILES.keys(), ...Object.keys(ALIASES)].filter((n) => !LAST.includes(n)).sort((a, b) => b.length - a.length).concat(LAST);

export const logoFile = (key: string): string | undefined => FILES.get(ALIASES[key] || key);

/** The logo of the product a name is about ("slack-gif-creator" is Slack), or undefined. Only whole words count: "canvas" is not Canva. */
export function brandIcon(name: string, kind: "plugin" | "mcp" | "skill"): string | undefined {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const whole = words.filter((w) => !/^(mcp|server|remote|official|api|docs|ai|claude|com|app)$/.test(w)).join("-");
  if (kind === "mcp" && REFERENCE_SERVERS.has(whole)) return logoFile("mcp");
  const text = `-${words.join("-")}-`;
  const hit = NAMES.find((n) => (ONLY_WHOLE.has(n) ? kind !== "skill" && whole === n : text.includes(`-${n}-`)));
  return hit && logoFile(hit);
}
