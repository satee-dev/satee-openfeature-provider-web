import assert from "node:assert/strict";
import { it } from "node:test";
import { StoredCopy } from "../src/stored-copy.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 2);

function copyHolding(raw: string | undefined) {
  const items = new Map<string, string>();
  if (raw !== undefined) items.set("satee:v2:path", raw);
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  const debug: string[] = [];
  return {
    copy: new StoredCopy(
      () => storage,
      "path",
      (m) => debug.push(m),
    ),
    items,
    debug,
  };
}
const entry = (savedAt: unknown) => JSON.stringify({ savedAt, body: "{}" }).replace('"INF"', "1e400");

it("reads a copy saved less than 7 days ago", () => {
  const { copy } = copyHolding(entry(NOW - 7 * DAY + 1));
  assert.deepEqual(copy.read(NOW), { savedAt: NOW - 7 * DAY + 1, body: "{}" });
});

it("ignores a copy 7 days old or older, and leaves it for the next accepted file to replace", () => {
  const { copy, items } = copyHolding(entry(NOW - 7 * DAY));
  assert.equal(copy.read(NOW), undefined);
  assert.equal(items.size, 1);
});

for (const [what, raw] of [
  ["saved in the future", entry(NOW + 60_001)],
  ["saved at an infinite time", entry("INF")],
  ["without a body", JSON.stringify({ savedAt: NOW })],
  ["not JSON", "{not json"],
] as const) {
  it(`removes a copy ${what}, with a debug line`, () => {
    const { copy, items, debug } = copyHolding(raw);
    assert.equal(copy.read(NOW), undefined);
    assert.equal(items.size, 0);
    assert.deepEqual(debug, ["Satee: removed a stored copy that could not be read"]);
  });
}

it("allows a minute of clock skew", () => {
  const { copy } = copyHolding(entry(NOW + 60_000));
  assert.equal(copy.read(NOW)?.savedAt, NOW + 60_000);
});
