import { join } from "node:path";
import { consolidate, countLines, type CompleteFn, type ConsolidateResult } from "./consolidate.ts";
import { appendNote, formatPromptContext, readMemory, type InboxNote } from "./store.ts";

export interface ExtensionConfig {
  memoryDir: string;
  autoConsolidate: boolean;
  model?: string;
  maxCoreLines: number;
}

const DEFAULT_MAX_CORE_LINES = 150;

export function resolveExtensionConfig(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): ExtensionConfig {
  const dirOverride = env.PI_CANONICAL_MEMORY_DIR?.trim();
  const autoRaw = env.PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE?.trim().toLowerCase();
  const autoConsolidate = autoRaw !== "0" && autoRaw !== "false" && autoRaw !== "off";
  const maxLinesRaw = env.PI_CANONICAL_MEMORY_MAX_CORE_LINES?.trim();
  const parsedMax = maxLinesRaw ? Number.parseInt(maxLinesRaw, 10) : NaN;
  return {
    memoryDir: dirOverride || join(cwd, "memory"),
    autoConsolidate,
    model: env.PI_CANONICAL_MEMORY_MODEL?.trim() || undefined,
    maxCoreLines: Number.isInteger(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_MAX_CORE_LINES,
  };
}

export async function injectMemoryPrompt(
  dir: string,
  event: { systemPrompt: string; systemPromptOptions?: { sections?: Record<string, string> } },
): Promise<{ systemPrompt: string } | undefined> {
  const snapshot = await readMemory(dir);
  const block = formatPromptContext(snapshot);
  if (!block) return undefined;
  if (event.systemPromptOptions?.sections) {
    event.systemPromptOptions.sections["canonical-memory"] = block;
    return undefined;
  }
  return {
    systemPrompt: `${event.systemPrompt}\n\n<canonical-memory>\n${block}\n</canonical-memory>`,
  };
}

export async function recordMemoryNote(
  dir: string,
  params: { note: string; tags?: string[] },
  source = "agent",
): Promise<InboxNote> {
  return appendNote(dir, params.note, { tags: params.tags, source });
}

export async function formatMemoryStatus(cfg: ExtensionConfig): Promise<string> {
  const snap = await readMemory(cfg.memoryDir);
  const coreLines = countLines(snap.core);
  const topicList = snap.topics.length ? snap.topics.map((t) => t.slug).join(", ") : "none";
  return [
    `dir: ${cfg.memoryDir}`,
    `core.md: ${coreLines}/${cfg.maxCoreLines} lines`,
    `topics (${snap.topics.length}): ${topicList}`,
    `inbox: ${snap.inbox.length} pending`,
    `autoConsolidate: ${cfg.autoConsolidate ? "on" : "off"}`,
  ].join("\n");
}

export async function runConsolidationIfPending(
  cfg: ExtensionConfig,
  complete: CompleteFn,
  signal?: AbortSignal,
): Promise<ConsolidateResult | undefined> {
  const snap = await readMemory(cfg.memoryDir);
  if (snap.inbox.length === 0) return undefined;
  return consolidate(cfg.memoryDir, {
    complete,
    maxCoreLines: cfg.maxCoreLines,
    signal,
  });
}
