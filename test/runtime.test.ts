import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  formatMemoryStatus,
  injectMemoryPrompt,
  recordMemoryNote,
  resolveExtensionConfig,
  runConsolidationIfPending,
} from "../src/runtime.ts";

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-canonical-memory-runtime-"));
}

test("read-your-writes: recordMemoryNote is immediately injected into before_agent_start section", async () => {
  const dir = await makeTempDir();
  try {
    // Empty dir injects nothing
    const emptySections: Record<string, string> = {};
    const emptyPatch = await injectMemoryPrompt(dir, {
      systemPrompt: "BASE",
      systemPromptOptions: { sections: emptySections },
    });
    assert.equal(emptyPatch, undefined);
    assert.equal(emptySections["canonical-memory"], undefined);

    // After recording a note, next before_agent_start sees it immediately
    await recordMemoryNote(dir, { note: "Always check Argo sync after merge", tags: ["ops"] });

    const sections: Record<string, string> = {};
    const sectionPatch = await injectMemoryPrompt(dir, {
      systemPrompt: "BASE",
      systemPromptOptions: { sections },
    });
    assert.equal(sectionPatch, undefined);
    assert.ok(sections["canonical-memory"]?.includes("Always check Argo sync after merge"));
    assert.ok(sections["canonical-memory"]?.includes("tags: ops"));

    // Fallback when systemPromptOptions is absent
    const fallbackPatch = await injectMemoryPrompt(dir, { systemPrompt: "BASE" });
    assert.ok(fallbackPatch?.systemPrompt.startsWith("BASE\n\n<canonical-memory>"));
    assert.ok(fallbackPatch?.systemPrompt.includes("Always check Argo sync after merge"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveExtensionConfig honors env toggles and defaults", () => {
  const def = resolveExtensionConfig("/work/labrat", {});
  assert.equal(def.memoryDir, join("/work/labrat", "memory"));
  assert.equal(def.autoConsolidate, true);
  assert.equal(def.model, undefined);
  assert.equal(def.maxCoreLines, 150);

  const worker = resolveExtensionConfig("/work/labrat", {
    PI_CANONICAL_MEMORY_DIR: "/mnt/ws-labrat/memory",
    PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE: "0",
    PI_CANONICAL_MEMORY_MODEL: "anthropic/claude-haiku-4-5",
    PI_CANONICAL_MEMORY_MAX_CORE_LINES: "120",
  });
  assert.equal(worker.memoryDir, "/mnt/ws-labrat/memory");
  assert.equal(worker.autoConsolidate, false);
  assert.equal(worker.model, "anthropic/claude-haiku-4-5");
  assert.equal(worker.maxCoreLines, 120);
});

test("formatMemoryStatus and runConsolidationIfPending reflect consolidation lifecycle", async () => {
  const dir = await makeTempDir();
  try {
    const cfg = resolveExtensionConfig(dir, { PI_CANONICAL_MEMORY_DIR: dir });
    assert.equal(await runConsolidationIfPending(cfg, async () => "{}"), undefined);

    await recordMemoryNote(dir, { note: "Service runs on port 8080" });
    const before = await formatMemoryStatus(cfg);
    assert.ok(before.includes("inbox: 1 pending"));

    const res = await runConsolidationIfPending(cfg, async () =>
      JSON.stringify({
        core: "# Core\n- Service runs on port 8080.",
        topics: { service: { summary: "Service port", content: "Port 8080." } },
      }),
    );
    assert.equal(res?.consolidated, 1);

    const after = await formatMemoryStatus(cfg);
    assert.ok(after.includes("inbox: 0 pending"));
    assert.ok(after.includes("topics (1): service"));
    assert.ok(after.includes("core.md: 2/150 lines"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
