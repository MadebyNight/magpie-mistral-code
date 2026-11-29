# v0.1.3 — keep ACP sessions warm across client cancels

## What was happening

Real gateway logs (`app.log`, 3.4 MB) showed two distinct interruption patterns:

- **216 HTTP 499s in total, 106 of them on this plugin** (`mistral-vibe failed: 499`).
- **Almost all plugin-side 499s were canceled in under 200 ms** (37–212 ms), i.e. the
  downstream agent (codebuddy) fires a request and withdraws it almost immediately;
  a tail runs from ~1 s to 57 s, plus exactly one codex cancel at **4m59.957s** — a
  clean client-side 5-minute timeout.
- **"context 97%" / compaction never appears in the gateway log.** Context compaction
  happens inside the downstream CLI (codebuddy), not in the plugin or the gateway,
  so the plugin cannot fix it directly — but it can stop making it worse.

## Root cause of the interruptions

Every 499 used to be treated as a fatal error: the bridge called `#reset(conv)`,
killed the `vibe-acp` child, and dropped all session state. Because 499s are frequent
(client cancels are normal agent behavior), the next request had to **cold-start a
new child and replay the full history**. On long, compacted contexts that replay is
slow and can itself hit the client timeout — turning a routine cancel into a visible
"session interruption".

## The fix

- `AcpBridge` now classifies errors with `#isFatal()`: only `ACP_CLOSED` (and
  unclassified breakage) kills the child. `ABORTED`, `TIMEOUT`, `RATE_LIMIT`,
  `QUOTA`, `AUTH`, `AUTH_OR_QUOTA`, `CONTEXT_WINDOW`, `REFUSAL`,
  `EMPTY_RESPONSE`, `MAX_SESSIONS` and `BAD_REQUEST` all keep the session warm.
- `#abandonTurn()` drops just the turn: parked tool calls get errors, a best-effort
  `session/cancel` notification asks the child to stop generating, and the digest
  cursor rolls back to the pre-turn state (`prevDigests`), so a retry re-prompts the
  live session instead of rebuilding it.
- All error paths funnel through this split: the outer catch, the first event, the
  collector, stream `cancel` (client disconnects, the 499 path) and stream failures.

## Result

Client cancels (499) and transient upstream errors no longer destroy the session.
Retries resume on the warm child with the prompt cache intact, and compacted-context
replays only happen when the child genuinely dies.

## Tests

87/87 passing (`npm test`), including new fake-`vibe-acp` fixtures for warm-session
retry after cancel, and fatal-child teardown on `ACP_CLOSED`.
