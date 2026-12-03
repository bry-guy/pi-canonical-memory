import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("built dist exports load in Node ESM without TypeScript stripping", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["."], "./dist/index.js");
  assert.equal(pkg.exports["./store"], "./dist/store.js");
  assert.equal(pkg.exports["./consolidate"], "./dist/consolidate.js");
  assert.equal(pkg.exports["./extension"], "./src/extension.ts");

  const indexMod = await import("../dist/index.js");
  const storeMod = await import("../dist/store.js");
  const consolidateMod = await import("../dist/consolidate.js");

  assert.equal(typeof indexMod.readMemory, "function");
  assert.equal(typeof indexMod.consolidate, "function");
  assert.equal(typeof indexMod.injectMemoryPrompt, "function");
  assert.equal(typeof storeMod.appendNote, "function");
  assert.equal(typeof storeMod.isValidSlug, "function");
  assert.equal(typeof consolidateMod.consolidate, "function");
});
