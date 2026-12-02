import assert from "node:assert/strict";
import { it } from "node:test";
import { bucketingInput, bucketingPrefix, bucketOf, isRolledOutTo, murmur3 } from "../src/rollout.ts";
import { readSuiteJson } from "./suite.ts";

type Vector = { id: string; targetingKey: string; input: string; hash: number; bucket: number };
const { flags } = readSuiteJson<{ flags: { flag: string; vectors: Vector[] }[] }>("vectors/rollout.json");

for (const { flag, vectors } of flags) {
  for (const vector of vectors) {
    it(`gives ${flag} and ${vector.id} the input, hash and bucket the suite lists`, () => {
      const input = bucketingInput(bucketingPrefix(flag), vector.targetingKey);
      assert.equal(Buffer.from(input).toString("hex"), vector.input);
      assert.equal(murmur3(input), vector.hash);
      assert.equal(bucketOf(vector.hash), vector.bucket);
    });
  }
}

it("gives each of the 10,000 targeting keys the variant the suite lists at every share", () => {
  type ManyKeys = { flag: string; vectors: { targetingKey: string; expect: Record<string, "on" | "off"> }[] };
  const { flag, vectors } = readSuiteJson<ManyKeys>("vectors/rollout-10000.json");
  const prefix = bucketingPrefix(flag);
  const wrong = vectors.flatMap(({ targetingKey, expect }) =>
    Object.entries(expect)
      .filter(([share, variant]) => isRolledOutTo(prefix, targetingKey, Number(share)) !== (variant === "on"))
      .map(([share]) => `${targetingKey} at ${share}`),
  );
  assert.equal(vectors.length, 10_000);
  assert.deepEqual(wrong, []);
});

it("puts the highest and lowest hashes in the end buckets", () => {
  assert.equal(bucketOf(0), 0);
  assert.equal(bucketOf(2 ** 32 - 1), 99);
  assert.equal(bucketOf(Math.ceil(2 ** 32 / 100)), 1);
  assert.equal(bucketOf(Math.ceil(2 ** 32 / 100) - 1), 0);
});

it("writes a four-byte length header for a key of 2^16 bytes or more", () => {
  const input = bucketingInput(bucketingPrefix("f"), "x".repeat(2 ** 16));
  assert.equal(Buffer.from(input.subarray(0, 7)).toString("hex"), "8261667a000100");
});
