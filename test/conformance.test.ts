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
import { runScenario, type Scenario, type Step } from "./conformance/scenario.ts";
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

type Expected = { value?: unknown; variant?: string; reason?: string; rollout?: number; targeted?: true };
type Fixture =
  | { file: string; expect: "accepted"; flags: Record<string, Expected>; absent?: string[] }
  | { file: string; expect: "rejected"; rule: string };
type FlagDefinition = { state: string; variants: Record<string, boolean>; defaultVariant: string };

const FIXTURE_KEY = "satee_server_7Rq2mXv9KpL4nTz8WbY3cHd6";

const flagsOf = (fixture: string) =>
  (
    JSON.parse(readFileSync(suiteFile(`fixtures/flag-files/${fixture}`), "utf8")) as {
      flags: Record<string, FlagDefinition>;
    }
  ).flags;

type Variant = "on" | "off";
type RolloutVectors = {
  flags: { flag: string; vectors: { id: string; targetingKey: string; expect: Record<string, Variant> }[] }[];
  keyless: { id: string; targetingKey?: unknown; requires?: Capability[] }[];
};
type ManyKeys = {
  flag: string;
  shares: number[];
  vectors: { targetingKey: string; expect: Record<string, Variant> }[];
};
const rolloutVectors = readSuiteJson<RolloutVectors>("vectors/rollout.json");
const manyKeys = readSuiteJson<ManyKeys>("vectors/rollout-10000.json");

type TargetingVector = {
  id: string;
  requires?: Capability[];
  context: Record<string, unknown>;
  expect: { value: boolean; variant: Variant; reason: string };
};
const targetedFlags = readSuiteJson<{ flags: { fixture: string; flag: string; vectors: TargetingVector[] }[] }>(
  "vectors/targeting.json",
).flags;

/** Evaluates a targeted flag of a fixture with every context the vectors list for it. */
function targetingSteps(fixture: string, flag: string): Step[] {
  const vectors = targetedFlags.find((f) => f.fixture === fixture && f.flag === flag)?.vectors;
  if (!vectors) throw new Error(`vectors/targeting.json has no flag ${flag} of ${fixture}`);
  return vectors.map(({ id, requires, context, expect }): Step => {
    const { targetingKey, ...attributes } = context;
    return {
      step: "evaluate",
      about: `${flag} ${id}`,
      flag,
      type: "boolean",
      ...("targetingKey" in context ? { targetingKey } : {}),
      attributes,
      ...(requires ? { requires } : {}),
      default: !expect.value,
      expect,
    };
  });
}

/** Evaluates a flag rolled out to `share` with every targeting key and keyless context the vectors list for it. */
function rolloutSteps(flag: string, share: number): Step[] {
  const vectors = rolloutVectors.flags.find((f) => f.flag === flag)?.vectors;
  if (!vectors) throw new Error(`vectors/rollout.json has no flag ${flag}`);
  const many = manyKeys.flag === flag && manyKeys.shares.includes(share) ? manyKeys.vectors : [];
  const keyed = [...vectors, ...many.map((v) => ({ ...v, id: v.targetingKey }))];
  const bucketed = keyed.map(({ id, targetingKey, expect }): Step => {
    const variant = expect[share];
    if (!variant) throw new Error(`the rollout vectors have no share ${share} for ${flag} ${id}`);
    const value = variant === "on";
    return {
      step: "evaluate",
      about: `${flag} ${id}`,
      flag,
      type: "boolean",
      targetingKey,
      default: !value,
      expect: { value, variant, reason: "TARGETING_MATCH" },
    };
  });
  const keyless = rolloutVectors.keyless.map(
    (context): Step => ({
      step: "evaluate",
      about: `${flag} ${context.id}`,
      flag,
      type: "boolean",
      ...("targetingKey" in context ? { targetingKey: context.targetingKey } : {}),
      ...(context.requires ? { requires: context.requires } : {}),
      default: true,
      expect: { value: false, variant: "off", reason: "DEFAULT" },
    }),
  );
  return [...bucketed, ...keyless];
}

/** Evaluates each listed flag with a default that differs from the flag's value, so the result shows which was used. */
function evaluationSteps(fixture: string, flags: Record<string, Expected>, absent: string[]): Step[] {
  const definitions = flagsOf(fixture);
  const present = Object.entries(flags).flatMap(([flag, want]): Step[] => {
    if (want.rollout !== undefined) return rolloutSteps(flag, want.rollout);
    if (want.targeted) return targetingSteps(fixture, flag);
    if (want.reason === "DISABLED") {
      const definition = definitions[flag];
      if (!definition) throw new Error(`${fixture} has no flag ${flag}`);
      const fallback = !definition.variants[definition.defaultVariant];
      return [
        {
          step: "evaluate",
          about: flag,
          flag,
          type: "boolean",
          default: fallback,
          expect: { value: fallback, reason: "DISABLED" },
        },
      ];
    }
    return [{ step: "evaluate", about: flag, flag, type: "boolean", default: !want.value, expect: want }];
  });
  const missing = absent.map(
    (flag): Step => ({
      step: "evaluate",
      about: flag,
      flag,
      type: "boolean",
      default: false,
      expect: { value: false, reason: "ERROR", errorCode: "FLAG_NOT_FOUND" },
    }),
  );
  return [...present, ...missing];
}

/** Evaluates each flag of a valid file as SPEC.md's evaluation table says. */
function expectedFlags(fixture: string): Record<string, Expected> {
  return Object.fromEntries(
    Object.entries(flagsOf(fixture)).map(([key, flag]) => [
      key,
      flag.state === "DISABLED"
        ? { reason: "DISABLED" }
        : { value: flag.variants[flag.defaultVariant], variant: flag.defaultVariant, reason: "STATIC" },
    ]),
  );
}

describe("conformance: flag file fixtures", () => {
  const manifest = readSuiteJson<{ base: string; fixtures: Fixture[] }>("fixtures/flag-files/manifest.json");
  it("the suite lists fixtures, and every share of the 10,000-key vector is served by one", () => {
    assert.ok(manifest.fixtures.length > 0);
    assert.ok(manyKeys.vectors.length > 0);
    assert.ok(rolloutVectors.keyless.length > 0);
    for (const { flag, vectors } of rolloutVectors.flags) assert.ok(vectors.length > 0, `${flag} has vectors`);
    const served = manifest.fixtures.flatMap((f) => (f.expect === "accepted" ? [f.flags[manyKeys.flag]?.rollout] : []));
    for (const share of manyKeys.shares)
      assert.ok(served.includes(share), `a fixture rolls ${manyKeys.flag} out to ${share}`);
  });
  it("the suite lists targeting vectors, and a fixture serves each flag they evaluate", () => {
    assert.ok(targetedFlags.length > 0);
    for (const { fixture, flag, vectors } of targetedFlags) {
      assert.ok(vectors.length > 0, `${fixture} ${flag} has vectors`);
      const served = manifest.fixtures.find((f) => f.file === fixture);
      assert.ok(served?.expect === "accepted" && served.flags[flag]?.targeted, `${fixture} serves ${flag} targeted`);
    }
  });
  for (const fixture of manifest.fixtures) {
    const scenario: Scenario = {
      id: fixture.file,
      title: fixture.file,
      sdkKey: FIXTURE_KEY,
      steps: [
        { step: "serve", file: { fixture: manifest.base, etag: '"base"' } },
        { step: "start" },
        { step: "expectStartup", completed: true },
        { step: "expectRequests", count: 1 },
        { step: "serve", file: { fixture: fixture.file, etag: '"fixture"' } },
        { step: "advance", ms: 5000 },
        { step: "expectRequests", count: 1 },
        ...(fixture.expect === "accepted"
          ? evaluationSteps(fixture.file, fixture.flags, fixture.absent ?? [])
          : [
              ...evaluationSteps(manifest.base, expectedFlags(manifest.base), []),
              { step: "expectStatus", status: "READY", requires: ["status"] } as Step,
              { step: "expectLogs", lines: [{ level: "warn", category: "file-rejected" }], requires: ["logs"] } as Step,
            ]),
      ],
    };
    check(fixture.file, fixture.file, undefined, [publicKeyFor(FIXTURE_KEY).publicKey], (t, lines, known) =>
      runChecked(t, scenario, lines, known),
    );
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
