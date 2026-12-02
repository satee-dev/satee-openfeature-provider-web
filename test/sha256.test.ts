import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { sha256Hex } from "../src/sha256.ts";
import { readSuiteJson } from "./suite.ts";

const reference = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

it("hashes the FIPS 180-4 examples", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

it("matches node:crypto at every length around the block and padding edges", () => {
  for (let length = 0; length <= 200; length++) {
    const text = "a".repeat(length);
    assert.equal(sha256Hex(text), reference(text), `${length} bytes`);
  }
});

it("hashes text as UTF-8", () => {
  for (const text of ["é", "é", "日本語のキー", "🚀 rollout", "\u0000", "x".repeat(100_000)]) {
    assert.equal(sha256Hex(text), reference(text), text.slice(0, 20));
  }
});

it("gives each server key body the path ID the suite lists, under the server label", () => {
  type PathVector = { body: string; pathId: string };
  for (const { body, pathId } of readSuiteJson<{ vectors: PathVector[] }>("vectors/path-ids.json").vectors) {
    assert.equal(sha256Hex(`satee-flags-v1:${body}`).slice(0, 32), pathId, body);
  }
});
