import {
  ErrorCode,
  type EvaluationContext,
  type ResolutionDetails,
  StandardResolutionReasons,
} from "@openfeature/web-sdk";
import type { Flag } from "./flag-file.ts";
import { isRolledOutTo } from "./rollout.ts";
import { matches } from "./targeting.ts";

export type FlagType = "boolean" | "string" | "number" | "object";

const answer = (on: boolean, reason: string) => ({ value: on, variant: on ? "on" : "off", reason });

/** Answers one evaluation from held flags; `flag` is undefined when the file lacks the key. */
export function evaluate<T>(
  flag: Flag | undefined,
  type: FlagType,
  defaultValue: T,
  context: EvaluationContext,
): ResolutionDetails<T | boolean> {
  if (!flag) {
    return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.FLAG_NOT_FOUND };
  }
  if (!flag.enabled) return { value: defaultValue, reason: StandardResolutionReasons.DISABLED };
  if (type !== "boolean") {
    return { value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH };
  }
  const { rules, rollout } = flag;
  if (rules.some((rule) => matches(rule, context))) return answer(true, StandardResolutionReasons.TARGETING_MATCH);
  if (!rollout) {
    return answer(flag.on, rules.length > 0 ? StandardResolutionReasons.DEFAULT : StandardResolutionReasons.STATIC);
  }
  // A caller without a usable key gets the flag's off value, not an error: on an error the SDK returns the caller's
  // default, so a caller passing true would turn a 10% rollout on for every keyless visitor.
  const targetingKey: unknown = context.targetingKey;
  if (typeof targetingKey !== "string" || targetingKey === "") return answer(false, StandardResolutionReasons.DEFAULT);
  const on = isRolledOutTo(rollout.prefix, targetingKey, rollout.share);
  return answer(on, StandardResolutionReasons.TARGETING_MATCH);
}
