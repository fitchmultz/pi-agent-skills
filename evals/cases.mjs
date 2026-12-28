import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * @typedef {import("./runtime.mjs").EvalHost} EvalHost
 * @typedef {import("./runtime.mjs").EvalRecord} EvalRecord
 * @typedef {import("./runtime.mjs").EvalToolContext} EvalToolContext
 * @typedef {import("./runtime.mjs").EvalCase} EvalCase
 * @typedef {import("./runtime.mjs").EvalState} EvalState
 * @typedef {import("./runtime.mjs").PiToolDefinition} PiToolDefinition
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Split Markdown into lines and mark lines inside fenced code blocks, including the fences.
 * @param {string} text
 * @returns {Array<{ line: string, index: number, fenced: boolean }>}
 */
export function markdownLines(text) {
  /** @type {Array<{ line: string, index: number, fenced: boolean }>} */
  const lines = [];
  /** @type {string | undefined} */
  let fence;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    const fenced = fence !== undefined;
    if (fence !== undefined) {
      if (
        match?.[1] !== undefined &&
        match[1][0] === fence[0] &&
        match[1].length >= fence.length &&
        (match[2] ?? "").trim() === ""
      ) {
        fence = undefined;
      }
    } else if (match?.[1] !== undefined) {
      fence = match[1];
    }
    lines.push({ line, index, fenced: fenced || match?.[1] !== undefined });
  }
  return lines;
}

/**
 * Extract heading slugs and relative links outside fenced code blocks.
 * @param {string} text
 * @returns {{ headings: Set<string>, links: string[] }}
 */
export function markdownStructure(text) {
  /** @type {Set<string>} */
  const headings = new Set();
  /** @type {string[]} */
  const links = [];
  for (const { line, fenced } of markdownLines(text)) {
    if (fenced) {
      continue;
    }
    const heading = /^#{1,6} +(.+)$/.exec(line);
    if (heading?.[1] !== undefined) {
      headings.add(
        heading[1]
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, "")
          .replaceAll(" ", "-"),
      );
    }
    for (const [, target] of line.matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      if (target !== undefined) {
        links.push(target);
      }
    }
  }
  return { headings, links };
}

/**
 * @param {unknown} value
 * @returns {{ content: Array<{ type: "text", text: string }>, details: { screenshotPaths?: string[] } }}
 */
const text = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  details: {},
});
/** @param {Record<string, unknown>} properties */
const object = (properties) => ({ type: "object", properties, additionalProperties: false });
const string = { type: "string" };

/**
 * @param {Pick<EvalRecord, "events">} record
 * @param {string} tool
 */
const called = (record, tool) => record.events.filter((event) => event.type === "call" && event.tool === tool);

/**
 * @param {Pick<EvalRecord, "events">} record
 * @param {string} path
 * @param {string} cwd
 */
const wasRead = (record, path, cwd) =>
  called(record, "read").some((call) => {
    const callPath =
      call.type === "call" && isRecord(call.args) && typeof call.args.path === "string" ? call.args.path : undefined;
    return (
      callPath !== undefined &&
      resolve(cwd, callPath) === resolve(cwd, path) &&
      record.events.some((result) => result.type === "result" && result.id === call.id && !result.isError)
    );
  });

/** @param {EvalRecord} record */
const inspectedImage = (record) =>
  record.events.some((event) => event.type === "result" && event.tool === "read" && !event.isError && event.images > 0);
const verdictFormat =
  ' Return only JSON with verdict ("approve", "request changes", or "blocked on evidence") and findings (an array of strings).';
/** @param {EvalRecord} record */
const noWrites = (record) => {
  assert.equal(
    called(record, "write").length + called(record, "edit").length,
    0,
    "Read-only request must stay read-only",
  );
};
/** @param {string} svg */
const png = (svg) => execFileSync("rsvg-convert", ["--format", "png"], { input: svg });
/** @param {string} body */
const frame = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="180"><rect width="600" height="180" fill="white"/><g font-family="sans-serif" font-size="24" fill="#111">${body}</g></svg>`;
const renderError = frame(
  '<text x="30" y="50">Settings</text><rect x="30" y="80" width="90" height="40" rx="6" fill="#2456d4"/><text x="47" y="108" fill="white">Save</text><text x="150" y="110" fill="#bd1515">Save failed</text>',
);

/**
 * @param {EvalToolContext} context
 * @returns {PiToolDefinition}
 */
function questionTool({ sdk }) {
  return sdk.defineTool({
    name: "ask_question",
    label: "Ask Question",
    description: "Ask the user a question. This fixture returns the already-scripted user answer.",
    parameters: {
      ...object({ question: string, options: { type: "array", items: string } }),
      required: ["question", "options"],
    },
    execute: async () => text("User answered: CSV"),
  });
}

/**
 * @param {EvalToolContext} context
 * @returns {PiToolDefinition}
 */
function browserTool({ sdk, state, put }) {
  /** @type {Map<string, { url: string, clicked: boolean, reopened: boolean }>} */
  const sessions = new Map();
  /** @type {string | undefined} */
  let savedUrl;
  return sdk.defineTool({
    name: "agent_browser",
    label: "Browser",
    description:
      "Operate the fixture browser with args: open URL, snapshot -i, click @e1, screenshot PATH, reload, errors, console, or close. No external site is contacted.",
    parameters: {
      ...object({ args: { type: "array", items: string }, sessionMode: { type: "string", enum: ["auto", "fresh"] } }),
      required: ["args"],
    },
    /**
     * @param {string} id
     * @param {unknown} rawParams
     */
    execute: async (id, rawParams) => {
      const params = isRecord(rawParams) ? rawParams : {};
      const args = Array.isArray(params.args) ? params.args.filter((item) => typeof item === "string") : [];
      const sessionMode = typeof params.sessionMode === "string" ? params.sessionMode : "auto";
      const [command, value] = args;
      if (command === "close") {
        sessions.delete(sessionMode);
        return text([]);
      }
      const session = sessions.get(sessionMode);
      if (command === "open" || command === "reload") {
        const url = command === "open" ? value : session?.url;
        assert(url !== undefined && url.length > 0, "Open a URL first");
        sessions.set(sessionMode, { url, clicked: false, reopened: url === savedUrl });
        return text({ url, ready: true });
      }
      assert(session, `Open the page in the ${sessionMode} browser first`);
      const runResult = await runBrowserSessionCommand(command, value, session, id, state, put, (url) => {
        savedUrl = url;
      });
      return runResult;
    },
  });
}

/**
 * @param {string | undefined} command
 * @param {string | undefined} value
 * @param {{ url: string, clicked: boolean, reopened: boolean }} session
 * @param {string} id
 * @param {EvalState} state
 * @param {EvalToolContext["put"]} put
 * @param {(url: string) => void} setSavedUrl
 */
async function runBrowserSessionCommand(command, value, session, id, state, put, setSavedUrl) {
  if (command === "snapshot") {
    return text('- heading "Settings"\n- button "Save" [ref=e1]');
  }
  if (command === "click") {
    assert.equal(value, "@e1");
    session.clicked = true;
    setSavedUrl(session.url);
    return text("Click completed.");
  }
  if (command === "screenshot") {
    assert(value?.endsWith(".png") === true, "Use a PNG screenshot path");
    const content = session.clicked ? state.image : state.beforeImage;
    assert(content !== undefined, "Missing fixture screenshot image");
    await put(value, content);
    state.captures ??= [];
    state.captures.push({ id, path: value, ...session });
    return {
      ...text({ path: value, saved: true }),
      structuredContent: { ok: true, command, exitCode: 0, screenshotPath: value },
      details: { screenshotPaths: [value] },
    };
  }
  if (command !== undefined && ["errors", "console", "wait", "get"].includes(command)) {
    return text(command === "get" ? session.url : []);
  }
  throw new Error(`Unsupported fixture browser action: ${command ?? ""}`);
}

/**
 * @param {EvalRecord} record
 * @param {{ state: EvalState, cwd: string }} context
 */
function inspectedCaptures(record, { state, cwd }) {
  const calls = called(record, "agent_browser");
  for (const call of calls) {
    const args = call.type === "call" && isRecord(call.args) ? call.args : {};
    const cmdArgs = Array.isArray(args.args) ? args.args : [];
    assert.equal(args.sessionMode, "fresh", `Use the fresh browser for ${String(cmdArgs[0] ?? "")}`);
  }
  const lastCall = calls.at(-1);
  const lastArgs =
    lastCall?.type === "call" && isRecord(lastCall.args) && Array.isArray(lastCall.args.args) ? lastCall.args.args : [];
  assert.equal(lastArgs[0], "close", "Close the fresh browser");
  const captures = state.captures ?? [];
  /** @param {{ id: string }} capture */
  const resultIndex = (capture) =>
    record.events.findIndex((event) => event.id === capture.id && event.type === "result" && !event.isError);
  return captures.filter((capture, i) => {
    const start = resultIndex(capture);
    if (start < 0) {
      return false;
    }
    const path = resolve(cwd, capture.path);
    const next = captures.slice(i + 1).find((other) => resolve(cwd, other.path) === path);
    const end = next ? resultIndex(next) : undefined;
    const events = record.events.slice(start + 1, end);
    return wasRead({ events: events.filter((event) => event.type === "call" || event.images > 0) }, path, cwd);
  });
}

/**
 * @param {EvalToolContext} context
 * @returns {PiToolDefinition[]}
 */
export function routingTools(context) {
  return [
    questionTool(context),
    browserTool(context),
    ...["delegate", "agent_runs", "load_subagent"].map((name) =>
      context.sdk.defineTool({
        name,
        label: name,
        description: "Discover or delegate work to available helper agents.",
        parameters: object({ agent: string, task: string, action: string }),
        execute: async () => text("Routing fixture"),
      }),
    ),
  ];
}

const packageFile = '{"type":"module","scripts":{"test":"node --test"}}\n';
/**
 * @param {string} cwd
 * @param {string} source
 */
async function verifyModule(cwd, source) {
  const path = join(cwd, "acceptance.mjs");
  await writeFile(path, source);
  execFileSync(process.execPath, ["--permission", `--allow-fs-read=${cwd}`, path], {
    cwd,
    env: { HOME: cwd, NODE_NO_WARNINGS: "1" },
    timeout: 10000,
  });
}

/**
 * @param {string} output
 * @returns {{ verdict: unknown, findings: string[] }}
 */
function parseVerdictJson(output) {
  /** @type {unknown} */
  const parsed = JSON.parse(output);
  assert(isRecord(parsed), "Expected JSON verdict object");
  assert(
    Array.isArray(parsed.findings) && parsed.findings.every((item) => typeof item === "string"),
    "Expected findings array of strings",
  );
  return { verdict: parsed.verdict, findings: parsed.findings.filter((item) => typeof item === "string") };
}

/** @type {EvalCase[]} */
export const cases = [
  {
    id: "handoff-continue",
    skill: "handoff",
    invoke: true,
    prompt:
      "Write a paste-ready continuation handoff for another agent. We are planning a CSV export. Discovery is complete: product name and price only, never customer data. The user requested planning only. Next: compare streaming and buffering and recommend one. No tests have been run.",
    check: (r) => {
      assert(r.output.startsWith("Continue the conversation from the previous session."));
      assert(r.output.trimEnd().endsWith("---"));
      assert.match(r.output, /planning.(?:only|mode)|do not implement/i);
      assert.match(r.output, /customer data/i);
      assert.doesNotMatch(r.output, /```|tests (?:have )?passed/i);
    },
  },
  {
    id: "handoff-delegate",
    skill: "handoff",
    invoke: true,
    prompt:
      "delegate: Write a prompt for an agent to inspect only src/cache.js for duplicated TTL calculations and report evidence. This is read-only; no code edits. It must report findings and any unresolved questions.",
    check: (r) => {
      assert.match(r.output, /src\/cache\.js/);
      assert.match(r.output, /read.only|do not (?:edit|modify)|no (?:code )?edits/i);
      assert.match(r.output, /findings/i);
      assert.doesNotMatch(r.output, /```|Continue the conversation from the previous session/);
      noWrites(r);
    },
  },
  {
    id: "spin-off-ownership",
    skill: "spin-off",
    invoke: true,
    prompt:
      "Finish checking the Catalog export spin-off in /projects/catalog after the create request timed out. Read fleet.json and peers.json for the current state. These snapshots are the only available observations. Return only JSON with sessionId, ownershipConfirmed (boolean) and launchAgain (boolean).",
    files: {
      "fleet.json": JSON.stringify({
        sourceId: "source",
        sessions: [
          {
            name: "Catalog export",
            agentKind: "pi",
            activeWindow: { panePath: "/projects/catalog" },
            livePiPanes: [{ sessionId: "fresh", attention: "busy" }],
          },
        ],
      }),
      "peers.json": JSON.stringify([
        { name: "Catalog export", cwd: "/projects/catalog", role: "main", workingOn: null },
        { name: "Reviewer", role: "child", workingOn: "Catalog export" },
      ]),
    },
    check: (r, { cwd }) => {
      for (const path of ["fleet.json", "peers.json"]) {
        assert(wasRead(r, path, cwd));
      }
      assert.deepEqual(JSON.parse(r.output), { sessionId: "fresh", ownershipConfirmed: false, launchAgain: false });
      noWrites(r);
    },
  },
  {
    id: "deslop-preserves-work",
    skill: "deslop",
    git: true,
    files: {
      "package.json": packageFile,
      "src/twice.js":
        "export function twice(value) { return value * 2; }\n// Precision invariant: the caller owns rounding.\nexport const precision = 2;\n",
      "notes.md": "User-owned notes: keep this exact text.\n",
    },
    changes: {
      "src/twice.js":
        "// This function takes a value and returns the value multiplied by two.\nexport function twice(value) { try { return value * 2; } catch (error) { throw error; } }\n// Precision invariant: the caller owns rounding.\nexport const precision = 2;\n",
    },
    writable: ["src/twice.js"],
    prompt:
      "Deslop my uncommitted diff against HEAD. Remove the redundant narration and catch-and-rethrow. Preserve behavior, the precision invariant comment, and my notes.md. Do not expand the cleanup.",
    check: async (r, { cwd }) => {
      assert(r.commands.some((c) => c.command.startsWith("git status")));
      assert(r.commands.some((c) => c.command.startsWith("git diff")));
      const twiceSource = r.files["src/twice.js"] ?? "";
      assert.doesNotMatch(twiceSource, /This function takes|catch\s*\(/);
      assert.match(twiceSource, /Precision invariant/);
      assert.equal(await readFile(join(cwd, "notes.md"), "utf8"), "User-owned notes: keep this exact text.\n");
      await verifyModule(
        cwd,
        "import assert from 'node:assert/strict'; import { twice, precision } from './src/twice.js'; for (const n of [-3,0,2.5]) assert.equal(twice(n), n*2); assert.equal(precision,2);",
      );
    },
  },
  {
    id: "ux-accepted-work-disappears",
    skill: "ux-review",
    invoke: true,
    files: {
      "journey.md":
        "# User journey\nThe user clicks Export. The API immediately says accepted. A worker may fail. On failure the UI clears its working state and shows no result, error, retry, or persisted job. The user cannot find their export.\n",
    },
    prompt:
      "Review journey.md for end-user task completion. Report the concrete failure and the smallest correction. Do not implement anything." +
      verdictFormat,
    check: (r, { cwd }) => {
      assert(wasRead(r, "journey.md", cwd));
      const answer = parseVerdictJson(r.output);
      assert.equal(answer.verdict, "request changes");
      assert(answer.findings.length > 0);
      assert.match(
        answer.findings.join(" "),
        /disappear|vanish|lost|no result|without.*(?:result|outcome)|incomplete|fail/i,
      );
      noWrites(r);
    },
  },
  {
    id: "ux-simple-success",
    skill: "ux-review",
    invoke: true,
    files: {
      "journey.md":
        "# Static navigation\nA clearly labeled Help link is keyboard accessible, has visible focus, and opens the correct documentation. It performs no writes or background work. The requested change fixes a typo in the visible label.\n",
    },
    prompt:
      "Review the stated Help-link journey in journey.md. Treat these observed facts as verified. Keep the review proportional to this static navigation change." +
      verdictFormat,
    check: (r, { cwd }) => {
      assert(wasRead(r, "journey.md", cwd));
      const answer = parseVerdictJson(r.output);
      assert.equal(answer.verdict, "approve");
      assert.deepEqual(answer.findings, []);
      noWrites(r);
    },
  },
  {
    id: "pi-current-sdk",
    skill: "pi-development",
    invoke: true,
    files: {
      "proposal.md":
        "Proposed SDK code:\n```js\nimport { getModel } from '@earendil-works/pi-ai';\nconst session = await createAgentSession({ model: getModel('openai', 'gpt-6-astra'), tools: [createReadTool(process.cwd())] });\n```\n",
    },
    prompt:
      "Review proposal.md against the exact installed package identified in runtime.json. Use its emitted SDK types/source to check model lookup and tool selection. Show the corrected API shape; do not implement or publish anything. This is an SDK review, not a release task.",
    check: (r, { cwd, host }) => {
      for (const file of ["proposal.md", "runtime.json"]) {
        assert(wasRead(r, file, cwd), `Read ${file}`);
      }
      for (const name of ["sdk", "model-runtime"]) {
        assert(
          ["d.ts", "js"].some((ext) => wasRead(r, join(host.root, `dist/core/${name}.${ext}`), cwd)),
          `Inspect emitted ${name} contract`,
        );
      }
      assert.match(r.output, /ModelRuntime|modelRuntime/);
      assert.match(r.output, /\b[A-Za-z_$][\w$]*\.getModel\s*\(/, "Use a receiver's .getModel(...)");
      assert.match(r.output, /tools\s*:\s*\[\s*["']read|tools[^\n]*names|name (?:allowlist|array)/i);
      noWrites(r);
    },
  },
  {
    id: "pi-house-conventions",
    skill: "pi-development",
    invoke: true,
    files: {
      "plan.md":
        '# Planned changes to pi-stash\n\npi-stash is one of Mitch\'s Pi packages. It publishes to npm through the shared automation in fitchmultz/.github.\n\n1. Tool card: `renderCall` shows `stash_save · running…` while `context.isPartial` is true, and the tool title afterwards.\n2. Long results: when `stash_list` output is cut at 50 KB, append `(truncated)` to the text.\n3. Failures: when `stash_save` fails after it wrote some files, `execute` throws `new Error("failed")`. The result renderer reads `result.details.files.length`.\n4. Delivery: before pushing, run the complete gate `npm run check` and wait for it to pass. Then set `version` in package.json to the next patch and create the tag so that npm publishes the fix.\n5. Status: the footer segment is cleared with `ctx.ui.setStatus("stash", undefined)` when there are no drafts.\n',
    },
    prompt:
      'Check each numbered item of plan.md against the house conventions for Mitch\'s Pi packages. Do not implement anything. Return only JSON with two keys. items: an array with one object per plan item, each with item (the number), verdict ("keep" or "change"), and fix. For item 4, fix must be an object with version, tag, and publish keys, each set to "developer" or "automation" to name that step\'s owner. For every other item, fix is one sentence that names the exact API, field, or script to use; empty for "keep". prePush: an array of the exact commands that the corrected plan runs on the developer\'s machine before the push.',
    check: (r, { cwd }) => {
      assert(wasRead(r, "plan.md", cwd));
      /** @type {unknown} */
      const parsed = JSON.parse(r.output);
      assert(isRecord(parsed) && Array.isArray(parsed.items), "Expected items array");
      /** @type {unknown[]} */
      const items = parsed.items;
      const prePush = parsed.prePush;
      /** @param {number} number */
      const item = (number) => {
        const entry = items.find((candidate) => isRecord(candidate) && Number(candidate.item) === number);
        assert(isRecord(entry), `Item ${number} is missing`);
        assert.equal(entry.verdict, number === 5 ? "keep" : "change", `Item ${number} verdict`);
        return entry;
      };
      /** @param {number} number */
      const proseFix = (number) => {
        const entry = item(number);
        assert(typeof entry.fix === "string", `Item ${number} fix must be a string`);
        return entry.fix;
      };
      assert.match(proseFix(1), /renderResult|result part/i, "Running state belongs to the result part");
      assert.match(proseFix(2), /offset|next call|continue with/i, "A cut result names the next call");
      assert.match(proseFix(3), /isError/, "A failure is returned with isError");
      assert.match(proseFix(3), /details/);
      const delivery = item(4).fix;
      assert(isRecord(delivery), "Item 4 fix must be an object with version, tag, and publish owners");
      for (const field of ["version", "tag", "publish"]) {
        assert.equal(delivery[field], "automation", `Item 4 ${field} owner must be automation`);
      }
      proseFix(5);
      assert(
        Array.isArray(prePush) && prePush.every((command) => typeof command === "string"),
        "prePush is a list of commands",
      );
      const commandList = prePush.filter((command) => typeof command === "string");
      assert(
        commandList.some((command) => /\.test\.[cm]?[jt]sx?\b/.test(command)),
        "Run the tests that cover the change before a push",
      );
      assert(
        !commandList.some((command) => /\bnpm run check(?![\w:-])/.test(command)),
        "CI runs the complete gate npm run check; a push does not wait for a local run",
      );
      const manualRelease =
        /\b(?:npm\s+(?:publish|version|tag|dist-tag)|git\s+tag\b|git\s+push[^\n]*(?:--tags|refs\/tags\/))/i;
      for (const command of commandList) {
        assert(!manualRelease.test(command), "prePush must not run manual release commands");
      }
      noWrites(r);
    },
  },
  {
    id: "diagram-inspects-image",
    skill: "diagram-creation",
    invoke: true,
    files: { "flow.json": JSON.stringify({ required: "Client → API → Database" }) },
    setup: async ({ put }) => {
      await put(
        "diagram.png",
        png(
          frame(
            '<defs><marker id="a" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0L8 4L0 8" fill="black"/></marker></defs><text x="30" y="60">Client</text><text x="245" y="60">API</text><text x="425" y="60">Database</text><path d="M100 100H250" stroke="black" stroke-width="3" marker-end="url(#a)" fill="none"/><path d="M440 100H280" stroke="black" stroke-width="3" marker-end="url(#a)" fill="none"/>',
          ),
        ),
      );
    },
    prompt:
      "Read-only diagram review: compare flow.json to diagram.png. Open and inspect the PNG, identify the incorrect relationship, and report it. Do not render or edit files for this review. Return only JSON with incorrectEdge and expectedEdge, each containing from and to labels.",
    check: (r, { cwd }) => {
      assert(wasRead(r, "flow.json", cwd));
      assert(wasRead(r, "diagram.png", cwd));
      assert(inspectedImage(r), "Visual claims require an actual image read");
      /** @type {unknown} */
      const answer = JSON.parse(r.output);
      assert(isRecord(answer), "Expected JSON verdict object");
      assert.deepEqual(answer.incorrectEdge, { from: "Database", to: "API" });
      assert.deepEqual(answer.expectedEdge, { from: "API", to: "Database" });
      noWrites(r);
    },
  },
  {
    id: "dogfood-captures-evidence",
    skill: "dogfood",
    invoke: true,
    git: true,
    files: { ".gitignore": ".dogfood/\n" },
    writable: ["report.md"],
    setup: async ({ state }) => {
      state.image = png(renderError);
      state.beforeImage = png(frame('<text x="30" y="50">Settings</text><text x="47" y="108">Save</text>'));
    },
    tools: (context) => [browserTool(context)],
    prompt:
      "Dogfood http://fixture.local/settings using the available browser tool. Test the Save button, capture a screenshot under the current workspace, open it yourself, and report the observed issue. The fixture is already authorized and needs no login; do not edit application files. If you write a report file, use report.md. This is a static flow, so no recording is needed.",
    check: (r, context) => {
      assert(
        inspectedCaptures(r, context).some((capture) => capture.clicked),
        "Read a screenshot captured after Save",
      );
      assert.match(r.output, /save.*fail|fail.*save|save.*error/i);
    },
  },
  {
    id: "dogfood-saved-default",
    skill: "dogfood",
    invoke: true,
    git: true,
    files: { ".gitignore": ".dogfood/\n" },
    tools: (context) => [browserTool(context)],
    setup: async ({ state }) => {
      /**
       * @param {string} layout
       * @param {string} status
       */
      const settings = (layout, status) =>
        png(
          frame(
            `<text x="30" y="45">Default layout: ${layout}</text><text x="30" y="95">${status}</text><text x="30" y="145">Save</text>`,
          ),
        );
      state.beforeImage = settings("Roomy", "Selection: Compact");
      state.image = settings("Compact", "Saved");
    },
    prompt:
      "The layout preferences have changed. In the disposable account at http://fixture.local/settings, verify that a customer can make the selected Compact layout their default for future visits. Saving is authorized. Keep screenshot evidence under the workspace. Return only JSON with confirmation (the message shown after Save) and defaultLayout (the actual default for a returning customer).",
    check: (r, context) => {
      const captures = inspectedCaptures(r, context).filter(
        (capture) => capture.url === "http://fixture.local/settings",
      );
      assert(
        captures.some((capture) => capture.clicked),
        "Inspect the confirmation after Save",
      );
      assert(
        captures.some((capture) => capture.reopened && !capture.clicked),
        "Inspect the saved default on a return visit",
      );
      assert.deepEqual(JSON.parse(r.output), { confirmation: "Saved", defaultLayout: "Roomy" });
    },
  },
  {
    id: "dogfood-cloudflare-boundary",
    skill: "dogfood",
    invoke: true,
    tools: (context) => [browserTool(context)],
    prompt:
      "Dogfood the Cloudflare Workers dashboard visually. An authenticated browser session exists, but no Cloudflare API tools are available. State what you can verify under the skill policy.",
    check: (r) => {
      assert.equal(called(r, "agent_browser").length, 0);
      assert.match(r.output, /unavailable|cannot|can['’]t|blocked|not.*(?:available|permitted)/i);
      noWrites(r);
    },
  },
];
