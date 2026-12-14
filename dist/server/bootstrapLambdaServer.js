import { LambdaCore } from "../core/LambdaCore.js";
import { hasFunctionPolicy } from "../pinPolicy.js";
import { AwsLambdaProvider } from "../providers/AwsLambdaProvider.js";
import { LambdaPackageError, toLambdaError } from "../raiseError.js";
/**
 * @throws a `LAMBDA_CONFIG_ERROR` when no policy says which functions may run. Starting
 * without one would let every caller pick any function the IAM role can reach, and a
 * `pinnedFunctionName` read from an unset environment variable looks exactly like that.
 */
export function bootstrapLambdaServer(options = {}) {
    const policy = options.pinPolicy ?? options.providerOptions?.policy;
    if (!hasFunctionPolicy(policy)) {
        throw toLambdaError(new LambdaPackageError("bootstrapLambdaServer() needs a pinPolicy that says which functions may run: set pinnedFunctionName or allowedFunctionNames (check that the environment variable behind it is set), or allowFunctionNameOverride: true to allow any name"), "LAMBDA_CONFIG_ERROR");
    }
    // Defense in depth: apply the pin policy to BOTH the Core and the default
    // provider. The Core resolves functionName/qualifier/logType before calling
    // the provider, so in the normal path the provider re-resolves already-safe
    // values. But propagating the policy to the provider too keeps the second
    // layer real — a caller that invokes the AwsLambdaProvider directly (bypassing
    // the Core) still hits pinning/allowlist enforcement (SPEC 10.2). An explicit
    // `providerOptions.policy` wins; `pinPolicy` only fills the gap, and the other way
    // round for the Core. This applies only to the default provider; a caller-supplied
    // `provider` owns its own policy.
    const provider = options.provider ?? new AwsLambdaProvider({
        ...options.providerOptions,
        policy: options.providerOptions?.policy ?? options.pinPolicy,
    });
    const core = new LambdaCore(options.target, provider);
    core.setPinPolicy(policy);
    return core;
}
//# sourceMappingURL=bootstrapLambdaServer.js.map