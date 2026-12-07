---
name: lyrics
description: "Fetch real lyrics for a requested song and return one copy-pasteable block of lyrics with one-letter cloaks on the core words (fukk, bakk, blud) for Suno-style vocal synthesis, or rewrite pasted lyrics without fetching. Use when the user asks for lyrics for a song or artist, wants lyrics rewritten for Suno/TTS singing, or invokes /skill:lyrics. Do not use for song identification, writing original lyrics, or translating lyrics."
disable-model-invocation: true
compatibility: "Song fetching runs the bundled Node script against lrclib.net; browser fallback needs the separately installed browser tool group."
---

# Lyrics

## Goal

Return exactly one copyable block of rewritten lyrics as plain text, with no code fence or backticks around it: same meaning, pronunciation, order, structure, and explicit content as the real lyrics, with only the core words (title, hook, names, signature phrases, profanity) tweaked — a one-letter identity change first (`fuck` → `fukk`, `blood` → `blud`; a pure doubling such as `shitt` or `powerr` never counts), a homophone second, a hyphen split only for names and hook numbers — so the text clears the platform's copyright check and still sings cleanly, with everything else left in normal English.

## Output contract

- One plain-text block containing only the rewritten lyrics with `[...]` section headers, written directly in the reply with no code fence or backticks around it.
- No explanation before or after the block, and no title or artist line inside it, unless the user asks.
- Allowed exceptions above the block: one line naming the chosen artist when the request omitted the artist and the match was not obvious, one line naming the version when only a live, acoustic, demo, or cover version exists, and for a two-voice song one Style box line naming both voices by gender and timbre, and when the user asks for plain lyrics because the song is public domain, one line noting that the platform's check compares text and ignores copyright status.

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

Before the first rewrite in a session, read `references/phonetic-rewriting.md` in full and follow it exactly. It owns the complete system: one-letter identity changes on core words (`fuck` → `fukk`, `blood` → `blud`, `time` → `tyme`; pure letter doublings do not count), hyphen splits reserved for names and hook numbers, the light glue-word swaps (`u`, `ur`, `4`, `tha`, `ov`, `meen`) allowed one per still-matching line and the wholesale dialect spellings that make Suno drift into a Caribbean accent, complex-word restraint, numbers and letters, sustained vowels, the trailing-E and single-letter-stutter rules, profanity and ad-lib handling, Suno voice tags and call-and-response formatting, section inference, style targets, and prohibitions.

Key invariants (detailed in [references/phonetic-rewriting.md](references/phonetic-rewriting.md)): keep every unique line, profanity, ad-lib, and function word intact (never wholesale dialect spelling, IPA, or silent trailing E's; a glue word changes only as the single light swap a still-matching line needs); tweak only core words (title, hook in every instance, proper nouns, signature phrases, profanity) with a one-letter identity change first, a homophone second, and a hyphen split only for names and hook numbers; and replace performer header names with descriptive `[Gender | Role]` voice tags while wrapping response-voice lines in parentheses.

When fetched lyrics have no section markers (lrclib plain lyrics), infer them per the reference's section-inference rules; do not over-segment.

When a platform's check rejects a rewrite because its text matches the original song, break the exact line matches — change one more letter in a content word or add one light glue-word swap per flagged line — instead of censoring or dropping lines; the check compares text, not copyright status, so a public-domain song gets the same treatment once its plain text is rejected; a policy-based rejection is reported to the user, not evaded. The reference's content-check section owns the matcher behavior and the minimal-change strategy.

## Variants

- **Original lyrics**: when the user asks for the plain or unrewritten lyrics, return them cleaned — stanzas separated by one blank line, source markers preserved, junk stripped — in one plain-text block with no code fence, without rewriting. When public domain is given as the reason, still return them plain, with the one allowed line noting the platform's text match ignores copyright status.
- **Synced lyrics**: when asked for timestamped or LRC lyrics, run the script with `--lrc` and return the output in one block, unrewritten unless asked.
- **Saving to a file**: write the block's contents to the requested path.
- **Multiple songs**: one fetch and one block per song.
