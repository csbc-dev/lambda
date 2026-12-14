import { LambdaCore } from "../core/LambdaCore.js";
import type { AwsLambdaProviderOptions, ILambdaProvider, LambdaPinPolicy } from "../types.js";
export interface LambdaServerBootstrapOptions {
    provider?: ILambdaProvider;
    providerOptions?: AwsLambdaProviderOptions;
    /**
     * Required, unless `providerOptions.policy` is given: it must say which functions may
     * run. `{ allowFunctionNameOverride: true }` leaves that open on purpose.
     */
    pinPolicy?: LambdaPinPolicy;
    target?: EventTarget;
}
/**
 * @throws a `LAMBDA_CONFIG_ERROR` when no policy says which functions may run. Starting
 * without one would let every caller pick any function the IAM role can reach, and a
 * `pinnedFunctionName` read from an unset environment variable looks exactly like that.
 */
export declare function bootstrapLambdaServer(options?: LambdaServerBootstrapOptions): LambdaCore;
//# sourceMappingURL=bootstrapLambdaServer.d.ts.map