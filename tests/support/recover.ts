import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import type { Database } from "../../src/database/instance.ts";
import {
    issueRecoveryToken,
    reviewAccess,
    resumeAccess,
} from "../../src/database/recovery-access.ts";
import { readPrivate } from "../../src/database/storage.ts";

export async function resumeReviewed(db: Database) {
    const review = await reviewAccess(db);
    await issueRecoveryToken(db);
    const users = review.users.filter((u) => !u.disabled).map((u) => u.userId);
    await resumeAccess(db, await readPrivate(join(db.root, "recovery-token")), {
        generation: db.generation,
        backupId: review.backupId,
        userIds: users,
        memberships: review.memberships
            .filter((m) => users.includes(m.userId) && m.active)
            .map(({ workspaceId, userId, role }) => ({
                workspaceId,
                userId,
                role,
            })),
        projects: review.projects
            .filter((p) => users.includes(p.userId))
            .map(({ projectId, userId }) => ({ projectId, userId })),
    });
}

export function admin(root: string, ...args: string[]) {
    return promisify(execFile)(
        process.execPath,
        [
            "--import",
            "./scripts/offline.ts",
            "--import",
            "reylo/register",
            "scripts/admin.ts",
            ...args,
        ],
        { env: { ...process.env, SIDDHI_DATA: root } },
    );
}
