import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../skills/lyrics/scripts/lyrics.mjs", import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), "lyrics-test-"));
const preloadFile = path.join(tmp, "preload.mjs");

process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

writeFileSync(
  preloadFile,
  `const routes = JSON.parse(process.env.LYRICS_TEST_ROUTES ?? "{}");
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const key = url.pathname + url.search;
  const match = routes[key] ?? routes[url.pathname] ?? { status: 404, body: null };
  return {
    ok: match.status >= 200 && match.status < 300,
    status: match.status,
    async json() {
      return match.body;
    },
  };
};
`,
);

/**
 * @param {readonly string[]} args
 * @param {Record<string, { status: number, body: unknown }>} routes
 */
function runLyrics(args, routes) {
  return spawnSync(process.execPath, ["--import", pathToFileURL(preloadFile).href, script, ...args], {
    encoding: "utf8",
    env: { ...process.env, LYRICS_TEST_ROUTES: JSON.stringify(routes) },
  });
}

/**
 * @param {Record<string, unknown>} [overrides]
 */
function lyricRecord(overrides = {}) {
  return {
    id: 1,
    trackName: "Hurt",
    artistName: "Nine Inch Nails",
    albumName: "Album",
    duration: 200,
    instrumental: false,
    plainLyrics: "lyrics",
    ...overrides,
  };
}

await test("lyrics CLI enforces artist matching, Unicode titles, free-text queries, and fallback contracts", () => {
  // 1. Artist-specified fallback must not return a different artist's song when /get misses.
  const wrongArtist = runLyrics(["--title", "Hurt", "--artist", "Johnny Cash"], {
    "/api/get": { status: 404, body: null },
    "/api/search": {
      status: 200,
      body: [
        {
          id: 1,
          trackName: "Hurt",
          artistName: "Nine Inch Nails",
          albumName: "The Downward Spiral",
          duration: 373,
          instrumental: false,
          plainLyrics: "I hurt myself today",
        },
      ],
    },
  });
  assert.equal(wrongArtist.status, 1, wrongArtist.stdout);
  assert.match(wrongArtist.stderr, /no confident match/);
  assert.doesNotMatch(wrongArtist.stderr, /ambiguous/);

  // 2. Non-Latin titles must retain Unicode letters and reject different-title superstrings.
  const cyrillicSuperstring = runLyrics(["--title", "Жизнь"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 2,
          trackName: "Жизнь в цвете",
          artistName: "Артист",
          albumName: "Альбом",
          duration: 200,
          instrumental: false,
          plainLyrics: "Другая песня",
        },
      ],
    },
  });
  assert.equal(cyrillicSuperstring.status, 1, cyrillicSuperstring.stdout);

  const cyrillicDistinctMark = runLyrics(["--title", "Мой"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 4,
          trackName: "Мои",
          artistName: "Кино",
          albumName: "Альбом",
          duration: 210,
          instrumental: false,
          plainLyrics: "Другая песня",
        },
      ],
    },
  });
  assert.equal(cyrillicDistinctMark.status, 1, cyrillicDistinctMark.stdout);

  const cyrillicExact = runLyrics(["--title", "Жизнь"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 3,
          trackName: "Жизнь",
          artistName: "Кино",
          albumName: "Альбом",
          duration: 210,
          instrumental: false,
          plainLyrics: "Строка песни",
        },
      ],
    },
  });
  assert.equal(cyrillicExact.status, 0, cyrillicExact.stderr);
  assert.match(cyrillicExact.stdout, /Title: Жизнь\nArtist: Кино/);

  // 3. --q matches across track and artist, and ranks canonical records above artist-stuffed titles.
  const qMultiWord = runLyrics(["--q", "hurt nine inch nails"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 10,
          trackName: "Hurt",
          artistName: "Johnny Cash",
          albumName: "American IV",
          duration: 216,
          instrumental: false,
          plainLyrics: "Cash version",
        },
        {
          id: 11,
          trackName: "Hurt",
          artistName: "Nine Inch Nails",
          albumName: "The Downward Spiral",
          duration: 373,
          instrumental: false,
          plainLyrics: "NIN version",
        },
      ],
    },
  });
  assert.equal(qMultiWord.status, 0, qMultiWord.stderr);
  assert.match(qMultiWord.stdout, /Artist: Nine Inch Nails[\s\S]*NIN version/);

  const qStuffed = runLyrics(["--q", "hello adele"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 99,
          trackName: "adele - hello",
          artistName: "adele",
          albumName: "junk",
          duration: 295,
          instrumental: false,
          plainLyrics: "stuffed copy",
        },
        {
          id: 1,
          trackName: "Hello",
          artistName: "Adele",
          albumName: "25",
          duration: 295,
          instrumental: false,
          plainLyrics: "Hello, it's me",
        },
      ],
    },
  });
  assert.equal(qStuffed.status, 0, qStuffed.stderr);
  assert.match(qStuffed.stdout, /Title: Hello\nArtist: Adele\nAlbum: 25/);

  // Titles that legitimately begin with the artist name (without an "Artist - Title" delimiter) remain exact matches.
  const titleStartsWithArtist = runLyrics(["--title", "Heart of the Storm", "--artist", "Heart"], {
    "/api/get": { status: 404, body: null },
    "/api/search": {
      status: 200,
      body: [
        {
          id: 50,
          trackName: "Heart of the Storm",
          artistName: "Heart",
          albumName: "Brigade",
          duration: 240,
          instrumental: false,
          plainLyrics: "Storm lyrics",
        },
      ],
    },
  });
  assert.equal(titleStartsWithArtist.status, 0, titleStartsWithArtist.stderr);
  assert.match(titleStartsWithArtist.stdout, /Title: Heart of the Storm\nArtist: Heart/);

  // Space-separated "<Artist> <Title>" records still match as a secondary candidate when no canonical record exists.
  const spacePrefixedArtist = runLyrics(["--title", "Hello", "--artist", "Adele"], {
    "/api/get": { status: 404, body: null },
    "/api/search": {
      status: 200,
      body: [
        {
          id: 51,
          trackName: "Adele Hello",
          artistName: "Adele",
          albumName: "25",
          duration: 295,
          instrumental: false,
          plainLyrics: "Hello from the other side",
        },
      ],
    },
  });
  assert.equal(spacePrefixedArtist.status, 0, spacePrefixedArtist.stderr);
  assert.match(spacePrefixedArtist.stdout, /Title: Adele Hello\nArtist: Adele/);

  // Empty 200 on the first search form falls through to the second URL form in a single pass.
  const emptyFirstSearchForm = runLyrics(["--title", "Everlong"], {
    "/api/search?track_name=Everlong": { status: 200, body: [] },
    "/api/search?q=Everlong": {
      status: 200,
      body: [
        {
          id: 341098,
          trackName: "Everlong",
          artistName: "Foo Fighters",
          albumName: "The Colour and the Shape",
          duration: 251,
          instrumental: false,
          plainLyrics: "Hello",
        },
      ],
    },
  });
  assert.equal(emptyFirstSearchForm.status, 0, emptyFirstSearchForm.stderr);
  assert.match(emptyFirstSearchForm.stdout, /Title: Everlong\nArtist: Foo Fighters/);

  // 4. Bare-title ambiguity and synced-lyrics derivation.
  const ambiguous = runLyrics(["--title", "Hurt"], {
    "/api/search": {
      status: 200,
      body: [
        {
          id: 10,
          trackName: "Hurt",
          artistName: "Nine Inch Nails",
          albumName: "The Downward Spiral",
          plainLyrics: "a",
        },
        { id: 11, trackName: "Hurt", artistName: "Johnny Cash", albumName: "American IV", plainLyrics: "b" },
      ],
    },
  });
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /ambiguous/);
  assert.doesNotMatch(ambiguous.stderr, /no confident match/);
  assert.match(ambiguous.stderr, /Nine Inch Nails — Hurt/);
  assert.match(ambiguous.stderr, /Johnny Cash — Hurt/);

  const syncedFallback = runLyrics(["--title", "Everlong", "--artist", "Foo Fighters"], {
    "/api/get": {
      status: 200,
      body: {
        id: 341098,
        trackName: "Everlong",
        artistName: "Foo Fighters",
        albumName: "The Colour and the Shape",
        duration: 251,
        instrumental: false,
        plainLyrics: null,
        syncedLyrics: "[00:31.73]Hello\n[00:34.43]I've waited here for you",
      },
    },
  });
  assert.equal(syncedFallback.status, 0, syncedFallback.stderr);
  assert.match(syncedFallback.stdout, /Hello\nI've waited here for you/);
});

await test("lyrics CLI handles help, flag conflicts, dash titles, normalized metadata, and repeated titles", () => {
  const help = runLyrics(["--help"], {});
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: lyrics\.mjs --title/);
  assert.equal(help.stderr, "");

  const conflicting = runLyrics(["--title", "Hurt", "--lrc", "--json"], {});
  assert.equal(conflicting.status, 2);
  assert.match(conflicting.stderr, /usage:/);

  const missingValue = runLyrics(["--title", "--lrc"], {});
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /usage:/);

  const dashTitle = runLyrics(["--title", "-Human"], {
    "/api/search": { status: 200, body: [lyricRecord({ trackName: "-Human", artistName: "Artist" })] },
  });
  assert.equal(dashTitle.status, 0, dashTitle.stderr);
  assert.match(dashTitle.stdout, /Title: -Human/);

  const normalizedExact = runLyrics(["--title", "Don't Stop", "--artist", "Beyoncé"], {
    "/api/get": {
      status: 200,
      body: lyricRecord({ trackName: "Dont Stop", artistName: "Beyonce", plainLyrics: "normalized" }),
    },
  });
  assert.equal(normalizedExact.status, 0, normalizedExact.stderr);
  assert.match(normalizedExact.stdout, /Title: Dont Stop\nArtist: Beyonce/);

  const repeatedColon = runLyrics(["--title", "Imagine", "--artist", "John Lennon"], {
    "/api/get": {
      status: 200,
      body: lyricRecord({ trackName: "Imagine: Imagine", artistName: "John Lennon" }),
    },
  });
  assert.equal(repeatedColon.status, 0, repeatedColon.stderr);
  assert.match(repeatedColon.stdout, /Title: Imagine\n/);

  const repeatedUnit = runLyrics(["--title", "Hurt"], {
    "/api/search": {
      status: 200,
      body: [lyricRecord({ trackName: "Hurt\u001fHurt" })],
    },
  });
  assert.equal(repeatedUnit.status, 0, repeatedUnit.stderr);
  assert.match(repeatedUnit.stdout, /Title: Hurt\n/);

  const whitespacePlain = runLyrics(["--title", "Hurt", "--artist", "Nine Inch Nails"], {
    "/api/get": {
      status: 200,
      body: lyricRecord({
        plainLyrics: " \n\t ",
        syncedLyrics: "[00:01.00]Synced fallback",
      }),
    },
  });
  assert.equal(whitespacePlain.status, 0, whitespacePlain.stderr);
  assert.match(whitespacePlain.stdout, /Synced fallback/);

  const partialArtist = runLyrics(["--title", "Hurt", "--artist", "Johnny"], {
    "/api/get": { status: 404, body: null },
    "/api/search": {
      status: 200,
      body: [lyricRecord({ artistName: "Johnny Cash" })],
    },
  });
  assert.equal(partialArtist.status, 0, partialArtist.stderr);
  assert.match(partialArtist.stdout, /Title: Hurt\nArtist: Johnny Cash/);
});

await test("lyrics CLI deduplicates exact-title artists, flags ambiguity, and scores artist matches in --q", () => {
  const dedupedAmbiguity = runLyrics(["--title", "Hurt"], {
    "/api/search": {
      status: 200,
      body: [
        lyricRecord({ id: 1, artistName: "Nine Inch Nails" }),
        lyricRecord({ id: 2, artistName: "nine inch nails" }),
        lyricRecord({ id: 3, artistName: "NINE INCH NAILS" }),
        lyricRecord({ id: 4, artistName: "Johnny Cash" }),
      ],
    },
  });
  assert.equal(dedupedAmbiguity.status, 1);
  assert.match(dedupedAmbiguity.stderr, /ambiguous/);
  assert.doesNotMatch(dedupedAmbiguity.stderr, /no confident match/);
  assert.equal(dedupedAmbiguity.stderr.match(/Nine Inch Nails — Hurt/g)?.length, 1);
  assert.match(dedupedAmbiguity.stderr, /Johnny Cash — Hurt/);

  const artistOnlyQuery = runLyrics(["--q", "nine inch nails"], {
    "/api/search": {
      status: 200,
      body: [
        lyricRecord({ id: 1, artistName: "Johnny Cash" }),
        lyricRecord({ id: 2, trackName: "Closer", artistName: "Nine Inch Nails" }),
      ],
    },
  });
  assert.equal(artistOnlyQuery.status, 1);
  assert.match(artistOnlyQuery.stderr, /Nine Inch Nails — Closer/);
  assert.ok(
    artistOnlyQuery.stderr.indexOf("Nine Inch Nails — Closer") < artistOnlyQuery.stderr.indexOf("Johnny Cash — Hurt"),
  );

  const combinedQuery = runLyrics(["--q", "Halo Beyoncé"], {
    "/api/search": {
      status: 200,
      body: [
        lyricRecord({
          id: 1,
          trackName: "Halo",
          artistName: "Beyoncé",
          plainLyrics: "Remember those walls I built",
        }),
      ],
    },
  });
  assert.equal(combinedQuery.status, 0, combinedQuery.stderr);
  assert.match(combinedQuery.stdout, /Title: Halo\nArtist: Beyoncé/);
  assert.match(combinedQuery.stdout, /Remember those walls I built/);

  const artistOnlyBeyonce = runLyrics(["--q", "Beyoncé"], {
    "/api/search": {
      status: 200,
      body: [
        lyricRecord({
          id: 1,
          trackName: "Halo",
          artistName: "Beyoncé",
          plainLyrics: "Remember those walls I built",
        }),
        lyricRecord({
          id: 2,
          trackName: "Crazy in Love",
          artistName: "Beyoncé",
          plainLyrics: "Look so crazy right now",
        }),
      ],
    },
  });
  assert.equal(artistOnlyBeyonce.status, 1, artistOnlyBeyonce.stdout);
  assert.equal(artistOnlyBeyonce.stdout, "");
  assert.match(artistOnlyBeyonce.stderr, /no confident match/);
  assert.match(artistOnlyBeyonce.stderr, /Beyoncé — Halo/);
});
