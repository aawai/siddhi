import { z } from "zod";
import { operation, revision } from "./documents.ts";
import { name } from "./identity.ts";
import { itemStatus, itemSummary } from "./items.ts";

const resource = z.uuidv7().refine((value) => value === value.toLowerCase());
const day = z.iso.date().refine((value) => !value.startsWith("0000"));
const label = name.refine((value) => !/[,，]/.test(value));
const priority = z.int().min(0).max(3);
const fields = z.strictObject({
    priority,
    tags: z
        .array(label)
        .max(20)
        .refine((tags) => new Set(tags).size === tags.length),
    dueAt: day.nullable(),
    plannedRelease: name.or(z.literal("")),
    milestoneId: resource.nullable(),
});
export const planChange = operation.extend({
    revision,
    change: z.union([
        fields.partial().refine((value) => Object.keys(value).length > 0),
        z.strictObject({ archived: z.boolean() }),
    ]),
});
export const createMilestone = operation.extend({
    projectId: resource.nullable(),
    name,
    dueAt: day.nullable(),
});
export const milestoneList = z.array(
    createMilestone.omit({ operationId: true }).extend({
        id: resource,
        total: z.int().nonnegative(),
        done: z.int().nonnegative(),
    }),
);
export const archiveProject = operation.extend({
    revision,
    archived: z.boolean(),
});
export const projectList = z.array(
    archiveProject.omit({ operationId: true }).extend({ id: resource, name }),
);
export const followItem = operation.extend({ following: z.boolean() });
export const pageSize = 50;
export const queueQuery = z
    .strictObject({
        page: z
            .string()
            .regex(/^[1-9]\d{0,7}$/)
            .optional(),
        sort: z
            .enum(["updated", "oldest", "priority", "due", "title"])
            .optional(),
        projectId: resource.or(z.literal("none")).optional(),
        itemId: resource.optional(),
        status: itemStatus.optional(),
        ownerId: resource.optional(),
        assigneeId: resource.or(z.literal("none")).optional(),
        tag: label.optional(),
        priority: z.enum(["0", "1", "2", "3"]).optional(),
        dueFrom: day.optional(),
        dueTo: day.optional(),
        plannedRelease: name.optional(),
        milestoneId: resource.optional(),
        blocked: z.enum(["yes", "no"]).optional(),
        following: z.literal("yes").optional(),
        archived: z.literal("yes").optional(),
    })
    .refine((q) => !q.dueFrom || !q.dueTo || q.dueFrom <= q.dueTo);
export const queuePage = z.strictObject({
    items: z
        .array(
            itemSummary.extend({
                ...fields.shape,
                following: z.boolean(),
                blocked: z.boolean(),
            }),
        )
        .max(pageSize),
    hasMore: z.boolean(),
});
export type QueueQuery = z.infer<typeof queueQuery>;
export type QueuePage = z.infer<typeof queuePage>;
export type QueueItem = QueuePage["items"][number];
export type PlanChange = z.infer<typeof planChange>;
export type Milestones = z.infer<typeof milestoneList>;
export type ArchiveProjects = z.infer<typeof projectList>;
