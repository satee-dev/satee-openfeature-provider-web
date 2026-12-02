import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { checkPublicKey, publicFilePath, REFUSAL_MESSAGES } from "../src/public-key.ts";

const BODY = "7Rq2mXv9KpL4nTz8WbY3cHd6";

describe("checkPublicKey", () => {
  it("accepts a public key and returns its body", () => {
    assert.deepEqual(checkPublicKey(`satee_client_${BODY}`), { body: BODY });
  });

  const refused: [unknown, string][] = [
    [undefined, "missing"],
    [null, "missing"],
    ["", "missing"],
    [`satee_server_${BODY}`, "server-key"],
    ["satee_server_short", "server-key"],
    [` satee_server_${BODY}`, "invalid"],
    ["   ", "invalid"],
    [BODY, "invalid"],
    [`SATEE_CLIENT_${BODY}`, "invalid"],
    [`satee_client_${BODY.slice(1)}`, "invalid"],
    [`satee_client_${BODY}a`, "invalid"],
    [`satee_client_0${BODY.slice(1)}`, "invalid"],
    [`satee_client_O${BODY.slice(1)}`, "invalid"],
    [`satee_client_I${BODY.slice(1)}`, "invalid"],
    [`satee_client_l${BODY.slice(1)}`, "invalid"],
    [`satee_client_${BODY}\n`, "invalid"],
    [` satee_client_${BODY}`, "invalid"],
    [42, "invalid"],
  ];
  for (const [key, category] of refused) {
    it(`refuses ${JSON.stringify(key)} as ${category}`, () => {
      assert.deepEqual(checkPublicKey(key), { refused: category });
    });
  }

  it("never puts a key in a refusal message", () => {
    for (const message of Object.values(REFUSAL_MESSAGES)) assert.doesNotMatch(message, /[1-9A-HJ-NP-Za-km-z]{24}/);
  });
});

describe("publicFilePath", () => {
  it("gives the path the public file contract names for its example body", () => {
    assert.equal(publicFilePath(BODY), "/v2/c51592ec9a9486ce36157ffb2d31d0e8/flags.json");
  });

  it("hashes the public label, never the server one", () => {
    for (const body of [BODY, "111111111111111111111111", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
      const id = createHash("sha256").update(`satee-public-flags-v1:${body}`).digest("hex").slice(0, 32);
      assert.equal(publicFilePath(body), `/v2/${id}/flags.json`);
    }
  });
});
