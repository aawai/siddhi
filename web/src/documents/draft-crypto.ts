import { hexToBytes } from "@noble/ciphers/utils.js";

const nonceSize = 12;
function encode(bytes: Uint8Array) {
    // Each complete slice must have a multiple-of-three length so intermediate
    // chunks never contain base64 padding. Avoid spreading a full document.
    let encoded = "";
    const step = 3 * 8192;
    for (let i = 0; i < bytes.length; i += step)
        encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + step)));
    return encoded;
}
async function transform(
    mode: "encrypt" | "decrypt",
    keyHex: string,
    iv: Uint8Array<ArrayBuffer>,
    bytes: Uint8Array<ArrayBuffer>,
) {
    const key = hexToBytes(keyHex);
    if (crypto.subtle) {
        const handle = await crypto.subtle.importKey(
            "raw",
            key,
            "AES-GCM",
            false,
            [mode],
        );
        return new Uint8Array(
            await crypto.subtle[mode]({ name: "AES-GCM", iv }, handle, bytes),
        );
    }
    // Explicitly enabled HTTP LAN origins lack SubtleCrypto. Keep exactly the
    // same authenticated format; this does not encrypt the HTTP connection.
    const { gcm } = await import("@noble/ciphers/aes.js");
    return gcm(key, iv)[mode](bytes);
}
export async function sealDraft(keyHex: string, plain: string) {
    const iv = crypto.getRandomValues(new Uint8Array(nonceSize));
    const body = await transform(
        "encrypt",
        keyHex,
        iv,
        new TextEncoder().encode(plain),
    );
    return encode(iv) + encode(body);
}
export async function openDraft(keyHex: string, encoded: string) {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    if (bytes.length < nonceSize + 16) throw new Error("草稿数据不完整");
    const value = await transform(
        "decrypt",
        keyHex,
        bytes.subarray(0, nonceSize),
        bytes.subarray(nonceSize),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
}
