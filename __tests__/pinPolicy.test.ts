import { describe, expect, it, vi } from "vitest";

import { hasFunctionPolicy, resolveFunctionName, resolveLogType, resolveQualifier } from "../src/pinPolicy.js";
import { bootstrapLambdaServer } from "../src/server/bootstrapLambdaServer.js";
import { createLambdaRemoteHandler } from "../src/server/createLambdaRemoteHandler.js";
import { LambdaCore } from "../src/core/LambdaCore.js";
import type { LambdaPinPolicy } from "../src/types.js";

const denied = expect.objectContaining({ code: "LAMBDA_POLICY_DENIED" });

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return "nothing was thrown";
}

describe("pin policy", () => {
  describe("qualifier", () => {
    it.each([null, "", "  "])("judges an omitted qualifier (%j) as $LATEST, the version AWS would run", (omitted) => {
      expect(thrown(() => resolveQualifier(omitted, { allowedQualifiers: ["live"] }))).toEqual(denied);
      expect(resolveQualifier(omitted, { allowedQualifiers: ["live", "$LATEST"] })).toBeNull();
    });

    it("gives an omitted qualifier the pinned default when there is one", () => {
      expect(resolveQualifier(null, { pinnedQualifier: "live", allowQualifierOverride: true, allowedQualifiers: ["live", "canary"] })).toBe("live");
    });

    it.each<[string, LambdaPinPolicy]>([
      ["a pinned function", { pinnedFunctionName: "f" }],
      ["a function allowlist", { allowedFunctionNames: ["f"] }],
      ["a string for the opt-in", { pinnedFunctionName: "f", allowQualifierOverride: "true" } as unknown as LambdaPinPolicy],
    ])("permits only the unqualified version under %s that says nothing about qualifiers", (_label, policy) => {
      // Denied, not ignored: ignoring "live" would run the unpublished code instead.
      expect(thrown(() => resolveQualifier("live", policy))).toEqual(denied);
      expect(resolveQualifier(null, policy)).toBeNull();
      expect(resolveQualifier("$LATEST", policy)).toBe("$LATEST");
    });

    it("leaves the choice open only for an explicit opt-in", () => {
      expect(resolveQualifier("v7", { pinnedFunctionName: "f", allowQualifierOverride: true })).toBe("v7");
    });

    it("passes the request through a layer that owns no policy", () => {
      expect(resolveQualifier("live", null)).toBe("live");
      expect(resolveQualifier("", null)).toBeNull();
    });

    it("leaves a pin without an override alone, unqualified included", () => {
      expect(resolveQualifier("dev", { pinnedQualifier: null, allowedQualifiers: ["live"] })).toBeNull();
    });
  });

  describe("override flags", () => {
    // Values an untyped caller passes from the environment.
    it.each(["false", "0", "true", 1])("opens an axis only for true, not for %j", (flag) => {
      const policy = {
        pinnedFunctionName: "pinned", allowFunctionNameOverride: flag,
        pinnedQualifier: "live", allowQualifierOverride: flag,
        pinnedLogType: "None", allowLogTypeOverride: flag,
      } as unknown as LambdaPinPolicy;

      expect(resolveFunctionName("other", policy)).toBe("pinned");
      expect(resolveQualifier("dev", policy)).toBe("live");
      expect(resolveLogType("Tail", policy)).toBe("None");
    });
  });

  describe("logType", () => {
    it("keeps tail logs off unless the policy opts in", () => {
      expect(resolveLogType("Tail", { pinnedFunctionName: "f" })).toBe("None");
      expect(resolveLogType("Tail", { pinnedFunctionName: "f", allowLogTypeOverride: true })).toBe("Tail");
      expect(resolveLogType("None", { pinnedLogType: "Tail" })).toBe("Tail");
    });

    it("passes the request through a layer that owns no policy", () => {
      expect(resolveLogType("Tail", null)).toBe("Tail");
    });
  });

  describe("function selection", () => {
    const silent: Array<[string, LambdaPinPolicy | undefined]> = [
      ["no policy", undefined],
      ["an empty policy", {}],
      ["a pin from an unset variable", { pinnedFunctionName: undefined, pinnedQualifier: "live" }],
      ["an empty pin", { pinnedFunctionName: "" }],
      ["a string for the opt-in", { allowFunctionNameOverride: "true" } as unknown as LambdaPinPolicy],
    ];

    it.each(silent)("refuses to start with %s", (_label, policy) => {
      const config = expect.objectContaining({ code: "LAMBDA_CONFIG_ERROR" });
      const core = new LambdaCore(undefined, { invoke: vi.fn() });
      core.setPinPolicy(policy ?? null);

      expect(hasFunctionPolicy(policy)).toBe(false);
      expect(thrown(() => bootstrapLambdaServer({ pinPolicy: policy }))).toEqual(config);
      expect(thrown(() => createLambdaRemoteHandler(core))).toEqual(config);
    });

    it.each<[string, LambdaPinPolicy]>([
      ["a pinned name", { pinnedFunctionName: "f" }],
      ["an allowlist, even an empty one", { allowedFunctionNames: [] }],
      ["an explicit opt-in", { allowFunctionNameOverride: true }],
    ])("starts with %s", (_label, pinPolicy) => {
      expect(() => createLambdaRemoteHandler(bootstrapLambdaServer({ pinPolicy }))).not.toThrow();
    });

    it("gives the Core the provider's policy when that is the only one", () => {
      const core = bootstrapLambdaServer({ providerOptions: { policy: { pinnedFunctionName: "f" } } });
      expect(core.pinPolicy.pinnedFunctionName).toBe("f");
    });
  });
});
