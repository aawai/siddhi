import assert from "node:assert/strict";
import { test } from "node:test";
import { listenerPolicy } from "../../src/identity/network.ts";

test("sharing requires an exact origin, explicit plaintext opt-in and no remote initialization", () => {
    assert.equal(listenerPolicy("127.0.0.1").local, true);
    assert.throws(() => listenerPolicy("0.0.0.0"), /SIDDHI_ORIGIN_REQUIRED/);
    assert.throws(
        () => listenerPolicy("0.0.0.0", "http://siddhi.internal"),
        /SIDDHI_ALLOW_HTTP_REQUIRED/,
    );
    for (const input of [
        "https://name@siddhi.internal",
        "http://siddhi.internal/api",
        "ftp://siddhi.internal",
        "*",
    ])
        assert.throws(
            () => listenerPolicy("0.0.0.0", input, true),
            /INVALID_SIDDHI_ORIGIN/,
        );
    const secure = listenerPolicy("127.0.0.1", "https://siddhi.internal");
    assert.deepEqual(
        [secure.local, secure.secure, secure.insecure],
        [false, true, false],
    );
    const lan = listenerPolicy("0.0.0.0", "http://siddhi.internal", true);
    assert.deepEqual(
        [lan.local, lan.secure, lan.insecure],
        [false, false, true],
    );
});
