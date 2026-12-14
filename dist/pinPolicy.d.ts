import type { LambdaPinPolicy } from "./types.js";
export declare function clonePinPolicy(policy?: LambdaPinPolicy | null): LambdaPinPolicy;
/**
 * Whether the policy says which functions may run: a pinned name, an allowlist, or
 * an explicit opt-in to any name. A policy whose `pinnedFunctionName` came from an
 * unset environment variable (`undefined`, or "") says nothing, and answers false —
 * the server entry points refuse it instead of opening every function the IAM role
 * can reach (SPEC 10.2).
 */
export declare function hasFunctionPolicy(policy: LambdaPinPolicy | null | undefined): boolean;
/** The name an invocation would use, before any check. Never throws. */
export declare function selectFunctionName(requestedValue: string, policy: LambdaPinPolicy): string;
export declare function resolveFunctionName(requestedValue: string, policy: LambdaPinPolicy): string;
/**
 * `Tail` returns the last 4 KB of the function's execution log, which can leak
 * runtime environment details. A layer that owns a policy therefore answers with
 * the pinned type — "None" when nothing is pinned — unless the policy opts into
 * `allowLogTypeOverride` (SPEC 10.4).
 *
 * `null` means the layer owns no policy. The browser-side Core is in that position:
 * it must forward the request as it is, because the server decides.
 */
export declare function resolveLogType(requestedValue: "None" | "Tail" | undefined, policy: LambdaPinPolicy | null): "None" | "Tail";
/** The qualifier an invocation would use, before any check. Never throws. */
export declare function selectQualifier(requestedValue: string | null, policy: LambdaPinPolicy): string | null;
/**
 * `null` means the layer owns no policy and forwards the request, as in
 * `resolveLogType`.
 */
export declare function resolveQualifier(requestedValue: string | null, policy: LambdaPinPolicy | null): string | null;
//# sourceMappingURL=pinPolicy.d.ts.map