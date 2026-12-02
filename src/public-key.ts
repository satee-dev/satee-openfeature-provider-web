import { sha256Hex } from "./sha256.ts";

export const PUBLIC_KEY_PREFIX = "satee_client_";
const BODY = /^[1-9A-HJ-NP-Za-km-z]{24}$/;

export type KeyRefusal = "missing" | "server-key" | "invalid";

export const REFUSAL_MESSAGES: Record<KeyRefusal, string> = {
  missing: "Satee public key is missing. Pass the public key from the Setup page.",
  "server-key":
    "This is a server key. It reads every flag and must never be in browser code. Use the public key from the Setup page.",
  invalid: `Satee key is not a public key ("${PUBLIC_KEY_PREFIX}" followed by 24 characters). Pass the public key from the Setup page.`,
};

/** The body of a public key, or why the key is refused. Nothing is trimmed. */
export function checkPublicKey(key: unknown): { body: string } | { refused: KeyRefusal } {
  if (key === undefined || key === null || key === "") return { refused: "missing" };
  if (typeof key !== "string") return { refused: "invalid" };
  if (key.startsWith("satee_server_")) return { refused: "server-key" };
  const body = key.slice(PUBLIC_KEY_PREFIX.length);
  return key.startsWith(PUBLIC_KEY_PREFIX) && BODY.test(body) ? { body } : { refused: "invalid" };
}

// The public file has its own label, so its path is never a server file's, even for a server key with the same body.
export const publicPathId = (body: string) => sha256Hex(`satee-public-flags-v1:${body}`).slice(0, 32);
export const publicFilePath = (body: string) => `/v2/${publicPathId(body)}/flags.json`;
