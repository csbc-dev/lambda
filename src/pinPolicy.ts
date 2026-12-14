import { LambdaPackageError, toLambdaError } from "./raiseError.js";
import type { LambdaPinPolicy } from "./types.js";

// AWS runs the unpublished `$LATEST` version when an invocation names no
// qualifier, so an omitted qualifier is judged under this name.
const UNQUALIFIED_VERSION = "$LATEST";

// Every `allow…Override` flag opens an axis only when it is exactly `true`. A
// JavaScript caller that passes an environment string ("false", "0") must not
// open the axis by truthiness.

export function clonePinPolicy(policy?: LambdaPinPolicy | null): LambdaPinPolicy {
  if (!policy) {
    return {};
  }

  return {
    ...policy,
    allowedFunctionNames: policy.allowedFunctionNames ? [...policy.allowedFunctionNames] : undefined,
    allowedQualifiers: policy.allowedQualifiers ? [...policy.allowedQualifiers] : undefined,
  };
}

/**
 * Whether the policy says which functions may run: a pinned name, an allowlist, or
 * an explicit opt-in to any name. A policy whose `pinnedFunctionName` came from an
 * unset environment variable (`undefined`, or "") says nothing, and answers false —
 * the server entry points refuse it instead of opening every function the IAM role
 * can reach (SPEC 10.2).
 */
export function hasFunctionPolicy(policy: LambdaPinPolicy | null | undefined): boolean {
  return Boolean(policy)
    && (Boolean(policy!.pinnedFunctionName)
      || Boolean(policy!.allowedFunctionNames)
      || policy!.allowFunctionNameOverride === true);
}

/** The name an invocation would use, before any check. Never throws. */
export function selectFunctionName(requestedValue: string, policy: LambdaPinPolicy): string {
  const { pinnedFunctionName, allowFunctionNameOverride } = policy;

  if (pinnedFunctionName && allowFunctionNameOverride !== true) {
    return pinnedFunctionName;
  }

  return requestedValue || pinnedFunctionName || "";
}

export function resolveFunctionName(requestedValue: string, policy: LambdaPinPolicy): string {
  const { pinnedFunctionName, allowFunctionNameOverride, allowedFunctionNames } = policy;
  const resolvedValue = selectFunctionName(requestedValue, policy);

  if (!resolvedValue) {
    throw toLambdaError(new LambdaPackageError("functionName is required"), "LAMBDA_INPUT_ERROR");
  }

  const isPinned = Boolean(pinnedFunctionName) && allowFunctionNameOverride !== true;
  if (!isPinned && allowedFunctionNames && !allowedFunctionNames.includes(resolvedValue)) {
    throw toLambdaError(new LambdaPackageError("functionName is not allowed by policy"), "LAMBDA_POLICY_DENIED");
  }

  return resolvedValue;
}

/**
 * `Tail` returns the last 4 KB of the function's execution log, which can leak
 * runtime environment details. A layer that owns a policy therefore answers with
 * the pinned type — "None" when nothing is pinned — unless the policy opts into
 * `allowLogTypeOverride` (SPEC 10.4).
 *
 * `null` means the layer owns no policy. The browser-side Core is in that position:
 * it must forward the request as it is, because the server decides.
 */
export function resolveLogType(
  requestedValue: "None" | "Tail" | undefined,
  policy: LambdaPinPolicy | null,
): "None" | "Tail" {
  if (!policy) {
    return requestedValue ?? "None";
  }

  const { pinnedLogType, allowLogTypeOverride } = policy;

  return (allowLogTypeOverride === true ? requestedValue : undefined) ?? pinnedLogType ?? "None";
}

/** The qualifier an invocation would use, before any check. Never throws. */
export function selectQualifier(requestedValue: string | null, policy: LambdaPinPolicy): string | null {
  const { pinnedQualifier, allowQualifierOverride } = policy;

  if (pinnedQualifier !== undefined && allowQualifierOverride !== true) {
    return pinnedQualifier;
  }

  // Treat an empty/whitespace-only requested qualifier as "not specified" (null)
  // rather than a literal value. A declarative `<lambda-invoke qualifier="">`
  // would otherwise resolve to "" and be forwarded to the SDK as `Qualifier: ""`,
  // which AWS Lambda rejects. `??` keeps "" (it is not null/undefined), so this
  // explicit normalization is required.
  const normalizedRequest = requestedValue !== null && requestedValue.trim() === ""
    ? null
    : requestedValue;

  return normalizedRequest ?? pinnedQualifier ?? null;
}

/**
 * `null` means the layer owns no policy and forwards the request, as in
 * `resolveLogType`.
 */
export function resolveQualifier(requestedValue: string | null, policy: LambdaPinPolicy | null): string | null {
  if (!policy) {
    return selectQualifier(requestedValue, {});
  }

  const { pinnedQualifier, allowQualifierOverride, allowedQualifiers } = policy;
  const resolvedValue = selectQualifier(requestedValue, policy);

  if (pinnedQualifier !== undefined && allowQualifierOverride !== true) {
    return resolvedValue;
  }

  // A policy that does not mention qualifiers permits the function and nothing else of
  // it: the unqualified version. Another one is denied rather than ignored, because
  // ignoring it would run the unpublished code for a caller that asked for "live".
  const permitted = allowedQualifiers ?? (allowQualifierOverride === true ? null : [UNQUALIFIED_VERSION]);

  // "No qualifier" is a choice too: without the substitution, leaving the field out
  // would walk around the allowlist and run the unpublished code.
  if (permitted && !permitted.includes(resolvedValue ?? UNQUALIFIED_VERSION)) {
    throw toLambdaError(new LambdaPackageError("qualifier is not allowed by policy"), "LAMBDA_POLICY_DENIED");
  }

  return resolvedValue;
}
