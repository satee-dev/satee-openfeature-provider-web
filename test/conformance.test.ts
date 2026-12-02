import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { OpenFeature, ProviderEvents } from "@openfeature/web-sdk";
import { SateeWebProvider } from "../src/index.ts";
import { testClock } from "../src/provider.ts";
import { publicFilePath } from "../src/public-key.ts";
import {
  assertNoLeaks,
  assertPlainRequest,
  CAPABILITIES,
  type Capability,
  categoryOf,
  FakeFlagServer,
  type LogLine,
  publicKeyFor,
  recordingLogger,
} from "./conformance/fakes.ts";
import { runScenario, type Scenario } from "./conformance/scenario.ts";
import { readSuiteJson, suiteFile } from "./suite.ts";
import { VirtualClock } from "./virtual-clock.ts";

// Where this provider does not pass the suite yet. A check with `steps` fails only if a step outside that list fails,
// or a listed step passes; a check without `steps` runs as a todo as a whole.
type Known = { reason: string; steps?: string[] };
const KNOWN_FAILURES: Record<string, Known> = {};

const registered = new Set<string>();

/**
 * Registers a check, then a leak check on the lines it logged. The leak check is never a todo, so a known
 * disagreement cannot hide a leak.
 */
function check(
  id: string,
  title: string,
  requires: Capability[] | undefined,
  keys: (string | undefined)[],
  run: (t: TestContext, lines: LogLine[], known: Known | undefined) => Promise<void>,
) {
  registered.add(id);
  const lacking = requires?.filter((c) => !CAPABILITIES.has(c)) ?? [];
  const skip = lacking.length > 0 ? { skip: `needs ${lacking.join(", ")}` } : undefined;
  const known = KNOWN_FAILURES[id];
  const lines: LogLine[] = [];
  it(title, skip ?? {}, async (t) => {
    if (!known || known.steps) return run(t, lines, known);
    const failure = await run(t, lines, known).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure, "listed in KNOWN_FAILURES but now passes");
    t.diagnostic(String(failure));
    t.todo(known.reason);
  });
  it(`${title}: no leaks`, skip ?? {}, () => {
    for (const key of keys) {
      if (!key) continue;
      const body = key.slice("satee_client_".length);
      const path = /^[1-9A-HJ-NP-Za-km-z]{24}$/.test(body) ? publicFilePath(body) : undefined;
      assertNoLeaks(lines, key, path);
    }
  });
}

async function runChecked(t: TestContext, scenario: Scenario, lines: LogLine[], known: Known | undefined) {
  const server = new FakeFlagServer();
  t.mock.method(globalThis, "fetch", server.fetch);
  const listed = new Set(known?.steps ?? []);
  const { skipped, notRun, failed } = await runScenario(scenario, server, lines, listed);
  const failedLabels = failed.map((f) => f.label);
  const nowPassing = [...listed].filter((label) => !notRun.includes(label) && !failedLabels.includes(label));
  assert.deepEqual(nowPassing, [], "steps listed in KNOWN_FAILURES that now pass");
  for (const step of skipped) await t.test(step, { skip: true });
  for (const { label, error } of failed) t.diagnostic(`${label}: ${String(error)}`);
  if (failed.length > 0) t.todo(`${known?.reason}: ${failedLabels.join(", ")}`);
}

type KeyVector = {
  id: string;
  option?: string;
  env?: string;
  expect: { outcome: "accepted"; path: string } | { outcome: "refused"; errors: string[] };
};

const REFUSAL_CATEGORIES: [RegExp, string][] = [
  [/public key is missing/, "missing"],
  [/This is a server key/, "server-key"],
  [/not a public key/, "invalid"],
];

describe("conformance: public key vectors", () => {
  const settle = async (clock: VirtualClock, server: FakeFlagServer) => {
    for (let quiet = 0, turns = 0; quiet < 3; turns++) {
      assert.ok(turns < 1000, "the provider never finished reading an answer");
      await new Promise((resolve) => setImmediate(resolve));
      quiet = clock.fireNext() || server.unfinished > 0 ? 0 : quiet + 1;
    }
  };
  const vectors = readSuiteJson<{ vectors: KeyVector[] }>("vectors/public-keys.json").vectors;
  it("the suite lists public key vectors", () => assert.ok(vectors.length > 0));
  for (const vector of vectors) {
    check(vector.id, vector.id, undefined, [vector.option, vector.env], async (t, lines) => {
      const global = globalThis as Record<string, unknown>;
      const previous = process.env.SATEE_SDK_KEY;
      const setKey = (value: string | undefined) => {
        if (value === undefined) delete process.env.SATEE_SDK_KEY;
        else process.env.SATEE_SDK_KEY = value;
        global.SATEE_SDK_KEY = value;
      };
      setKey(vector.env);
      t.after(() => {
        setKey(previous);
        delete global.SATEE_SDK_KEY;
      });
      const server = new FakeFlagServer();
      server.answer = { status: 503 };
      t.mock.method(globalThis, "fetch", server.fetch);
      const clock = new VirtualClock();
      const options = {
        logger: recordingLogger(lines),
        [testClock]: clock,
        publicKey: vector.option,
      };
      const provider = new SateeWebProvider(options as never);
      const client = OpenFeature.getClient(vector.id);
      const events: { type: string; errorCode?: string }[] = [];
      const watched = [
        ProviderEvents.Ready,
        ProviderEvents.Error,
        ProviderEvents.Stale,
        ProviderEvents.ConfigurationChanged,
      ];
      for (const type of watched) {
        client.addHandler(type, (details) =>
          events.push({ type, errorCode: details?.errorCode as string | undefined }),
        );
      }
      try {
        let completed = false;
        OpenFeature.setProviderAndWait(vector.id, provider).then(() => (completed = true));
        await settle(clock, server);
        if (vector.expect.outcome === "accepted") {
          assert.equal(server.requests[0]?.url.pathname, vector.expect.path);
          for (const [i, request] of server.requests.entries())
            assertPlainRequest(`${vector.id} request ${i + 1}`, request);
          return;
        }
        assert.ok(completed, "startup completed");
        const refusals = lines.filter((l) => l.level !== "debug");
        assert.deepEqual(
          refusals.map((l) => `${l.level} ${categoryOf(l.message)}`),
          ["error key-refused"],
        );
        const category = REFUSAL_CATEGORIES.find(([wording]) => wording.test(refusals[0]?.message ?? ""))?.[1];
        assert.ok(category && vector.expect.errors.includes(category), `refused as ${category}`);
        assert.equal(client.providerStatus, "FATAL");
        assert.deepEqual(
          events.filter((e) => e.type !== ProviderEvents.Ready),
          [{ type: ProviderEvents.Error, errorCode: "PROVIDER_FATAL" }],
        );
        const details = client.getBooleanDetails("new-checkout", true);
        assert.deepEqual([details.value, details.reason, details.errorCode], [true, "ERROR", "PROVIDER_FATAL"]);
        const later = clock.now() + 10 * 60_000;
        while (clock.fireNext(later)) await settle(clock, server);
        clock.moveTo(later);
        assert.equal(server.requests.length, 0, "no request, then or later");
        await t.test(
          "after a context change",
          CAPABILITIES.has("context") ? {} : { skip: "needs context" },
          async () => {
            const before = events.length;
            await OpenFeature.setContext(vector.id, { targetingKey: "user-00040" });
            await settle(clock, server);
            assert.equal(client.providerStatus, "FATAL");
            assert.deepEqual(events.slice(before), [{ type: ProviderEvents.Error, errorCode: "PROVIDER_FATAL" }]);
          },
        );
      } finally {
        await OpenFeature.clearProviders();
        await OpenFeature.clearContexts();
      }
      for (const [i, request] of server.requests.entries())
        assertPlainRequest(`${vector.id} request ${i + 1}`, request);
    });
  }
});

describe("conformance: public path IDs", () => {
  type PathVector = { body: string; pathId: string; path: string };
  const vectors = readSuiteJson<{ vectors: PathVector[] }>("vectors/public-path-ids.json").vectors;
  it("the suite lists public path ID vectors", () => assert.ok(vectors.length > 0));
  for (const vector of vectors) {
    it(vector.body, () => {
      assert.equal(publicFilePath(vector.body), vector.path);
      assert.equal(publicFilePath(vector.body).split("/")[2], vector.pathId);
    });
  }
});

describe("conformance: scenarios", () => {
  const dir = suiteFile("scenarios/");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const scenario = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Scenario;
    const { publicKey } = publicKeyFor(scenario.sdkKey);
    check(scenario.id, `${scenario.id}: ${scenario.title}`, scenario.requires, [publicKey], (t, lines, known) =>
      runChecked(t, scenario, lines, known),
    );
  }
});

it("every known failure names a conformance check", () => {
  assert.deepEqual(
    Object.keys(KNOWN_FAILURES).filter((id) => !registered.has(id)),
    [],
  );
});
