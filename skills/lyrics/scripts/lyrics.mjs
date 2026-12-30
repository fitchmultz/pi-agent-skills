#!/usr/bin/env node
// Fetches lyrics for one song from lrclib.net for the lyrics skill.
// Usage:
//   lyrics.mjs --title <title> [--artist <artist>]
//   lyrics.mjs --q "<free text query>"
//   lyrics.mjs --title <title> --lrc | --json
// Exit codes: 0 found, 1 not found or ambiguous (candidates on stderr), 2 usage or network error.

/**
 * @typedef {{
 *   id?: number | string,
 *   trackName?: string,
 *   artistName?: string,
 *   albumName?: string | null,
 *   duration?: number | null,
 *   instrumental?: boolean,
 *   plainLyrics?: string | null,
 *   syncedLyrics?: string | null,
 * }} LyricRecord
 * @typedef {{ trackScore: number, artistScore: number, total: number }} Score
 * @typedef {{ rawRecord: unknown, record: LyricRecord, trackScore: number, artistScore: number, total: number }} ScoredRecord
 * @typedef {{ title?: string, artist?: string, q?: string }} ArgValues
 */

const BASE = "https://lrclib.net/api";
const UA = "pi-agent-skills-lyrics/1.0 (+https://github.com/fitchmultz/pi-agent-skills)";
const knownFlags = new Set(["--title", "-t", "--artist", "-a", "--q", "--lrc", "--json", "--help", "-h"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {LyricRecord | null}
 */
function toRecord(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @type {LyricRecord} */
  const record = {};
  if (typeof value["id"] === "number" || typeof value["id"] === "string") {
    record.id = value["id"];
  }
  if (typeof value["trackName"] === "string") {
    record.trackName = cleanTrackName(value["trackName"]);
  }
  if (typeof value["artistName"] === "string") {
    record.artistName = value["artistName"];
  }
  if (typeof value["albumName"] === "string" || value["albumName"] === null) {
    record.albumName = value["albumName"];
  }
  if (typeof value["duration"] === "number" || value["duration"] === null) {
    record.duration = value["duration"];
  }
  if (typeof value["instrumental"] === "boolean") {
    record.instrumental = value["instrumental"];
  }
  if (typeof value["plainLyrics"] === "string" || value["plainLyrics"] === null) {
    record.plainLyrics = value["plainLyrics"];
  }
  if (typeof value["syncedLyrics"] === "string" || value["syncedLyrics"] === null) {
    record.syncedLyrics = value["syncedLyrics"];
  }
  return record;
}

/** @returns {string} */
function helpText() {
  return [
    "usage: lyrics.mjs --title <title> [--artist <artist>] [--lrc | --json]",
    "       lyrics.mjs --q <query> [--lrc | --json]",
    "",
    "  --title, -t   track title (required unless --q is given)",
    "  --artist, -a  artist name; enables the exact /api/get lookup and requires --title",
    "  --q           free-text search query instead of title/artist",
    "  --lrc         print synced (timestamped) lyrics instead of plain",
    "  --json        print the raw matched record as JSON",
    "  -h, --help    show this help",
    "",
  ].join("\n");
}

/** @returns {never} */
function help() {
  process.stdout.write(helpText());
  process.exit(0);
}

/** @returns {never} */
function usage() {
  process.stderr.write(helpText());
  process.exit(2);
}

/**
 * @param {readonly string[]} argv
 * @returns {{ flags: Set<string>, values: ArgValues }}
 */
function parseArgs(argv) {
  /** @type {{ flags: Set<string>, values: ArgValues }} */
  const out = { flags: new Set(), values: {} };
  /** @type {ReadonlyMap<string, keyof ArgValues>} */
  const named = new Map([
    ["--title", "title"],
    ["-t", "title"],
    ["--artist", "artist"],
    ["-a", "artist"],
    ["--q", "q"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      usage();
    }
    if (arg === "-h" || arg === "--help") {
      help();
    }
    if (arg === "--lrc" || arg === "--json") {
      out.flags.add(arg.slice(2));
      continue;
    }
    const key = named.get(arg);
    if (key === undefined) {
      usage();
    }
    i += 1;
    const value = argv[i];
    if (value === undefined || knownFlags.has(value)) {
      usage();
    }
    out.values[key] = value;
  }
  if (out.flags.has("lrc") && out.flags.has("json")) {
    usage();
  }
  return out;
}

/**
 * @param {string} url
 * @returns {Promise<{ status: number, body: unknown }>}
 */
async function getJson(url) {
  /** @type {Response} */
  let res;
  try {
    res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`network error fetching ${url}: ${message}`, { cause: err });
  }
  if (!res.ok) {
    return { status: res.status, body: null };
  }
  /** @type {unknown} */
  const body = await res.json();
  return { status: res.status, body };
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Try each candidate URL form in order (falling through on 404 or empty `[]`),
 * and retry with backoff only when a URL returns a transient 5xx or 429 status.
 * @param {readonly string[]} urls
 * @returns {Promise<{ body: unknown, statuses: number[] }>}
 */
async function firstSuccessful(urls) {
  /** @type {number[]} */
  const statuses = [];
  for (let pass = 0; pass < 3; pass += 1) {
    if (pass > 0) {
      await sleep(pass === 1 ? 1000 : 2000);
    }
    let sawTransient = false;
    for (const url of urls) {
      const { status, body } = await getJson(url);
      statuses.push(status);
      if (status >= 500 || status === 429) {
        sawTransient = true;
      }
      if (body === null) {
        continue;
      }
      if (Array.isArray(body) && body.length === 0) {
        continue;
      }
      return { body, statuses };
    }
    if (!sawTransient) {
      break;
    }
  }
  return { body: null, statuses };
}

/**
 * Keep all Unicode letters and numbers while collapsing punctuation/control chars.
 * @param {unknown} text
 * @returns {string}
 */
function norm(text) {
  if (typeof text !== "string") {
    return "";
  }
  return text
    .normalize("NFKD")
    .replace(/(\p{Script=Latin})\p{M}*/gu, "$1")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .normalize("NFC")
    .trim();
}

/**
 * Collapse lrclib repeated-title segments such as "Imagine: Imagine" or "Hurt\x1fHurt".
 * @param {string} trackName
 * @returns {string}
 */
function cleanTrackName(trackName) {
  const segments = trackName.split(/\s*:\s*|\u001f/);
  if (segments.length < 2) {
    return trackName;
  }
  const first = segments[0]?.trim() ?? "";
  const firstNorm = norm(first);
  if (firstNorm.length === 0) {
    return trackName;
  }
  return segments.slice(1).every((segment) => norm(segment) === firstNorm) ? first : trackName;
}

/**
 * @param {string} withoutTags
 * @param {string} gotArtist
 * @param {string} fallback
 * @returns {{ baseTrack: string, stuffedArtist: boolean }}
 */
function stripStuffedArtist(withoutTags, gotArtist, fallback) {
  if (gotArtist.length === 0) {
    return { baseTrack: fallback, stuffedArtist: false };
  }
  const parts = withoutTags.split(/\s+[-–—:]\s+/);
  if (parts.length < 2) {
    return { baseTrack: fallback, stuffedArtist: false };
  }
  if (norm(parts[0]) === gotArtist) {
    const rest = norm(parts.slice(1).join(" "));
    if (rest.length > 0) {
      return { baseTrack: rest, stuffedArtist: true };
    }
  } else if (norm(parts.at(-1)) === gotArtist) {
    const rest = norm(parts.slice(0, -1).join(" "));
    if (rest.length > 0) {
      return { baseTrack: rest, stuffedArtist: true };
    }
  }
  return { baseTrack: fallback, stuffedArtist: false };
}

/**
 * @param {string | undefined} trackName
 * @param {string | undefined} artistName
 * @returns {{ rawTrack: string, baseTrack: string, spaceStrippedTrack: string | null, stuffedArtist: boolean }}
 */
function extractTrack(trackName, artistName) {
  const rawTrack = norm(trackName);
  const gotArtist = norm(artistName);
  const withoutTags = (trackName ?? "")
    .replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*/g, " ")
    .replace(
      /\s+-\s+(?:(?:\d{4}\s+)?remaster(?:ed)?|live|acoustic|radio\s+edit|mono|stereo|single\s+version|album\s+version|explicit|clean|demo|deluxe|official(?:\s+(?:hd|music|lyric))?(?:\s+video|\s+audio)?)\b.*$/i,
      "",
    );
  const normalizedWithoutTags = norm(withoutTags);
  const { baseTrack, stuffedArtist } = stripStuffedArtist(
    withoutTags,
    gotArtist,
    normalizedWithoutTags.length > 0 ? normalizedWithoutTags : rawTrack,
  );
  /** @type {string | null} */
  let spaceStrippedTrack = null;
  if (!stuffedArtist && gotArtist.length > 0 && baseTrack !== gotArtist) {
    if (baseTrack.startsWith(`${gotArtist} `)) {
      const stripped = baseTrack.slice(gotArtist.length).trim();
      spaceStrippedTrack = stripped.length > 0 ? stripped : null;
    } else if (baseTrack.endsWith(` ${gotArtist}`)) {
      const stripped = baseTrack.slice(0, -gotArtist.length).trim();
      spaceStrippedTrack = stripped.length > 0 ? stripped : null;
    }
  }
  return { rawTrack, baseTrack, spaceStrippedTrack, stuffedArtist };
}

/**
 * @param {string} gotArtist
 * @param {string} wantArtist
 * @returns {number}
 */
function scoreArtist(gotArtist, wantArtist) {
  if (wantArtist.length === 0 || gotArtist.length === 0) {
    return 0;
  }
  if (gotArtist === wantArtist) {
    return 50;
  }
  const wantWords = wantArtist.split(" ").filter((word) => word.length > 0);
  const gotWords = gotArtist.split(" ").filter((word) => word.length > 0);
  if (wantWords.length === 0 || gotWords.length === 0) {
    return 0;
  }
  const wantSet = new Set(wantWords);
  const gotSet = new Set(gotWords);
  if (wantWords.every((w) => gotSet.has(w)) || gotWords.every((w) => wantSet.has(w))) {
    return 25;
  }
  return 0;
}

/**
 * @param {LyricRecord} record
 * @param {string | undefined} title
 * @param {string | undefined} artist
 * @returns {Score}
 */
function scoreCandidate(record, title, artist) {
  const wantTrack = norm(title);
  const { rawTrack, baseTrack, spaceStrippedTrack, stuffedArtist } = extractTrack(record.trackName, record.artistName);
  const gotArtist = norm(record.artistName);
  const wantArtist = artist !== undefined && artist.length > 0 ? norm(artist) : "";
  if (wantTrack.length === 0 || rawTrack.length === 0) {
    return { trackScore: 0, artistScore: 0, total: 0 };
  }

  let trackScore = 0;
  if (rawTrack === wantTrack && !stuffedArtist) {
    trackScore = 100;
  } else if (rawTrack === wantTrack || baseTrack === wantTrack || spaceStrippedTrack === wantTrack) {
    trackScore = 90;
  } else {
    const wantWords = new Set(wantTrack.split(" ").filter((word) => word.length > 0));
    const gotWords = baseTrack.split(" ").filter((word) => word.length > 0);
    const hits = gotWords.filter((w) => wantWords.has(w)).length;
    if (hits > 0) {
      trackScore = Math.round((50 * hits) / Math.max(wantWords.size, gotWords.length, 1));
    }
  }

  const artistScore = scoreArtist(gotArtist, wantArtist);
  return { trackScore, artistScore, total: trackScore + artistScore };
}

/**
 * @param {string} want
 * @param {string} candidateTrack
 * @param {boolean} isCanonical
 * @param {string} gotArtist
 * @returns {Score | null}
 */
function scoreQueryVariant(want, candidateTrack, isCanonical, gotArtist) {
  if (candidateTrack.length === 0) {
    return null;
  }
  const padded = ` ${want} `;
  const needle = ` ${candidateTrack} `;
  /** @type {Score | null} */
  let best = null;
  for (let from = 0; ;) {
    const idx = padded.indexOf(needle, from);
    if (idx === -1) {
      break;
    }
    from = idx + 1;
    const before = padded.slice(0, idx).trim();
    const after = padded.slice(idx + needle.length).trim();
    const rem = [before, before.length > 0 ? after : after.replace(/^by\s+/, "")]
      .filter((part) => part.length > 0)
      .join(" ")
      .trim();

    if (rem.length === 0) {
      const trackScore = isCanonical ? 100 : 90;
      const candidate = { trackScore, artistScore: 0, total: trackScore };
      if (!best || candidate.total > best.total) {
        best = candidate;
      }
      continue;
    }

    const artistScore = scoreArtist(gotArtist, rem);
    if (artistScore === 0) {
      continue;
    }
    const trackScore = isCanonical ? 100 : 90;
    const candidate = { trackScore, artistScore, total: trackScore + artistScore };
    if (!best || candidate.total > best.total) {
      best = candidate;
    }
  }
  return best;
}

/**
 * @param {string[]} wantWords
 * @param {string[]} trackWords
 * @param {string[]} artistWords
 * @returns {Score}
 */
function scoreWordCoverage(wantWords, trackWords, artistWords) {
  const trackWordSet = new Set(trackWords);
  const artistWordSet = new Set(artistWords);
  const matchedTrackWords = wantWords.filter((word) => trackWordSet.has(word));
  const matchedArtistWords = wantWords.filter((word) => artistWordSet.has(word));
  if (matchedTrackWords.length === 0 && matchedArtistWords.length === 0) {
    return { trackScore: 0, artistScore: 0, total: 0 };
  }
  const coveredWords = wantWords.filter((word) => trackWordSet.has(word) || artistWordSet.has(word));
  const trackScore =
    matchedTrackWords.length === 0
      ? 0
      : Math.round((50 * coveredWords.length) / Math.max(wantWords.length, trackWords.length, 1));
  const artistScore =
    matchedArtistWords.length === 0
      ? 0
      : Math.round((25 * matchedArtistWords.length) / Math.max(artistWords.length, 1));
  return { trackScore, artistScore, total: trackScore + artistScore };
}

/**
 * @param {LyricRecord} record
 * @param {string} query
 * @returns {Score}
 */
function scoreQueryCandidate(record, query) {
  const want = norm(query);
  const wantWords = [...new Set(want.split(" ").filter((word) => word.length > 0))];
  const { rawTrack, baseTrack, spaceStrippedTrack, stuffedArtist } = extractTrack(record.trackName, record.artistName);
  const gotArtist = norm(record.artistName);
  if (want.length === 0 || rawTrack.length === 0 || wantWords.length === 0) {
    return { trackScore: 0, artistScore: 0, total: 0 };
  }

  /** @type {Score[]} */
  const variants = [];
  const rawVariant = scoreQueryVariant(want, rawTrack, !stuffedArtist, gotArtist);
  if (rawVariant !== null) {
    variants.push(rawVariant);
  }
  if (baseTrack !== rawTrack) {
    const baseVariant = scoreQueryVariant(want, baseTrack, false, gotArtist);
    if (baseVariant !== null) {
      variants.push(baseVariant);
    }
  }
  if (spaceStrippedTrack !== null) {
    const strippedVariant = scoreQueryVariant(want, spaceStrippedTrack, false, gotArtist);
    if (strippedVariant !== null) {
      variants.push(strippedVariant);
    }
  }

  if (variants.length > 0) {
    variants.sort((a, b) => b.total - a.total);
    return variants[0] ?? { trackScore: 0, artistScore: 0, total: 0 };
  }

  const trackWords = baseTrack.split(" ").filter((word) => word.length > 0);
  const artistWords = gotArtist.length > 0 ? gotArtist.split(" ").filter((word) => word.length > 0) : [];
  return scoreWordCoverage(wantWords, trackWords, artistWords);
}

/**
 * @param {string} synced
 * @returns {string}
 */
function plainFromSynced(synced) {
  return synced
    .split("\n")
    .map((line) => line.replace(/^(\[[^\]]*\])+/, "").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
function formatDuration(seconds) {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) {
    return "unknown";
  }
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * @param {LyricRecord} record
 * @returns {string}
 */
function formatLyricsBody(record) {
  if (record.instrumental === true) {
    return "(instrumental)";
  }
  const synced = record.syncedLyrics ?? "";
  const fallbackBody = synced.length > 0 ? plainFromSynced(synced) : "";
  const plain = record.plainLyrics?.trim() ?? "";
  const body = plain.length > 0 ? plain : fallbackBody;
  return body.length > 0 ? body : "(no plain lyrics available)";
}

/**
 * @param {LyricRecord} record
 * @param {unknown} rawRecord
 * @param {{ lrc: boolean, json: boolean }} options
 */
function render(record, rawRecord, { lrc, json }) {
  if (json) {
    process.stdout.write(`${JSON.stringify(rawRecord, null, 2)}\n`);
    return;
  }
  if (lrc) {
    const synced = record.syncedLyrics ?? "";
    if (synced.length === 0) {
      process.stderr.write("no synced lyrics for this track\n");
      process.exit(1);
    }
    process.stdout.write(`${synced}\n`);
    return;
  }
  const lines = [
    `Title: ${record.trackName ?? ""}`,
    `Artist: ${record.artistName ?? ""}`,
    `Album: ${record.albumName ?? "unknown"}`,
    `Duration: ${formatDuration(record.duration)}`,
    `Source: https://lrclib.net (record ${String(record.id ?? "")})`,
    `Instrumental: ${record.instrumental === true ? "yes" : "no"}`,
    "",
    formatLyricsBody(record),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

/**
 * @param {readonly LyricRecord[]} records
 * @param {string} title
 * @param {boolean} ambiguous
 */
function listCandidates(records, title, ambiguous) {
  process.stderr.write(
    `${ambiguous ? "ambiguous match" : "no confident match"} for ${JSON.stringify(title)}; candidates:\n`,
  );
  for (const r of records.slice(0, 5)) {
    process.stderr.write(`  ${r.artistName ?? ""} — ${r.trackName ?? ""} (${r.albumName ?? "unknown album"})\n`);
  }
}

/**
 * @param {string | undefined} q
 * @param {string | undefined} title
 * @param {string | undefined} artist
 * @returns {string[]}
 */
function buildSearchUrls(q, title, artist) {
  const enc = encodeURIComponent;
  if (q !== undefined && q.length > 0) {
    return [`${BASE}/search?q=${enc(q)}`];
  }
  const safeTitle = title ?? "";
  if (artist !== undefined && artist.length > 0) {
    return [
      `${BASE}/search?artist_name=${enc(artist)}&track_name=${enc(safeTitle)}`,
      `${BASE}/search?q=${enc(`${artist} ${safeTitle}`)}`,
    ];
  }
  return [`${BASE}/search?track_name=${enc(safeTitle)}`, `${BASE}/search?q=${enc(safeTitle)}`];
}

/**
 * @param {string | undefined} title
 * @param {string | undefined} artist
 * @param {{ lrc: boolean, json: boolean }} options
 * @returns {Promise<boolean>}
 */
async function tryExactLookup(title, artist, options) {
  if (title === undefined || title.length === 0 || artist === undefined || artist.length === 0) {
    return false;
  }
  const enc = encodeURIComponent;
  const { body } = await firstSuccessful([`${BASE}/get?artist_name=${enc(artist)}&track_name=${enc(title)}`]);
  const exactRecord = toRecord(body);
  if (exactRecord === null) {
    return false;
  }
  const exact = scoreCandidate(exactRecord, title, artist);
  if (exact.trackScore >= 60 && exact.artistScore > 0) {
    render(exactRecord, body, options);
    return true;
  }
  return false;
}

/**
 * @param {unknown} results
 * @param {string | undefined} q
 * @param {string | undefined} title
 * @param {string | undefined} artist
 */
function scoreSearchResults(results, q, title, artist) {
  const rawRecords = Array.isArray(results) ? results : [];
  /** @type {ScoredRecord[]} */
  const scored = [];
  for (const rawRecord of rawRecords) {
    const record = toRecord(rawRecord);
    if (record === null) {
      continue;
    }
    const score =
      q !== undefined && q.length > 0 ? scoreQueryCandidate(record, q) : scoreCandidate(record, title, artist);
    scored.push({
      rawRecord,
      record,
      trackScore: score.trackScore,
      artistScore: score.artistScore,
      total: score.total,
    });
  }
  scored.sort((a, b) => b.total - a.total);
  return scored;
}

/**
 * @param {ScoredRecord[]} scored
 * @param {boolean} hasArtist
 * @returns {boolean}
 */
function hasAmbiguousRival(scored, hasArtist) {
  const best = scored[0];
  if (!best || hasArtist || best.artistScore !== 0 || best.trackScore < 90) {
    return false;
  }
  return scored
    .slice(1, 3)
    .some(
      (s) =>
        s.trackScore === best.trackScore &&
        s.artistScore === 0 &&
        norm(s.record.artistName) !== norm(best.record.artistName),
    );
}

/**
 * @param {string | undefined} q
 * @param {string | undefined} title
 * @param {string | undefined} artist
 * @returns {string}
 */
function formatQueryLabel(q, title, artist) {
  if (q !== undefined && q.length > 0) {
    return q;
  }
  const prefix = artist !== undefined && artist.length > 0 ? `${artist} - ` : "";
  return `${prefix}${title ?? ""}`;
}

/**
 * @param {number[]} statuses
 * @param {string} label
 * @returns {never}
 */
function exitMissingResults(statuses, label) {
  if (statuses.every((s) => s !== 200)) {
    process.stderr.write(
      `lrclib unavailable for ${JSON.stringify(label)} (statuses: ${[...new Set(statuses)].join(", ")})\n`,
    );
    process.exit(2);
  }
  process.stderr.write(`no results for ${JSON.stringify(label)}\n`);
  process.exit(1);
}

/**
 * @param {ScoredRecord[]} scored
 * @returns {ScoredRecord[]}
 */
function dedupeExactTitleCandidates(scored) {
  const seenArtists = new Set();
  /** @type {ScoredRecord[]} */
  const deduped = [];
  for (const candidate of scored) {
    if (candidate.trackScore >= 90) {
      const artist = norm(candidate.record.artistName);
      if (seenArtists.has(artist)) {
        continue;
      }
      seenArtists.add(artist);
    }
    deduped.push(candidate);
  }
  return deduped;
}

/**
 * @param {ScoredRecord[]} scored
 * @param {{ hasArtist: boolean, label: string, ambiguityLabel: string }} options
 * @returns {ScoredRecord}
 */
function pickConfidentResult(scored, { hasArtist, label, ambiguityLabel }) {
  const candidates = dedupeExactTitleCandidates(scored);
  const best = candidates[0];
  if (!best || best.trackScore < 60 || (hasArtist && best.artistScore === 0)) {
    listCandidates(
      candidates.map((s) => s.record),
      label,
      false,
    );
    process.exit(1);
  }
  // Two different artists tied at the top is a genuine ambiguity for the caller to settle.
  // A rival only counts inside the top 3: one stray cover deeper in the list must not
  // overturn an artist that dominates the exact-title matches.
  if (hasAmbiguousRival(candidates, hasArtist)) {
    listCandidates(
      candidates.map((s) => s.record),
      ambiguityLabel,
      true,
    );
    process.exit(1);
  }
  return best;
}

/** @returns {Promise<void>} */
async function main() {
  const { flags, values } = parseArgs(process.argv.slice(2));
  const { title, artist, q } = values;
  const hasTitle = title !== undefined && title.length > 0;
  const hasArtist = artist !== undefined && artist.length > 0;
  const hasQ = q !== undefined && q.length > 0;
  if ((!hasTitle && !hasQ) || (hasTitle && hasQ) || (hasArtist && !hasTitle)) {
    usage();
  }
  const renderOptions = { lrc: flags.has("lrc"), json: flags.has("json") };
  // Exact lookup when both artist and title are known; falls through to search forms on a miss.
  if (await tryExactLookup(title, artist, renderOptions)) {
    return;
  }
  const { body: results, statuses } = await firstSuccessful(buildSearchUrls(q, title, artist));
  const fallbackLabel = formatQueryLabel(q, title, artist);
  if (results === null) {
    exitMissingResults(statuses, fallbackLabel);
  }
  const scored = scoreSearchResults(results, q, title, artist);
  const ambiguityLabel = hasQ ? q : (title ?? "");
  const best = pickConfidentResult(scored, { hasArtist, label: fallbackLabel, ambiguityLabel });
  render(best.record, best.rawRecord, renderOptions);
}

main().catch((/** @type {unknown} */ err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(2);
});
