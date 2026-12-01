import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  acquireLock,
  atomicWriteFile,
  formatTopicFile,
  isValidSlug,
  moveToArchive,
  readMemory,
  type InboxNote,
  type LockOptions,
  type TopicEntry,
} from "./store.ts";

export type CompleteFn = (prompt: string, signal?: AbortSignal) => Promise<string>;

export interface ConsolidateOptions {
  complete: CompleteFn;
  maxCoreLines?: number;
  maxShrinkRatio?: number;
  minShrinkCheckLines?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  lock?: LockOptions;
}

export interface ConsolidateResult {
  consolidated: number;
  archived: string[];
  updatedTopics: string[];
  deletedTopics: string[];
  attempts: number;
}

export class ConsolidationValidationError extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`consolidation output failed validation: ${reasons.join("; ")}`);
    this.name = "ConsolidationValidationError";
    this.reasons = reasons;
  }
}

interface ProposedTopic {
  summary: string;
  content: string;
}

interface ProposedPlan {
  core: string;
  topics: Record<string, ProposedTopic>;
  deleteTopics: string[];
}

const DEFAULT_MAX_CORE_LINES = 150;
const DEFAULT_MAX_SHRINK_RATIO = 0.5;
const DEFAULT_MIN_SHRINK_CHECK_LINES = 10;
const DEFAULT_MAX_RETRIES = 1;
const MAX_SUMMARY_LENGTH = 200;

export function countLines(text: string): number {
  const trimmed = text.replace(/\n$/, "");
  if (!trimmed) return 0;
  return trimmed.split(/\r?\n/).length;
}

export function countNonEmptyLines(text: string): number {
  return text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fenced) return fenced[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

function validatePlan(
  raw: string,
  existingCore: string,
  existingTopics: TopicEntry[],
  maxCoreLines: number,
  maxShrinkRatio: number,
  minShrinkCheckLines: number,
): ProposedPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(raw));
  } catch (err) {
    throw new ConsolidationValidationError([`invalid JSON (${(err as Error).message})`]);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConsolidationValidationError(["output must be a JSON object"]);
  }

  const obj = parsed as Record<string, unknown>;
  const reasons: string[] = [];

  if (typeof obj.core !== "string") {
    reasons.push("core must be a string");
  } else {
    if (!obj.core.trim()) reasons.push("core must not be empty");
    const coreLines = countLines(obj.core);
    if (coreLines > maxCoreLines) {
      reasons.push(`core has ${coreLines} lines, exceeding maxCoreLines (${maxCoreLines})`);
    }
  }

  const topics: Record<string, ProposedTopic> = {};
  if (obj.topics !== undefined) {
    if (!obj.topics || typeof obj.topics !== "object" || Array.isArray(obj.topics)) {
      reasons.push("topics must be an object mapping slug -> { summary, content }");
    } else {
      for (const [slug, val] of Object.entries(obj.topics as Record<string, unknown>)) {
        if (!isValidSlug(slug)) {
          reasons.push(`invalid topic slug "${slug}" (must match lowercase alphanumeric + hyphens)`);
          continue;
        }
        if (!val || typeof val !== "object" || Array.isArray(val)) {
          reasons.push(`topic "${slug}" must be an object with summary and content`);
          continue;
        }
        const t = val as Record<string, unknown>;
        if (typeof t.summary !== "string" || !t.summary.trim()) {
          reasons.push(`topic "${slug}" requires a non-empty summary`);
        } else if (/[\r\n]/.test(t.summary.trim())) {
          reasons.push(`topic "${slug}" summary must be a single line`);
        } else if (t.summary.trim().length > MAX_SUMMARY_LENGTH) {
          reasons.push(`topic "${slug}" summary exceeds ${MAX_SUMMARY_LENGTH} chars`);
        }
        if (typeof t.content !== "string" || !t.content.trim()) {
          reasons.push(`topic "${slug}" requires non-empty content`);
        }
        if (
          typeof t.summary === "string" &&
          t.summary.trim() &&
          !/[\r\n]/.test(t.summary.trim()) &&
          t.summary.trim().length <= MAX_SUMMARY_LENGTH &&
          typeof t.content === "string" &&
          t.content.trim()
        ) {
          topics[slug] = { summary: t.summary.trim(), content: t.content.trim() };
        }
      }
    }
  }

  const deleteTopics: string[] = [];
  if (obj.deleteTopics !== undefined) {
    if (!Array.isArray(obj.deleteTopics)) {
      reasons.push("deleteTopics must be an array of slugs");
    } else {
      for (const slug of obj.deleteTopics) {
        if (typeof slug !== "string" || !isValidSlug(slug)) {
          reasons.push(`invalid slug in deleteTopics: ${JSON.stringify(slug)}`);
        } else if (slug in topics) {
          reasons.push(`slug "${slug}" cannot appear in both topics and deleteTopics`);
        } else {
          deleteTopics.push(slug);
        }
      }
    }
  }

  if (reasons.length > 0) throw new ConsolidationValidationError(reasons);

  const core = (obj.core as string).trim();
  const existingTopicMap = new Map(existingTopics.map((t) => [t.slug, t.content]));
  const existingTotalLines =
    countNonEmptyLines(existingCore) +
    existingTopics.reduce((sum, t) => sum + countNonEmptyLines(t.content), 0);

  const resultingTopicMap = new Map(existingTopicMap);
  for (const slug of deleteTopics) resultingTopicMap.delete(slug);
  for (const [slug, t] of Object.entries(topics)) resultingTopicMap.set(slug, t.content);

  const resultingTotalLines =
    countNonEmptyLines(core) +
    Array.from(resultingTopicMap.values()).reduce((sum, c) => sum + countNonEmptyLines(c), 0);

  if (existingTotalLines >= minShrinkCheckLines) {
    const minAllowed = Math.ceil(existingTotalLines * (1 - maxShrinkRatio));
    if (resultingTotalLines < minAllowed) {
      throw new ConsolidationValidationError([
        `canonical memory shrank from ${existingTotalLines} to ${resultingTotalLines} non-empty lines (min allowed ${minAllowed} with maxShrinkRatio=${maxShrinkRatio})`,
      ]);
    }
  }

  return { core, topics, deleteTopics };
}

function buildConsolidationPrompt(
  core: string,
  topics: TopicEntry[],
  notes: InboxNote[],
  maxCoreLines: number,
  previousError?: string,
): string {
  const topicSection =
    topics.length === 0
      ? "(none)"
      : topics
          .map((t) => `### Topic: ${t.slug}\nsummary: ${t.summary}\n\n${t.content}`)
          .join("\n\n---\n\n");

  const notesSection = notes
    .map((n) => {
      const meta = [n.createdAt, n.tags.length ? `tags: ${n.tags.join(", ")}` : ""].filter(Boolean).join("; ");
      return `### Note ${n.id}${meta ? ` (${meta})` : ""}\n${n.content}`;
    })
    .join("\n\n---\n\n");

  const retryBlock = previousError
    ? `\n\n## Previous Output Rejected\nFix this validation error and return valid JSON only:\n${previousError}`
    : "";

  return `You consolidate durable canonical markdown memory from append-only inbox notes.

## Rules
1. Reconcile contradictions: newer inbox notes supersede older conflicting facts.
2. Keep \`core\` concise, durable, and <= ${maxCoreLines} lines total.
3. Move detailed runbooks, service specifics, and long reference lists into \`topics/<slug>.md\` (lowercase alphanumeric + hyphens only).
4. Preserve all still-valid facts from existing \`core\` and \`topics\` — do not silently drop unrelated knowledge.
5. Only include created or modified topics in \`topics\`; untouched existing topics remain on disk automatically unless listed in \`deleteTopics\`.
6. Each topic must have a single-line \`summary\` (<= ${MAX_SUMMARY_LENGTH} chars) and markdown \`content\` (no YAML frontmatter).
7. Return ONLY a single JSON object matching:
{
  "core": "<updated core.md markdown>",
  "topics": {
    "<slug>": { "summary": "<one-line summary>", "content": "<markdown body>" }
  },
  "deleteTopics": []
}

## Existing canonical/core.md
${core || "(empty)"}

## Existing canonical/topics/*.md
${topicSection}

## New Inbox Notes (oldest to newest)
${notesSection}${retryBlock}`;
}

export async function consolidate(dir: string, opts: ConsolidateOptions): Promise<ConsolidateResult> {
  const maxCoreLines = opts.maxCoreLines ?? DEFAULT_MAX_CORE_LINES;
  const maxShrinkRatio = opts.maxShrinkRatio ?? DEFAULT_MAX_SHRINK_RATIO;
  const minShrinkCheckLines = opts.minShrinkCheckLines ?? DEFAULT_MIN_SHRINK_CHECK_LINES;
  const maxRetries = Math.max(0, opts.maxRetries ?? DEFAULT_MAX_RETRIES);

  const release = await acquireLock(dir, opts.lock);
  try {
    const snapshot = await readMemory(dir);
    if (snapshot.inbox.length === 0) {
      return { consolidated: 0, archived: [], updatedTopics: [], deletedTopics: [], attempts: 0 };
    }

    // Snapshot only the inbox files present at lock acquisition; notes written mid-run stay in inbox/.
    const snapshottedNotes = snapshot.inbox;
    let plan: ProposedPlan | undefined;
    let lastError: unknown;
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts++;
      const prompt = buildConsolidationPrompt(
        snapshot.core,
        snapshot.topics,
        snapshottedNotes,
        maxCoreLines,
        lastError instanceof Error ? lastError.message : undefined,
      );
      const raw = await opts.complete(prompt, opts.signal);
      try {
        plan = validatePlan(
          raw,
          snapshot.core,
          snapshot.topics,
          maxCoreLines,
          maxShrinkRatio,
          minShrinkCheckLines,
        );
        break;
      } catch (err) {
        lastError = err;
        if (!(err instanceof ConsolidationValidationError) || attempt === maxRetries) {
          throw err;
        }
      }
    }

    if (!plan) throw lastError;

    const canonicalDir = join(dir, "canonical");
    const topicsDir = join(canonicalDir, "topics");
    await mkdir(topicsDir, { recursive: true });

    const updatedTopics = Object.keys(plan.topics).sort();
    for (const slug of updatedTopics) {
      const t = plan.topics[slug];
      await atomicWriteFile(join(topicsDir, `${slug}.md`), formatTopicFile(t.summary, t.content));
    }

    const deletedTopics = [...plan.deleteTopics].sort();
    for (const slug of deletedTopics) {
      await rm(join(topicsDir, `${slug}.md`), { force: true });
    }

    await atomicWriteFile(join(canonicalDir, "core.md"), `${plan.core}\n`);

    const archived: string[] = [];
    for (const note of snapshottedNotes) {
      archived.push(await moveToArchive(dir, note));
    }

    return {
      consolidated: snapshottedNotes.length,
      archived,
      updatedTopics,
      deletedTopics,
      attempts,
    };
  } finally {
    await release();
  }
}
