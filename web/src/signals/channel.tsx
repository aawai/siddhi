import { useEffect, useRef, useState } from "react";
import {
    channelResult,
    topicNames,
    topics,
    type SignalCommand,
    type SignalSnapshot,
} from "../../../shared/signals.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";

type Props = {
    path: string;
    project: string;
    data: SignalSnapshot | undefined;
    refresh: () => void;
};
const success = {
    subscribe: "已订阅此主题的新通知。",
    unsubscribe: "已取消订阅，并撤销此主题的消息连接。",
    issue: "已开通只读连接。",
    revoke: "已撤销消息连接。",
};

function Instructions() {
    const url = location.origin + "/api/messages/v1/feed";
    return (
        <details>
            <summary>如何在外部接收消息</summary>
            <p>
                在可信终端运行以下 Bash
                命令，再输入消息凭据。仅接收开通后的新事件，不标为已读。站内记录为准。
            </p>
            <pre>
                {" "}
                {`(read -rs -p '消息凭据：' token; echo; printf 'Authorization: Bearer %s\n' "$token" | curl -q --noproxy '*' -fsS -H @- '${url}')`}{" "}
            </pre>
            <p>
                返回 JSON 中的 entries 是通知。下次请求可在地址前增加{" "}
                <code>-H 'X-Message-Cursor: 上次返回的cursor值'</code>。cursor
                为空时省略该头。请勿将凭据放入网址、脚本或聊天记录。
            </p>
        </details>
    );
}

export function Channel({ project, path, data, refresh }: Props) {
    const { session, api } = useLogin();
    const [topic, setTopic] = useState<SignalCommand["topic"]>("related");
    const [hours, setHours] = useState<1 | 24>(1);
    const [secret, setSecret] = useState<{
        channelId: string;
        revision: number;
        token: string;
    }>();
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<{
        action: SignalCommand["action"];
        channelId: string;
        revision: number;
        grantTag: string;
    }>();
    const [problem, setProblem] = useState("");
    const flight = useRef<AbortController | null>(null);
    const projectId = project === "none" ? null : project;
    const channel = data?.channels.find(
        (c) => c.projectId === projectId && c.topic === topic,
    );
    const selected = data?.projects.find((p) => p.projectId === projectId);
    const name = selected?.name;
    const connected = channel?.expiresAt;
    const status =
        result &&
        result.channelId === channel?.channelId &&
        result.revision === channel.revision &&
        result.grantTag === selected?.grantTag &&
        (result.action !== "issue" || connected)
            ? success[result.action]
            : undefined;
    useEffect(() => () => flight.current?.abort(), []);
    useEffect(() => {
        if (!secret) return;
        const timer = setTimeout(() => setSecret(undefined), 60000);
        return () => clearTimeout(timer);
    }, [secret]);
    async function change(action: SignalCommand["action"]) {
        if (!selected || flight.current) return;
        const abort = (flight.current = new AbortController());
        setBusy(true);
        setSecret(undefined);
        setProblem("");
        setResult(undefined);
        const scope = {
            projectId,
            topic,
            operationId: uuid(),
            grantTag: selected.grantTag,
            channelId: channel?.channelId ?? null,
            revision: channel?.revision ?? 0,
        };
        const request: SignalCommand =
            action === "issue"
                ? { ...scope, action, hours }
                : { ...scope, action };
        try {
            const { token, receipt } = await api.post(
                path,
                request,
                channelResult,
                undefined,
                AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
            );
            if (token)
                setSecret({
                    token,
                    channelId: receipt.id,
                    revision: receipt.revision,
                });
            setResult({
                action,
                channelId: receipt.id,
                revision: receipt.revision,
                grantTag: selected.grantTag,
            });
        } catch (error) {
            setProblem(
                error instanceof ApiError && error.status < 500
                    ? message(error)
                    : "未收到回执，请先核对最新状态。已开通但没有凭据时，请撤销后重新开通。",
            );
        } finally {
            flight.current = null;
            if (!abort.signal.aborted) {
                setBusy(false);
                refresh();
            }
        }
    }
    if (!project)
        return (
            <p className="meta">选择一个项目，可订阅主题或管理个人消息连接。</p>
        );
    return (
        <details
            className="signal-options"
            onToggle={(e) => {
                if (!e.currentTarget.open) setSecret(undefined);
            }}
        >
            <summary>我的订阅与消息连接</summary>
            <div className="signal-panel">
                <label>
                    通知主题
                    <select
                        disabled={busy}
                        value={topic}
                        onChange={(e) => {
                            setTopic(topics.parse(e.target.value));
                            setSecret(undefined);
                            setProblem("");
                            setResult(undefined);
                        }}
                    >
                        {topics.options.map((k) => {
                            const row = data?.channels.find(
                                (c) =>
                                    c.projectId === projectId && c.topic === k,
                            );
                            return (
                                <option key={k} value={k}>
                                    {topicNames[k]}
                                    {row?.subscribed ? " · 已订阅" : ""}
                                    {row?.expiresAt ? " · 已连接" : ""}
                                </option>
                            );
                        })}
                    </select>
                </label>
                {name && (
                    <>
                        <p className="meta">
                            {topic === "related"
                                ? "仅接收我参与、被提到或关注的事项通知。"
                                : "订阅后，所选项目中他人的此类更新会进入我的收件箱。取消订阅也会撤销该主题的连接。"}
                        </p>
                        {topic !== "related" && (
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                    void change(
                                        channel?.subscribed
                                            ? "unsubscribe"
                                            : "subscribe",
                                    )
                                }
                            >
                                {channel?.subscribed
                                    ? "取消订阅"
                                    : "订阅此主题"}
                            </button>
                        )}
                        {connected ? (
                            <div className="row wrap between">
                                <span>有效至 {when(connected)}</span>
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void change("revoke")}
                                >
                                    撤销消息连接
                                </button>
                            </div>
                        ) : (
                            (topic === "related" || channel?.subscribed) &&
                            (session.insecure ? (
                                <Notice>
                                    请通过本机或 HTTPS 开通消息连接。
                                </Notice>
                            ) : (
                                <>
                                    <p>
                                        允许持有凭据的客户端读取「{name}」中「
                                        {topicNames[topic]}
                                        」的新通知，包含事项标题、时间和定位信息。仅供本人使用。
                                    </p>
                                    <div className="row wrap between">
                                        <label>
                                            有效期
                                            <select
                                                value={hours}
                                                disabled={busy}
                                                onChange={(e) =>
                                                    setHours(
                                                        e.target.value === "1"
                                                            ? 1
                                                            : 24,
                                                    )
                                                }
                                            >
                                                <option value="1">
                                                    1 小时
                                                </option>
                                                <option value="24">
                                                    24 小时
                                                </option>
                                            </select>
                                        </label>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void change("issue")}
                                        >
                                            授权并开通只读连接
                                        </button>
                                    </div>
                                </>
                            ))
                        )}
                        {connected &&
                            secret &&
                            secret.channelId === channel?.channelId &&
                            secret.revision === channel.revision && (
                                <>
                                    <label>
                                        消息凭据（仅显示一次，60 秒后隐藏）
                                        <input
                                            type="text"
                                            readOnly
                                            autoComplete="off"
                                            spellCheck={false}
                                            value={secret.token}
                                            onFocus={(e) =>
                                                e.currentTarget.select()
                                            }
                                        />
                                    </label>
                                    <button
                                        type="button"
                                        onClick={() => setSecret(undefined)}
                                    >
                                        隐藏凭据
                                    </button>
                                </>
                            )}
                        <Instructions />
                    </>
                )}
                {problem && <Notice>{problem}</Notice>}
                {(busy || status) && (
                    <span role="status">{busy ? "提交中…" : status}</span>
                )}
            </div>
        </details>
    );
}
