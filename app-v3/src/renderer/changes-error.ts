/**
 * Message shown in the Changes panel when loading the diff fails.
 * Pure string mapping: no DOM, easy to test.
 */
export function changesErrorMessage(msg: string): string {
  // Folder/worktree unavailable (unmounted drive, moved folder). Keep other Git errors intact.
  const unavailable = /ENOENT|no such file or directory|spawn .* ENOENT|Unable to read current working directory|not a git repository|gitfile .*does not point/i.test(msg)
    && !/ref .*not found|pathspec .*did not match|unknown revision|ambiguous argument/i.test(msg);
  return unavailable ? "Project folder is not available. Mount/open the drive, then press Refresh." : msg;
}
