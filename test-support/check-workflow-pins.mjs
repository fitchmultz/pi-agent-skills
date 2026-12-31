import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { isRecord } from "./source-files.mjs";

const SHA_PIN = /^[^\s@]+@([0-9a-f]{40})$/u;
const DIGEST_PIN = /^[^\s@]+@sha256:[0-9a-f]{64}$/u;

/**
 * @param {unknown} uses
 * @param {string} location
 * @returns {string | undefined}
 */
function checkUses(uses, location) {
  if (typeof uses !== "string" || uses.startsWith("./")) {
    return;
  }
  if (uses.startsWith("docker://")) {
    checkImage(uses.slice("docker://".length), location);
    return;
  }
  const match = SHA_PIN.exec(uses);
  if (match === null) {
    console.error(`${location}: pin ${uses} to a 40-character commit SHA.`);
    process.exitCode = 1;
    return;
  }
  return match[1];
}

/**
 * @param {Record<string, unknown>} job
 * @param {string | undefined} workflowSha
 * @param {string} location
 */
function checkAutomationRef(job, workflowSha, location) {
  const inputs = job["with"];
  if (!isRecord(inputs) || !Object.hasOwn(inputs, "automation-ref")) {
    return;
  }
  const automationRef = inputs["automation-ref"];
  if (typeof automationRef !== "string" || workflowSha === undefined || automationRef !== workflowSha) {
    console.error(`${location}.with.automation-ref: must match the pinned workflow commit SHA.`);
    process.exitCode = 1;
  }
}

/**
 * @param {unknown} container
 * @param {string} location
 */
function checkImage(container, location) {
  const image = isRecord(container) ? container["image"] : container;
  if (typeof image === "string" && !DIGEST_PIN.test(image)) {
    console.error(`${location}: pin ${image} to a SHA-256 image digest.`);
    process.exitCode = 1;
  }
}

for (const file of process.argv.slice(2)) {
  /** @type {unknown} */
  const workflow = parse(readFileSync(file, "utf8"));
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    continue; // actionlint reports structural errors before this check runs.
  }
  for (const [id, job] of Object.entries(workflow["jobs"])) {
    if (!isRecord(job)) {
      continue;
    }
    const location = `${file}: jobs.${id}`;
    const workflowSha = checkUses(job["uses"], `${location}.uses`);
    checkAutomationRef(job, workflowSha, location);
    checkImage(job["container"], `${location}.container`);
    if (isRecord(job["services"])) {
      for (const [name, image] of Object.entries(job["services"])) {
        checkImage(image, `${location}.services.${name}`);
      }
    }
    if (Array.isArray(job["steps"])) {
      job["steps"].forEach((/** @type {unknown} */ step, index) => {
        if (isRecord(step)) {
          checkUses(step["uses"], `${location}.steps[${String(index)}].uses`);
        }
      });
    }
  }
}
