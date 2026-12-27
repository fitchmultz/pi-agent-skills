// Decides from a workflow file whether GitHub starts that workflow when a commit
// is pushed to a pull request. Trigger and filter rules:
// https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request
// https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#on

// GitHub's default activity types for both pull request events.
const DEFAULT_TYPES = ["opened", "synchronize", "reopened"];
const GLOB_META = /[*?+[\]!{}\\]/;

/**
 * Evaluates only path patterns whose GitHub Actions semantics are unambiguous:
 * exact paths (`flake.nix`), directory prefixes (`nix/**`), extensions (`**.md`)
 * and one wildcard within a path component (`test/env-*`).
 * Returns `null` for any other pattern so callers leave the workflow undetermined.
 */
function matchSafePathPattern(file, pattern) {
  if (typeof pattern !== "string" || !pattern || pattern.startsWith("/")) return null;
  if (!GLOB_META.test(pattern)) return file === pattern;
  if (/^\*\*\.[\w-]+$/.test(pattern)) return file.endsWith(pattern.slice(2));
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    if (prefix && !GLOB_META.test(prefix)) return file.startsWith(`${prefix}/`);
  }
  // A single * matches zero or more characters but never a slash.
  // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet
  const parts = pattern.split("*");
  if (parts.length === 2 && !parts.some((part) => GLOB_META.test(part))) {
    const [before, after] = parts;
    const end = file.length - after.length;
    return (
      file.startsWith(before) &&
      file.endsWith(after) &&
      before.length <= end &&
      !file.slice(before.length, end).includes("/")
    );
  }
  return null;
}

class Unreadable extends Error {}

// Only exact branch names settle the question. A negative pattern can undo an earlier match.
function branchMatches(filters, baseRef) {
  if (!("branches" in filters || "branches-ignore" in filters)) return true;
  const include = "branches" in filters;
  const patterns = strings(include ? filters.branches : filters["branches-ignore"], []);
  if (!patterns.length || patterns.some((pattern) => pattern.startsWith("!"))) return null;
  if (patterns.includes(baseRef) && !GLOB_META.test(baseRef)) return include;
  return patterns.some((pattern) => GLOB_META.test(pattern)) ? null : !include;
}

function classifyEvent(filters, baseRef, { changedFiles, renamedFrom, pathLimit = 300 }) {
  if (!strings(filters.types, DEFAULT_TYPES).includes("synchronize")) return "never";
  const branch = branchMatches(filters, baseRef);
  if (branch === false) return "never";
  const paths = renamedFrom?.size ? [...changedFiles, ...renamedFrom.values()] : changedFiles;
  if ("paths-ignore" in filters) {
    const patterns = strings(filters["paths-ignore"], []);
    if (!paths?.length || !patterns.length || patterns.some((pattern) => pattern.startsWith("!")))
      return "undetermined";
    // Positive globs cannot undo a known match. For the opposite proof, every pattern must miss.
    if (paths.every((path) => patterns.some((pattern) => matchSafePathPattern(path, pattern) === true))) return "never";
    const outside = (path) => patterns.every((pattern) => matchSafePathPattern(path, pattern) === false);
    // Above the limit we cannot assume REST and Actions order files alike. A rename
    // counts once and must agree on both names before we insist on a run.
    if (
      branch &&
      changedFiles.length <= pathLimit &&
      changedFiles.some((path) => outside(path) && (!renamedFrom?.has(path) || outside(renamedFrom.get(path))))
    )
      return "always";
    return "undetermined";
  }
  if ("paths" in filters) {
    const patterns = strings(filters.paths, []);
    if (
      patterns.length &&
      paths?.every((path) => patterns.every((pattern) => matchSafePathPattern(path, pattern) === false))
    )
      return "never";
    return "filtered";
  }
  return branch && !("branches-ignore" in filters) ? "always" : "filtered";
}

/**
 * Classifies one workflow file for a pull request into `baseRef`.
 *
 * - `always`: a push to the pull request starts it, so the head commit must have a run.
 * - `filtered`: a branch or path filter decides, so a missing run proves nothing.
 * - `undetermined`: a paths-ignore rule needs evidence from this PR's diff.
 * - `never`: a push to this pull request does not start it.
 * - `unreadable`: the `on:` section uses YAML this reader does not support.
 *
 * @param {{ text: string|null, event: string }} file The revision and event to examine.
 * @param {string} baseRef Pull request base branch.
 * @param {{ changedFiles?: string[], renamedFrom?: Map<string, string>, pathLimit?: number }} diff Complete PR diff.
 * @returns {"always" | "filtered" | "undetermined" | "never" | "unreadable"}
 */
export function classifyWorkflow({ text, event }, baseRef, diff = {}) {
  if (text === null) return "unreadable";
  try {
    const on = readOn(text, event);
    return on.has(event) ? classifyEvent(on.get(event) ?? {}, baseRef, diff) : "never";
  } catch (error) {
    if (error instanceof Unreadable) return "unreadable";
    throw error;
  }
}

function strings(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((item) => typeof item === "string")) throw new Unreadable("filter is not a list of strings");
  return list;
}

function eventsOf(on) {
  if (typeof on === "string") return new Map([[on, null]]);
  if (Array.isArray(on)) return new Map(strings(on, []).map((event) => [event, null]));
  if (on === null) throw new Unreadable("empty on");
  return new Map(Object.entries(on).map(([event, filters]) => [event, filtersOf(event, filters)]));
}

function filtersOf(event, filters) {
  if (filters !== null && (typeof filters !== "object" || Array.isArray(filters))) {
    throw new Unreadable(`unexpected value for ${event}`);
  }
  return filters;
}

// The reader below covers the YAML that pull request triggers use: block and
// flow mappings and sequences, and plain or quoted scalars. Except for a
// declaration on a paths-ignore block list, anchors, aliases,
// tags, block scalars and tab indentation raise Unreadable so the caller never guesses.
// Other events' settings are skipped, not parsed: they can hold any YAML.

const KEY = /^("[^"]*"|'[^']*'|[^\s:'"&*!|>{[-][^:]*?)\s*:(?:\s+(.*))?$/;
const isItem = (text) => /^-(\s|$)/.test(text);
const isFlowCollection = (text) => text[0] === "[" || text[0] === "{";

function readOn(text, selectedEvent) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trimEnd();
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    lines.push({ indent, text: line.slice(indent), tab: line.slice(0, indent).includes("\t") });
  }
  const start = lines.findIndex(({ indent, text }) => indent === 0 && /^(?:on|"on"|'on')\s*:/.test(text));
  if (start === -1) throw new Unreadable("no on key");
  let end = start + 1;
  while (end < lines.length && (lines[end].indent > 0 || isItem(lines[end].text))) end++;
  const section = lines.slice(start, end);
  // A tab elsewhere in the file, such as in a job's script, does not change the triggers.
  if (section.some((line) => line.tab)) throw new Unreadable("tab indentation");
  const rest = section[0].text.replace(/^[^:]*:/, "").trim();
  if (rest !== "" || section.length === 1 || isItem(section[1].text) || isFlowCollection(section[1].text)) {
    const [value, next] = mappingValue(section, 0, rest);
    if (next !== section.length) throw new Unreadable("unexpected indentation");
    return eventsOf(value);
  }
  const events = new Map();
  const indent = section[1].indent;
  for (let index = 1; index < section.length;) {
    const entry = section[index].indent === indent ? KEY.exec(section[index].text) : null;
    if (!entry) throw new Unreadable(`unsupported line: ${section[index].text}`);
    const event = scalar(entry[1]);
    if (event === selectedEvent) {
      let value;
      [value, index] = mappingValue(section, index, (entry[2] ?? "").trim());
      events.set(event, filtersOf(event, value));
    } else {
      events.set(event, null);
      index++;
      while (
        index < section.length &&
        (section[index].indent > indent || (section[index].indent === indent && isItem(section[index].text)))
      )
        index++;
    }
  }
  return events;
}

function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

// Value of the mapping entry or sequence item on lines[at], whose text after
// the key or dash is `rest`. Returns [value, index of the next sibling line].
function mappingValue(lines, at, rest) {
  let next = at + 1;
  if (rest === "") {
    const child = lines[next];
    // YAML lets a sequence under a mapping key start at the key's own indentation.
    const nested =
      child !== undefined &&
      (child.indent > lines[at].indent ||
        (child.indent === lines[at].indent && isItem(child.text) && !isItem(lines[at].text)));
    if (!nested) return [null, next];
    if (isFlowCollection(child.text)) return mappingValue(lines, next, child.text);
    return block(lines, next);
  }
  if (isFlowCollection(rest)) {
    // A flow collection may continue on the following lines.
    while (!balanced(rest) && next < lines.length) {
      rest += ` ${lines[next].text}`;
      next++;
    }
  }
  return [flow(rest), next];
}

function block(lines, at) {
  const indent = lines[at].indent;
  const sequence = isItem(lines[at].text);
  const result = sequence ? [] : {};
  let index = at;
  while (index < lines.length && lines[index].indent === indent) {
    const { text } = lines[index];
    let value;
    if (sequence) {
      if (!isItem(text)) break;
      [value, index] = mappingValue(lines, index, text.slice(1).trim());
      result.push(value);
    } else {
      const entry = KEY.exec(text);
      if (!entry) throw new Unreadable(`unsupported line: ${text}`);
      const key = scalar(entry[1]);
      const rest = (entry[2] ?? "").trim();
      // A list's anchor names it for reuse elsewhere; reading it here needs no alias resolution.
      const anchored = key === "paths-ignore" && /^&[\w-]+$/.test(rest);
      [value, index] = mappingValue(lines, index, anchored ? "" : rest);
      if (anchored && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) {
        throw new Unreadable("expected an anchored paths-ignore list");
      }
      result[key] = value;
    }
  }
  if (index < lines.length && lines[index].indent > indent) throw new Unreadable("unexpected indentation");
  return [result, index];
}

function balanced(text) {
  let depth = 0;
  let quote = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
  }
  return depth === 0 && quote === null;
}

function flow(text) {
  let position = 0;
  const skip = () => {
    while (text[position] === " ") position++;
  };
  const token = (stops) => {
    skip();
    const start = position;
    const quote = text[position] === '"' || text[position] === "'" ? text[position] : null;
    if (quote) {
      position = text.indexOf(quote, start + 1) + 1;
      if (position === 0) throw new Unreadable("unterminated quote");
    } else {
      while (position < text.length && !stops.includes(text[position])) position++;
    }
    return scalar(text.slice(start, position).trim());
  };
  const value = (stops) => {
    skip();
    if (text[position] === "[") {
      position++;
      const items = [];
      for (skip(); text[position] !== "]"; skip()) {
        if (position >= text.length) throw new Unreadable("unterminated sequence");
        items.push(value(",]"));
        skip();
        if (text[position] === ",") position++;
      }
      position++;
      return items;
    }
    if (text[position] === "{") {
      position++;
      const entries = {};
      for (skip(); text[position] !== "}"; skip()) {
        if (position >= text.length) throw new Unreadable("unterminated mapping");
        const key = token(":,}");
        skip();
        if (text[position] === ":") {
          position++;
          entries[key] = value(",}");
        } else entries[key] = null;
        skip();
        if (text[position] === ",") position++;
      }
      position++;
      return entries;
    }
    return token(stops);
  };
  const result = value("");
  skip();
  if (position !== text.length) throw new Unreadable(`unsupported value: ${text}`);
  return result;
}

function scalar(text) {
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) return text.slice(1, -1);
  if (/^[&*!|>'"%@`]|:(\s|$)|\s#/.test(text)) throw new Unreadable(`unsupported scalar: ${text}`);
  return text === "" || text === "~" || text === "null" ? null : text;
}
