---
name: lyrics
description: "Fetch real lyrics for a requested song and return one copy-pasteable block of creatively respelled lyrics (fukk, bakk, blud, nickahh) for Suno-style vocal synthesis, or rewrite pasted lyrics without fetching. Use when the user asks for lyrics for a song or artist, wants lyrics rewritten for Suno/TTS singing, or explicitly invokes /skill:lyrics or @lyrics. Do not use for song identification, writing original lyrics, or translating lyrics."
disable-model-invocation: true
compatibility: "Song fetching runs the bundled Node script against lrclib.net; browser fallback needs an active browser tool (such as agent_browser or a host built-in browser tool). Explicit invocation uses /skill:lyrics on coding-agent hosts or @lyrics on Roam; hosts that ignore disable-model-invocation may still list this skill."
---

# Lyrics

## Goal

Return exactly one copyable block of rewritten lyrics as plain text, with no code fence or backticks around it: same meaning, pronunciation, order, structure, and explicit content as the real lyrics, with only the core words (title, hook, chorus signature words, names, signature phrases, profanity and slurs) respelled — a true homophone first (`know` → `no`, `whole` → `hole`), a one-letter identity change second (`fuck` → `fukk`, `blood` → `blud`; a pure doubling such as `shitt` or `powerr` never counts), minimal first and heavier only when the check keeps flagging, then the least-likely edits reverted after a pass — so the text clears the platform's copyright check and still sings cleanly. Slurs and profanity are masked (respelled to sing the same), never excluded; no spelling is banned.

## Output contract

- One plain-text block containing only the rewritten lyrics with `[...]` section headers, written directly in the reply with no code fence or backticks around it.
- No explanation before or after the block, and no title or artist line inside it. The reply is the lyrics block and nothing else: no lead-in, artist or version line, Style or Title reminder, or status line. Advice about Style, Title, or the check goes only in a reply the user asked for.
- The single exception above the block: for a two-voice song, one Style box line naming both voices by gender and timbre, because Suno needs it as input.

## Input modes

1. **Song request** — a title, with or without an artist. Fetch first, then rewrite.
2. **Paste** — lyrics pasted with no song request. Do not fetch; rewrite the pasted text.

Never rewrite lyrics from memory. If every source fails, report which sources were tried and stop.

## Song request flow

1. Run this skill's script, resolving the relative path against this skill's directory (on hosts storing skill bundles outside the workspace filesystem, such as standalone `pi-durable`, materialize the skill first so the script exists on disk, and rematerialize after a workspace restart):

   `node <skill-dir>/scripts/lyrics.mjs --title "<title>" --artist "<artist>"`

   It queries lrclib.net, scores candidates, derives plain lyrics from synced lyrics when needed, and prints track metadata followed by the lyrics. Exit 0 found, 1 not found or ambiguous (candidates on stderr), 2 usage or network error. `--lrc` returns timestamped lyrics, `--json` the raw record.

2. With an artist, an exit-0 exact-get result is authoritative. Without an artist, run with only `--title`; when the script exits 1 as ambiguous, ask the user which song is meant (for example "Hurt" — Nine Inch Nails or Johnny Cash).
3. If the script finds nothing or cannot run (for example when Node or outbound lrclib access is unavailable), inspect active browser tools first and try Genius, then AZLyrics. Use `agent_browser` or a host-provided `browser` tool, checking `tool_search` or `codemode` when the host exposes them (for example `codemode` plugin tools in Roam or deferred tools in coding-agent and Durable hosts); if no browser tool is available, report it unavailable and stop cleanly. Before rewriting, strip site junk: embed counters, "Submit Corrections", ticket and merch lines, contributor credits, "You might also like", navigation, and ads. Keep any source section markers.
4. Prefer the standard studio version. Report an instrumental track instead of writing lyrics for it.

## Rewrite step

Before the first rewrite in a session, or again after compaction, reset, or restart when it is no longer in active context, read `references/phonetic-rewriting.md` in full (using the host's skill reader or materializing the skill first on hosts whose skills are not directly on the workspace filesystem) and follow it exactly. It owns the complete system, in this order: how Suno's check behaves (text compared against recordings, repeated letters collapsed, near-match rather than exact-line, hook line and chorus signature words as the strongest triggers, public domain irrelevant, Style and Title checked separately); the edit ladder (a true homophone always first because a real word cannot be mispronounced, then a one-letter identity change such as `fuck` → `fukk` or `blood` → `blud`, then glue-word swaps such as `u`, `4`, `tha`, `ov`, then hyphen splits for names and hook numbers; a pure doubling never counts); the unambiguous-identical-pronunciation rule (a respell cannot land on or near a different real word: `thys` sang as "thighs"); minimal first, then escalate one or two swaps per line on each flag, then revert the least-likely edits after a pass; which respellings Suno mispronounces and how to fix them without reverting whole lines; profanity and slurs masked rather than excluded (`nigga` → `nickahh`) with nothing banned; numbers and letters, names, sustained vowels, and ad-libs; lyrics-only output; Suno voice tags and call-and-response formatting; section inference; two worked examples; and the retry procedure.

Key invariants (detailed in [references/phonetic-rewriting.md](references/phonetic-rewriting.md)): keep every unique line, profanity, slur, and ad-lib: slurs and profanity are masked (respelled to sing the same), never excluded, and no spelling is banned; avoid only IPA and letters that change the sound. Respell the core words (title, hook in every instance, chorus signature words, proper nouns, signature phrases, profanity) with a true homophone first, a one-letter identity change second, hyphen splits for names and hook numbers; start minimal (hook line and chorus signature words), add one or two swaps per remaining line on each flag, and revert the least-likely edits after a pass. Replace performer header names with descriptive `[Gender | Role]` voice tags and wrap response-voice lines in parentheses.

When fetched lyrics have no section markers (lrclib plain lyrics), infer them per the reference's section-inference rules; do not over-segment.

When a platform's check rejects a rewrite because its text matches the original song, add one or two swaps to each still-matching line (homophones first, no long runs of untouched words) instead of censoring or dropping lines, fix any mispronounced respell with a substitute respell, or let one non-distinctive word return to standard while the rest of its line keeps its changes, never reverting a word along with its neighbors, and after a pass revert the least-likely edits in one batch for a retest; the check compares text, not copyright status, so a public-domain song gets the same treatment once its plain text is rejected; a policy-based rejection is reported to the user, not evaded. The reference owns the matcher behavior, the edit ladder, and the retry procedure.

## Variants

- **Original lyrics**: when the user asks for the plain or unrewritten lyrics, return them cleaned — stanzas separated by one blank line, source markers preserved, junk stripped — in one plain-text block with no code fence, without rewriting and with nothing else in the reply, even when public domain is given as the reason.
- **Synced lyrics**: when asked for timestamped or LRC lyrics, run the script with `--lrc` and return the output in one block, unrewritten unless asked.
- **Saving to a file**: write the block's contents to the requested path.
- **Multiple songs**: one fetch and one block per song.
