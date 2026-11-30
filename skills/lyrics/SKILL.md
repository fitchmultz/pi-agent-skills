---
name: lyrics
description: "Fetch real lyrics for a requested song and return one copy-pasteable block of lightly respelled lyrics for Suno-style vocal synthesis, or rewrite pasted lyrics without fetching. Use when the user asks for lyrics for a song or artist, wants lyrics rewritten for Suno/TTS singing, or invokes /skill:lyrics. Do not use for song identification, writing original lyrics, or translating lyrics."
disable-model-invocation: true
compatibility: "Song fetching runs the bundled Node script against lrclib.net; browser fallback needs the separately installed browser tool group."
---

# Lyrics

## Goal

Return exactly one copyable block of rewritten lyrics as plain text, with no code fence or backticks around it: same meaning, pronunciation, order, structure, and explicit content as the real lyrics, with only the core words (title, hook, names, signature phrases) respelled so the text clears the platform's copyright check and still sings cleanly.

## Output contract

- One plain-text block containing only the rewritten lyrics with `[...]` section headers, written directly in the reply with no code fence or backticks around it.
- No explanation before or after the block, and no title or artist line inside it, unless the user asks.
- Allowed exceptions above the block: one line naming the chosen artist when the request omitted the artist and the match was not obvious, one line naming the version when only a live, acoustic, demo, or cover version exists, and for a two-voice song one Style box line naming both voices by gender and timbre.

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

Before the first rewrite in a session, read `references/phonetic-rewriting.md` in full and follow it exactly. It owns the complete system: minimal respelling of core words with hyphen-split syllables and letter-name or stress caps, the function-word dialect spellings that make Suno drift into a Caribbean accent, complex-word restraint, numbers and letters, sustained vowels, the trailing-E and single-letter-stutter rules, profanity and ad-lib handling, Suno voice tags and call-and-response formatting, section inference, style targets, and prohibitions.

Non-negotiables the reference enforces:

- Preserve meaning, pronunciation, lyric order, repeated lines, ad-libs, singer changes, verse/chorus/bridge structure, and approximate syllable count. Change only spelling, punctuation, and section organization.
- Never real artist names in section headers. Tag voices with short descriptive tags (`[Male | DJ]`, `[Female | Phone]`, `[Male | Female]`), put the response voice's lines in parentheses, and never prefix every line with a singer label. Artist names sung inside lyric lines stay.
- Keep real spelling, punctuation, and apostrophes everywhere except core words; respell core words as hyphen-split syllables, adding a capital only to force a letter-name syllable (`dad-E`, `Twen-T four`) or mark stress (`Sha-Meek-uh`). Never respell function words into dialect (`tha`, `frum`, `yuh`, `cuz`, `2`, `4`): that is what makes the singers sound Jamaican.
- `of` stays `of`, never `uv`. No invented trailing E's. No IPA.
- Keep every unique lyric line; never summarize, censor, or replace with original material.
- The result must read like the real lyrics with a handful of respelled core words, not like a phonetic transcription, and the hook must be respelled in every instance.

When fetched lyrics have no section markers (lrclib plain lyrics), infer them per the reference's section-inference rules; do not over-segment.

When a platform's check rejects a rewrite because its text matches the original song, respell to break exact line matches instead of censoring or dropping lines; a policy-based rejection is reported to the user, not evaded. The reference's content-check section owns the matcher behavior and the minimal-change strategy.

## Variants

- **Original lyrics**: when the user asks for the plain or unrewritten lyrics, return them cleaned — stanzas separated by one blank line, source markers preserved, junk stripped — in one plain-text block with no code fence, without rewriting.
- **Synced lyrics**: when asked for timestamped or LRC lyrics, run the script with `--lrc` and return the output in one block, unrewritten unless asked.
- **Saving to a file**: write the block's contents to the requested path.
- **Multiple songs**: one fetch and one block per song.
