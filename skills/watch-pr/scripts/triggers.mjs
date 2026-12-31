// Decides from a workflow file whether GitHub starts that workflow when a commit
// is pushed to a pull request. Trigger and filter rules:
// https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request
// https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#on

/**
 * @typedef {string | null | YamlValue[] | { [key: string]: YamlValue }} YamlValue
 * @typedef {{ [key: string]: YamlValue }} YamlObject
 * @typedef {{ indent: number, text: string, tab: boolean }} YamlLine
 * @typedef {{
 *   changedFiles?: readonly string[] | undefined,
 *   renamedFrom?: ReadonlyMap<string, string> | undefined,
 *   pathLimit?: number | undefined,
 * }} WorkflowDiff
 * @typedef {"always" | "filtered" | "undetermined" | "never" | "unreadable"} WorkflowTriggerResult
 */

// GitHub's default activity types for both pull request events.
const DEFAULT_TYPES = ["opened", "synchronize", "reopened"];
const DEFAULT_PATH_LIMIT = 300;
const GLOB_META = /[*?+[\]!{}\\]/;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Evaluates only path patterns whose GitHub Actions semantics are unambiguous:
 * exact paths (`flake.nix`), directory prefixes (`nix/**`), extensions (`**.md`)
 * and one wildcard within a path component (`test/env-*`).
 * Returns `null` for any other pattern so callers leave the workflow undetermined.
 *
 * @param {string} file
 * @param {string} pattern
 * @returns {boolean | null}
 */
function matchSafePathPattern(file, pattern) {
  if (pattern.length === 0 || pattern.startsWith("/")) {
    return null;
  }
  if (!GLOB_META.test(pattern)) {
    return file === pattern;
  }
  if (/^\*\*\.[\w-]+$/.test(pattern)) {
    return file.endsWith(pattern.slice(2));
  }
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    if (prefix.length > 0 && !GLOB_META.test(prefix)) {
      return file.startsWith(`${prefix}/`);
    }
  }
  // A single * matches zero or more characters but never a slash.
  // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet
  const parts = pattern.split("*");
  if (parts.length === 2 && !parts.some((part) => GLOB_META.test(part))) {
    const [before, after] = parts;
    if (before !== undefined && after !== undefined) {
      const end = file.length - after.length;
      return (
        file.startsWith(before) &&
        file.endsWith(after) &&
        before.length <= end &&
        !file.slice(before.length, end).includes("/")
      );
    }
  }
  return null;
}

class Unreadable extends Error {}

/**
 * Only exact branch names settle the question. A negative pattern can undo an earlier match.
 * @param {Record<string, unknown>} filters
 * @param {string} baseRef
 * @returns {boolean | null}
 */
function branchMatches(filters, baseRef) {
  if (!("branches" in filters || "branches-ignore" in filters)) {
    return true;
  }
  const include = "branches" in filters;
  const patterns = strings(include ? filters["branches"] : filters["branches-ignore"], []);
  if (patterns.length === 0 || patterns.some((pattern) => pattern.startsWith("!"))) {
    return null;
  }
  if (patterns.includes(baseRef) && !GLOB_META.test(baseRef)) {
    return include;
  }
  return patterns.some((pattern) => GLOB_META.test(pattern)) ? null : !include;
}

/**
 * @param {Record<string, unknown>} filters
 * @param {boolean | null} branch
 * @param {WorkflowDiff} diff
 * @returns {WorkflowTriggerResult}
 */
function classifyPathsIgnore(filters, branch, { changedFiles, renamedFrom, pathLimit = DEFAULT_PATH_LIMIT }) {
  const paths =
    changedFiles !== undefined && renamedFrom !== undefined && renamedFrom.size > 0
      ? [...changedFiles, ...renamedFrom.values()]
      : changedFiles;
  const patterns = strings(filters["paths-ignore"], []);
  if (!paths || paths.length === 0 || patterns.length === 0 || patterns.some((pattern) => pattern.startsWith("!"))) {
    return "undetermined";
  }
  // Positive globs cannot undo a known match. For the opposite proof, every pattern must miss.
  if (paths.every((path) => patterns.some((pattern) => matchSafePathPattern(path, pattern) === true))) {
    return "never";
  }
  /** @param {string} path */
  const outside = (path) => patterns.every((pattern) => matchSafePathPattern(path, pattern) === false);
  // Above the limit we cannot assume REST and Actions order files alike. A rename
  // counts once and must agree on both names before we insist on a run.
  if (
    branch === true &&
    changedFiles !== undefined &&
    changedFiles.length <= pathLimit &&
    changedFiles.some((path) => {
      if (!outside(path)) {
        return false;
      }
      const previous = renamedFrom?.get(path);
      return previous === undefined || outside(previous);
    })
  ) {
    return "always";
  }
  return "undetermined";
}

/**
 * @param {Record<string, unknown>} filters
 * @param {string} baseRef
 * @param {WorkflowDiff} diff
 * @returns {WorkflowTriggerResult}
 */
function classifyEvent(filters, baseRef, diff) {
  if (!strings(filters["types"], DEFAULT_TYPES).includes("synchronize")) {
    return "never";
  }
  const branch = branchMatches(filters, baseRef);
  if (branch === false) {
    return "never";
  }
  if ("paths-ignore" in filters) {
    return classifyPathsIgnore(filters, branch, diff);
  }
  if ("paths" in filters) {
    return classifyPaths(filters, branch, diff);
  }
  return branch === true ? "always" : "filtered";
}

/**
 * @param {Record<string, unknown>} filters
 * @param {boolean | null} branch
 * @param {WorkflowDiff} diff
 * @returns {WorkflowTriggerResult}
 */
function classifyPaths(filters, branch, { changedFiles, renamedFrom, pathLimit = DEFAULT_PATH_LIMIT }) {
  const patterns = strings(filters["paths"], []);
  if (changedFiles === undefined || patterns.length === 0) {
    return "filtered";
  }
  const paths =
    renamedFrom !== undefined && renamedFrom.size > 0 ? [...changedFiles, ...renamedFrom.values()] : changedFiles;
  if (
    branch === true &&
    changedFiles.length <= pathLimit &&
    !patterns.some((pattern) => pattern.startsWith("!")) &&
    paths.some((path) => patterns.some((pattern) => matchSafePathPattern(path, pattern) === true))
  ) {
    return "always";
  }
  if (paths.every((path) => patterns.every((pattern) => matchSafePathPattern(path, pattern) === false))) {
    return "never";
  }
  return "filtered";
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
 * @param {{ text: string | null, event: string }} file The revision and event to examine.
 * @param {string} baseRef Pull request base branch.
 * @param {WorkflowDiff | { changedFiles: null }} [diff] Complete PR diff, or null files when the diff is unavailable.
 * @returns {WorkflowTriggerResult}
 */
export function classifyWorkflow({ text, event }, baseRef, diff = {}) {
  if (text === null) {
    return "unreadable";
  }
  try {
    const on = readOn(text, event);
    return on.has(event)
      ? classifyEvent(on.get(event) ?? {}, baseRef, diff.changedFiles === null ? {} : diff)
      : "never";
  } catch (error) {
    if (error instanceof Unreadable) {
      return "unreadable";
    }
    throw error;
  }
}

/**
 * @param {unknown} value
 * @param {string[]} fallback
 * @returns {string[]}
 */
function strings(value, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((item) => typeof item === "string")) {
    throw new Unreadable("filter is not a list of strings");
  }
  return list.filter((item) => typeof item === "string");
}

/**
 * @param {YamlValue} on
 * @returns {Map<string, Record<string, unknown> | null>}
 */
function eventsOf(on) {
  if (typeof on === "string") {
    return new Map([[on, null]]);
  }
  if (Array.isArray(on)) {
    return new Map(strings(on, []).map((event) => [event, null]));
  }
  if (on === null) {
    throw new Unreadable("empty on");
  }
  return new Map(Object.entries(on).map(([event, filters]) => [event, filtersOf(event, filters)]));
}

/**
 * @param {string} event
 * @param {YamlValue} filters
 * @returns {Record<string, unknown> | null}
 */
function filtersOf(event, filters) {
  if (filters !== null && !isRecord(filters)) {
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
/** @param {string} text */
const isItem = (text) => /^-(\s|$)/.test(text);
/** @param {string} text */
const isFlowCollection = (text) => text[0] === "[" || text[0] === "{";

/**
 * @param {string} text
 * @returns {YamlLine[]}
 */
function tokenizeOnLines(text) {
  /** @type {YamlLine[]} */
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trimEnd();
    if (line.trim().length === 0) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    lines.push({ indent, text: line.slice(indent), tab: line.slice(0, indent).includes("\t") });
  }
  return lines;
}

/**
 * @param {string} text
 * @param {string} selectedEvent
 * @returns {Map<string, Record<string, unknown> | null>}
 */
function readOn(text, selectedEvent) {
  const lines = tokenizeOnLines(text);
  const start = lines.findIndex(({ indent, text: lineText }) => indent === 0 && /^(?:on|"on"|'on')\s*:/.test(lineText));
  if (start === -1) {
    throw new Unreadable("no on key");
  }
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (!line || (line.indent === 0 && !isItem(line.text))) {
      break;
    }
    end++;
  }
  const section = lines.slice(start, end);
  // A tab elsewhere in the file, such as in a job's script, does not change the triggers.
  if (section.some((line) => line.tab)) {
    throw new Unreadable("tab indentation");
  }
  const first = section[0];
  if (!first) {
    throw new Unreadable("no on key");
  }
  const rest = first.text.replace(/^[^:]*:/, "").trim();
  const second = section[1];
  if (rest !== "" || second === undefined || isItem(second.text) || isFlowCollection(second.text)) {
    const [value, next] = mappingValue(section, 0, rest);
    if (next !== section.length) {
      throw new Unreadable("unexpected indentation");
    }
    return eventsOf(value);
  }
  return parseOnEvents(section, second.indent, selectedEvent);
}

/**
 * @param {readonly YamlLine[]} section
 * @param {number} indent
 * @param {string} selectedEvent
 * @returns {Map<string, Record<string, unknown> | null>}
 */
function parseOnEvents(section, indent, selectedEvent) {
  /** @type {Map<string, Record<string, unknown> | null>} */
  const events = new Map();
  for (let index = 1; index < section.length;) {
    const line = section[index];
    if (!line) {
      break;
    }
    const entry = line.indent === indent ? KEY.exec(line.text) : null;
    if (!entry || entry[1] === undefined) {
      throw new Unreadable(`unsupported line: ${line.text}`);
    }
    const event = scalar(entry[1]);
    if (typeof event !== "string") {
      throw new Unreadable(`unsupported event key: ${line.text}`);
    }
    if (event === selectedEvent) {
      /** @type {YamlValue} */
      let value;
      [value, index] = mappingValue(section, index, (entry[2] ?? "").trim());
      events.set(event, filtersOf(event, value));
    } else {
      events.set(event, null);
      index++;
      while (index < section.length) {
        const nextLine = section[index];
        if (!nextLine || (nextLine.indent <= indent && !(nextLine.indent === indent && isItem(nextLine.text)))) {
          break;
        }
        index++;
      }
    }
  }
  return events;
}

/**
 * @param {string} line
 * @returns {string}
 */
function stripComment(line) {
  /** @type {string | null} */
  let quote = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
}

/**
 * Value of the mapping entry or sequence item on lines[at], whose text after
 * the key or dash is `rest`. Returns [value, index of the next sibling line].
 *
 * @param {readonly YamlLine[]} lines
 * @param {number} at
 * @param {string} rest
 * @returns {[YamlValue, number]}
 */
function mappingValue(lines, at, rest) {
  const current = lines[at];
  if (!current) {
    throw new Unreadable("unexpected end of YAML");
  }
  let next = at + 1;
  if (rest === "") {
    const child = lines[next];
    // YAML lets a sequence under a mapping key start at the key's own indentation.
    const nested =
      child !== undefined &&
      (child.indent > current.indent ||
        (child.indent === current.indent && isItem(child.text) && !isItem(current.text)));
    if (!nested) {
      return [null, next];
    }
    if (isFlowCollection(child.text)) {
      return mappingValue(lines, next, child.text);
    }
    return block(lines, next);
  }
  let combined = rest;
  if (isFlowCollection(combined)) {
    // A flow collection may continue on the following lines.
    while (!balanced(combined) && next < lines.length) {
      const nextLine = lines[next];
      if (!nextLine) {
        break;
      }
      combined += ` ${nextLine.text}`;
      next++;
    }
  }
  return [flow(combined), next];
}

/**
 * @param {readonly YamlLine[]} lines
 * @param {number} at
 * @returns {[YamlValue, number]}
 */
function block(lines, at) {
  const first = lines[at];
  if (!first) {
    throw new Unreadable("unexpected end of block");
  }
  const indent = first.indent;
  const sequence = isItem(first.text);
  /** @type {YamlValue[]} */
  const items = [];
  /** @type {YamlObject} */
  const mapping = {};
  let index = at;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent) {
      break;
    }
    if (sequence) {
      if (!isItem(line.text)) {
        break;
      }
      /** @type {YamlValue} */
      let value;
      [value, index] = mappingValue(lines, index, line.text.slice(1).trim());
      items.push(value);
    } else {
      index = parseBlockMappingEntry(lines, index, line.text, mapping);
    }
  }
  const after = lines[index];
  if (after !== undefined && after.indent > indent) {
    throw new Unreadable("unexpected indentation");
  }
  return [sequence ? items : mapping, index];
}

/**
 * @param {readonly YamlLine[]} lines
 * @param {number} index
 * @param {string} text
 * @param {YamlObject} mapping
 * @returns {number}
 */
function parseBlockMappingEntry(lines, index, text, mapping) {
  const entry = KEY.exec(text);
  if (!entry || entry[1] === undefined) {
    throw new Unreadable(`unsupported line: ${text}`);
  }
  const key = scalar(entry[1]);
  if (typeof key !== "string") {
    throw new Unreadable(`unsupported key: ${text}`);
  }
  const rest = (entry[2] ?? "").trim();
  // A list's anchor names it for reuse elsewhere; reading it here needs no alias resolution.
  const anchored = (key === "paths" || key === "paths-ignore") && /^&[\w-]+$/.test(rest);
  const [value, nextIndex] = mappingValue(lines, index, anchored ? "" : rest);
  if (anchored && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) {
    throw new Unreadable(`expected an anchored ${key} list`);
  }
  mapping[key] = value;
  return nextIndex;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function balanced(text) {
  let depth = 0;
  /** @type {string | null} */
  let quote = null;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[" || char === "{") {
      depth++;
    } else if (char === "]" || char === "}") {
      depth--;
    }
  }
  return depth === 0 && quote === null;
}

/**
 * @param {string} text
 * @returns {YamlValue}
 */
function flow(text) {
  let position = 0;
  const skip = () => {
    while (text[position] === " ") {
      position++;
    }
  };
  /**
   * @param {string} stops
   * @returns {string | null}
   */
  const token = (stops) => {
    skip();
    const start = position;
    const current = text[position];
    const quote = current === '"' || current === "'" ? current : null;
    if (quote !== null) {
      position = text.indexOf(quote, start + 1) + 1;
      if (position === 0) {
        throw new Unreadable("unterminated quote");
      }
    } else {
      while (position < text.length && !stops.includes(text[position] ?? "")) {
        position++;
      }
    }
    return scalar(text.slice(start, position).trim());
  };
  /**
   * @returns {YamlValue[]}
   */
  const readSequence = () => {
    position++;
    /** @type {YamlValue[]} */
    const items = [];
    skip();
    while (text[position] !== "]") {
      if (position >= text.length) {
        throw new Unreadable("unterminated sequence");
      }
      items.push(value(",]"));
      skip();
      if (text[position] === ",") {
        position++;
      }
      skip();
    }
    position++;
    return items;
  };
  /**
   * @returns {YamlObject}
   */
  const readMapping = () => {
    position++;
    /** @type {YamlObject} */
    const entries = {};
    skip();
    while (text[position] !== "}") {
      if (position >= text.length) {
        throw new Unreadable("unterminated mapping");
      }
      const key = token(":,}");
      if (typeof key !== "string") {
        throw new Unreadable(`unsupported mapping key in ${text}`);
      }
      skip();
      if (text[position] === ":") {
        position++;
        entries[key] = value(",}");
      } else {
        entries[key] = null;
      }
      skip();
      if (text[position] === ",") {
        position++;
      }
      skip();
    }
    position++;
    return entries;
  };
  /**
   * @param {string} stops
   * @returns {YamlValue}
   */
  const value = (stops) => {
    skip();
    if (text[position] === "[") {
      return readSequence();
    }
    if (text[position] === "{") {
      return readMapping();
    }
    return token(stops);
  };
  const result = value("");
  skip();
  if (position !== text.length) {
    throw new Unreadable(`unsupported value: ${text}`);
  }
  return result;
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function scalar(text) {
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) {
    return text.slice(1, -1);
  }
  if (/^[&*!|>'"%@`]|:(\s|$)|\s#/.test(text)) {
    throw new Unreadable(`unsupported scalar: ${text}`);
  }
  return text === "" || text === "~" || text === "null" ? null : text;
}
