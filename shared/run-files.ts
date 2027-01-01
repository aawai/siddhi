import { z } from "zod";
import { attachmentStart } from "./attachments.ts";

// The host is determined solely by the authorized lease.
const { operationId, name, mime, bytes, expectedDigest } =
    attachmentStart.shape;
export const runFileStart = z.strictObject({
    operationId,
    name,
    mime,
    bytes,
    expectedDigest,
});
export type RunFileStart = z.infer<typeof runFileStart>;
