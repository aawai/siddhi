import { z } from "zod";

export const id = z.uuid().toLowerCase();
export const name = z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.includes("\0") && !/\p{Cs}/u.test(value));
export const identity = z.strictObject({ id, handle: z.string() });
const handle = z
    .string()
    .trim()
    .normalize("NFC")
    .min(1)
    .max(64)
    .regex(/^[\p{L}\p{N}_.-]+$/u);
export const credentials = z.strictObject({
    handle,
    password: z.string().min(10).max(256),
});
export const inviteCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const redeemInvite = credentials.extend({ token: inviteCode });
export const createTeam = z.strictObject({ name });
export const createProject = z.strictObject({ name, private: z.boolean() });
export const invite = z.strictObject({ projectId: id.nullable() });
export const created = z.strictObject({ id });
export const success = z.strictObject({ ok: z.literal(true) });
export const invitation = z.strictObject({
    token: inviteCode,
    expiresAt: z.iso.datetime(),
});
export const disable = z.strictObject({ userId: id });
export const grant = z.strictObject({ userId: id, grant: z.boolean() });
export const project = z.strictObject({
    id,
    name,
    private: z.boolean(),
    ownerId: id,
    memberIds: z.array(id),
});
export const member = identity.extend({ role: z.enum(["owner", "member"]) });
export const workspace = z.strictObject({
    id,
    name,
    personal: z.boolean(),
    role: z.enum(["owner", "member"]),
    members: z.array(member),
    projects: z.array(project),
});
const sessionInfo = z.strictObject({
    initialized: z.boolean(),
    localSetup: z.boolean(),
    insecure: z.boolean(),
    localOwner: z.boolean(),
    workspaces: z.array(workspace),
});
export const session = z.union([
    sessionInfo.extend({ user: identity, epoch: z.string().min(1) }),
    sessionInfo.extend({ user: z.null(), epoch: z.null() }),
]);
export type Session = z.infer<typeof session>;
export type Workspace = z.infer<typeof workspace>;
export type Person = z.infer<typeof identity>;
