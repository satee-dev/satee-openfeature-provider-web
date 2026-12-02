import { ErrorCode, type ResolutionDetails, StandardResolutionReasons } from "@openfeature/web-sdk";
import type { Flag } from "./flag-file.ts";
import { isRolledOutTo } from "./rollout.ts";

export type FlagType = "boolean" | "string" | "number" | "object";

/** Answers one evaluation from held flags; `flag` is undefined when the file lacks the key. */
export function evaluate<T>(
  flag: Flag | undefined,
  type: FlagType,
  defaultValue: T,
  targetingKey: unknown,
): ResolutionDetails<T | boolean> {
  if (!flag) {
    return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.FLAG_NOT_FOUND };
  }
  if (!flag.enabled) return { value: defaultValue, reason: StandardResolutionReasons.DISABLED };
  if (type !== "boolean") {
    return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH };
  }
  if (!flag.rollout)
    return { value: flag.on, variant: flag.on ? "on" : "off", reason: StandardResolutionReasons.STATIC };
  // A caller without a usable key gets the flag's off value, not an error: on an error the SDK returns the caller's
  // default, so a caller passing true would turn a 10% rollout on for every keyless visitor.
  if (typeof targetingKey !== "string" || targetingKey === "") {
    return { value: false, variant: "off", reason: StandardResolutionReasons.DEFAULT };
  }
  const on = isRolledOutTo(flag.rollout.prefix, targetingKey, flag.rollout.share);
  return { value: on, variant: on ? "on" : "off", reason: StandardResolutionReasons.TARGETING_MATCH };
}
