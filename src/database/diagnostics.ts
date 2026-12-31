import type { Readable } from "node:stream";

// The supervisor forces LC_ALL=C. Drain the entire stream but retain no log text.
export function monitorDiskSpace(stderr: Readable) {
    const message = "No space left on device";
    let suffix = "";
    let full = false;
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
        if (full) return;
        const combined = suffix + chunk;
        full = combined.includes(message);
        suffix = full ? "" : combined.slice(1 - message.length);
    });
    return () => full;
}
