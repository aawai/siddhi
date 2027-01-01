import { useState } from "react";
import type { Workspace } from "../../../shared/identity.ts";
import {
    exitHistory,
    modelDirectory,
    type CatalogRequest,
    type ControlChange,
    type ExitView,
    type ModelView,
    type ProviderView,
} from "../../../shared/providers.ts";
import { receipt } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import { ModelList, ModelEditor } from "./catalog.tsx";
import { ProviderEditor, credentialLabel, protocols } from "./provider.tsx";
import { Targets, purposes } from "./targets.tsx";
import "./settings.css";

const events = {
    enabled: "开启 AI",
    disabled: "关闭 AI",
    permitted: "获准，是否发出待核对",
    dispatched: "已发出",
    cancelled: "已取消，未发出",
    refused: "已拒绝",
};
const reasons: Record<string, string> = {
    AI_DISABLED: "空间 AI 已关闭",
    AI_GENERATION: "原授权已失效",
    MODEL_AUTH: "鉴权失败",
    MODEL_TIMEOUT: "连接超时",
    MODEL_UNSUPPORTED: "接口不支持",
    MODEL_REDIRECT: "拒绝跳转",
    MODEL_FAILED: "请求失败",
    MODEL_LIMIT: "超过请求限制",
    MODEL_TARGET: "目标未获放行",
    MODEL_REPLAY: "重复请求",
    CATALOG_INVALID: "清单格式无效",
    BUDGET_EXHAUSTED: "预算不足",
};
function Exits({
    path,
    providers,
}: {
    path: string;
    providers: ProviderView[];
}) {
    const load = useRead(path + "/exits", exitHistory, path);
    function describe(item: ExitView) {
        const name = providers.find((p) => p.id === item.providerId)?.name;
        return [
            when(item.at),
            name,
            item.purpose && purposes[item.purpose],
            events[item.event],
            item.code && (reasons[item.code] ?? "未通过出口核对"),
            `第 ${item.generation} 代`,
        ]
            .filter(Boolean)
            .join(" · ");
    }
    return (
        <details>
            <summary>出口回执</summary>
            <ReadResult load={load}>
                {(history) => (
                    <>
                        <p>
                            最近关闭：
                            {history.lastClosure
                                ? describe(history.lastClosure)
                                : "尚无记录"}
                        </p>
                        <p>
                            最后出站：
                            {history.lastExit
                                ? describe(history.lastExit)
                                : "尚无记录"}
                        </p>
                        {history.recent.map((item) => (
                            <div
                                className="line meta"
                                key={item.operationId + item.event + item.at}
                            >
                                <span>{describe(item)}</span>
                                <span>操作编号：{item.operationId}</span>
                            </div>
                        ))}
                        <button
                            type="button"
                            className="quiet"
                            onClick={load.reload}
                        >
                            重新读取回执
                        </button>
                    </>
                )}
            </ReadResult>
        </details>
    );
}
type Sheet =
    | { kind: "provider"; provider?: ProviderView }
    | { kind: "model"; provider: ProviderView; model?: ModelView };
function Directory({ path }: { path: string }) {
    const { api } = useLogin();
    const load = useRead(path, modelDirectory, path);
    const [sheet, show] = useState<Sheet>();
    const [selected, select] = useState<string>();
    const [filters, setFilters] = useState<Record<string, string>>({});
    const [status, report] = useState("");
    const [error, fail] = useState("");
    const [sending, send] = useState(false);
    const [changing, change] = useState(false);
    function saved(text: string) {
        show(undefined);
        report(text);
        fail("");
        load.reload();
    }
    async function control(input: Omit<ControlChange, "operationId">) {
        change(true);
        fail("");
        report("");
        try {
            await api.post(
                path + "/control",
                { ...input, operationId: uuid() },
                receipt,
            );
            report(
                input.enabled
                    ? "空间 AI 已开启。"
                    : "空间 AI 已关闭，旧授权已撤销。可在出口回执中核对。",
            );
        } catch (reason) {
            fail(message(reason));
        } finally {
            load.reload();
            change(false);
        }
    }
    async function request(input: CatalogRequest) {
        send(true);
        fail("");
        report("正在" + purposes[input.purpose] + "…");
        try {
            await api.post(path + "/catalog", input, receipt);
            report(
                input.purpose === "probe"
                    ? "连接测试成功，未更新清单。"
                    : "清单已刷新。",
            );
        } catch (reason) {
            report("");
            fail(
                reason instanceof ApiError &&
                    (reason.status < 500 || Object.hasOwn(reasons, reason.code))
                    ? message(reason)
                    : "请求结果未确认，请核对站内记录。" + message(reason),
            );
        } finally {
            load.reload();
            send(false);
        }
    }
    return (
        <div className="stack model-desk">
            <ReadResult load={load}>
                {(directory) => {
                    const { providers, enabled, generation } = directory;
                    const provider =
                        providers.find((p) => p.id === selected) ??
                        providers[0];
                    return (
                        <>
                            <div className="line">
                                <div>
                                    <h3>
                                        空间 AI{enabled ? " 已开启" : " 已关闭"}
                                    </h3>
                                    <p className="meta">
                                        关闭后停止新请求，已发送的工作仍可能产生费用。人工工作不受影响。
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    className={enabled ? "warn" : ""}
                                    disabled={changing}
                                    onClick={() =>
                                        void control({
                                            enabled: !enabled,
                                            generation,
                                        })
                                    }
                                >
                                    {enabled ? "关闭 AI" : "开启 AI"}
                                </button>
                            </div>
                            <Exits path={path} providers={providers} />
                            <div className="row wrap between">
                                {provider ? (
                                    <label className="model-select">
                                        当前服务商
                                        <select
                                            disabled={sending}
                                            value={provider.id}
                                            onChange={(e) => {
                                                select(e.target.value);
                                                report("");
                                                fail("");
                                            }}
                                        >
                                            {providers.map((p) => (
                                                <option key={p.id} value={p.id}>
                                                    {p.name}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                ) : (
                                    <p className="meta">
                                        尚未配置服务商。添加后可手填模型，不会自动连接。
                                    </p>
                                )}
                                <button
                                    type="button"
                                    disabled={sending}
                                    onClick={() => show({ kind: "provider" })}
                                >
                                    添加服务商
                                </button>
                            </div>
                            {provider && (
                                <>
                                    <div className="line">
                                        <div>
                                            <strong>
                                                {protocols[provider.protocol]}
                                            </strong>{" "}
                                            ·{" "}
                                            {provider.enabled
                                                ? "已启用"
                                                : "已停用"}{" "}
                                            ·{" "}
                                            {
                                                credentialLabel[
                                                    provider.credential
                                                ]
                                            }
                                            <p className="meta">
                                                {provider.baseUrl}
                                            </p>
                                            <p className="meta">
                                                {provider.lastRefresh
                                                    ? "上次刷新：" +
                                                      when(provider.lastRefresh)
                                                    : "尚未刷新清单"}
                                            </p>
                                            {provider.lastError && (
                                                <p className="model-warning">
                                                    上次请求：
                                                    {provider.lastError}
                                                </p>
                                            )}
                                        </div>
                                        <button
                                            type="button"
                                            disabled={sending}
                                            onClick={() =>
                                                show({
                                                    kind: "provider",
                                                    provider,
                                                })
                                            }
                                        >
                                            编辑服务商
                                        </button>
                                    </div>
                                    <Targets
                                        key={`${provider.id}:${provider.revision}:${generation}`}
                                        provider={provider}
                                        path={path}
                                        enabled={enabled}
                                        busy={sending || changing}
                                        send={(purpose) =>
                                            void request({
                                                purpose,
                                                providerId: provider.id,
                                                providerRevision:
                                                    provider.revision,
                                                generation,
                                                operationId: uuid(),
                                            })
                                        }
                                    />
                                </>
                            )}
                            {status && (
                                <p className="meta" role="status">
                                    {status}
                                </p>
                            )}
                            {error && <Notice>{error}</Notice>}
                            {provider && (
                                <ModelList
                                    provider={provider}
                                    models={directory.models}
                                    query={filters[provider.id] ?? ""}
                                    filter={(text) =>
                                        setFilters({
                                            ...filters,
                                            [provider.id]: text,
                                        })
                                    }
                                    edit={(args) =>
                                        show({ kind: "model", ...args })
                                    }
                                />
                            )}
                        </>
                    );
                }}
            </ReadResult>
            {sheet?.kind === "provider" && (
                <ProviderEditor
                    path={path}
                    reload={load.reload}
                    provider={sheet.provider}
                    close={() => show(undefined)}
                    saved={(id) => {
                        select(id);
                        saved("服务商已保存。");
                    }}
                />
            )}
            {sheet?.kind === "model" && (
                <ModelEditor
                    path={path}
                    reload={load.reload}
                    provider={sheet.provider}
                    model={sheet.model}
                    close={() => show(undefined)}
                    saved={() => saved("模型已保存。")}
                />
            )}
        </div>
    );
}
export function ModelSettings({ workspace }: { workspace: Workspace }) {
    const [open, setOpen] = useState(false);
    if (workspace.role !== "owner") return null;
    return (
        <details
            className="section"
            onToggle={(e) => {
                if (e.target === e.currentTarget) setOpen(e.currentTarget.open);
            }}
        >
            <summary>服务商与模型</summary>
            {open && (
                <Directory
                    key={workspace.id}
                    path={"/workspaces/" + workspace.id + "/ai"}
                />
            )}
        </details>
    );
}
