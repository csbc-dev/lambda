import type { LambdaError, LambdaErrorCode } from "./types.js";
/**
 * An error whose text this package wrote. The distinction matters at the network
 * boundary: the remote handler sends this text to the browser, and withholds the
 * text of anything else it catches (AWS SDK errors name the account, the role and
 * the function ARN in `message`; application hooks may name internal hosts). See
 * SPEC 13.2.
 */
export declare class LambdaPackageError extends Error {
}
export declare function toLambdaError(error: unknown, code?: LambdaErrorCode): LambdaError;
/**
 * Whether `error.message` may cross the network boundary. `toLambdaError` always
 * records what it wrapped on `cause`, so a foreign error is recognizable by a
 * `cause` that is not ours. A `LambdaError` without a `cause` was thrown in that
 * shape on purpose (by this package, or by a server author who wants the text to
 * reach the browser), so it passes.
 */
export declare function hasPublicMessage(error: LambdaError): boolean;
//# sourceMappingURL=raiseError.d.ts.map