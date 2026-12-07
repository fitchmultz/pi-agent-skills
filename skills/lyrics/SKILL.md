---
name: lyrics
description: "Fetch real lyrics for a requested song and return one copy-pasteable block of creatively respelled lyrics (fukk, bakk, blud, nickahh) for Suno-style vocal synthesis, or rewrite pasted lyrics without fetching. Use when the user asks for lyrics for a song or artist, wants lyrics rewritten for Suno/TTS singing, or invokes /skill:lyrics. Do not use for song identification, writing original lyrics, or translating lyrics."
disable-model-invocation: true
compatibility: "Song fetching runs the bundled Node script against lrclib.net; browser fallback needs the separately installed browser tool group."
---

# Lyrics

## Goal

Return exactly one copyable block of rewritten lyrics as plain text, with no code fence or backticks around it: same meaning, pronunciation, order, structure, and explicit content as the real lyrics, with only the core words (title, hook, names, signature phrases, profanity and slurs) respelled — a one-letter identity change first (`fuck` → `fukk`, `blood` → `blud`; a pure doubling such as `shitt` or `powerr` never counts), heavier only when the check keeps flagging — so the text clears the platform's copyright check and still sings cleanly. Slurs and profanity are masked (respelled to sing the same), never excluded; no spelling is banned.

## Output contract

- One plain-text block containing only the rewritten lyrics with `[...]` section headers, written directly in the reply with no code fence or backticks around it.
- No explanation before or after the block, and no title or artist line inside it, unless the user asks.
- Allowed exceptions above the block: one line naming the chosen artist when the request omitted the artist and the match was not obvious, one line naming the version when only a live, acoustic, demo, or cover version exists, and for a two-voice song one Style box line naming both voices by gender and timbre, and when the user asks for plain lyrics because the song is public domain, one line noting that the platform's check compares text and ignores copyright status, and when a rewrite comes back flagged, one line reminding the user to keep artist names out of Style and the song title out of Style and Title.

## Input modes

1. **Song request** — a title, with or without an artist. Fetch first, then rewrite.
2. **Paste** — lyrics pasted with no song request. Do not fetch; rewrite the pasted text.

Never rewrite lyrics from memory. If every source fails, report which sources were tried and stop.

## Song request flow

1. Run this skill's script, resolving the relative path against this skill's directory:

   `node scripts/lyrics.mjs --title "<title>" --artist "<artist>"`

   It queries lrclib.net, scores candidates, derives plain lyrics from synced lyrics when needed, and prints track metadata followed by the lyrics. Exit 0 found, 1 not found or ambiguous (candidates on stderr), 2 usage or network error. `--lrc` returns timestamped lyrics, `--json` the raw record.

2. With an artist, an exit-0 exact-get result is authoritative. Without an artist, run with only `--title`; when the script exits 1 as ambiguous, ask the user which song is meant (for example "Hurt" — Nine Inch Nails or Johnny Cash).
3. If the script finds nothing, try the browser with `agent_browser` (Genius, then AZLyrics). Host `toolExposure` may defer `agent_browser` (as well as its specialized tools), so if it is not active, load `agent_browser` with `tool_search` or call it from `codemode` before reporting it unavailable; say so if it remains unavailable. Before rewriting, strip site junk: embed counters, "Submit Corrections", ticket and merch lines, contributor credits, "You might also like", navigation, and ads. Keep any source section markers.
4. Prefer the standard studio version. Report an instrumental track instead of writing lyrics for it.

## Rewrite step

Before the first rewrite in a session, read `references/phonetic-rewriting.md` in full and follow it exactly. It owns the complete system, in this order: how Suno's check behaves (text compared against recordings, repeated letters collapsed, near-match rather than exact-line, public domain irrelevant, Style and Title checked separately); one-letter identity changes on core words (`fuck` → `fukk`, `blood` → `blud`, `time` → `tyme`; a pure doubling never counts); glue-word swaps (`u`, `ur`, `4`, `tha`, `ov`); change density (one change per line by default, roughly every second word once a heavily recorded song flags, with no long runs of untouched original words); which respellings Suno mispronounces and how to fix them without reverting whole lines; hyphen splits as a tool for names and hook numbers; profanity and slurs masked rather than excluded (kept and creatively respelled, `nigga` → `nickahh`) with nothing banned, accent drift being the cost of respelling function words everywhere; numbers and letters, names, sustained vowels, and ad-libs; Suno voice tags and call-and-response formatting; section inference; a worked example; and the retry procedure.

Key invariants (detailed in [references/phonetic-rewriting.md](references/phonetic-rewriting.md)): keep every unique line, profanity, slur, and ad-lib: slurs and profanity are masked (respelled to sing the same), never excluded, and no spelling is banned; avoid only IPA and letters that change the sound. Respell the core words (title, hook in every instance, proper nouns, signature phrases, profanity) with a one-letter identity change first, a homophone second, hyphen splits for names and hook numbers, and raise density to roughly every second word when the check keeps flagging. Replace performer header names with descriptive `[Gender | Role]` voice tags and wrap response-voice lines in parentheses.

When fetched lyrics have no section markers (lrclib plain lyrics), infer them per the reference's section-inference rules; do not over-segment.

When a platform's check rejects a rewrite because its text matches the original song, raise the density (roughly every second word per line, no long runs of untouched words) instead of censoring or dropping lines, fix any mispronounced respell with a substitute respell, or let one non-distinctive word return to standard while the rest of its line keeps its changes, never reverting a word along with its neighbors, and keep artist names out of Style and the song title out of Style and Title; the check compares text, not copyright status, so a public-domain song gets the same treatment once its plain text is rejected; a policy-based rejection is reported to the user, not evaded. The reference owns the matcher behavior, the escalation ladder, and the retry procedure.

## Variants

- **Original lyrics**: when the user asks for the plain or unrewritten lyrics, return them cleaned — stanzas separated by one blank line, source markers preserved, junk stripped — in one plain-text block with no code fence, without rewriting. When public domain is given as the reason, still return them plain, with the one allowed line noting the platform's text match ignores copyright status.
- **Synced lyrics**: when asked for timestamped or LRC lyrics, run the script with `--lrc` and return the output in one block, unrewritten unless asked.
- **Saving to a file**: write the block's contents to the requested path.
- **Multiple songs**: one fetch and one block per song.
