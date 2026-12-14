import { expect, test } from "bun:test";
import { guardedChanges } from "../src/guard.ts";

const changed = [
  "config/go-bar.json",
  "mutations/heldout/items.json",
  "mutations/tuning/items.json",
  "src/types.ts",
  ".github/workflows/guard.yml",
];

test("changes to guarded paths that exist on the base are caught", () => {
  expect(guardedChanges(changed, () => true)).toEqual([
    "config/go-bar.json",
    "mutations/heldout/items.json",
    ".github/workflows/guard.yml",
  ]);
});

test("creating a guarded path for the first time is allowed", () => {
  expect(guardedChanges(changed, (g) => g !== "mutations/heldout/")).toEqual([
    "config/go-bar.json",
    ".github/workflows/guard.yml",
  ]);
});
