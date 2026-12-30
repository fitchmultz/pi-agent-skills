import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { isRecord } from "./source-files.mjs";

const SHA_PIN = /@[0-9a-f]{40}$/u;
const DIGEST_PIN = /@sha256:[0-9a-f]{64}$/u;
const FIRST_PARTY_WORKFLOW = /^fitchmultz\/\.github\/\.github\/workflows\/[^/@]+\.(?:yml|yaml)@main$/u;

/**
 * @param {unknown} permissions
 * @returns {boolean}
 */
function readOnly(permissions) {
  return (
    permissions === "read-all" ||
    (isRecord(permissions) &&
      Object.entries(permissions).every(
        ([scope, access]) => access === "none" || (scope !== "id-token" && access === "read"),
      ))
  );
}

/**
 * @param {unknown} workflowPermissions
 * @param {Record<string, unknown>} job
 * @returns {boolean}
 */
function allowsFirstPartyMain(workflowPermissions, job) {
  const jobPermissions = job["permissions"];
  return (
    !Object.hasOwn(job, "secrets") &&
    (workflowPermissions === undefined || readOnly(workflowPermissions)) &&
    readOnly(jobPermissions === undefined ? workflowPermissions : jobPermissions)
  );
}

/**
 * @param {unknown} uses
 * @param {string} location
 * @param {boolean} allowFirstPartyMain
 */
function checkUses(uses, location, allowFirstPartyMain) {
  if (typeof uses !== "string" || uses.startsWith("./")) {
    return;
  }
  if (uses.startsWith("docker://")) {
    checkImage(uses, location);
  } else if (!SHA_PIN.test(uses) && !(allowFirstPartyMain && FIRST_PARTY_WORKFLOW.test(uses))) {
    console.error(`${location}: pin ${uses} to a 40-character commit SHA.`);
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
    checkUses(job["uses"], `${location}.uses`, allowsFirstPartyMain(workflow["permissions"], job));
    checkImage(job["container"], `${location}.container`);
    if (isRecord(job["services"])) {
      for (const [name, image] of Object.entries(job["services"])) {
        checkImage(image, `${location}.services.${name}`);
      }
    }
    if (Array.isArray(job["steps"])) {
      job["steps"].forEach((/** @type {unknown} */ step, index) => {
        if (isRecord(step)) {
          checkUses(step["uses"], `${location}.steps[${String(index)}].uses`, false);
        }
      });
    }
  }
}
