// Files that only Kevin may change: the go bar, the held-out mutation set, the protected words,
// and this guard itself. A PR that touches one needs the `kevin-approved` label. Creating a
// guarded path that does not exist on the base yet (the first commit of the held-out set) is
// allowed; every later change is guarded.

export const GUARDED = [
  "config/go-bar.json",
  "config/protected-words.json",
  "mutations/heldout/",
  "src/guard.ts",
  "scripts/guard.ts",
  ".github/workflows/guard.yml",
];

export const APPROVAL_LABEL = "kevin-approved";

export function guardOf(file: string): string | undefined {
  return GUARDED.find((g) => (g.endsWith("/") ? file.startsWith(g) : file === g));
}

/** Changed files that need Kevin's label, given which guarded paths already exist on the base. */
export function guardedChanges(
  changed: string[],
  existsOnBase: (guard: string) => boolean,
): string[] {
  return changed.filter((file) => {
    const guard = guardOf(file);
    return guard !== undefined && existsOnBase(guard);
  });
}
