import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_TURNS = 6;
const MAX_CONTEXT_CHARS = 16_000;

interface SavedTurn {
  time: string;
  agent: string;
  branch?: string;
  request: string;
  response: string;
}

/** Riwayat lokal untuk folder proyek asli, termasuk sesi yang memakai worktree. */
export class ProjectMemory {
  private readonly dir: string;

  constructor(dataDir: string, originalCwd: string, private readonly agent: string, private readonly branch?: string) {
    const project = realpathSync.native(originalCwd);
    const key = createHash("sha256").update(project).digest("hex");
    this.dir = join(dataDir, "project-memory", key);
  }

  save(request: string, response: string): void {
    mkdirSync(this.dir, { recursive: true });
    const time = new Date().toISOString();
    const turn: SavedTurn = { time, agent: this.agent, branch: this.branch, request, response };
    const file = join(this.dir, `${time.replace(/:/g, "-")}_${randomUUID()}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(turn), { flag: "wx" });
    renameSync(`${file}.tmp`, file);
  }

  context(): string {
    if (!existsSync(this.dir)) return "";
    const names = readdirSync(this.dir).filter((name) => name.endsWith(".json")).sort().slice(-MAX_TURNS).reverse();
    const turns: string[] = [];
    let remaining = MAX_CONTEXT_CHARS;
    for (const name of names) {
      const turn = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as SavedTurn;
      const limit = Math.floor((remaining - 600) / 2);
      if (limit < 400) break;
      const excerpt = JSON.stringify({
        ...turn,
        request: excerptOf(turn.request, Math.min(limit, 1_500)),
        response: excerptOf(turn.response, Math.min(limit, 4_000)),
      }).replaceAll("<", "\\u003c");
      if (excerpt.length > remaining) break;
      turns.unshift(excerpt);
      remaining -= excerpt.length + 1;
    }
    return turns.join("\n");
  }
}

function excerptOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n[bagian tengah dipotong]\n${text.slice(-half)}`;
}
