import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHost, zeroUsage } from "../../evals/runtime.mjs";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

/**
 * @import { AssistantMessage, Context, JsonObject } from "@earendil-works/pi-ai"
 * @typedef {Pick<AssistantMessage, "content"> & { stopReason: "stop" | "length" | "toolUse" }} Reply
 * @typedef {Reply | { stopReason: "error", errorMessage: string, content: AssistantMessage["content"] } | { waitForAbort: true }} Step
 * @typedef {Pick<typeof import("@earendil-works/pi-ai"), "createAssistantMessageEventStream" | "lazyStream">} StreamHelpers
 */

/**
 * @template T
 * @param {T | null | undefined} value
 * @returns {T}
 */
export function required(value) {
  assert(value !== undefined && value !== null);
  return value;
}

/**
 * @param {unknown} value
 * @returns {asserts value is StreamHelpers}
 */
function assertStreamHelpers(value) {
  assert(isRecord(value));
  assert.equal(typeof value["createAssistantMessageEventStream"], "function");
  assert.equal(typeof value["lazyStream"], "function");
}

/** @param {string} sdk */
async function streamHelpers(sdk) {
  const path = required(findPackageJSON("@earendil-works/pi-ai", pathToFileURL(sdk)));
  const manifest = parseJson(await readFile(path, "utf8"));
  assert(isRecord(manifest) && isRecord(manifest["exports"]));
  const entry = manifest["exports"]["."];
  assert(isRecord(entry) && typeof entry["import"] === "string");
  /** @type {unknown} */
  const helpers = await import(new URL(entry["import"], pathToFileURL(path)).href);
  assertStreamHelpers(helpers);
  return helpers;
}

export const skillsDir = fileURLToPath(new URL("../../skills", import.meta.url));
/**
 * @param {string} name
 * @param {JsonObject} args
 * @returns {Reply}
 */
export const call = (name, args) => ({
  content: [{ type: "toolCall", id: randomUUID(), name, arguments: args }],
  stopReason: "toolUse",
});
/**
 * @param {string} text
 * @returns {Reply}
 */
export const answer = (text) => ({ content: [{ type: "text", text }], stopReason: "stop" });

/**
 * @param {import("node:test").TestContext} t
 * @param {Step[] | ((host: import("../../evals/runtime.mjs").EvalHost) => Step[])} steps
 * @param {string} [inheritedPackageDir]
 */
export async function scriptedHost(t, steps, inheritedPackageDir) {
  const workspace = await mkdtempDisposable(join(tmpdir(), "pi-eval-test-"));
  t.after(() => workspace.remove());
  const previousPackageDir = process.env["PI_PACKAGE_DIR"];
  if (inheritedPackageDir !== undefined) {
    process.env["PI_PACKAGE_DIR"] = inheritedPackageDir;
  }
  t.after(() => {
    if (previousPackageDir === undefined) {
      delete process.env["PI_PACKAGE_DIR"];
    } else {
      process.env["PI_PACKAGE_DIR"] = previousPackageDir;
    }
  });
  const host = await createHost({
    provider: "openai",
    modelId: "gpt-6.2-astra",
    authPath: join(workspace.path, "auth.json"),
  });
  const pending = (typeof steps === "function" ? steps(host) : steps).values();
  await host.modelRuntime.setRuntimeApiKey("openai", "fixture-key-never-sent");
  const { createAssistantMessageEventStream, lazyStream } = await streamHelpers(host.identity.sdk);
  /** @type {Context[]} */
  const contexts = [];
  /** @type {typeof host.modelRuntime.streamSimple} */
  const streamSimple = (model, context, options) => {
    contexts.push(structuredClone(context));
    const signal = options?.signal;
    if (signal?.aborted === true) {
      return lazyStream(model, async () => {
        signal.throwIfAborted();
        assert.fail("Expected an aborted signal");
      });
    }
    const stream = createAssistantMessageEventStream();
    /** @type {AssistantMessage} */
    const message = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: zeroUsage,
      stopReason: "pending",
      timestamp: Date.now(),
    };
    /** @param {{ stopReason: "error" | "aborted", errorMessage: string }} error */
    const fail = (error) => stream.push({ type: "error", reason: error.stopReason, error: { ...message, ...error } });
    const abort = () => fail({ stopReason: "aborted", errorMessage: "Fixture aborted" });
    async function emit() {
      if (signal?.aborted === true) {
        abort();
        return;
      }
      await options?.onPayload?.({ model: model.id, tools: [] }, model);
      const step = pending.next().value;
      assert(step, "Unexpected provider request");
      if ("waitForAbort" in step) {
        required(signal).addEventListener("abort", abort, { once: true });
        return;
      }
      Object.assign(message, step);
      stream.push({ type: "start", partial: message });
      if (step.stopReason === "error") {
        fail(step);
      } else {
        stream.push({ type: "done", reason: step.stopReason, message });
      }
    }
    queueMicrotask(() => {
      emit().catch(
        /** @param {unknown} error */ (error) => {
          fail({ stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error) });
        },
      );
    });
    return stream;
  };
  t.mock.method(host.modelRuntime, "streamSimple", streamSimple);
  return { host, contexts };
}
