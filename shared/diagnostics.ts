import { z } from "zod";

export const diagnosticWindow = z.strictObject({
    minutes: z.int().min(1).max(1440),
});
export const diagnosticLimit = 128;
export const requestError = z.enum([
    "INVALID_INPUT",
    "INVALID_TRANSITION",
    "NOT_FOUND",
    "FORBIDDEN",
    "SIGN_IN_REQUIRED",
    "ORIGIN_DENIED",
    "ACCOUNT_CHANGED",
    "EPOCH_CHANGED",
    "EXPECTED_SESSION_REQUIRED",
    "IDEMPOTENCY_CONFLICT",
    "TOO_LARGE",
    "OFFSET_CONFLICT",
    "SCHEDULE_STALE",
    "NOT_READY",
    "INTERNAL_ERROR",
    "OTHER",
]);
export const backupError = z.enum([
    "ENOSPC",
    "EACCES",
    "INVALID_BACKUP_TARGET",
    "BACKUP_TARGET_UNAVAILABLE",
    "BACKUP_UPLOAD_FAILED",
    "BACKUP_DOWNLOAD_FAILED",
    "BACKUP_COPY_MISMATCH",
    "OTHER",
]);
const instant = z.iso.datetime();
const errorEntry = z.strictObject({
    at: instant,
    requestId: z.uuidv4(),
    status: z.int().min(400).max(599),
    code: requestError,
});
export type DiagnosticError = z.infer<typeof errorEntry>;
export const diagnosticBundle = z.strictObject({
    requestId: z.uuidv4(),
    from: instant,
    until: instant,
    build: z.strictObject({
        source: z.enum(["SHA256SUMS", "src/app.ts"]),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        platform: z.enum(["linux", "darwin", "win32"]),
        arch: z.enum(["x64", "arm64"]),
        node: z.string().regex(/^\d+\.\d+\.\d+$/),
        postgres: z.int().positive(),
    }),
    errors: z.array(errorEntry).max(diagnosticLimit),
    backups: z
        .array(
            z.strictObject({
                at: instant,
                kind: z.enum(["manual", "migration", "scheduled", "schedule"]),
                target: z.enum(["local", "mount", "s3", "invalid", "unknown"]),
                result: z.enum(["verified", "failed"]),
                code: backupError.nullable(),
            }),
        )
        .max(diagnosticLimit),
    recovery: z
        .array(
            z.strictObject({
                at: instant,
                step: z.enum([
                    "freeze",
                    "switch",
                    "orders",
                    "charges",
                    "publication",
                    "resume",
                ]),
                result: z.enum([
                    "completed",
                    "verified",
                    "frozen",
                    "success",
                    "failed",
                ]),
            }),
        )
        .max(diagnosticLimit),
});
