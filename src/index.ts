export {
  acquireLock,
  appendNote,
  atomicWriteFile,
  formatPromptContext,
  formatTopicFile,
  isValidSlug,
  LockContentionError,
  moveToArchive,
  parseFrontmatter,
  readMemory,
  type AppendNoteOptions,
  type InboxNote,
  type LockOptions,
  type MemorySnapshot,
  type TopicEntry,
} from "./store.ts";

export {
  consolidate,
  ConsolidationValidationError,
  countLines,
  countNonEmptyLines,
  type CompleteFn,
  type ConsolidateOptions,
  type ConsolidateResult,
} from "./consolidate.ts";

export {
  formatMemoryStatus,
  injectMemoryPrompt,
  recordMemoryNote,
  resolveExtensionConfig,
  runConsolidationIfPending,
  type ExtensionConfig,
} from "./runtime.ts";
