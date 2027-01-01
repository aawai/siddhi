import { useState } from "react";
import {
    originDirectory,
    type ModelPurpose,
    type OriginGrant,
    type OriginPermission,
    type ProviderView,
    type SourceKind,
} from "../../../shared/providers.ts";
import { receipt } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Dialog, Form } from "../ui.tsx";
import { uuid } from "../uuid.ts";

export const purposes = {
    catalog: "刷新清单",
    probe: "测试连接",
    generation: "生成内容",
};
const kinds = { public: "公网", private: "私网", loopback: "本机回环" };
const networks = Object.keys(kinds) as SourceKind[];
const uses = Object.keys(purposes) as ModelPurpose[];
const warning = "HTTP 明文传输可能泄露密钥、请求内容与响应。";

function Grants({
    origin,
    permissions,
    request,
    busy,
    kind,
}: {
    origin: string;
    permissions: OriginPermission[];
    request: (value: OriginGrant) => void;
    busy: boolean;
    kind: SourceKind;
}) {
    const http = origin.startsWith("http:");
    return (
        <>
            {uses.map((purpose) => {
                const grant = permissions.find(
                    (g) =>
                        g.origin === origin &&
                        g.kind === kind &&
                        g.purpose === purpose,
                );
                const allowed = grant
                    ? grant.allow && (!http || grant.plaintext)
                    : kind === "public" && !http;
                return (
                    <div className="line" key={purpose}>
                        <span>
                            {purposes[purpose]} ·{" "}
                            {grant
                                ? allowed
                                    ? "已放行"
                                    : "已拒绝"
                                : allowed
                                  ? "默认放行"
                                  : "默认拒绝"}
                        </span>
                        <button
                            type="button"
                            disabled={busy}
                            aria-label={
                                (allowed ? "拒绝" : "放行") + purposes[purpose]
                            }
                            onClick={() =>
                                request({
                                    operationId: uuid(),
                                    origin,
                                    kind,
                                    purpose,
                                    allow: !allowed,
                                    plaintext: !allowed && http,
                                })
                            }
                        >
                            {allowed ? "拒绝" : "放行"}
                        </button>
                    </div>
                );
            })}
        </>
    );
}
function Permissions({
    origin,
    path,
    busy,
}: {
    origin: string;
    path: string;
    busy: boolean;
}) {
    const { api } = useLogin();
    const [change, setChange] = useState<OriginGrant>();
    const load = useRead(path, originDirectory, origin);
    const [kind, select] = useState<SourceKind>("public");
    return (
        <details className="model-grants">
            <summary>实例放行设置</summary>
            <p className="meta">
                仅作用于本空间的这一来源。网络类别以服务端解析为准，各用途分别核对。放行生成不代表批准任务。
            </p>
            <label>
                网络类别
                <select
                    value={kind}
                    onChange={(e) => select(e.target.value as SourceKind)}
                >
                    {networks.map((k) => (
                        <option key={k} value={k}>
                            {kinds[k]}
                        </option>
                    ))}
                </select>
            </label>
            <ReadResult load={load}>
                {(permissions) => (
                    <Grants
                        permissions={permissions}
                        origin={origin}
                        request={setChange}
                        busy={busy}
                        kind={kind}
                    />
                )}
            </ReadResult>
            {change && (
                <Dialog
                    title={change.allow ? "放行来源" : "拒绝来源"}
                    onClose={() => setChange(undefined)}
                >
                    <Form
                        submit={change.allow ? "确认放行" : "确认拒绝"}
                        danger={!change.allow}
                        onSubmit={async () => {
                            try {
                                await api.post(path, change, receipt);
                                setChange(undefined);
                            } finally {
                                // Reconcile even if the reply was lost. The dialog keeps
                                // the same immutable operation on explicit resubmission.
                                load.reload();
                            }
                        }}
                    >
                        <p>
                            {change.origin} · {kinds[change.kind]} ·{" "}
                            {purposes[change.purpose]}
                        </p>
                        <p className="meta">
                            本空间内使用此来源的所有服务商都会受到影响。
                        </p>
                        {change.plaintext && (
                            <label className="check model-warning">
                                <input type="checkbox" required />
                                {warning}我已了解并接受风险。
                            </label>
                        )}
                    </Form>
                </Dialog>
            )}
        </details>
    );
}
export function Targets({
    provider,
    path,
    enabled,
    busy,
    send,
}: {
    provider: ProviderView;
    path: string;
    enabled: boolean;
    busy: boolean;
    send: (purpose: "catalog" | "probe") => void;
}) {
    const { session } = useLogin();
    const [purpose, choose] = useState<"catalog" | "probe">();
    const { origin, port, protocol } = new URL(provider.baseUrl);
    const http = protocol === "http:";
    const ready =
        provider.credential === "configured" ||
        provider.credential === "anonymous";
    const reason = !enabled
        ? "空间 AI 已关闭。"
        : !provider.enabled
          ? "服务商已停用。"
          : !ready
            ? "请填写密钥或明确选择匿名连接。"
            : "";
    return (
        <div className="stack">
            <div>
                <h3>发送目标</h3>
                <p>
                    {origin} · 端口 {port || (http ? "80" : "443")}
                </p>
                <p className="meta">
                    默认只允许公网
                    HTTPS。测试、刷新和生成分别放行，测试与刷新不发送工作材料。
                </p>
                {http && <p className="model-warning">{warning}</p>}
            </div>
            {session.localOwner ? (
                <Permissions
                    path={path + "/origins"}
                    origin={origin}
                    busy={busy}
                />
            ) : (
                <p className="meta">只有实例管理员可以查看和更改放行设置。</p>
            )}
            <div className="row wrap">
                <button
                    type="button"
                    disabled={busy || !!reason}
                    onClick={() => choose("probe")}
                >
                    测试连接
                </button>
                <button
                    type="button"
                    disabled={busy || !!reason}
                    onClick={() => choose("catalog")}
                >
                    刷新清单
                </button>
                {reason && <span className="meta">{reason}</span>}
            </div>
            {purpose && (
                <Dialog
                    title={purposes[purpose]}
                    onClose={() => choose(undefined)}
                >
                    <Form
                        submit={"确认" + purposes[purpose]}
                        onSubmit={async () => {
                            choose(undefined);
                            send(purpose);
                        }}
                    >
                        <p>
                            {provider.name} · {origin} · 端口{" "}
                            {port || (http ? "80" : "443")}
                        </p>
                        <p>
                            请求地址：{provider.baseUrl.replace(/\/+$/, "")}
                            /models
                        </p>
                        <p className="meta">
                            {provider.credential === "anonymous"
                                ? "匿名请求。"
                                : "将发送已配置的密钥。"}
                            {purpose === "probe"
                                ? "本次不更新清单。"
                                : "列出模型不代表能生成内容。"}
                            服务端会核对实际网络类别和放行设置。
                        </p>
                        {http && (
                            <label className="check model-warning">
                                <input type="checkbox" required />
                                {warning}我确认本次发送。
                            </label>
                        )}
                    </Form>
                </Dialog>
            )}
        </div>
    );
}
