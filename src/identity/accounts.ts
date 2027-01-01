import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { PoolClient } from "pg";
import { audit, Rejection, sha256 } from "../write.ts";
import type { Principal } from "./access.ts";
import { projectAccess, workspaceAccess } from "./access.ts";

export type Credentials = { handle: string; password: string };

const derive = promisify(argon2);
const cost = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };
const prefix = `$argon2id$v=19$m=${cost.memory},t=${cost.passes},p=${cost.parallelism}$`;

function base64(bytes: Buffer) {
    return bytes.toString("base64").replace(/=+$/, "");
}

async function hashPassword(message: string) {
    const nonce = randomBytes(16);
    const tag = await derive("argon2id", { ...cost, message, nonce });
    return `${prefix}${base64(nonce)}$${base64(tag)}`;
}

async function matches(message: string, stored: string | undefined) {
    // Accept only our fixed PHC profile; never take work factors from storage.
    const parts = stored?.startsWith(prefix)
        ? /^([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(
              stored.slice(prefix.length),
          )
        : null;
    const nonce = parts ? Buffer.from(parts[1], "base64") : randomBytes(16);
    const expected = parts
        ? Buffer.from(parts[2], "base64")
        : Buffer.alloc(cost.tagLength);
    const tag = await derive("argon2id", { ...cost, message, nonce });
    return timingSafeEqual(tag, expected) && parts !== null;
}

async function liveGeneration(client: PoolClient, setup = false) {
    const { rows } = await client.query<{ generation: number }>(
        `select generation from installation where not safe_mode for ${setup ? "update" : "share"}`,
    );
    if (!rows[0]) throw new Rejection(503, "SAFE_MODE", "当前无法使用账号服务");
    return rows[0].generation;
}

async function startSession(
    client: PoolClient,
    userId: string,
    generation: number,
) {
    const token = randomBytes(32).toString("base64url");
    await client.query(
        `insert into sessions(token_hash,user_id,generation,expires_at)
         values ($1,$2,$3,clock_timestamp()+interval '7 days')`,
        [sha256(token), userId, generation],
    );
    return token;
}

async function provision(
    client: PoolClient,
    credentials: Credentials,
    localOwner: boolean,
) {
    const account = await client.query<{ id: string }>(
        `insert into accounts(handle,password_hash,local_owner) values ($1,$2,$3)
         on conflict (handle) do nothing returning id`,
        [
            credentials.handle,
            await hashPassword(credentials.password),
            localOwner,
        ],
    );
    if (!account.rows[0])
        throw new Rejection(409, "HANDLE_TAKEN", "该账号名已被使用");
    const userId = account.rows[0].id;
    const space = await client.query<{ id: string }>(
        `with personal as (
            insert into workspaces(name,personal_owner) values ('个人空间',$1) returning id
         ) insert into members(workspace_id,user_id,role)
           select id,$1,'owner' from personal returning workspace_id as id`,
        [userId],
    );
    return { userId, personalId: space.rows[0].id };
}

export async function createOwner(
    client: PoolClient,
    credentials: Credentials,
): Promise<string> {
    const { userId, generation } = await provisionOwner(client, credentials);
    return startSession(client, userId, generation);
}

export async function provisionOwner(
    client: PoolClient,
    credentials: Credentials,
) {
    // Check in a fresh statement after serializing on the singleton installation.
    const generation = await liveGeneration(client, true);
    const initialized = await client.query("select 1 from accounts limit 1");
    if (initialized.rowCount)
        throw new Rejection(409, "ALREADY_INITIALIZED", "已完成初始设置");
    const { userId, personalId } = await provision(client, credentials, true);
    await audit(client, {
        actorId: userId,
        workspaceId: personalId,
        command: "identity.setup",
        resourceId: userId,
    });
    return { userId, generation };
}

export async function login(
    client: PoolClient,
    credentials: Credentials,
): Promise<string> {
    const generation = await liveGeneration(client);
    // Disable must either precede this check or revoke the newly committed session.
    const { rows } = await client.query<{ id: string; password_hash: string }>(
        "select id,password_hash from accounts where handle=$1 and disabled_at is null for share",
        [credentials.handle],
    );
    const user = rows[0];
    if (!(await matches(credentials.password, user?.password_hash)) || !user)
        throw new Rejection(401, "INVALID_CREDENTIALS", "账号或口令错误");
    await audit(client, {
        actorId: user.id,
        workspaceId: null,
        command: "identity.login",
        resourceId: user.id,
    });
    return startSession(client, user.id, generation);
}

function invalidInvitation(): never {
    throw new Rejection(422, "INVALID_INVITATION", "邀请无效或已过期");
}

async function lockInvitation(
    client: PoolClient,
    digest: string,
    generation: number,
) {
    // Match disable's lock order: lock the issuer account before the invitation.
    const issuer = await client.query<{ id: string }>(
        `select a.id from accounts a join invitations i on i.issuer_id=a.id
         where i.token_hash=$1 and a.disabled_at is null for share of a`,
        [digest],
    );
    if (!issuer.rows[0]) invalidInvitation();
    const issuerId = issuer.rows[0].id;
    const { rows } = await client.query<{
        id: string;
        workspace_id: string;
        project_id: string | null;
    }>(
        `select id,workspace_id,project_id from invitations
         where token_hash=$1 and generation=$2 and issuer_id=$3 and used_by is null
           and revoked_at is null and expires_at>clock_timestamp() for update`,
        [digest, generation, issuerId],
    );
    const invitation = rows[0];
    if (!invitation) invalidInvitation();
    try {
        const workspace = await workspaceAccess(
            client,
            invitation.workspace_id,
            issuerId,
            true,
        );
        if (workspace.personal || workspace.role !== "owner")
            invalidInvitation();
        if (invitation.project_id) {
            const project = await projectAccess(
                client,
                invitation.project_id,
                issuerId,
                true,
            );
            if (
                project.workspaceId !== invitation.workspace_id ||
                project.ownerId !== issuerId
            )
                invalidInvitation();
        }
    } catch (error) {
        if (error instanceof Rejection && error.status === 404)
            invalidInvitation();
        throw error;
    }
    return invitation;
}

export async function redeem(
    client: PoolClient,
    credentials: Credentials & { token: string },
): Promise<string> {
    const generation = await liveGeneration(client);
    const invitation = await lockInvitation(
        client,
        sha256(credentials.token),
        generation,
    );
    const { userId } = await provision(client, credentials, false);
    const consumed = await client.query(
        "update invitations set used_by=$2 where id=$1 and expires_at>clock_timestamp()",
        [invitation.id, userId],
    );
    if (!consumed.rowCount) invalidInvitation();
    const workspaceId = invitation.workspace_id;
    await client.query(
        "insert into members(workspace_id,user_id,role) values ($1,$2,'member')",
        [workspaceId, userId],
    );
    if (invitation.project_id) {
        await client.query(
            "insert into project_members(workspace_id,project_id,user_id) values ($1,$2,$3)",
            [workspaceId, invitation.project_id, userId],
        );
    }
    await audit(client, {
        actorId: userId,
        workspaceId,
        command: "identity.redeem",
        resourceId: invitation.id,
    });
    return startSession(client, userId, generation);
}

export async function logout(
    client: PoolClient,
    actor: Principal,
    sessionHash: string,
): Promise<void> {
    const generation = await liveGeneration(client);
    const removed = await client.query(
        "delete from sessions where token_hash=$1 and user_id=$2 and generation=$3",
        [sessionHash, actor.id, generation],
    );
    if (removed.rowCount) {
        await audit(client, {
            actorId: actor.id,
            workspaceId: null,
            command: "identity.logout",
            resourceId: actor.id,
        });
    }
}
