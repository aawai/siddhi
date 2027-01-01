import { chmod, lstat, readdir, rename, unlink } from "node:fs/promises";
import { requireLayout } from "./layout.ts";
import { stagedData, discardStage } from "./stages.ts";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
    errorCode,
    failure,
    markInstalled,
    readMarker,
    syncDirectory,
    readPrivate,
    writePrivate,
} from "./storage.ts";
import { systemIdentifier } from "./system-id.ts";

const switchFile = ".siddhi-switch.json";
const marker = z
    .strictObject({
        update: z
            .strictObject({
                from: z.literal([18, 19]),
                backupId: z.uuidv7(),
                build: z
                    .string()
                    .regex(/^[0-9a-f]{64}$/)
                    .optional(),
            })
            .optional(),
        installationId: z.uuid(),
        generation: z.int().positive(),
        previous: z.string().regex(/^\d+$/),
        replacement: z.string().regex(/^\d+$/),
        stage: z.uuid(),
    })
    .refine((p) => p.update || p.generation >= 2);
export type SwitchPlan = z.infer<typeof marker>;
function previousPath(root: string, plan: SwitchPlan) {
    return join(
        root,
        plan.update
            ? "pgdata.update-" + plan.stage
            : "pgdata.before-" + plan.generation,
    );
}
async function exists(path: string) {
    try {
        if (!(await lstat(path)).isDirectory()) throw failure("INVALID_SWITCH");
        return true;
    } catch (error) {
        if (errorCode(error) === "ENOENT") return false;
        throw error;
    }
}
async function requireOwned(path: string, dev: number) {
    const file = await lstat(path);
    if (file.dev !== dev) throw failure("UNSUPPORTED_STORAGE_LAYOUT");
    if (file.uid !== process.getuid?.() || (file.isFile() && file.nlink !== 1))
        throw failure("UNSAFE_STORAGE_OWNER");
}
async function inspectRetained(path: string, freeze: boolean, dev: number) {
    await requireOwned(path, dev);
    for (const entry of await readdir(path, { withFileTypes: true })) {
        const item = join(path, entry.name);
        if (entry.isDirectory()) await inspectRetained(item, freeze, dev);
        else if (entry.isFile()) {
            await requireOwned(item, dev);
            if (freeze) await chmod(item, 0o400);
        } else throw failure("UNSUPPORTED_STORAGE_ENTRY");
    }
    if (freeze) await chmod(path, 0o500);
}

export async function beginSwitch(root: string, plan: SwitchPlan) {
    marker.parse(plan);
    const info = await readMarker(root);
    const active = join(root, "pgdata");
    const staged = stagedData(root, plan.stage);
    if (
        info.installationId !== plan.installationId ||
        info.systemId !== plan.previous ||
        info.pgMajor !== (plan.update?.from ?? 19) ||
        plan.previous === plan.replacement ||
        (await exists(previousPath(root, plan))) ||
        !(await exists(active)) ||
        !(await exists(staged))
    )
        throw failure("INVALID_SWITCH");
    if (
        (await systemIdentifier(active, undefined, plan.update?.from)) !==
            plan.previous ||
        (await systemIdentifier(staged)) !== plan.replacement
    )
        throw failure("CLUSTER_MISMATCH");
    const dev = await requireLayout(root, [active, dirname(staged), staged]);
    await inspectRetained(active, false, dev);
    await syncDirectory(dirname(staged));
    await writePrivate(join(root, switchFile), JSON.stringify(plan));
    await syncDirectory(root);
}

// A durable intent precedes the first rename. A restart rolls forward only the
// verified isolated cluster, never an arbitrary directory or a newly empty DB.
export async function finishSwitch(root: string) {
    const path = join(root, switchFile);
    let raw: string;
    try {
        raw = await readPrivate(path);
    } catch (error) {
        if (errorCode(error) === "ENOENT") return;
        throw error;
    }
    const plan = marker.parse(JSON.parse(raw));
    const info = await readMarker(root);
    if (
        info.installationId !== plan.installationId ||
        ![plan.previous, plan.replacement].includes(info.systemId) ||
        info.pgMajor !==
            (info.systemId === plan.previous
                ? (plan.update?.from ?? 19)
                : 19) ||
        plan.previous === plan.replacement
    )
        throw failure("INVALID_SWITCH");
    const active = join(root, "pgdata");
    const old = previousPath(root, plan);
    const staged = stagedData(root, plan.stage);
    const hasStage = await exists(staged);
    const retained = await exists(old);
    const hasActive = await exists(active);
    if (
        (!hasStage && (!retained || !hasActive)) ||
        (hasStage && retained === hasActive)
    )
        throw failure("INVALID_SWITCH");
    if (
        (await systemIdentifier(
            retained ? old : active,
            undefined,
            plan.update?.from,
        )) !== plan.previous ||
        (await systemIdentifier(hasStage ? staged : active)) !==
            plan.replacement
    )
        throw failure("CLUSTER_MISMATCH");
    const dev = await requireLayout(root, [
        retained ? old : active,
        ...(hasStage ? [dirname(staged), staged] : [active]),
    ]);
    if (!retained) {
        await rename(active, old);
        await syncDirectory(root);
    }
    await inspectRetained(old, true, dev);
    if (hasStage) {
        await rename(staged, active);
        await syncDirectory(dirname(staged));
        await syncDirectory(root);
    }
    if (info.systemId !== plan.replacement)
        await markInstalled(root, plan.installationId, plan.replacement, {
            switchedAt: new Date().toISOString(),
            build: plan.update ? plan.update.build : info.build,
            updated: plan.update
                ? { from: plan.update.from, backupId: plan.update.backupId }
                : undefined,
        });
    await unlink(path);
    await syncDirectory(root);
    await discardStage(root, plan.installationId, plan.stage);
    return plan.update;
}
