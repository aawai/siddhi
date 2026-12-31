import { z } from "zod";

export const maxRequestBytes = 1024 * 1024;
export const tooLarge = "内容不能超过 1 MiB";
export const health = z.strictObject({ status: z.literal("ok") });
export const readiness = z.strictObject({
    status: z.enum(["ready", "unavailable"]),
});
export const apiError = z.strictObject({
    error: z.strictObject({
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()),
        requestId: z.uuid(),
    }),
});
