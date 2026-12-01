import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireLock,
  appendNote,
  formatPromptContext,
  formatTopicFile,
  isValidSlug,
  LockContentionError,
  parseFrontmatter,
  readMemory,
} from "../src/store.ts";

async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-canonical-memory-store-"));
}

test("readMemory on missing directory returns empty snapshot without creating it", async () => {
  const base = await makeTempDir();
  try {
    const missing = join(base, "does-not-exist");
    const snap = await readMemory(missing);
    assert.equal(snap.core, "");
    assert.deepEqual(snap.topics, []);
    assert.deepEqual(snap.inbox, []);
    assert.equal(formatPromptContext(snap), "");
    assert.deepEqual(await readdir(base), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("appendNote handles 25 concurrent writes with zero races or temp leftovers", async () => {
  const dir = await makeTempDir();
  try {
    const fixedNow = new Date("2026-11-30T22:00:00.000Z");
    const notes = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        appendNote(dir, `Concurrent finding #${i}`, { tags: ["ops", `n${i}`], now: fixedNow }),
      ),
    );
    const filenames = new Set(notes.map((n) => n.filename));
    assert.equal(filenames.size, 25);

    const inboxEntries = await readdir(join(dir, "inbox"));
    assert.equal(inboxEntries.length, 25);
    assert.ok(inboxEntries.every((f) => f.endsWith(".md") && !f.startsWith(".")));

    const snap = await readMemory(dir);
    assert.equal(snap.inbox.length, 25);
    const contents = new Set(snap.inbox.map((n) => n.content));
    for (let i = 0; i < 25; i++) {
      assert.ok(contents.has(`Concurrent finding #${i}`));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appendNote rejects empty content", async () => {
  const dir = await makeTempDir();
  try {
    await assert.rejects(() => appendNote(dir, "   \n\t "), /must not be empty/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("frontmatter and topic index parsing handle colons, quotes, fallback summaries, and bad slugs", async () => {
  const dir = await makeTempDir();
  try {
    const topicsDir = join(dir, "canonical", "topics");
    await mkdir(topicsDir, { recursive: true });
    await writeFile(
      join(topicsDir, "qbittorrent.md"),
      formatTopicFile('VPN port forwarding: "NAT-PMP" setup', "# qBittorrent\nDetails here."),
    );
    await writeFile(join(topicsDir, "no-frontmatter.md"), "# Heading Title\nBody line.");
    await writeFile(join(topicsDir, "BAD_SLUG.md"), "---\nsummary: ignored\n---\n");

    const snap = await readMemory(dir);
    assert.deepEqual(
      snap.topics.map((t) => ({ slug: t.slug, summary: t.summary })),
      [
        { slug: "no-frontmatter", summary: "Heading Title" },
        { slug: "qbittorrent", summary: 'VPN port forwarding: "NAT-PMP" setup' },
      ],
    );

    const parsed = parseFrontmatter("---\nsummary: 'single: quoted'\n---\nhello");
    assert.equal(parsed.meta.summary, "single: quoted");
    assert.equal(parsed.body, "hello");

    assert.equal(isValidSlug("qbittorrent"), true);
    assert.equal(isValidSlug("k3s-storage-2"), true);
    assert.equal(isValidSlug("../escape"), false);
    assert.equal(isValidSlug("UpperCase"), false);
    assert.equal(isValidSlug("-leading-dash"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquireLock enforces contention, waits when timeoutMs > 0, and recovers stale locks safely", async () => {
  const dir = await makeTempDir();
  try {
    // Immediate contention
    const release1 = await acquireLock(dir);
    await assert.rejects(() => acquireLock(dir, { timeoutMs: 0 }), (err) => {
      assert.ok(err instanceof LockContentionError);
      assert.equal(err.code, "ELOCKED");
      return true;
    });

    // Waiting acquires once released
    setTimeout(() => {
      void release1();
    }, 40);
    const release2 = await acquireLock(dir, { timeoutMs: 1000, retryMs: 10 });
    await release2();

    // Stale lock recovery + stale owner release must not delete the new owner's lock
    const releaseSlow = await acquireLock(dir);
    // Backdate owner.json so the lock appears stale
    const ownerPath = join(dir, ".consolidate.lock", "owner.json");
    const staleDate = Date.now() - 60_000;
    await writeFile(ownerPath, JSON.stringify({ pid: 999999, host: "old", startedAt: staleDate, token: "stale" }));

    const releaseReclaimed = await acquireLock(dir, { staleMs: 1000 });
    // Old holder releasing after reclaim must be a no-op
    await releaseSlow();
    // New holder's lock is still intact
    await assert.rejects(() => acquireLock(dir, { timeoutMs: 0 }), LockContentionError);
    await releaseReclaimed();

    // Crashed empty lock dir (no owner.json) with old mtime is also recovered
    const lockDir = join(dir, ".consolidate.lock");
    await mkdir(lockDir);
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(lockDir, oldTime, oldTime);
    const releaseEmpty = await acquireLock(dir, { staleMs: 1000 });
    await releaseEmpty();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
