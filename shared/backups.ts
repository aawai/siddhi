import { z } from "zod";
const intervalMinutes = z.int().min(1).max(10080);
export const changeSchedule = z.strictObject({
    intervalMinutes,
    expectedNext: z.string().nullable(),
    runNow: z.boolean(),
});
const point = z.strictObject({
    id: z.uuid(),
    kind: z.enum(["scheduled", "manual", "migration"]),
    finishedAt: z.string(),
    error: z.string().nullable(),
});
export const backupStatus = z.strictObject({
    availableBytes: z.int().nonnegative(),
    intervalMinutes,
    nextAt: z.string().nullable(),
    lastError: z.string().nullable(),
    lastSuccess: point.nullable(),
    lastAttempt: point.nullable(),
});
export type BackupStatus = z.infer<typeof backupStatus>;
