import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { consolidate } from "./consolidate.ts";
import {
  formatMemoryStatus,
  injectMemoryPrompt,
  recordMemoryNote,
  resolveExtensionConfig,
  runConsolidationIfPending,
  type ExtensionConfig,
} from "./runtime.ts";

type Ctx = ExtensionContext;
type Context = Parameters<Ctx["modelRegistry"]["streamSimple"]>[1];
type Content = { type?: string; text?: string };

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Content[])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n")
      : "";

function resolveModel(ctx: Ctx, spec: string | undefined) {
  if (!spec) return ctx.model;
  const slash = spec.indexOf("/");
  return slash > 0 ? ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
}

function makeComplete(ctx: Ctx, cfg: ExtensionConfig) {
  return async (prompt: string, signal?: AbortSignal): Promise<string> => {
    const model = resolveModel(ctx, cfg.model);
    if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
      throw new Error("no usable model with configured auth for memory consolidation");
    }
    const context: Context = {
      messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
    };
    const stream = ctx.modelRegistry.streamSimple(model, context, { signal });
    for await (const event of stream) {
      if (event.type === "done") return textOf(event.message.content);
      if (event.type === "error") throw new Error("memory consolidation model error");
    }
    throw new Error("memory consolidation stream ended without a result");
  };
}

function notify(ctx: Ctx, message: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}

export default function (pi: ExtensionAPI) {
  let cfg: ExtensionConfig = resolveExtensionConfig(process.cwd(), process.env);
  let consolidating = false;

  const refreshConfig = (ctx: Ctx) => {
    cfg = resolveExtensionConfig(ctx.cwd, process.env);
  };

  pi.on("session_start", async (_event, ctx) => {
    refreshConfig(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    refreshConfig(ctx);
    return injectMemoryPrompt(cfg.memoryDir, event);
  });

  pi.registerTool({
    name: "memory_note",
    label: "Memory Note",
    description:
      "Append an immutable note to canonical memory inbox/ (readable immediately on subsequent turns and consolidated later into canonical/core.md and canonical/topics/).",
    parameters: Type.Object({
      note: Type.String({
        description: "Concise durable fact, decision, incident outcome, or operational finding.",
      }),
      tags: Type.Optional(
        Type.Array(Type.String(), { description: "Optional short topic tags for consolidation." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      refreshConfig(ctx);
      const saved = await recordMemoryNote(cfg.memoryDir, params, "agent");
      return {
        content: [{ type: "text", text: `Saved note to inbox/${saved.filename}` }],
        details: { id: saved.id, path: saved.path },
      };
    },
  });

  pi.registerCommand("memory", {
    description: "Inspect canonical memory status or run `/memory consolidate`",
    handler: async (args, ctx) => {
      refreshConfig(ctx);
      const sub = (args ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!sub || sub === "status") {
        notify(ctx, await formatMemoryStatus(cfg), "info");
        return;
      }
      if (sub === "consolidate") {
        if (consolidating) {
          notify(ctx, "canonical memory consolidation is already running", "warning");
          return;
        }
        consolidating = true;
        try {
          const result = await consolidate(cfg.memoryDir, {
            complete: makeComplete(ctx, cfg),
            maxCoreLines: cfg.maxCoreLines,
          });
          if (result.consolidated === 0) {
            notify(ctx, "canonical memory: inbox is empty, nothing to consolidate", "info");
          } else {
            notify(
              ctx,
              `consolidated ${result.consolidated} note(s); updated topics: ${result.updatedTopics.join(", ") || "none"}`,
              "info",
            );
          }
        } catch (err) {
          notify(ctx, `canonical memory consolidation failed: ${(err as Error).message}`, "error");
        } finally {
          consolidating = false;
        }
        return;
      }
      notify(ctx, "usage: /memory [status|consolidate]", "warning");
    },
  });

  pi.on("agent_settled", async (event, ctx) => {
    refreshConfig(ctx);
    if (!cfg.autoConsolidate || event.aborted || consolidating) return;
    consolidating = true;
    try {
      const result = await runConsolidationIfPending(cfg, makeComplete(ctx, cfg));
      if (result && result.consolidated > 0) {
        notify(ctx, `canonical memory: consolidated ${result.consolidated} note(s)`, "info");
      }
    } catch (err) {
      notify(ctx, `canonical memory auto-consolidate skipped: ${(err as Error).message}`, "warning");
    } finally {
      consolidating = false;
    }
  });
}
