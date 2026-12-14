import type { LambdaError, LambdaErrorCode } from "./types.js";

/**
 * An error whose text this package wrote. The distinction matters at the network
 * boundary: the remote handler sends this text to the browser, and withholds the
 * text of anything else it catches (AWS SDK errors name the account, the role and
 * the function ARN in `message`; application hooks may name internal hosts). See
 * SPEC 13.2.
 */
export class LambdaPackageError extends Error {}

export function toLambdaError(error: unknown, code: LambdaErrorCode = "LAMBDA_ERROR"): LambdaError {
  if (isLambdaError(error)) {
    return error as LambdaError;
  }

  if (error instanceof Error) {
    return {
      code,
      message: error.message,
      cause: error,
    };
  }

  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return {
      code,
      message: error.message,
      cause: error,
    };
  }

  return {
    code,
    message: String(error),
    cause: error,
  };
}

/**
 * Whether `error.message` may cross the network boundary. `toLambdaError` always
 * records what it wrapped on `cause`, so a foreign error is recognizable by a
 * `cause` that is not ours. A `LambdaError` without a `cause` was thrown in that
 * shape on purpose (by this package, or by a server author who wants the text to
 * reach the browser), so it passes.
 */
export function hasPublicMessage(error: LambdaError): boolean {
  return !("cause" in error) || error.cause instanceof LambdaPackageError;
}

function isLambdaError(error: unknown): error is LambdaError {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && isLambdaErrorCode(error.code)
    && "message" in error
    && typeof error.message === "string";
}

function isLambdaErrorCode(value: unknown): value is LambdaErrorCode {
  return typeof value === "string" && lambdaErrorCodes.has(value as LambdaErrorCode);
}

const lambdaErrorCodes = new Set<LambdaErrorCode>([
  "LAMBDA_ERROR",
  "LAMBDA_ABORTED",
  "LAMBDA_AUTH_ERROR",
  "LAMBDA_CONFIG_ERROR",
  "LAMBDA_INPUT_ERROR",
  "LAMBDA_PARENT_REQUIRED",
  "LAMBDA_POLICY_DENIED",
  "LAMBDA_PROVIDER_ERROR",
  "LAMBDA_FUNCTION_ERROR",
  "LAMBDA_INVOKE_FAILED",
]);
