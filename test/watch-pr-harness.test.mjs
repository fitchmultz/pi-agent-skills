import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { RUN_ID, RUN_URL, finishedPoll, makeRun, watchRun, watchWithCli } from "./fixtures/watch-run.mjs";
import { createWatchRunResponder } from "./fixtures/watch-run-gh.mjs";

function hostMethods() {
  return [
    Object.getOwnPropertyDescriptor(Date, "now"),
    Object.getOwnPropertyDescriptor(performance, "now"),
    Object.getOwnPropertyDescriptor(process.stdout, "write"),
  ];
}

nodeTest("one watch can time out without advancing another watch or capturing its result", async () => {
  const original = hostMethods();
  /** @type {PromiseWithResolvers<void>} */
  const entered = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  const pending = { run: makeRun({ status: "in_progress", conclusion: null }) };
  const respond = createWatchRunResponder({ runId: RUN_ID, polls: [pending, finishedPoll()] });
  const first = watchWithCli([RUN_URL, "--interval", "10", "--timeout", "11"], {
    accept: () => true,
    async invoke(_command, argv) {
      if (argv[0] === "auth") {
        return { code: 1 };
      }
      entered.resolve();
      await release.promise;
      return respond(argv);
    },
  });
  try {
    await Promise.race([entered.promise, first.then(({ out, err }) => assert.fail(out + err))]);
    const second = await watchRun([pending], { args: [RUN_URL, "--timeout", "15"] });
    assert.equal(second.code, 8, second.out + second.err);
    assert.match(second.out, /^TIMEOUT:/m);
    assert.doesNotMatch(second.out, /^PASSED/m);
  } finally {
    release.resolve();
    await first;
  }
  const result = await first;
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /^PASSED/m);
  assert.doesNotMatch(result.out, /^TIMEOUT:/m);
  assert.deepEqual(hostMethods(), original);
});

nodeTest("CLI startup time cannot consume the virtual deadline between two polls", async () => {
  const pending = { run: makeRun({ status: "in_progress", conclusion: null }) };
  const result = await watchRun([pending, finishedPoll()], {
    args: [RUN_URL, "--interval", "10", "--timeout", "10.001"],
    subprocess: true,
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.match(result.out, /^PASSED/m);
});
