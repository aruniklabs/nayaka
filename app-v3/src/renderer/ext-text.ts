/** "1 skill", "2 skills". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Status line after an import. `keptFor`: agents whose own skill with the same name was left in place. */
export function importedText(skills: number, mcp: number, keptFor: string[], skipped: string[]): string {
  const done = [skills ? plural(skills, "skill") : "", mcp ? plural(mcp, "MCP server") : ""].filter(Boolean).join(" and ");
  const first = !done
    ? "Nothing installed."
    : keptFor.length
      ? `Installed: ${done}. Your own copy with the same name was kept for ${keptFor.join(", ")}.`
      : `Installed for all agents: ${done}.`;
  return [first, ...skipped].join(" ");
}
