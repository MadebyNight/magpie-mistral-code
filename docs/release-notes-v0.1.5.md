# v0.1.5 — context-window rebuilds, loud limits on the incremental path

## What was happening

v0.1.4 stopped the compaction cold-start, but two edges were still open:

- After several rounds of client-side compaction, the soft-rebuild replay keeps
  appending summaries to the same vibe-acp child. Eventually the child's own
  context window fills up and upstream returns -31004 CONTEXT_WINDOW. The
  bridge treated that error as non-fatal and kept the full child around, so
  every retry hit the same window and the session deadlocked.
- The 1 MiB limit was only enforced on the replay path. A single oversized
  message on the incremental (non-replay) path was still silently truncated,
  which could strand the model mid-thought with no visible error.

## The fix

- **CONTEXT_WINDOW is fatal again**: a -31004 error now tears down the child.
  The next retry cold-starts a clean child and replays the (compacted) history
  from scratch, breaking the full-window retry loop.
- **Loud limits everywhere**: a single message that does not fit the 1 MiB
  prompt budget on the incremental path now fails with 413 REPLAY_OVERFLOW —
  the same policy as the replay path — instead of silent truncation. The child
  stays warm so the client can trim and retry in place.

Note: persistent session logging still has no automatic rotation; the
~/.magpie-mistral-pool/<keyId>/sessions directory keeps growing until cleaned
manually (see the v0.1.2 notes).

## Tests

92/92 passing (npm test), including two new fake-vibe-acp fixtures: a
CONTEXT_WINDOW error forces a cold rebuild on retry, and an oversized
incremental prompt is refused with 413 while the child stays warm.
