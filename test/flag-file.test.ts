import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { EvaluationContext } from "@openfeature/web-sdk";
import { evaluate, type FlagType } from "../src/evaluate.ts";
import { changedKeys, FlagFileError, type FlagSet, parseFlagFile } from "../src/flag-file.ts";
import { readSuiteJson, suiteFile } from "./suite.ts";

type Expected = { value?: unknown; variant?: string; reason: string; rollout?: number; targeted?: true };
type Fixture =
  | { file: string; expect: "accepted"; flags: Record<string, Expected>; absent?: string[] }
  | { file: string; expect: "rejected"; rule: string };

const read = (fixture: string) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(readFileSync(suiteFile(`fixtures/flag-files/${fixture}`)));
const answer = (set: FlagSet, key: string, type: FlagType, fallback: unknown, targetingKey?: unknown) =>
  evaluate(set.flags.get(key), type, fallback, { targetingKey } as EvaluationContext);

describe("the suite's flag file fixtures", () => {
  const { fixtures } = readSuiteJson<{ fixtures: Fixture[] }>("fixtures/flag-files/manifest.json");
  for (const fixture of fixtures) {
    if (fixture.expect === "rejected") {
      it(`rejects ${fixture.file} (${fixture.rule})`, () => {
        assert.throws(() => parseFlagFile(read(fixture.file)), FlagFileError);
      });
      continue;
    }
    it(`accepts ${fixture.file} and evaluates its flags as listed`, () => {
      const set = parseFlagFile(read(fixture.file));
      for (const [key, want] of Object.entries(fixture.flags)) {
        if (want.rollout !== undefined) {
          assert.equal(set.flags.get(key)?.rollout?.share, want.rollout, key);
          continue;
        }
        if (want.targeted) {
          assert.ok(set.flags.get(key)?.rules.length, key);
          continue;
        }
        const fallback = !want.value;
        const { value, variant, reason, errorCode } = answer(set, key, "boolean", fallback);
        const expected = {
          value: want.value ?? fallback,
          variant: want.variant,
          reason: want.reason,
          errorCode: undefined,
        };
        assert.deepEqual({ value, variant, reason, errorCode }, expected, key);
      }
      for (const key of fixture.absent ?? [])
        assert.equal(answer(set, key, "boolean", true).errorCode, "FLAG_NOT_FOUND");
    });
  }
});

const file = (revision: number, flags: Record<string, unknown>) => JSON.stringify({ metadata: { revision }, flags });
const plain = (state: string, defaultVariant: string) => ({
  state,
  variants: { on: true, off: false },
  defaultVariant,
});
const rolledOut = (state: string, share: number) => ({
  ...plain(state, "off"),
  targeting: {
    fractional: [
      ["on", share],
      ["off", 100 - share],
    ],
  },
});

const isOneOf = (attribute: string, values: string[]) => ({ in: [{ var: attribute }, values] });
const contains = (attribute: string, values: string[]) => ({
  some: [{ merge: [{ var: attribute }] }, { or: values.map((value) => ({ "===": [{ var: "" }, value] })) }],
});
const targeted = (state: string, conditions: unknown[], last: unknown = null) => ({
  ...plain(state, "off"),
  targeting: { if: [...conditions.flatMap((condition) => [condition, "on"]), last] },
});

describe("parseFlagFile", () => {
  it("rejects a revision older than the one held, and accepts the same one", () => {
    assert.throws(() => parseFlagFile(file(41, {}), 42), /older than the held revision 42/);
    assert.equal(parseFlagFile(file(42, {}), 42).revision, 42);
  });

  it("keeps a flag named __proto__ as an ordinary flag", () => {
    const set = parseFlagFile(
      `{"metadata":{"revision":1},"flags":{"__proto__":${JSON.stringify(plain("ENABLED", "on"))}}}`,
    );
    assert.equal(answer(set, "__proto__", "boolean", false).value, true);
    assert.equal(answer(set, "constructor", "boolean", false).errorCode, "FLAG_NOT_FOUND");
  });
});

describe("evaluate", () => {
  const set = parseFlagFile(file(1, { plain: plain("ENABLED", "on"), half: rolledOut("ENABLED", 50) }));

  it("answers a disabled flag with the default and DISABLED, whatever the type and targeting key", () => {
    const disabled = parseFlagFile(file(1, { plain: plain("DISABLED", "on"), half: rolledOut("DISABLED", 50) }));
    for (const [key, type, fallback] of [
      ["plain", "boolean", false],
      ["plain", "string", "x"],
      ["half", "boolean", false],
    ] as const) {
      assert.deepEqual(answer(disabled, key, type, fallback, "user-00040"), { value: fallback, reason: "DISABLED" });
    }
  });

  it("answers an enabled flag asked for as another type with the default and TYPE_MISMATCH", () => {
    for (const type of ["string", "number", "object"] as const) {
      assert.deepEqual(answer(set, "plain", type, "x"), { value: "x", reason: "ERROR", errorCode: "TYPE_MISMATCH" });
    }
  });

  it("answers a rolled-out flag without a usable targeting key with off, not the default", () => {
    for (const targetingKey of [undefined, "", 42]) {
      assert.deepEqual(answer(set, "half", "boolean", true, targetingKey), {
        value: false,
        variant: "off",
        reason: "DEFAULT",
      });
    }
  });

  it("buckets a rolled-out flag by its key and the targeting key", () => {
    // From the suite's rollout vectors: user-00040 lands in bucket 0 for rollout-4.
    const vectorFlag = parseFlagFile(file(1, { "rollout-4": rolledOut("ENABLED", 1) }));
    assert.deepEqual(answer(vectorFlag, "rollout-4", "boolean", false, "user-00040"), {
      value: true,
      variant: "on",
      reason: "TARGETING_MATCH",
    });
  });

  it("matches rules only on attributes the context itself holds, not on inherited ones", () => {
    const { flags: set } = parseFlagFile(file(1, { f: targeted("ENABLED", [isOneOf("plan", ["pro"])]) }));
    const off = { value: false, variant: "off", reason: "DEFAULT" };
    assert.deepEqual(evaluate(set.get("f"), "boolean", true, Object.create({ plan: "pro" })), off);
  });
});

describe("changedKeys", () => {
  const flags = (entries: Record<string, unknown>) => parseFlagFile(file(1, entries)).flags;

  it("lists added, removed and switched flags, and rollouts whose share or presence changed", () => {
    const before = flags({
      removed: plain("ENABLED", "on"),
      switched: plain("ENABLED", "on"),
      disabled: plain("ENABLED", "on"),
      share: rolledOut("ENABLED", 10),
      started: plain("ENABLED", "off"),
      same: rolledOut("ENABLED", 10),
    });
    const after = flags({
      added: plain("ENABLED", "on"),
      switched: plain("ENABLED", "off"),
      disabled: plain("DISABLED", "on"),
      share: rolledOut("ENABLED", 20),
      started: rolledOut("ENABLED", 10),
      same: rolledOut("ENABLED", 10),
    });
    assert.deepEqual(changedKeys(before, after).sort(), [
      "added",
      "disabled",
      "removed",
      "share",
      "started",
      "switched",
    ]);
  });

  it("lists flags whose rules changed or that went to or from being targeted", () => {
    const rule = isOneOf("plan", ["pro", "team"]);
    const { targeting: rollout } = rolledOut("ENABLED", 10);
    const before = flags({
      value: targeted("ENABLED", [rule]),
      fewerValues: targeted("ENABLED", [rule]),
      attribute: targeted("ENABLED", [rule]),
      condition: targeted("ENABLED", [rule]),
      ruleAdded: targeted("ENABLED", [rule]),
      targeted: plain("ENABLED", "off"),
      rolloutKept: rolledOut("ENABLED", 10),
      last: targeted("ENABLED", [rule], rollout),
      same: targeted("ENABLED", [rule, contains("groups", ["beta"])], rollout),
    });
    const after = flags({
      value: targeted("ENABLED", [isOneOf("plan", ["pro", "max"])]),
      fewerValues: targeted("ENABLED", [isOneOf("plan", ["pro"])]),
      attribute: targeted("ENABLED", [isOneOf("tier", ["pro", "team"])]),
      condition: targeted("ENABLED", [contains("plan", ["pro", "team"])]),
      ruleAdded: targeted("ENABLED", [rule, contains("groups", ["beta"])]),
      targeted: targeted("ENABLED", [rule]),
      rolloutKept: targeted("ENABLED", [rule], rollout),
      last: targeted("ENABLED", [rule]),
      same: targeted("ENABLED", [rule, contains("groups", ["beta"])], rollout),
    });
    const changed = ["attribute", "condition", "fewerValues", "last", "rolloutKept", "ruleAdded", "targeted", "value"];
    assert.deepEqual(changedKeys(before, after).sort(), changed);
    assert.deepEqual(changedKeys(after, before).sort(), changed);
  });

  it("leaves out a flag disabled in both files whose default changed", () => {
    assert.deepEqual(changedKeys(flags({ f: plain("DISABLED", "on") }), flags({ f: plain("DISABLED", "off") })), []);
  });
});
