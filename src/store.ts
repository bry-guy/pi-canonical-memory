import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

export interface TopicEntry {
  slug: string;
  path: string;
  summary: string;
  content: string;
}

export interface InboxNote {
  id: string;
  filename: string;
  path: string;
  createdAt?: string;
  tags: string[];
  source?: string;
  content: string;
  raw: string;
}

export interface MemorySnapshot {
  dir: string;
  core: string;
  topics: TopicEntry[];
  inbox: InboxNote[];
}

export interface AppendNoteOptions {
  tags?: string[];
  source?: string;
  now?: Date;
}

export interface LockOptions {
  staleMs?: number;
  retryMs?: number;
  timeoutMs?: number;
}

export class LockContentionError extends Error {
  readonly code = "ELOCKED";
  constructor(dir: string) {
    super(`canonical memory lock is already held for ${dir}`);
    this.name = "LockContentionError";
  }
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const LOCK_NAME = ".consolidate.lock";
const DEFAULT_STALE_MS = 10 * 60 * 1000;
const DEFAULT_RETRY_MS = 25;
const DEFAULT_TIMEOUT_MS = 0;

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (!key) continue;
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      try {
        meta[key] = String(JSON.parse(val));
      } catch {
        meta[key] = val.slice(1, -1);
      }
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      meta[key] = val.slice(1, -1);
    } else {
      meta[key] = val;
    }
  }
  return { meta, body: raw.slice(match[0].length) };
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function fallbackSummary(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^#+\s*/, "");
    if (trimmed) return trimmed.slice(0, 160);
  }
  return "";
}

export function formatTopicFile(summary: string, content: string): string {
  const cleanSummary = summary.replace(/[\r\n]+/g, " ").trim();
  const cleanBody = content.trim();
  return `---\nsummary: ${JSON.stringify(cleanSummary)}\n---\n\n${cleanBody}\n`;
}

export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const parent = dirname(filePath);
  await mkdir(parent, { recursive: true });
  const tmpPath = join(
    parent,
    `.tmp-${basename(filePath)}-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let fh;
  try {
    fh = await open(tmpPath, "wx", 0o644);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, filePath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readFileIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function listMarkdownFiles(dirPath: string): Promise<string[]> {
  try {
    const names = await readdir(dirPath);
    return names.filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export async function readMemory(dir: string): Promise<MemorySnapshot> {
  const corePath = join(dir, "canonical", "core.md");
  const topicsDir = join(dir, "canonical", "topics");
  const inboxDir = join(dir, "inbox");

  const [coreRaw, topicFiles, inboxFiles] = await Promise.all([
    readFileIfExists(corePath),
    listMarkdownFiles(topicsDir),
    listMarkdownFiles(inboxDir),
  ]);

  const topics: TopicEntry[] = [];
  for (const filename of topicFiles) {
    const slug = filename.slice(0, -3);
    if (!isValidSlug(slug)) continue;
    const filePath = join(topicsDir, filename);
    const raw = await readFileIfExists(filePath);
    if (raw === undefined) continue;
    const { meta, body } = parseFrontmatter(raw);
    topics.push({
      slug,
      path: filePath,
      summary: (meta.summary?.trim() || fallbackSummary(body)).replace(/[\r\n]+/g, " "),
      content: body.trim(),
    });
  }

  const inbox: InboxNote[] = [];
  for (const filename of inboxFiles) {
    const filePath = join(inboxDir, filename);
    const raw = await readFileIfExists(filePath);
    if (raw === undefined) continue;
    const { meta, body } = parseFrontmatter(raw);
    inbox.push({
      id: filename.slice(0, -3),
      filename,
      path: filePath,
      createdAt: meta.created,
      tags: parseTags(meta.tags),
      source: meta.source,
      content: body.trim(),
      raw,
    });
  }

  return {
    dir,
    core: (coreRaw ?? "").trim(),
    topics,
    inbox,
  };
}

export function formatPromptContext(snapshot: MemorySnapshot): string {
  const parts: string[] = [];
  if (snapshot.core) {
    parts.push(`## Core Memory\n\n${snapshot.core}`);
  }
  if (snapshot.topics.length > 0) {
    const lines = snapshot.topics.map(
      (t) => `- **${t.slug}** (\`canonical/topics/${t.slug}.md\`): ${t.summary || "(no summary)"}`,
    );
    parts.push(`## Topics (read on demand)\n\n${lines.join("\n")}`);
  }
  if (snapshot.inbox.length > 0) {
    const entries = snapshot.inbox.map((n) => {
      const metaBits = [n.createdAt, n.tags.length ? `tags: ${n.tags.join(", ")}` : ""].filter(Boolean);
      const header = metaBits.length ? `### ${n.id} (${metaBits.join("; ")})` : `### ${n.id}`;
      return `${header}\n${n.content}`;
    });
    parts.push(`## Pending Notes (unconsolidated)\n\n${entries.join("\n\n")}`);
  }
  return parts.join("\n\n");
}

export async function appendNote(
  dir: string,
  note: string,
  opts: AppendNoteOptions = {},
): Promise<InboxNote> {
  const trimmed = note.trim();
  if (!trimmed) throw new Error("memory note must not be empty");

  const now = opts.now ?? new Date();
  const iso = now.toISOString();
  const stamp = iso.replace(/[:.]/g, "-");
  const rand = randomBytes(4).toString("hex");
  const filename = `${stamp}-${rand}.md`;
  const inboxDir = join(dir, "inbox");
  const filePath = join(inboxDir, filename);

  const tags = (opts.tags ?? []).map((t) => t.trim()).filter(Boolean);
  const fmLines = [`created: ${JSON.stringify(iso)}`];
  if (tags.length > 0) fmLines.push(`tags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]`);
  if (opts.source?.trim()) fmLines.push(`source: ${JSON.stringify(opts.source.trim())}`);

  const raw = `---\n${fmLines.join("\n")}\n---\n\n${trimmed}\n`;
  await atomicWriteFile(filePath, raw);

  return {
    id: filename.slice(0, -3),
    filename,
    path: filePath,
    createdAt: iso,
    tags,
    source: opts.source?.trim() || undefined,
    content: trimmed,
    raw,
  };
}

export async function moveToArchive(dir: string, note: InboxNote): Promise<string> {
  const monthMatch = note.createdAt?.match(/^(\d{4}-\d{2})/) ?? note.filename.match(/^(\d{4}-\d{2})/);
  const ym = monthMatch ? monthMatch[1] : new Date().toISOString().slice(0, 7);
  const archiveDir = join(dir, "archive", ym);
  await mkdir(archiveDir, { recursive: true });
  const destPath = join(archiveDir, note.filename);
  try {
    await rename(note.path, destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await atomicWriteFile(destPath, note.raw);
      await unlink(note.path);
    } else {
      throw err;
    }
  }
  return destPath;
}

interface LockOwner {
  pid: number;
  host: string;
  startedAt: number;
  token: string;
}

async function isLockStale(lockDir: string, staleMs: number): Promise<boolean> {
  const ownerPath = join(lockDir, "owner.json");
  try {
    const raw = await readFile(ownerPath, "utf8");
    const owner = JSON.parse(raw) as Partial<LockOwner>;
    if (typeof owner.startedAt === "number") {
      return Date.now() - owner.startedAt >= staleMs;
    }
  } catch {
    // Fall through to lock directory mtime when owner.json is missing or corrupt.
  }
  try {
    const st = await stat(lockDir);
    return Date.now() - st.mtimeMs >= staleMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export async function acquireLock(dir: string, opts: LockOptions = {}): Promise<() => Promise<void>> {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  await mkdir(dir, { recursive: true });
  const lockDir = join(dir, LOCK_NAME);
  const ownerPath = join(lockDir, "owner.json");
  const token = randomBytes(12).toString("hex");
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      await mkdir(lockDir);
      const owner: LockOwner = { pid: process.pid, host: hostname(), startedAt: Date.now(), token };
      await atomicWriteFile(ownerPath, JSON.stringify(owner));
      return async () => {
        try {
          const current = JSON.parse(await readFile(ownerPath, "utf8")) as Partial<LockOwner>;
          if (current.token !== token) return;
        } catch {
          return;
        }
        await rm(lockDir, { recursive: true, force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (await isLockStale(lockDir, staleMs)) {
        // Rename atomically before deleting so concurrent reclaimers never delete a freshly acquired lock.
        const doomed = `${lockDir}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
        try {
          await rename(lockDir, doomed);
          await rm(doomed, { recursive: true, force: true });
          continue;
        } catch (reclaimErr) {
          if ((reclaimErr as NodeJS.ErrnoException).code !== "ENOENT") {
            // Another reclaimer won the rename; fall through to retry/contention handling.
          }
        }
      }
      if (Date.now() >= deadline) throw new LockContentionError(dir);
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}
