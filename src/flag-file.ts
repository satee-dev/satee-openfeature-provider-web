import { bucketingPrefix } from "./rollout.ts";

/** A Satee flag as read from a file: whether it is enabled, its value for everyone, and its rollout if it has one. */
export type Flag = { readonly enabled: boolean; readonly on: boolean; readonly rollout?: Rollout };
/** A flag on for the targeting keys whose bucket is below `share`; `prefix` is the flag's `bucketingPrefix`. */
export type Rollout = { readonly share: number; readonly prefix: Uint8Array };
export type FlagSet = { readonly revision: number; readonly flags: ReadonlyMap<string, Flag> };

export class FlagFileError extends Error {
  override name = "FlagFileError";
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// JSON.parse keeps the last of two members with the same name, where other parsers keep the first or refuse the
// file, so providers in other languages would serve different flags from it. Expects text JSON.parse accepted.
function repeatsAName(json: string): boolean {
  const names: (Set<string> | undefined)[] = [];
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === "{") names.push(new Set());
    else if (c === "[") names.push(undefined);
    else if (c === "}" || c === "]") names.pop();
    else if (c === '"') {
      let end = i + 1;
      while (end < json.length && json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
      let next = end + 1;
      while (/[ \t\n\r]/.test(json.charAt(next))) next++;
      if (json[next] === ":") {
        const seen = names.at(-1);
        const name: string = JSON.parse(json.slice(i, end + 1));
        if (seen?.has(name)) return true;
        seen?.add(name);
      }
      i = end;
    }
  }
  return false;
}

const isWeight = (bucket: unknown, variant: string): bucket is [string, number] =>
  Array.isArray(bucket) &&
  bucket.length === 2 &&
  bucket[0] === variant &&
  Number.isInteger(bucket[1]) &&
  bucket[1] >= 0 &&
  bucket[1] <= 100;

// The only targeting a Satee flag may carry, written one way so that every provider reads it alike. Returns the
// share of a rollout, or undefined for any other targeting.
function shareOf(targeting: unknown): number | undefined {
  if (!isObject(targeting) || Object.keys(targeting).length !== 1 || !Object.hasOwn(targeting, "fractional")) return;
  const buckets = targeting.fractional;
  if (!Array.isArray(buckets) || buckets.length !== 2) return;
  const [on, off] = buckets;
  if (!isWeight(on, "on") || !isWeight(off, "off") || on[1] + off[1] !== 100) return;
  return on[1];
}

function readFlag(key: string, flag: unknown): Flag {
  const variants = isObject(flag) ? flag.variants : undefined;
  if (
    !isObject(flag) ||
    (flag.state !== "ENABLED" && flag.state !== "DISABLED") ||
    (flag.defaultVariant !== "on" && flag.defaultVariant !== "off") ||
    !isObject(variants) ||
    Object.keys(variants).length !== 2 ||
    variants.on !== true ||
    variants.off !== false
  ) {
    throw new FlagFileError(`flag "${key}" is not a Satee flag`);
  }
  const read = { enabled: flag.state === "ENABLED", on: flag.defaultVariant === "on" };
  if (!Object.hasOwn(flag, "targeting")) return read;
  const share = shareOf(flag.targeting);
  if (share === undefined || read.on) throw new FlagFileError(`flag "${key}" carries targeting other than a rollout`);
  return { ...read, rollout: { share, prefix: bucketingPrefix(key) } };
}

/** Checks a file and reads its flags. Throws a FlagFileError for a file it rejects as a whole. */
export function parseFlagFile(body: string, heldRevision?: number): FlagSet {
  let file: unknown;
  try {
    file = JSON.parse(body);
  } catch {
    throw new FlagFileError("file is not valid JSON");
  }
  if (repeatsAName(body)) throw new FlagFileError("file repeats a member name in one object");
  if (!isObject(file) || !isObject(file.flags)) throw new FlagFileError("file is not a Satee flag file");
  const flags = new Map(Object.entries(file.flags).map(([key, flag]) => [key, readFlag(key, flag)]));
  const revision = isObject(file.metadata) ? file.metadata.revision : undefined;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new FlagFileError("metadata.revision is not an integer from 0 to 2^53 - 1");
  }
  if (heldRevision !== undefined && revision < heldRevision) {
    throw new FlagFileError(`revision ${revision} is older than the held revision ${heldRevision}`);
  }
  return { revision, flags };
}

/** The keys whose answer can differ between two sets of flags; a flag disabled in both never counts. */
export function changedKeys(before: FlagSet["flags"], after: FlagSet["flags"]): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => {
    const was = before.get(key);
    const now = after.get(key);
    if (was === undefined || now === undefined || was.enabled !== now.enabled) return true;
    return now.enabled && (was.on !== now.on || was.rollout?.share !== now.rollout?.share);
  });
}
