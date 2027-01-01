import {
    chargeReview,
    confirmCharges,
    settleRecovered,
} from "../src/metering/recovery.ts";
import {
    publicationReview,
    settlePublication,
} from "../src/delivery/recovered-approvals.ts";
import { join } from "node:path";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { openDatabase } from "../src/database/instance.ts";
import { createBackup } from "../src/database/backup.ts";
import { fetchBackup } from "../src/backups/transfers.ts";
import {
    issueRecoveryToken,
    reviewAccess,
    resumeAccess,
} from "../src/database/recovery-access.ts";
import { errorCode, failure, readPrivate } from "../src/database/storage.ts";

const [command, argument, confirmation] = process.argv.slice(2);
async function run() {
    if (
        !command ||
        ![
            "backup",
            "fetch-backup",
            "verify",
            "restore",
            "recovery-token",
            "review",
            "resume",
            "review-charges",
            "review-publications",
            "settle-publication",
            "approve-charges",
            "settle-order",
        ].includes(command)
    )
        throw failure("INVALID_COMMAND");
    const confirmed = [
        "restore",
        "resume",
        "approve-charges",
        "settle-order",
        "settle-publication",
    ].includes(command);
    const needsInput =
        confirmed || command === "verify" || command === "fetch-backup";
    if (confirmed && (!argument || confirmation !== "--confirm"))
        throw failure("CONFIRMATION_REQUIRED");
    if (process.argv.length !== (confirmed ? 5 : needsInput ? 4 : 3))
        throw failure("INVALID_ARGUMENTS");
    if (
        (command === "verify" ||
            command === "restore" ||
            command === "fetch-backup") &&
        !z.uuidv7().safeParse(argument).success
    )
        throw failure("INVALID_BACKUP");
    const db = await openDatabase(undefined, "admin");
    try {
        if (command === "backup") {
            if (!(await db.ready())) throw failure("NOT_READY");
            const point = await createBackup(db, "manual");
            return process.env.SIDDHI_BACKUP_TARGET_FILE
                ? { backup: point, externalVerified: true }
                : { backup: point, warning: "仅本机备份不防整盘损坏。" };
        }
        if (command === "fetch-backup")
            return {
                backup: await fetchBackup(db, argument!),
                switched: false,
            };
        if (command === "verify" || command === "restore") {
            return await db.restore(argument!, command === "restore");
        }
        if (command === "recovery-token") {
            await issueRecoveryToken(db);
            return { file: "recovery-token", expiresInMinutes: 15 };
        }
        if (command === "review") return await reviewAccess(db);
        if (command === "review-charges") return await chargeReview(db);
        if (command === "review-publications")
            return await publicationReview(db);
        const selection = JSON.parse(await readFile(argument!, "utf8"));
        if (command === "approve-charges")
            return await confirmCharges(db, selection);
        if (command === "settle-publication")
            return await settlePublication(db, selection);
        if (command === "settle-order")
            return await settleRecovered(db, selection);
        await resumeAccess(
            db,
            await readPrivate(join(db.root, "recovery-token")),
            selection,
        );
        return { generation: db.generation, manualAccess: true };
    } finally {
        await db.stop();
    }
}
try {
    console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
    console.error(
        JSON.stringify({
            code: errorCode(error),
            cause: errorCode((error as Error).cause),
        }),
    );
    process.exitCode = 1;
}
