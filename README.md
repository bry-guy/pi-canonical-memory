# pi-canonical-memory

Canonical markdown memory for [pi](https://github.com/earendil-works/pi-coding-agent): a bounded hot `core.md`, warm indexed `topics/*.md`, race-free append-only `inbox/` notes, and fail-closed LLM consolidation.

## Layout

```text
memory/
  canonical/
    core.md                # Hot: always injected (<= 150 lines)
    topics/<slug>.md       # Warm: 1-line `summary:` frontmatter indexed in prompt; read on demand
  inbox/
    <UTC-ISO>-<rand>.md    # Immutable append-only notes (zero write races)
  archive/
    YYYY-MM/               # Cold: consolidated notes moved here after canonical writes succeed
```

## Install

```bash
pi install git:github.com/bry-guy/pi-canonical-memory
```

## Extension behavior

- **`before_agent_start`**: injects `canonical/core.md`, the `canonical/topics/*.md` summary index, and any pending `inbox/*.md` notes (instant read-your-writes) into `systemPromptOptions.sections["canonical-memory"]`. Injects nothing when the directory has no memory yet.
- **`memory_note` tool**: appends an immutable timestamped note into `inbox/`.
- **`/memory` / `/memory status`**: reports core line count, topics, pending inbox count, and `autoConsolidate` state.
- **`/memory consolidate`**: runs consolidation immediately using the session model (or `PI_CANONICAL_MEMORY_MODEL`).
- **Auto-consolidate**: on `agent_settled`, consolidates pending `inbox/` notes automatically for standalone pi sessions. Set `PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE=0` in worker sandboxes where `canonical/` is mounted read-only and consolidation runs out of band.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PI_CANONICAL_MEMORY_DIR` | `<cwd>/memory` | Memory directory path |
| `PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE` | `1` (on) | Set `0`/`false`/`off` to disable `agent_settled` consolidation |
| `PI_CANONICAL_MEMORY_MODEL` | session model | Optional `provider/modelId` override for consolidation |
| `PI_CANONICAL_MEMORY_MAX_CORE_LINES` | `150` | Maximum line cap enforced on `canonical/core.md` |

## Library usage

```ts
import { appendNote, consolidate, readMemory } from "@bry-guy/pi-canonical-memory";

await appendNote("./memory", "qBittorrent port forwarding requires VPN NAT-PMP enabled", {
  tags: ["qbittorrent"],
});

const snap = await readMemory("./memory");
await consolidate("./memory", { complete: myCompleteFn, maxCoreLines: 150, maxShrinkRatio: 0.5 });
```

## Development

Requires Node.js >= 22.18 (native TypeScript execution, zero runtime dependencies):

```bash
npm test
```
