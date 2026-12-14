import type { LambdaCore } from "../core/LambdaCore.js";
import type { LambdaError } from "../types.js";
export type LambdaRemoteHandler = (request: Request) => Promise<Response>;
export type LambdaRemoteCoreSource = LambdaCore | ((request: Request) => LambdaCore | Promise<LambdaCore>);
export interface LambdaRemoteHandlerOptions {
    /** Only `true` lets the request in. `false` answers 401; anything else is a mistake and answers 500. */
    authenticate?: (request: Request) => boolean | Promise<boolean>;
    /** Judges the payload after authentication. Only `true` lets it reach the Core. */
    validatePayload?: (payload: unknown, request: Request) => boolean | Promise<boolean>;
    /**
     * Receives every failure whose original text is withheld from the browser, with the
     * original throwable on `error.cause`. Defaults to `console.error`.
     */
    onError?: (error: LambdaError, request: Request) => void;
    /** How long one invocation may take, in milliseconds. Default: 900000, the longest a Lambda function may run. */
    timeoutMs?: number;
    /** The same limit for a shared Core, where one stuck invocation blocks every caller. Default: `timeoutMs`, or 300000. */
    sharedCoreTimeoutMs?: number;
}
/**
 * @throws a `LAMBDA_CONFIG_ERROR` for a timeout that is not a usable number of
 * milliseconds, and for a shared Core whose policy does not say which functions may run.
 */
export declare function createLambdaRemoteHandler(coreSource: LambdaRemoteCoreSource, options?: LambdaRemoteHandlerOptions): LambdaRemoteHandler;
//# sourceMappingURL=createLambdaRemoteHandler.d.ts.map