// Fixed, non-musical noise burst: Opus timing can be checked on the decoded
// samples rather than inferred from a silent file's stated duration.
export function recording(ms: number) {
    const size = ms * 48;
    const bytes = Buffer.alloc(44 + size);
    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write("WAVEfmt ", 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(24000, 24);
    bytes.writeUInt32LE(48000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write("data", 36);
    bytes.writeUInt32LE(size, 40);
    let seed = 391;
    for (let p = 44; p < bytes.length; p += 2) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        bytes.writeInt16LE((seed >>> 18) - 8192, p);
    }
    return bytes;
}
