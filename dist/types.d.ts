export type LambdaMode = "buffered" | "stream";
export interface LambdaError {
    code: LambdaErrorCode;
    message: string;
    cause?: unknown;
}
export type LambdaErrorCode = "LAMBDA_ERROR" | "LAMBDA_ABORTED" | "LAMBDA_AUTH_ERROR" | "LAMBDA_CONFIG_ERROR" | "LAMBDA_INPUT_ERROR" | "LAMBDA_PARENT_REQUIRED" | "LAMBDA_POLICY_DENIED" | "LAMBDA_PROVIDER_ERROR" | "LAMBDA_FUNCTION_ERROR" | "LAMBDA_INVOKE_FAILED";
export interface LambdaInvokeOptions {
    functionName: string;
    payload: unknown;
    qualifier?: string | null;
    clientContext?: string | null;
    logType?: "None" | "Tail";
    mode?: LambdaMode;
    signal?: AbortSignal;
}
export interface LambdaInvokeResponse {
    result: unknown;
    statusCode: number | null;
    functionError: string | null;
    executedVersion: string | null;
    requestId: string | null;
    logResult: string | null;
    /**
     * Lambda's description of a `functionError` that the result does not carry (a
     * stream that fails after its first byte has no other place for it). Server-side
     * only: the Core keeps it on the error's `cause`, and the remote handler passes it
     * to `onError` instead of the browser.
     */
    functionErrorDetails?: string | null;
    chunks?: string[];
    text?: string;
    firstByteLatency?: number | null;
}
export interface LambdaStreamChunk {
    chunk: string;
    textDelta?: string;
    firstByteLatency?: number | null;
}
export interface LambdaStreamObserver {
    onChunk(chunk: LambdaStreamChunk): void;
}
export type LambdaInvoker = (options: LambdaInvokeOptions) => Promise<LambdaInvokeResponse>;
export type LambdaStreamInvoker = (options: LambdaInvokeOptions, observer: LambdaStreamObserver) => Promise<LambdaInvokeResponse>;
export interface LambdaSdkClientLike {
    send(command: object, options?: {
        abortSignal?: AbortSignal;
    }): Promise<unknown>;
}
/**
 * Which values of a security-sensitive input an invocation may use. The
 * `allow…Override` flags open an axis only when they are exactly `true`.
 */
export interface LambdaPinPolicy {
    pinnedFunctionName?: string;
    pinnedQualifier?: string | null;
    /** Defaults to "None": tail logs reach a client only through `allowLogTypeOverride`. */
    pinnedLogType?: "None" | "Tail";
    allowFunctionNameOverride?: boolean;
    allowQualifierOverride?: boolean;
    allowLogTypeOverride?: boolean;
    allowedFunctionNames?: readonly string[];
    /**
     * An omitted qualifier is judged as "$LATEST", the version AWS would run. Defaults to
     * that version alone when neither `pinnedQualifier` nor `allowQualifierOverride` is set.
     */
    allowedQualifiers?: readonly string[];
}
export interface AwsLambdaProviderOptions {
    invoker?: LambdaInvoker;
    streamInvoker?: LambdaStreamInvoker;
    /**
     * The AWS SDK client to use. The default client does not retry, because a retry can
     * run the function a second time. Pass your own client to choose another policy.
     */
    sdkClient?: LambdaSdkClientLike;
    policy?: LambdaPinPolicy;
}
export interface LambdaRemoteProviderOptions {
    url: string;
    fetch?: typeof fetch;
    headers?: HeadersInit;
}
export interface LambdaRemoteInvokeRequest {
    command: "invoke";
    options: Omit<LambdaInvokeOptions, "signal">;
}
export type LambdaRemoteInvokeResponse = {
    ok: true;
    response: LambdaInvokeResponse;
} | {
    ok: false;
    error: LambdaError;
};
/**
 * NDJSON wire protocol for streaming remote invocation. The server-owned
 * handler emits one JSON object per line: zero or more `chunk` events as the
 * Lambda response streams in, terminated by exactly one `result` or `error`
 * event. A `result` that follows `chunk` events leaves out `chunks` and `text`: the
 * reader already has them. The buffered (non-stream) path keeps using
 * `LambdaRemoteInvokeResponse`.
 */
export type LambdaRemoteStreamEvent = {
    type: "chunk";
    chunk: string;
    textDelta?: string;
    firstByteLatency?: number | null;
} | {
    type: "result";
    response: LambdaInvokeResponse;
} | {
    type: "error";
    error: LambdaError;
};
export interface ILambdaProvider {
    /**
     * Set when the provider decides the function name itself, from its own policy or on
     * a server. The Core then passes an empty `functionName` through instead of refusing
     * an invocation that the provider can complete.
     */
    readonly resolvesFunctionName?: boolean;
    invoke(options: LambdaInvokeOptions): Promise<LambdaInvokeResponse>;
    invokeStream?(options: LambdaInvokeOptions, observer: LambdaStreamObserver): Promise<LambdaInvokeResponse>;
}
export interface ITagNames {
    lambdaInvoke: string;
    lambdaStream: string;
}
export interface IRemoteConfig {
    enableRemote: boolean;
    remoteSettingType: "config" | "env";
    remoteCoreUrl: string;
}
export interface IConfig {
    tagNames: ITagNames;
    remote: IRemoteConfig;
}
export interface IWritableTagNames extends Partial<ITagNames> {
}
export interface IWritableRemoteConfig extends Partial<IRemoteConfig> {
}
export interface IWritableConfig {
    tagNames?: IWritableTagNames;
    remote?: IWritableRemoteConfig;
}
export interface LambdaInvokeValues {
    invoking: boolean;
    result: unknown;
    error: LambdaError | null;
    duration: number | null;
    requestId: string | null;
    statusCode: number | null;
    functionError: string | null;
    executedVersion: string | null;
    logResult: string | null;
    mode: LambdaMode;
}
export interface LambdaStreamValues {
    streaming: boolean;
    chunks: string[];
    text: string;
    done: boolean;
    firstByteLatency: number | null;
    streamError: LambdaError | null;
}
//# sourceMappingURL=types.d.ts.map