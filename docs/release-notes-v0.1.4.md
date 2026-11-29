# v0.1.4 — compacted replays stay warm, oversized replays fail loudly

## What was happening

Users of codebuddy CLI + Magpie kept seeing sessions die once the client context
reached ~90–97%:

- The client compacts its history at the threshold, which rewrites every message.
- The rewrite invalidates the plugin history digests, so the ACP bridge treated
  the next prompt as a broken session: it killed the warm vibe-acp child and
  cold-started a replay of the whole context.
- The replay was capped at 1 MiB **and silently truncated**. A truncated
  transcript strands the model mid-conversation (orphaned closing tags), the
  turn stalls, the client times out and cancels — which surfaced as the familiar
  499 / session interruption.

## The fix

- **Soft rebuild on compaction**: when the request fingerprint (system prompt,
  tools, model) is unchanged and only the history digests differ, the bridge now
  replays the rewritten history into the same warm child instead of killing it.
  A short note tells the model the client rewrote the history. The prefix cache
  and the process both stay hot.
- **Loud replay limits**: replays above 1 MiB of history (or 1 MiB + 64 KiB
  combined) now fail with 413 REPLAY_OVERFLOW instead of silently truncating.
  The child stays warm, so the client can compact further and retry in place.
- Together with v0.1.3 (cancels no longer kill the child) and the cancel-settle
  wait, the three interruption patterns from the gateway logs — routine client
  cancels, compaction cold-starts, and stalled truncated replays — are all
  addressed.

## Tests

90/90 passing (npm test), including two new fake-vibe-acp fixtures: compacted
history replayed into a warm child without a restart, and an oversized replay
refused with 413 while the child stays warm.
