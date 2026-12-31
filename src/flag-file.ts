import { bucketingPrefix } from "./rollout.ts";
import { isObject, onlyMember, type Rule, readRules } from "./targeting.ts";

/**
 * A Satee flag as read from a file: whether it is enabled, its value for everyone, the rules that turn it on, and the
 * rollout, if it has one, for whoever no rule matches. `targeting` is the JSON the rules and the rollout were read
 * from, which tells whether they changed.
 */
export type Flag = {
  readonly enabled: boolean;
  readonly on: boolean;
  readonly rules: readonly Rule[];
  readonly rollout?: Rollout;
  readonly targeting?: string;
};
/** A flag on for the targeting keys whose bucket is below `share`; `prefix` is the flag's `bucketingPrefix`. */
export type Rollout = { readonly share: number; readonly prefix: Uint8Array };
export type FlagSet = { readonly revision: number; readonly flags: ReadonlyMap<string, Flag> };

export class FlagFileError extends Error {
  override name = "FlagFileError";
}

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

/** The share of a rollout, or undefined for anything that is not exactly one. */
function shareOf(targeting: unknown): number | undefined {
  const buckets = onlyMember(targeting, "fractional");
  if (!Array.isArray(buckets) || buckets.length !== 2) return;
  const [on, off] = buckets;
  if (!isWeight(on, "on") || !isWeight(off, "off") || on[1] + off[1] !== 100) return;
  return on[1];
}

// A Satee flag's targeting is a rollout, or rules followed by a rollout or null, each written one way so that every
// provider reads it alike.
function readTargeting(key: string, targeting: unknown): Pick<Flag, "rules" | "rollout"> | undefined {
  const branches = onlyMember(targeting, "if");
  if (!Array.isArray(branches)) return readRollout(key, targeting, []);
  const rules = readRules(branches.slice(0, -1));
  if (!rules) return;
  const last: unknown = branches.at(-1);
  return last === null ? { rules } : readRollout(key, last, rules);
}

function readRollout(key: string, rollout: unknown, rules: Rule[]) {
  const share = shareOf(rollout);
  if (share !== undefined) return { rules, rollout: { share, prefix: bucketingPrefix(key) } };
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
  if (!Object.hasOwn(flag, "targeting")) return { ...read, rules: [] };
  const targeting = readTargeting(key, flag.targeting);
  if (!targeting || read.on) throw new FlagFileError(`flag "${key}" carries targeting that is not a Satee flag's`);
  return { ...read, ...targeting, targeting: JSON.stringify(flag.targeting) };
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
    return now.enabled && (was.on !== now.on || was.targeting !== now.targeting);
  });
}
