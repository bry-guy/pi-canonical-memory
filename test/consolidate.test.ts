import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consolidate, ConsolidationValidationError } from "../src/consolidate.ts";
import { appendNote, formatTopicFile, LockContentionError, readMemory } from "../src/store.ts";

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-canonical-memory-consolidate-"));
}

test("consolidate is a no-op when inbox is empty", async () => {
  const dir = await makeTempDir();
  try {
    let called = false;
    const res = await consolidate(dir, {
      complete: async () => {
        called = true;
        return "{}";
      },
    });
    assert.equal(called, false);
    assert.equal(res.consolidated, 0);
    assert.equal(res.attempts, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("consolidate updates core and topics, preserves untouched topics, and archives notes by month", async () => {
  const dir = await makeTempDir();
  try {
    await mkdir(join(dir, "canonical", "topics"), { recursive: true });
    await writeFile(join(dir, "canonical", "core.md"), "# Core\n- VPN uses old-port 1111.\n");
    await writeFile(
      join(dir, "canonical", "topics", "keep-me.md"),
      formatTopicFile("Unrelated existing topic", "Keep this intact."),
    );
    await writeFile(
      join(dir, "canonical", "topics", "obsolete.md"),
      formatTopicFile("Old topic", "Drop this."),
    );

    await appendNote(dir, "VPN now uses NAT-PMP dynamic port forwarding.", {
      tags: ["qbittorrent"],
      now: new Date("2026-11-30T12:00:00.000Z"),
    });

    const res = await consolidate(dir, {
      complete: async (prompt) => {
        assert.ok(prompt.includes("VPN uses old-port 1111"));
        assert.ok(prompt.includes("VPN now uses NAT-PMP dynamic port forwarding"));
        return [
          "```json",
          JSON.stringify({
            core: "# Core\n- VPN uses NAT-PMP dynamic port forwarding (see topics/qbittorrent.md).",
            topics: {
              qbittorrent: {
                summary: "qBittorrent VPN NAT-PMP configuration",
                content: "# qBittorrent\nUse NAT-PMP dynamic port forwarding.",
              },
            },
            deleteTopics: ["obsolete"],
          }),
          "```",
        ].join("\n");
      },
    });

    assert.equal(res.consolidated, 1);
    assert.equal(res.attempts, 1);
    assert.deepEqual(res.updatedTopics, ["qbittorrent"]);
    assert.deepEqual(res.deletedTopics, ["obsolete"]);
    assert.equal(res.archived.length, 1);
    assert.ok(res.archived[0].includes(join("archive", "2026-11")));

    const snap = await readMemory(dir);
    assert.equal(snap.inbox.length, 0);
    assert.ok(snap.core.includes("NAT-PMP"));
    assert.deepEqual(
      snap.topics.map((t) => t.slug),
      ["keep-me", "qbittorrent"],
    );
    const archivedFiles = await readdir(join(dir, "archive", "2026-11"));
    assert.equal(archivedFiles.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("notes appended mid-consolidation stay in inbox while only snapshotted notes archive", async () => {
  const dir = await makeTempDir();
  try {
    const first = await appendNote(dir, "First note before consolidation", {
      now: new Date("2026-11-30T10:00:00.000Z"),
    });

    let lateNoteFilename = "";
    const res = await consolidate(dir, {
      complete: async () => {
        const late = await appendNote(dir, "Late note written during LLM call", {
          now: new Date("2026-11-30T10:01:00.000Z"),
        });
        lateNoteFilename = late.filename;
        return JSON.stringify({
          core: "# Core\n- Captured first note.",
          topics: {},
        });
      },
    });

    assert.equal(res.consolidated, 1);
    assert.ok(res.archived[0].endsWith(first.filename));

    const snap = await readMemory(dir);
    assert.equal(snap.inbox.length, 1);
    assert.equal(snap.inbox[0].filename, lateNoteFilename);
    assert.equal(snap.inbox[0].content, "Late note written during LLM call");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fail-closed validation retries once with feedback and preserves disk state on exhausted failure", async () => {
  const dir = await makeTempDir();
  try {
    await mkdir(join(dir, "canonical"), { recursive: true });
    await writeFile(join(dir, "canonical", "core.md"), "# Core\n- Original truth.\n");
    await appendNote(dir, "New fact");

    // Attempt 1 returns invalid JSON; attempt 2 sees feedback and succeeds.
    let calls = 0;
    const retryRes = await consolidate(dir, {
      maxRetries: 1,
      complete: async (prompt) => {
        calls++;
        if (calls === 1) return "not valid json";
        assert.ok(prompt.includes("Previous Output Rejected"));
        assert.ok(prompt.includes("invalid JSON"));
        return JSON.stringify({ core: "# Core\n- Original truth.\n- New fact." });
      },
    });
    assert.equal(retryRes.attempts, 2);
    assert.equal(retryRes.consolidated, 1);

    // Exhausted validation failure (line cap & bad slug) writes nothing and keeps inbox intact.
    await appendNote(dir, "Second fact");
    const beforeCore = await readFile(join(dir, "canonical", "core.md"), "utf8");
    await assert.rejects(
      () =>
        consolidate(dir, {
          maxCoreLines: 3,
          maxRetries: 1,
          complete: async () =>
            JSON.stringify({
              core: "line 1\nline 2\nline 3\nline 4",
              topics: { "../escape": { summary: "bad", content: "bad" } },
            }),
        }),
      (err) => {
        assert.ok(err instanceof ConsolidationValidationError);
        assert.ok(err.message.includes("exceeding maxCoreLines"));
        assert.ok(err.message.includes("invalid topic slug"));
        return true;
      },
    );
    assert.equal(await readFile(join(dir, "canonical", "core.md"), "utf8"), beforeCore);
    const snap = await readMemory(dir);
    assert.equal(snap.inbox.length, 1);
    assert.equal(snap.inbox[0].content, "Second fact");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shrink guardrail rejects mass deletion but allows moving detail from core.md into topics", async () => {
  const dir = await makeTempDir();
  try {
    await mkdir(join(dir, "canonical"), { recursive: true });
    const twentyLines = Array.from({ length: 20 }, (_, i) => `- Fact number ${i + 1}`).join("\n");
    await writeFile(join(dir, "canonical", "core.md"), `${twentyLines}\n`);
    await appendNote(dir, "Organize detailed facts into a topic");

    // Shrinking 20 lines -> 3 lines (85% shrink > 50% maxShrinkRatio) fails closed.
    await assert.rejects(
      () =>
        consolidate(dir, {
          maxShrinkRatio: 0.5,
          maxRetries: 0,
          complete: async () => JSON.stringify({ core: "- Fact 1\n- Fact 2\n- Fact 3" }),
        }),
      /shrank from 20 to 3/,
    );
    assert.equal((await readMemory(dir)).inbox.length, 1);

    // Moving 15 lines from core.md into topics/details.md keeps 20 total lines -> allowed!
    const corePart = Array.from({ length: 5 }, (_, i) => `- Core ${i + 1}`).join("\n");
    const topicPart = Array.from({ length: 15 }, (_, i) => `- Detail ${i + 1}`).join("\n");
    const ok = await consolidate(dir, {
      maxShrinkRatio: 0.5,
      maxRetries: 0,
      complete: async () =>
        JSON.stringify({
          core: corePart,
          topics: {
            details: { summary: "Moved detailed facts", content: topicPart },
          },
        }),
    });
    assert.equal(ok.consolidated, 1);
    assert.deepEqual(ok.updatedTopics, ["details"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent consolidate calls fail fast with LockContentionError instead of racing", async () => {
  const dir = await makeTempDir();
  try {
    await appendNote(dir, "Race test note");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let enteredFirst!: () => void;
    const firstStarted = new Promise<void>((r) => {
      enteredFirst = r;
    });

    const p1 = consolidate(dir, {
      complete: async () => {
        enteredFirst();
        await firstGate;
        return JSON.stringify({ core: "# Core\n- Race test note." });
      },
    });
    await firstStarted;

    await assert.rejects(
      () =>
        consolidate(dir, {
          complete: async () => JSON.stringify({ core: "# Core\n- Should not run." }),
        }),
      LockContentionError,
    );

    releaseFirst();
    const res = await p1;
    assert.equal(res.consolidated, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
