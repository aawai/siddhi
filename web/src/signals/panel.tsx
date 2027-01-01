import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
    risks,
    riskNames,
    signalSnapshot,
    type SignalSnapshot,
} from "../../../shared/signals.ts";
import { useLogin } from "../identity/session.tsx";
import { message } from "../api.ts";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { Channel } from "./channel.tsx";
import "./panel.css";

type Props = {
    workspaceId: string;
    stamp: string | undefined;
    close: () => void;
};
export default function Signals({ workspaceId, stamp, close }: Props) {
    const { api } = useLogin();
    const [project, setProject] = useState("");
    const [risk, setRisk] = useState("");
    const [page, setPage] = useState(0);
    const [version, setVersion] = useState(0);
    const [response, setResponse] = useState<{
        key: string;
        data?: SignalSnapshot;
        error?: string;
    }>();
    const path = "/workspaces/" + workspaceId + "/signals";
    const query = new URLSearchParams({ page: String(page) });
    if (project) query.set("project", project);
    if (risk) query.set("risk", risk);
    const url = path + "?" + query;
    const key = `${url}:${version}:${stamp}`;
    const state = response?.key === key ? response : undefined;
    const data = state?.data;
    const refresh = () => setVersion((n) => n + 1);
    useEffect(() => {
        if (!stamp) return;
        const abort = new AbortController();
        const { signal } = abort;
        void api
            .get(
                url,
                signalSnapshot,
                AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            )
            .then(
                (data) => {
                    if (!signal.aborted) setResponse({ key, data });
                },
                (cause) => {
                    if (!signal.aborted)
                        setResponse({ key, error: message(cause) });
                },
            );
        return () => abort.abort();
    }, [api, key, url, stamp]);
    // Execution state and the due date may change without an item event.
    useEffect(() => {
        const timer = setInterval(() => setVersion((n) => n + 1), 30000);
        return () => clearInterval(timer);
    }, []);
    const names = new Map(data?.projects.map((p) => [p.projectId, p.name]));
    const counts = new Map(data?.counts.map((c) => [c.risk, c.count]));
    const total = data?.projects.reduce(
        (sum, p) =>
            sum +
            (!project || project === (p.projectId ?? "none") ? p.count : 0),
        0,
    );
    return (
        <section className="signal-panel" aria-label="项目风险与通知">
            <div className="row wrap between">
                <strong>项目风险</strong>
                <span role="status" className="meta">
                    {data
                        ? `${total} 件事项`
                        : state?.error
                          ? "无法更新"
                          : "更新中…"}
                </span>
                <button type="button" onClick={refresh}>
                    刷新
                </button>
            </div>
            <div className="signal-filters">
                <label>
                    风险项目
                    <select
                        value={project}
                        onChange={(e) => {
                            setProject(e.target.value);
                            setPage(0);
                        }}
                    >
                        <option value="">全部可见项目</option>
                        {data?.projects.map((p) => (
                            <option
                                key={p.projectId ?? "none"}
                                value={p.projectId ?? "none"}
                            >
                                {p.name} · {p.count}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    风险阶段
                    <select
                        value={risk}
                        onChange={(e) => {
                            setRisk(e.target.value);
                            setPage(0);
                        }}
                    >
                        <option value="">全部阶段</option>
                        {risks.options.map((k) => (
                            <option key={k} value={k}>
                                {riskNames[k]}
                                {data ? ` · ${counts.get(k) ?? 0}` : ""}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            {state?.error && (
                <>
                    <Notice>{state.error}</Notice>
                    <button
                        type="button"
                        onClick={() => {
                            setProject("");
                            setPage(0);
                            refresh();
                        }}
                    >
                        查看全部可见项目
                    </button>
                </>
            )}
            <Channel
                key={project}
                project={project}
                data={data}
                path={path}
                refresh={refresh}
            />
            {data && (
                <>
                    <p className="meta">
                        同一事项可能有多个风险阶段，项目合计只计一次。按最近更新从早到晚排列。
                    </p>
                    {data.entries.length === 0 ? (
                        <p>
                            {page
                                ? "本页已无事项，请返回上一页。"
                                : "当前范围没有待处理的风险。"}
                        </p>
                    ) : (
                        <ul className="mail-list">
                            {data.entries.map((row) => (
                                <li key={row.id + row.risk}>
                                    <Link
                                        to="/items/$id"
                                        params={{ id: row.id }}
                                        search={{ queue: "workspace" }}
                                        hash={row.hash ?? ""}
                                        onClick={close}
                                    >
                                        <span className="meta">
                                            <strong>
                                                {riskNames[row.risk]}
                                            </strong>{" "}
                                            · {names.get(row.projectId)} ·{" "}
                                            {when(row.at)}
                                        </span>
                                        <span>{row.title}</span>
                                        {row.risk === "interrupted" && (
                                            <span className="meta">
                                                请核对前置行动和外部结果。无法重试时，请人工重新安排。
                                            </span>
                                        )}
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    )}
                    {(page > 0 || data.hasMore) && (
                        <div className="row between">
                            <button
                                type="button"
                                disabled={!page}
                                onClick={() => setPage(page - 1)}
                            >
                                上一页
                            </button>
                            第 {page + 1} 页
                            <button
                                type="button"
                                disabled={!data.hasMore}
                                onClick={() => setPage(page + 1)}
                            >
                                下一页
                            </button>
                        </div>
                    )}
                </>
            )}
        </section>
    );
}
