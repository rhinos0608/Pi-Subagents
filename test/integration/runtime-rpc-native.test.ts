/**
 * Native compatibility spike. The installed SDK can now be a verified
 * real host (Pi 1.5.2); inject an explicit shim when checking fail-closed
 * behavior instead of assuming the local SDK is a shim. The native unit
 * suite provides the positive real-host proof and output-limit check.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VERIFIED_RUNTIME_HOST_VERSIONS } from "../../src/api/runtime-rpc.ts";
import { isRuntimeGateOpen } from "../../src/extension/runtime-rpc.ts";
import { isVerifiedHostVersion, probeRealLeafHost } from "../../src/runs/runtime/leaf-model-session.ts";

const NATIVE_SDK = process.env.PI_SUBAGENTS_NATIVE_SDK;

describe("runtime native compatibility spike", () => {
	it("shim host proves nothing: probe returns null", async () => {
		// The ambient installed SDK may be a verified 1.x host. Force a test
		// shim through the probe's SDK-loader seam to test the guard itself.
		assert.equal(await probeRealLeafHost({ load: async () => ({ __piSubagentsTestShim: true }) }), null);
	});

	it("proven host versions allowlisted", () => {
		assert.ok([...VERIFIED_RUNTIME_HOST_VERSIONS].includes("0.85.1"));
		assert.ok([...VERIFIED_RUNTIME_HOST_VERSIONS].includes("0.87.1"));
	});

	it("gate closed for shim and current dev versions", () => {
		assert.equal(isVerifiedHostVersion("0.0.0-pi-subagents-test-shim"), false);
		assert.equal(isRuntimeGateOpen("0.0.0-pi-subagents-test-shim"), false);
		assert.equal(isRuntimeGateOpen("0.81.0"), false);
	});

	it("native SDK root absent: exact token-cap proof pending", () => {
		if (NATIVE_SDK) {
			assert.ok(typeof NATIVE_SDK === "string" && NATIVE_SDK.length > 0);
			return;
		}
		// Without a verified host root, outbound cap assertion, zero-tool leaf
		// isolation, and abort/idle settlement stay unproven by construction.
		assert.equal(NATIVE_SDK, undefined);
	});
});
