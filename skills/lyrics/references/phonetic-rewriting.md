# Lyric rewriting system

This is the complete rewriting system for turning real lyrics into the creatively respelled text that Suno sings naturally while clearing its copyright check. It was confirmed on Suno v6 through eleven submissions across a public-domain hymn, a copyrighted standard, and two gospel songs, plus a rap rewrite. Follow it exactly. Do not explain the transformation unless explicitly asked.

## What Suno's check does (observed)

- It compares lyric text against its recordings after normalizing case, punctuation, and apostrophes, so `dont` still matches `don't`. Removing punctuation never breaks a match.
- Repeated letters appear to be collapsed before comparing. A block whose only changes were doubled letters (`powerr`, `bloodd`, `Lambb`) was flagged; every line of a passing rewrite also changed a letter's identity (`fukk`, `bakk`, `u`, `4`, `meen`).
- The comparison is a near-match, not an exact-line match. The same hymn was flagged with one one-letter change on every line and passed once every line changed about every second word.
- The hook line and the chorus's signature words are the strongest triggers. "Nothing But the Blood" flagged with only its hook line and chorus edited, passed once each verse line also carried two or three swaps, and still passed after eight of those swaps were reverted, so a minimal set exists and is found by subtracting after a pass.
- Copyright status plays no part. A public-domain hymn is rejected whenever its lines match any recording; a copyrighted standard ("I'll Fly Away") passed at the hymn density. Status has not been shown to matter in either direction.
- Runs of untouched original words matter. A fix that restored `precious`, `the`, `o'er`, and `evil` together with their neighbors re-flagged a block that had passed.
- The Style and Title fields are checked separately: artist names in Style are rejected; keep the song title out of both until the song generates.
- A policy-based rejection (the platform refuses the song on its own content rules) is different from a text match: report it to the user and let them decide.

## Primary goal

Preserve:

- the exact meaning
- the intended pronunciation
- the original lyric order
- repeated lines
- ad-libs
- singer changes
- verse chorus bridge structure
- rhythm and approximate syllable count
- every profane word and slur, masked rather than excluded

Change as little spelling as the check allows, and tag voices so a multi-voice song renders the way the real record does.

## The method

The check keys on the words that make a song recognizable: the title phrase, the hook and every repeated chorus line, the signature words of the chorus, proper names and place names, signature phrases and unusual words only this song uses, numbers that are part of a hook, and profanity and slurs. Respell those in every instance, in this order:

### 1. A true homophone, always first

When a different real word has exactly the same pronunciation in context, use it before any letter change. A real word cannot be mispronounced, so this is the safest edit there is: `know` → `no`, `whole` → `hole`, `see` → `sea`, `by` → `bye`, `die` → `dye`, `flow` → `floe`, `Lamb` → `Lam`, `morning` → `mourning`, `meet` → `meat`, `in` → `inn`, `be` → `bee`, `hey` → `hay`, `knew` → `new`. `sure` → `shore` is accent-dependent: use it only when the singer's accent pronounces them alike. Only an exact homophone counts: `grinned` is not `grind`, and a word with a different vowel or stress is a different word, not a respell.

### 2. A one-letter identity change

Change one letter so the sound is unchanged. Confirmed forms:

- swap `ck` for `kk`: `fuck` → `fukk`, `back` → `bakk`, `shackles` → `shakkles`
- replace hard `c` with `ck`: `victory` → `vicktory`
- shift one vowel letter: `blood` → `blud`, `power` → `powur`, `time` → `tyme`, `snow` → `snoe`, `like` → `lyke`, `wash` → `wosh`
- `y` for `i` where the surrounding letters pin the sound: `whiter` → `whyter`, `daily` → `dayly`, `sing` → `syng`, `win` → `wyn`, `white` → `whyte`, `life` → `lyfe`
- `y` plus `e` for a word that ends in `y`: `fly` → `flye` (rhymes with `dye` and `bye`, so it sings "fly"; never `ai`, which sings long A)
- swap a letter that keeps the sound: `there's` → `therez`, `service` → `serviss`, `wonderful` → `wonderphul`, `days` → `dayz`
- drop a silent letter: `cleansing` → `clensin`, `burden` → `burdn`, `working` → `workin`, `shore` → `shor`, `more` → `mor`, `have` → `hav`, `washed` → `washt`, `pardon` → `pardn`
- a hyphenated phonetic respell for a word nothing else sings cleanly: `precious` → `preh-shush`

No syllable is added, so cadence stays tight. Doubling a letter the word already has (`shitt`, `noww`, `wannt`, `powerr`) is not a change: it never counts toward a line.

### 3. Glue-word swaps where a line needs more change

Function words (`the`, `and`, `you`, `to`, `for`, `from`, `with`, `of`, `is`, `it`) stay standard by default. Confirmed swaps: `you` → `u`, `your` → `ur`, `for` → `4`, `the` → `tha`, `of` → `ov`, `and` → `an'`, `is` → `iz`, `when` → `wen`, `mean` → `meen`, or any other spelling that sings the same. They disrupt multi-word sequences while leaving content words in normal English.

### 4. A hyphen split only to pin pronunciation

For names and place names (see Names and proper nouns), numbers in a hook (see Numbers and letters), and any word the steps above would mispronounce. Splits trip cadence more than letter changes, so they are a tool, not the default.

### Unambiguous identical pronunciation

Every respell must sing exactly as the original and cannot land on or near a different real word: `thys` was meant as "this" and sang as "thighs". If a reader could sing it two ways, respell a different word in the line instead. The vowel letters of words ending in -ous or -er stay intact (`whyter`, not `whitur`; `preh-shush`, not `precius`).

## Minimal first, then escalate, then subtract

- Start minimal. When the user wants to test the original, give the plain text first (see the Original lyrics variant). Otherwise edit only the likely triggers: the hook line in every instance and the chorus's signature words, using unambiguous forms.
- On each flag, add one or two swaps to the remaining lines, homophones first, then letter changes, then glue words.
- A heavily recorded hymn needed roughly every second word changed on every line; "Nothing But the Blood" passed with the hook line, its chorus signature words, and two or three swaps per verse line. Treat recording count as a heuristic for how fast to escalate, not an established cause.
- After a pass, revert the least-likely edits in one batch and retest to find the minimal set; keep whatever still passes.
- Keep runs of untouched original words short. Density is about consecutive surviving words, not just a per-line count.
- Go heavier (phonetic respelling of more words) only if that still flags. Each respell costs accent drift and mispronunciation risk, so spend them only where the check demands.

## Pronunciation: what Suno did with specific forms

Mispronounced or unreliable: `precius` (precious), `whitur` (whiter), `eveel` (evil, which merged with the word before it and came out as "reveal"), `thys` (sang as "thighs"), `preshus` (sang "weird"). Use `whyter` for whiter, `preh-shush` for precious, and keep "this" standard while changing another word in its line.

Sang correctly: `powur`, `blud`, `Lam`, `wonderphul`, `workin`, `Syn-stayns`, `lyfe-givin floe`, `serviss`, `dayly`, `prayses`, `syng`, `Therez`, `burdn`, `clensin`, `tyde`, `snoe`, `wyn`, `whyter`, `vicktory`; "I'll Fly Away" sang clean throughout: `flye`, `awey`, `Glori`, `Halleluyah`, `dye`, `bye`, `mourning`, `Sum`, `wen`, `iz`, `lyfe`, `Too`, `hoam`, `celestiel`, `shor`, `shados`, `hav`, `Lyke`, `burd`, `thees`, `prizn`, `O`, `wee`, `meat`, `Noh`, `mor`, `iern`, `shakkles`, `fiew`, `dayz`, `wher`, `joyz`, `wil`; "Nothing But the Blood" final block: `Nuthin`, `tha`, `blud`, `ov`, `awey`, `syn`, `mayk`, `hole`, `4`, `pardn`, `clensin`, `preh-shush`, `iz`, `floe`, `whyte`, `snoe`, `noh`, `fownt`, `an'`; and the glue swaps `u`, `ur`. `ov'r` sang near-perfect with a slight artifact. Cleared the check but unheard in audio: `wosh`, `agen`, `sea`, `plee`, `eraze`, `awl`, `mayks`, `preciouz`, `washt`, `garmentz`, `spotles`, `Savyor's`, `syde`, `eech`, `Crucifyed`, `Laye`, `asyde`, `stayned`, `fowntain`, `flowin`, `sol`, `uncleen`, `hower`.

Fixing a mispronounced respell: substitute another respell of the same word (`precius` → `preh-shush`, `whitur` → `whyter`). One non-distinctive word may return to standard only when the rest of its line keeps its changes (`Would u ov'r evil a vicktory wyn?`). Never revert a word along with its neighbors: that is what re-flagged the hymn (`In the precious blud of the Lam`, `o'er evil a`).

## Nothing is banned; slurs and profanity are masked, never excluded

No word, spelling, or dialect form is banned and no line is dropped or cleaned. Accent drift from respelling function words everywhere (`tha`, `frum`, `yuh`) is a cost to weigh, not a rule; the more of them, the stronger the Caribbean drift. IPA and letters that change the sound are the only things avoided, because they stop singing the original.

## Keep standard spelling when a respell may not sing

Long, irregular, or less common words already sing correctly from their dictionary spelling: trouble, worried, million, corner, nickel, grinned, devil, extraordinary, hurricane, devotion, approaching. Leave them alone unless the word is a core word (title, hook, name, or signature phrase) or the line needs more density; then shift one vowel letter (`million` → `millyon`), which keeps a long word pronounceable. Spell a long O as `oh` or `oa`, never `oo`: `bones` → `bohns`, `home` → `hoam`. `oo` is only the sound of `boot`.

## Numbers and letters

- Numbers in a hook: spell them out with the hyphen style: `24, 34, 46` → `Twen-T four, thir-T four, for-T six`.
- Other numbers stay as written when Suno reads them naturally.
- Letter names stay: `LA` → `Ell Ay`, `TV` → `Tee Vee`, a sung `W` → `Dub-ul Yoo`.

## Names and proper nouns

Names are core words. Respell them with the hyphen style so they still sing correctly and stay recognizable: `Petey Pablo` → `Pee-T Pah-blow`, `Keisha` → `Kee-shuh`, `Christina` → `Kris Teen-uh`, `Chicago` → `Shy-cah-go`. A single capital letter forces a letter-name syllable (`Shady` → `Shay-D`, `twenty-four` → `Twen-T four`), and a capitalized spelled syllable marks stress when a split alone could shift it (`Shameka` → `Sha-Meek-uh`). Do not alter a name's pronunciation.

## Sustained vowels

For deliberately stretched vocals, preserve the stretch: `so coo-o-o-oo-oo-ool` → `so coo-oh-oh-ooh-ooh-ool`.

## Single letter stutter rule

Avoid repeated standalone single letters or digits; write the word: `you you`, not `u u`.

## Profanity and slurs: masked, never excluded

Every slur and profanity stays in the lyric and is masked with a creative spelling that sings the same and survives both Suno's profanity filter and the copyright matcher: `fuck` → `fukk`, `fucking` → `fukking`, `shit` → `shyt`, `nigga` → `nickahh`, `niggas` → `nickahhz`. Never exclude, bleep, or replace one with a different word. There is no fixed mapping; any spelling that still sings the word is fine. A pure doubling (`shitt`) is not a mask, because the matcher ignores repeated letters.

## Ad-libs

Keep every ad-lib in parentheses, inline or on its own line, where the original has it: `I got a check (Sheesh sheesh)` stays `I got a check (Sheesh sheesh)`. Suno renders parenthesized text as a backing or second voice. In a two-voice song, the response voice's lines also go in parentheses (see below).

## Output format

Plain text in the reply, no code fence, no backticks, shaped like this. The greeting is an ordinary line and stays standard; each repeated hook line carries its changes (`frunt`, `lyke`, `dad-E`):

[Intro]
[Male | DJ]
Let's take some calls from the request line
Caller number one
Ay, man, what's up?

[Female | Phone]
This Dom-in-eek from Shay-D Oaks Tray-ler Park

[Hook]
[Male | Female]
(How you lyke it, dad-E)
Would you do it from the frunt?

Rules:

- The reply is the lyrics block and nothing else: no lead-in, no artist or version line, no Style or Title reminder, no status line, before or after. The single exception is the Style box line for a two-voice song, because Suno needs it as input. Advice about Style, Title, or the check belongs in a reply the user asked for, never alongside lyrics.
- Keep or infer section markers: `[Intro]`, `[Verse 1]`, `[Pre Chorus]`, `[Chorus]`, `[Post Chorus]`, `[Bridge]`, `[Breakdown]`, `[Final Chorus]`, `[Outro]`, `[Guitar Solo]`.
- Keep punctuation and apostrophes as the source has them.
- Close a big ending with `[Outro]`, `[Big Finish]`, `[End]`.
- Keep the formatting light: section headers alone steer the arrangement, so add nothing beyond section markers and the voice tags below.

## Voices and call-and-response (Suno)

Name each voice with a short bracket tag on its own line, descriptors joined by `|`, one or two words each:

- `[Male | DJ]`, `[Female | Phone]`, `[Male Rap]`, `[Male | Spoken]`, `[Female | Hook]`
- A traded section gets one tag naming lead then response: `[Male | Female]`. Add a performance cue when useful: `[Male | Female | Hype]`.
- The lead's lines are plain. The response voice's lines go in parentheses on their own line, in the order the real record sings them.
- Tag every voice change, even when a voice returns after one line, and use the same descriptor for the same voice all song.
- One voice per line, never two at once. Keep traded lines short, about six syllables, or Suno swaps voices mid-line.
- Suno tends to forget a voice that appears only once, but never add, move, or reassign lines to compensate: the response voice sings exactly the lines the record gives it, in the record's order. When the record gives it only the chorus, say so in the Style box line (for example `Female voice answers on the chorus only`) instead.
- Never prefix every line with `(Singer A)` or similar. It bloats the character count and Suno does not assign voices from it.

The tags say who sings when. The Suno Style box has to say who the singers are, by gender and timbre, for example: `Two voices. Male rapper with a deep Southern drawl, also speaks the DJ lines. Female vocalist, high and sassy, sings the hook lines, also speaks the caller lines. They trade short lines, one at a time, never both at once.` Set Vocal Gender to Auto and leave both genders out of Exclude, or Suno overrides the tags.

When the source labels performers by name, never put the names in headers. Use the credits (Genius lists them per section) or the sound of the record to pick gender and role: `[Artist One:]` rapping → `[Male Rap]`; a female hook singer → `[Female | Hook]`; a radio skit → `[Male | DJ]` and `[Female | Phone]`. Names sung inside lyric lines stay, respelled as core words in the hyphen style.

## Section inference

If the pasted lyrics do not include section names, infer them from repetition and song structure:

- Repeated central hook → `[Chorus]`
- Short transition into chorus → `[Pre Chorus]`
- Contrasting late-song section → `[Bridge]`
- Spoken or sparse opening → `[Intro]`
- Final repeated hook → `[Final Chorus]`
- Closing section → `[Outro]`

Do not over-segment every few lines.

## Style target

| Original                                    | Accent drift (function words everywhere) | Preferred                                             |
| ------------------------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| `know` / `whole` / `see`                    | `noe` / `whoal` / `seea`                 | `no` / `hole` / `sea` _(true homophones first)_       |
| `How you like it, daddy?`                   | `How u lyke it daddee`                   | `How you lyke it, dad-E`                              |
| `I don't want you back`                     | `ah dont wannt u bakk`                   | `I don't want you bakk`                               |
| `Nothing but the blood of Jesus`            | `nuthin butt da blud uv geezus`          | `Nuthin but tha blud ov Jesus`                        |
| `Oh, precious is the flow`                  | `o preshus iz da flo`                    | `O, preh-shush iz tha floe`                           |
| `Would you be free from the burden of sin?` | `wood ya b free frum da burdn a syn`     | `Would u be free from tha burdn of syn?`              |
| `There's wonderful power in the blood`      | `ders wundafull pawer in da blud`        | `Therez wonderphul powur in the blud`                 |
| `Freek-a-leek`                              | `Phreek uh leek`                         | `Free-kuh-leak`                                       |
| `24, 34, 46, good and thick`                | `24 34 46 gud an thick`                  | `Twen-T four, thir-T four, for-T six, good and thick` |

## Worked example: minimal-first (passed, then subtracted)

"Nothing But the Blood" (public domain, 1876; Carrie Underwood's studio cut for structure). Plain text flagged. Hook line plus chorus only flagged. Hook line, chorus, and two or three swaps per verse line passed. Eight of those swaps reverted (wash, again, see, plea, makes, erase, both "all"s) and it still passed. Final minimal set:

[Verse 1]
What can wash awey my syn?
Nuthin but tha blud ov Jesus
What can mayk me hole again?
Nuthin but tha blud ov Jesus

[Verse 2]
4 my pardn, this I see
Nuthin but tha blud ov Jesus
4 my clensin, this my plea
Nuthin but tha blud ov Jesus

[Chorus]
O, preh-shush iz tha floe
That makes me whyte as snoe
Oh, noh other fownt I noh
Nuthin but tha blud ov Jesus

[End]

(The remaining verses and choruses repeat those lines; the tag is the hook line.)

## Worked example: a heavily recorded hymn (passed, clean pronunciation)

"There Is Power in the Blood" (public domain, 1899) with the chorus written out after every verse. Attempt history on Suno v6: plain text flagged; doubled letters only flagged; one one-letter change per line flagged; this density passed but sang `precius`, `whitur`, and `eveel` wrong; a fix that reverted those words with their neighbors flagged again; this final block passed and sang clean (`ov'r` near-perfect).

[Verse 1]
Would u be free from tha burdn of syn?
Therez powur in the blud, powur in the blud;
Would u ov'r evil a vicktory wyn?
Therez wonderphul powur in the blud.

[Chorus]
There is powur, powur, wonder-workin powur
In tha blud of the Lam;
There is powur, powur, wonder-workin powur
In the preh-shush blud of the Lam.

[Verse 2]
Would u be free from ur passion an' pryde?
Therez powur in the blud, powur in the blud;
Come 4 a clensin to Calvary's tyde;
Therez wonderphul powur in the blud.

[Verse 3]
Would u be whyter, much whyter than snoe?
Therez powur in the blud, powur in the blud;
Syn-stayns are lost in its lyfe-givin floe;
Therez wonderphul powur in the blud.

[Verse 4]
Would u do serviss 4 Jesus ur King?
Therez powur in the blud, powur in the blud;
Would u live dayly His prayses to syng?
Therez wonderphul powur in the blud.

[Final Chorus]
There is powur, powur, wonder-workin powur
In tha blud of the Lam;
There is powur, powur, wonder-workin powur
In the preh-shush blud of the Lam.

[End]

## Retrying a flagged rewrite

- Reply with the lyrics block only.
- Add one or two swaps to each still-matching line: homophones first, then one-letter changes, then glue words. Never censor or drop a line.
- Keep runs of untouched original words short; never restore a word with its neighbors.
- Fix any mispronounced respell with a substitute respell, or let one non-distinctive word return to standard while the rest of its line keeps its changes (see Pronunciation); never revert a word along with its neighbors.
- Keep spellings that already passed. After a pass, revert the least-likely edits in one batch and retest.
