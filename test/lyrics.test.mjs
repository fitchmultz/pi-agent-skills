import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../skills/lyrics/scripts/lyrics.mjs", import.meta.url));
const preload = new URL("./fixtures/lyrics-fetch.mjs", import.meta.url).href;

/**
 * @param {readonly string[]} args
 * @param {Record<string, { status: number, body: unknown }>} [routes]
 */
function runLyrics(args, routes = {}) {
  const result = spawnSync(process.execPath, ["--import", preload, script, ...args], {
    encoding: "utf8",
    env: { ...process.env, LYRICS_TEST_ROUTES: JSON.stringify(routes) },
  });
  assert.ifError(result.error);
  return result;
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

await test("CLI help, invalid flag combinations, and leading-dash titles", async (t) => {
  await t.test("--help prints usage to stdout and exits 0", () => {
    const help = runLyrics(["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /usage: lyrics\.mjs --title/);
    assert.equal(help.stderr, "");
  });

  /** @type {readonly { label: string, args: readonly string[] }[]} */
  const invalidUsage = [
    { label: "conflicting --lrc and --json", args: ["--title", "Hurt", "--lrc", "--json"] },
    { label: "missing value before another known flag", args: ["--title", "--lrc"] },
  ];
  for (const { label, args } of invalidUsage) {
    await t.test(`rejects ${label} with exit 2`, () => {
      const result = runLyrics(args);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /usage:/);
    });
  }

  await t.test("accepts a leading-dash title that is not a known flag", () => {
    const result = runLyrics(["--title", "-Human"], {
      "/api/search": { status: 200, body: [lyricRecord({ trackName: "-Human", artistName: "Artist" })] },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Title: -Human/);
  });
});

await test("title and artist lookup normalizes metadata, cleans repeated titles, and falls back safely", async (t) => {
  /** @type {readonly { label: string, args: readonly string[], routes: Record<string, { status: number, body: unknown }>, expected: RegExp }[]} */
  const matchCases = [
    {
      label: "diacritic and apostrophe normalization on /api/get",
      args: ["--title", "Don't Stop", "--artist", "Beyoncé"],
      routes: {
        "/api/get": {
          status: 200,
          body: lyricRecord({ trackName: "Dont Stop", artistName: "Beyonce", plainLyrics: "normalized" }),
        },
      },
      expected: /Title: Dont Stop\nArtist: Beyonce/,
    },
    {
      label: "colon-repeated title cleanup",
      args: ["--title", "Imagine", "--artist", "John Lennon"],
      routes: {
        "/api/get": { status: 200, body: lyricRecord({ trackName: "Imagine: Imagine", artistName: "John Lennon" }) },
      },
      expected: /Title: Imagine\n/,
    },
    {
      label: "unit-separator repeated title cleanup",
      args: ["--title", "Hurt"],
      routes: {
        "/api/search": { status: 200, body: [lyricRecord({ trackName: "Hurt\u001fHurt" })] },
      },
      expected: /Title: Hurt\n/,
    },
    {
      label: "partial artist match after /api/get miss",
      args: ["--title", "Hurt", "--artist", "Johnny"],
      routes: {
        "/api/get": { status: 404, body: null },
        "/api/search": { status: 200, body: [lyricRecord({ artistName: "Johnny Cash" })] },
      },
      expected: /Title: Hurt\nArtist: Johnny Cash/,
    },
    {
      label: "title legitimately starting with artist name remains exact match",
      args: ["--title", "Heart of the Storm", "--artist", "Heart"],
      routes: {
        "/api/get": { status: 404, body: null },
        "/api/search": {
          status: 200,
          body: [lyricRecord({ id: 50, trackName: "Heart of the Storm", artistName: "Heart", albumName: "Brigade" })],
        },
      },
      expected: /Title: Heart of the Storm\nArtist: Heart/,
    },
    {
      label: "space-prefixed '<Artist> <Title>' matches when no canonical record exists",
      args: ["--title", "Hello", "--artist", "Adele"],
      routes: {
        "/api/get": { status: 404, body: null },
        "/api/search": {
          status: 200,
          body: [lyricRecord({ id: 51, trackName: "Adele Hello", artistName: "Adele", albumName: "25" })],
        },
      },
      expected: /Title: Adele Hello\nArtist: Adele/,
    },
    {
      label: "empty 200 on first search form falls through to second URL form",
      args: ["--title", "Everlong"],
      routes: {
        "/api/search?track_name=Everlong": { status: 200, body: [] },
        "/api/search?q=Everlong": {
          status: 200,
          body: [lyricRecord({ id: 341098, trackName: "Everlong", artistName: "Foo Fighters" })],
        },
      },
      expected: /Title: Everlong\nArtist: Foo Fighters/,
    },
  ];

  for (const { label, args, routes, expected } of matchCases) {
    await t.test(label, () => {
      const result = runLyrics(args, routes);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected);
    });
  }

  await t.test("artist-specified fallback refuses a different artist's song when /api/get misses", () => {
    const result = runLyrics(["--title", "Hurt", "--artist", "Johnny Cash"], {
      "/api/get": { status: 404, body: null },
      "/api/search": { status: 200, body: [lyricRecord()] },
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /no confident match/);
    assert.doesNotMatch(result.stderr, /ambiguous/);
  });
});

await test("non-Latin titles retain Unicode letters and combining marks", async (t) => {
  /** @type {readonly { label: string, title: string, trackName: string, status: number, stdout?: RegExp }[]} */
  const cases = [
    {
      label: "exact Cyrillic title matches",
      title: "Жизнь",
      trackName: "Жизнь",
      status: 0,
      stdout: /Title: Жизнь\nArtist: Кино/,
    },
    {
      label: "different-title Cyrillic superstring is rejected",
      title: "Жизнь",
      trackName: "Жизнь в цвете",
      status: 1,
    },
    { label: "distinct Cyrillic mark (й vs и) is rejected", title: "Мой", trackName: "Мои", status: 1 },
  ];

  for (const { label, title, trackName, status, stdout } of cases) {
    await t.test(label, () => {
      const result = runLyrics(["--title", title], {
        "/api/search": {
          status: 200,
          body: [lyricRecord({ trackName, artistName: "Кино", albumName: "Альбом", plainLyrics: "Строка песни" })],
        },
      });
      assert.equal(result.status, status, status === 0 ? result.stderr : result.stdout);
      if (stdout !== undefined) {
        assert.match(result.stdout, stdout);
      }
    });
  }
});

await test("free-text --q disambiguates artists, prefers canonical titles, and refuses artist-only queries", async (t) => {
  /** @type {readonly { label: string, query: string, records: Record<string, unknown>[], expected: RegExp }[]} */
  const matchCases = [
    {
      label: "matches across track and multi-word artist",
      query: "hurt nine inch nails",
      records: [
        lyricRecord({ id: 10, artistName: "Johnny Cash", plainLyrics: "Cash version" }),
        lyricRecord({ id: 11, artistName: "Nine Inch Nails", plainLyrics: "NIN version" }),
      ],
      expected: /Artist: Nine Inch Nails[\s\S]*NIN version/,
    },
    {
      label: "ranks canonical record above artist-stuffed title",
      query: "hello adele",
      records: [
        lyricRecord({
          id: 99,
          trackName: "adele - hello",
          artistName: "adele",
          albumName: "junk",
          plainLyrics: "stuffed",
        }),
        lyricRecord({ id: 1, trackName: "Hello", artistName: "Adele", albumName: "25", plainLyrics: "Hello, it's me" }),
      ],
      expected: /Title: Hello\nArtist: Adele\nAlbum: 25/,
    },
    {
      label: "matches combined title and Unicode artist",
      query: "Halo Beyoncé",
      records: [lyricRecord({ trackName: "Halo", artistName: "Beyoncé", plainLyrics: "Remember those walls I built" })],
      expected: /Title: Halo\nArtist: Beyoncé[\s\S]*Remember those walls I built/,
    },
  ];

  for (const { label, query, records, expected } of matchCases) {
    await t.test(label, () => {
      const result = runLyrics(["--q", query], { "/api/search": { status: 200, body: records } });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected);
    });
  }

  await t.test("artist-only query ranks matching artist first without returning lyrics", () => {
    const result = runLyrics(["--q", "nine inch nails"], {
      "/api/search": {
        status: 200,
        body: [
          lyricRecord({ id: 1, artistName: "Johnny Cash" }),
          lyricRecord({ id: 2, trackName: "Closer", artistName: "Nine Inch Nails" }),
        ],
      },
    });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /no confident match/);
    assert.ok(result.stderr.indexOf("Nine Inch Nails — Closer") < result.stderr.indexOf("Johnny Cash — Hurt"));
  });

  await t.test("artist-only query with multiple tracks by the same artist reports no confident match", () => {
    const result = runLyrics(["--q", "Beyoncé"], {
      "/api/search": {
        status: 200,
        body: [
          lyricRecord({ id: 1, trackName: "Halo", artistName: "Beyoncé" }),
          lyricRecord({ id: 2, trackName: "Crazy in Love", artistName: "Beyoncé" }),
        ],
      },
    });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /no confident match/);
    assert.doesNotMatch(result.stderr, /ambiguous/);
    assert.match(result.stderr, /Beyoncé — Halo/);
  });
});

await test("bare-title ambiguity deduplicates case-variant artists before checking rivals", () => {
  const result = runLyrics(["--title", "Hurt"], {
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
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ambiguous/);
  assert.doesNotMatch(result.stderr, /no confident match/);
  assert.equal(result.stderr.match(/Nine Inch Nails — Hurt/g)?.length, 1);
  assert.match(result.stderr, /Johnny Cash — Hurt/);
});

await test("plain output derives lyrics from syncedLyrics when plainLyrics is absent or whitespace-only", async (t) => {
  /** @type {readonly { label: string, plainLyrics: string | null, syncedLyrics: string, expected: RegExp }[]} */
  const cases = [
    {
      label: "null plainLyrics",
      plainLyrics: null,
      syncedLyrics: "[00:31.73]Hello\n[00:34.43]I've waited here for you",
      expected: /Hello\nI've waited here for you/,
    },
    {
      label: "whitespace-only plainLyrics",
      plainLyrics: " \n\t ",
      syncedLyrics: "[00:01.00]Synced fallback",
      expected: /Synced fallback/,
    },
  ];

  for (const { label, plainLyrics, syncedLyrics, expected } of cases) {
    await t.test(label, () => {
      const result = runLyrics(["--title", "Hurt", "--artist", "Nine Inch Nails"], {
        "/api/get": { status: 200, body: lyricRecord({ plainLyrics, syncedLyrics }) },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected);
    });
  }
});
