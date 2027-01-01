import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ModelRef } from "../../shared/execution.ts";
import type { Receipt } from "../../shared/items.ts";
import type {
    CatalogEntry,
    CatalogRequest,
    ModelChange,
    ModelDirectory,
    ModelInfo,
    ModelView,
    ProviderChange,
    ProviderView,
} from "../../shared/providers.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { manage } from "../execution/identity.ts";
import { applyOnce, invalid, notFound, Rejection } from "../write.ts";
import { emptyInfo, mergeInfo, validateEdit } from "./catalog.ts";
import { type Envelope, seal, unseal } from "./vault.ts";
export { parseCatalog } from "./catalog.ts";

type ProviderRow = Omit<ProviderView, "credential"> & {
    anonymous: boolean;
    secret: Envelope | null;
};
const providerFields = `id,revision,name,protocol,base_url as "baseUrl",enabled,anonymous,secret,
    to_json(last_refresh) as "lastRefresh",last_error as "lastError"`;
const modelFields = `id,provider_id as "providerId",revision,name,display_name as "displayName",enabled,
    is_default as "isDefault",info,input_micros_per_million::float8 as "inputMicrosPerMillion",
    output_micros_per_million::float8 as "outputMicrosPerMillion"`;

async function getProvider(
    c: PoolClient,
    workspaceId: string,
    providerId: string,
    revision: number,
    edit: boolean,
) {
    const { rows } = await c.query<ProviderRow>(
        `select ${providerFields} from model_providers
        where workspace_id=$1 and id=$2 for ${edit ? "update" : "share"}`,
        [workspaceId, providerId],
    );
    const row = rows[0] ?? notFound();
    if (row.revision !== revision)
        throw new Rejection(
            409,
            "PROVIDER_STALE",
            "服务商配置已变化，请刷新后重新核对",
        );
    if (!edit && !row.enabled)
        throw new Rejection(409, "PROVIDER_DISABLED", "服务商已停用");
    return row;
}

async function view(
    db: DatabaseTarget,
    workspaceId: string,
    row: ProviderRow,
    expose: boolean,
) {
    const { anonymous, secret, ...fields } = row;
    const key = secret && (await unseal(db, workspaceId, row, secret));
    const provider: ProviderView = {
        ...fields,
        credential: anonymous
            ? "anonymous"
            : key
              ? "configured"
              : secret
                ? "reauthorize"
                : "missing",
    };
    const apiKey = expose && key ? key.toString() : null;
    key?.fill(0);
    return { provider, apiKey };
}

export async function readDirectory(
    c: PoolClient,
    db: DatabaseTarget,
    workspaceId: string,
): Promise<ModelDirectory> {
    const controls = await c.query<{ enabled: boolean; generation: number }>(
        "select enabled,generation from model_controls where workspace_id=$1",
        [workspaceId],
    );
    const { rows } = await c.query<ProviderRow>(
        `select ${providerFields} from model_providers where workspace_id=$1 order by name,id`,
        [workspaceId],
    );
    const providers: ProviderView[] = [];
    for (const row of rows)
        providers.push((await view(db, workspaceId, row, false)).provider);
    const models = await c.query<ModelView>(
        `select ${modelFields} from model_catalog where workspace_id=$1 order by is_default desc,display_name,id`,
        [workspaceId],
    );
    return {
        ...(controls.rows[0] ?? { enabled: false, generation: 1 }),
        providers,
        models: models.rows,
    };
}

export async function requireProvider(
    c: PoolClient,
    db: DatabaseTarget,
    workspaceId: string,
    providerId: string,
    revision: number,
): Promise<{ provider: ProviderView; apiKey: string | null }> {
    const row = await getProvider(c, workspaceId, providerId, revision, false);
    const result = await view(db, workspaceId, row, true);
    if (!row.anonymous && !result.apiKey)
        throw new Rejection(
            409,
            "PROVIDER_CREDENTIAL",
            "服务商缺少有效凭据，请重新授权",
        );
    return result;
}

async function getModel(
    c: PoolClient,
    workspaceId: string,
    providerId: string,
    modelId: string,
    revision: number,
    edit: boolean,
) {
    const { rows } = await c.query<ModelView>(
        `select ${modelFields} from model_catalog where workspace_id=$1 and provider_id=$2 and id=$3 for ${edit ? "update" : "share"}`,
        [workspaceId, providerId, modelId],
    );
    const model = rows[0] ?? notFound();
    if (revision !== model.revision)
        throw new Rejection(
            409,
            "MODEL_STALE",
            "模型配置已变化，请刷新后重新核对",
        );
    if (!edit && !model.enabled)
        throw new Rejection(409, "MODEL_DISABLED", "模型已停用");
    return model;
}

export async function requireModel(
    c: PoolClient,
    workspaceId: string,
    ref: ModelRef,
): Promise<ModelView> {
    await getProvider(
        c,
        workspaceId,
        ref.providerId,
        ref.providerRevision,
        false,
    );
    return getModel(
        c,
        workspaceId,
        ref.providerId,
        ref.modelId,
        ref.modelRevision,
        false,
    );
}

export async function saveProvider(
    c: PoolClient,
    db: DatabaseTarget,
    actorId: string,
    workspaceId: string,
    input: ProviderChange,
): Promise<Receipt> {
    const { operationId, providerId, revision, name, protocol, enabled, key } =
        input;
    const authorize = () => manage(c, actorId, workspaceId);
    await authorize();
    return applyOnce(
        c,
        { actorId, workspaceId, operationId, command: "model.provider" },
        input,
        authorize,
        async () => {
            if (!providerId && revision !== 0)
                invalid("新增服务商时版本应为零");
            if (key && input.anonymous) invalid("匿名连接不能同时设置密钥");
            const old = providerId
                ? await getProvider(c, workspaceId, providerId, revision, true)
                : null;
            const baseUrl = new URL(input.baseUrl).href;
            if (baseUrl.length > 2048) invalid("规范化基础地址过长");
            const changed =
                old !== null &&
                (old.protocol !== protocol || old.baseUrl !== baseUrl);
            const id = old?.id ?? randomUUID();
            const anonymous =
                !key &&
                (input.anonymous ?? (!changed && old?.anonymous === true));
            const clear = key === null && input.anonymous === false;
            let secret =
                changed || anonymous || clear ? null : (old?.secret ?? null);
            if (key) {
                // Serialize first key creation across workspaces in this installation.
                await c.query(
                    "select pg_advisory_xact_lock(hashtextextended('model:master',0))",
                );
                secret = await seal(
                    db,
                    workspaceId,
                    { id, protocol, baseUrl },
                    key,
                );
            }
            const fields = [
                workspaceId,
                id,
                name,
                protocol,
                baseUrl,
                enabled,
                anonymous,
                secret,
            ];
            if (old) {
                await c.query(
                    `update model_providers set name=$3,protocol=$4,base_url=$5,enabled=$6,anonymous=$7,secret=$8,
                revision=revision+1,last_error=case when not $9 then last_error end,last_refresh=case when not $9 then last_refresh end
                where workspace_id=$1 and id=$2`,
                    [...fields, changed],
                );
                if (changed)
                    await c.query(
                        `update model_catalog set enabled=false,is_default=false,info=$3,
                input_micros_per_million=null,output_micros_per_million=null,revision=revision+1 where workspace_id=$1 and provider_id=$2`,
                        [workspaceId, id, emptyInfo()],
                    );
                else if (!enabled)
                    await c.query(
                        `update model_catalog set is_default=false,revision=revision+1 where workspace_id=$1 and provider_id=$2 and is_default`,
                        [workspaceId, id],
                    );
            } else {
                await c.query(
                    `insert into model_providers(workspace_id,id,name,protocol,base_url,enabled,anonymous,secret) values($1,$2,$3,$4,$5,$6,$7,$8)`,
                    fields,
                );
            }
            return { id, revision: revision + 1 };
        },
    );
}

export async function saveModel(
    c: PoolClient,
    _db: DatabaseTarget,
    actorId: string,
    workspaceId: string,
    input: ModelChange,
): Promise<Receipt> {
    const {
        operationId,
        providerId,
        providerRevision,
        modelId,
        revision,
        name,
        displayName,
        enabled,
        isDefault,
        info,
        inputMicrosPerMillion,
        outputMicrosPerMillion,
    } = input;
    const authorize = () => manage(c, actorId, workspaceId);
    await authorize();
    return applyOnce(
        c,
        { actorId, workspaceId, operationId, command: "model.configure" },
        input,
        authorize,
        async () => {
            if (!modelId && revision !== 0) invalid("新增模型时版本应为零");
            if (isDefault && !enabled) invalid("默认模型必须启用");
            // Serialize default switches even across providers, including the first default.
            if (isDefault)
                await c.query(
                    "select pg_advisory_xact_lock(hashtextextended('model:default:'||$1,0))",
                    [workspaceId.toLowerCase()],
                );
            const provider = await getProvider(
                c,
                workspaceId,
                providerId,
                providerRevision,
                true,
            );
            if (!provider.enabled && enabled) invalid("请先启用服务商");
            const old = modelId
                ? await getModel(
                      c,
                      workspaceId,
                      providerId,
                      modelId,
                      revision,
                      true,
                  )
                : null;
            if (old && old.name !== name)
                invalid("模型标识不可修改，请新增模型");
            validateEdit(info, old?.info);
            const id = old?.id ?? randomUUID();
            if (isDefault)
                await c.query(
                    `update model_catalog set is_default=false,revision=revision+1 where workspace_id=$1 and is_default and id<>$2`,
                    [workspaceId, id],
                );
            const fields = [
                workspaceId,
                providerId,
                id,
                displayName,
                enabled,
                isDefault,
                info,
                inputMicrosPerMillion,
                outputMicrosPerMillion,
            ];
            if (old) {
                await c.query(
                    `update model_catalog set display_name=$4,enabled=$5,is_default=$6,info=$7,input_micros_per_million=$8,
                output_micros_per_million=$9,revision=revision+1 where workspace_id=$1 and provider_id=$2 and id=$3`,
                    fields,
                );
            } else {
                const inserted = await c.query(
                    `insert into model_catalog(workspace_id,provider_id,id,display_name,enabled,is_default,info,input_micros_per_million,output_micros_per_million,name)
                values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(provider_id,name) do nothing`,
                    [...fields, name],
                );
                if (!inserted.rowCount)
                    throw new Rejection(
                        409,
                        "MODEL_EXISTS",
                        "此服务商已登记该模型，请刷新后编辑",
                    );
            }
            return { id, revision: revision + 1 };
        },
    );
}

const errors: Record<string, string> = {
    MODEL_AUTH: "服务商拒绝鉴权",
    MODEL_TIMEOUT: "服务商请求超时",
    MODEL_UNSUPPORTED: "服务商不支持此接口",
    MODEL_REDIRECT: "服务商返回重定向，已拒绝",
    MODEL_LIMIT: "服务商响应超限",
    MODEL_TARGET: "服务商目标未获准",
    CATALOG_INVALID: "服务商返回的模型清单无效",
    AI_DISABLED: "模型服务已关闭",
    PROVIDER_DISABLED: "服务商已停用",
    PROVIDER_CREDENTIAL: "服务商凭据需要重新授权",
};

export async function saveCatalog(
    c: PoolClient,
    workspaceId: string,
    request: CatalogRequest,
    entries: CatalogEntry[] | null,
    error: string | null,
): Promise<void> {
    const { providerId, providerRevision } = request;
    const refresh =
        request.purpose === "catalog" && error === null && entries !== null;
    const status = await c.query(
        `update model_providers set last_error=$4,last_refresh=case when $5 then clock_timestamp() else last_refresh end
        where workspace_id=$1 and id=$2 and revision=$3`,
        [
            workspaceId,
            providerId,
            providerRevision,
            error === null
                ? null
                : Object.hasOwn(errors, error)
                  ? errors[error]
                  : "服务商请求失败",
            refresh,
        ],
    );
    if (!status.rowCount)
        throw new Rejection(
            409,
            "PROVIDER_STALE",
            "服务商配置已变化，请刷新后重新核对",
        );
    if (!refresh || !entries.length) return;
    const { rows } = await c.query<{ name: string; info: ModelInfo }>(
        `select name,info from model_catalog where workspace_id=$1 and provider_id=$2 and name=any($3::text[])`,
        [workspaceId, providerId, entries.map((entry) => entry.name)],
    );
    const saved = new Map(rows.map((row) => [row.name, row.info]));
    const merged = entries.map((entry) => {
        const old = saved.get(entry.name);
        return old
            ? { name: entry.name, info: mergeInfo(entry.info, old) }
            : entry;
    });
    await c.query(
        `insert into model_catalog(workspace_id,provider_id,name,display_name,enabled,is_default,info)
        select $1,$2,name,name,false,false,info from jsonb_to_recordset($3::jsonb) as m(name text,info jsonb)
        on conflict(provider_id,name) do update set info=excluded.info,revision=model_catalog.revision+1
        where model_catalog.info is distinct from excluded.info`,
        [workspaceId, providerId, JSON.stringify(merged)],
    );
}
