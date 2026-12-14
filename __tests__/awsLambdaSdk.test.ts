// @vitest-environment node
// The bundled AWS SDK client against a local HTTP server. Nothing here reaches AWS.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32 } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { LambdaCore } from "../src/core/LambdaCore.js";
import { AwsLambdaProvider } from "../src/providers/AwsLambdaProvider.js";

let server: Server;
let requests = 0;
let respond: (response: import("node:http").ServerResponse) => void = () => {};

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => { requests++; respond(response); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("AWS_ENDPOINT_URL_LAMBDA", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
  vi.stubEnv("AWS_REGION", "us-east-1");
  // An operator's environment must not bring the retries back by accident.
  vi.stubEnv("AWS_MAX_ATTEMPTS", "3");
});

afterAll(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => { requests = 0; });

function core(): LambdaCore {
  const created = new LambdaCore(undefined, new AwsLambdaProvider({ policy: { pinnedFunctionName: "billing" } }));
  created.functionName = "billing";
  return created;
}

function eventStream(...events: Array<[type: string, payload: Uint8Array]>): Uint8Array {
  const header = (name: string, value: string): Buffer => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7]), length, Buffer.from(value)]);
  };
  return Buffer.concat(events.map(([type, payload]) => {
    const headers = Buffer.concat([
      header(":message-type", "event"),
      header(":event-type", type),
      header(":content-type", type === "PayloadChunk" ? "application/octet-stream" : "application/json"),
    ]);
    const message = Buffer.alloc(16 + headers.length + payload.length);
    message.writeUInt32BE(message.length, 0);
    message.writeUInt32BE(headers.length, 4);
    message.writeUInt32BE(crc32(message.subarray(0, 8)), 8);
    headers.copy(message, 12);
    Buffer.from(payload).copy(message, 12 + headers.length);
    message.writeUInt32BE(crc32(message.subarray(0, message.length - 4)), message.length - 4);
    return message;
  }));
}

const complete = (body: object = {}): [string, Uint8Array] => ["InvokeComplete", new TextEncoder().encode(JSON.stringify(body))];
const payload = (bytes: Uint8Array): [string, Uint8Array] => ["PayloadChunk", bytes];
const streamOf = (...events: Array<[string, Uint8Array]>) => (response: import("node:http").ServerResponse): void => {
  response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  response.end(eventStream(...events));
};

describe("AwsLambdaProvider with the AWS SDK", () => {
  it.each(["buffered", "stream"] as const)("sends a %s invocation once, however it fails", async (mode) => {
    // The function ran; only the response was lost.
    respond = (response) => response.destroy();
    const lost = core();
    await lost.invoke({ payload: null, mode });
    expect(lost.error).toMatchObject({ code: "LAMBDA_PROVIDER_ERROR" });
    expect(requests).toBe(1);

    respond = (response) => {
      response.writeHead(500, { "x-amzn-errortype": "ServiceException", "content-type": "application/json" });
      response.end("{}");
    };
    await core().invoke({ payload: null, mode });
    expect(requests).toBe(2);
  });

  it("joins a character that Lambda cut across two chunks", async () => {
    const text = "こんにちは世界🎉";
    const bytes = new TextEncoder().encode(text);
    const pieces: Array<[string, Uint8Array]> = [];
    for (let offset = 0; offset < bytes.length; offset += 2) {
      pieces.push(payload(bytes.slice(offset, offset + 2)));
    }
    respond = streamOf(...pieces, complete());

    const streamed = core();
    await streamed.invoke({ payload: null, mode: "stream" });

    expect(streamed.error).toBeNull();
    expect(streamed.text).toBe(text);
    expect(streamed.chunks.join("")).toBe(text);
    expect(streamed.chunks).not.toContain("");
    expect(streamed.result).toBe(text);
    expect(streamed.firstByteLatency).toEqual(expect.any(Number));
  });

  it("does not report a stream that stopped without InvokeComplete as the answer", async () => {
    respond = streamOf(payload(new TextEncoder().encode("partial answ")));
    const cut = core();
    await cut.invoke({ payload: null, mode: "stream" });

    expect(cut.error).toMatchObject({ code: "LAMBDA_PROVIDER_ERROR" });
    expect(cut.streamError).toBe(cut.error);
    expect(cut.done).toBe(false);
    // What arrived stays visible.
    expect(cut.text).toBe("partial answ");
  });

  it("keeps the reason of a failure that came after the first byte", async () => {
    respond = streamOf(payload(new TextEncoder().encode("partial")), complete({ ErrorCode: "Unhandled", ErrorDetails: "quota exceeded" }));
    const failed = core();
    await failed.invoke({ payload: null, mode: "stream" });

    expect(failed.text).toBe("partial");
    expect(failed.functionError).toBe("Unhandled");
    expect(failed.error).toMatchObject({ code: "LAMBDA_FUNCTION_ERROR", cause: "quota exceeded" });
  });
});
