import { useState } from "react";
import {
    delegationSettings,
    type DelegationScope,
    type DelegationSettings,
} from "../../../shared/delegation.ts";
import { receipt } from "../../../shared/items.ts";
import { message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";

const labels = { workspace: "空间", project: "项目", item: "事项" };
const choices = ["L0 人工", "L1 辅助", "L2 协作", "L3 AI 主导", "L4 目标委托"];
function options(max: number) {
    return choices.map((label, level) => (
        <option key={level} value={level} disabled={level > max}>
            {label}
        </option>
    ));
}
function Settings({
    scope,
    path,
    view,
    reload,
}: {
    scope: DelegationScope;
    path: string;
    view: DelegationSettings;
    reload: () => void;
}) {
    const { api } = useLogin();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const initial =
        scope === "workspace"
            ? view.workspaceCeiling
            : scope === "project"
              ? view.projectCeiling
              : view.itemCeiling;
    const [ceiling, setCeiling] = useState(initial);
    const [preferred, setPreferred] = useState(view.projectDefault);
    const max =
        scope === "workspace"
            ? 4
            : Math.min(
                  view.workspaceCeiling,
                  scope === "item" ? (view.projectCeiling ?? 4) : 4,
              );
    const unchanged = initial === ceiling && view.projectDefault === preferred;
    async function save() {
        setBusy(true);
        setError("");
        try {
            await api.post(
                path,
                {
                    operationId: uuid(),
                    token: view.token,
                    ceiling,
                    ...(scope === "project" ? { defaultMode: preferred } : {}),
                },
                receipt,
            );
            reload();
        } catch (reason) {
            setError(message(reason));
            setBusy(false);
        }
    }
    return (
        <div className="stack">
            <p role="status">
                当前上限 {choices[view.effectiveCeiling]}，默认{" "}
                {choices[view.effectiveDefault]}
                {!view.aiEnabled && "（空间 AI 已关闭）"}
            </p>
            <p className="meta">
                空间上限 L{view.workspaceCeiling}
                {view.projectCeiling !== null &&
                    ` · 项目上限 L${view.projectCeiling}，默认 L${view.projectDefault}`}
                {scope === "item" &&
                    ` · 事项${view.itemCeiling === null ? "继承上限" : `上限 L${view.itemCeiling}`}`}
            </p>
            {view.editable && (
                <>
                    <label>
                        {labels[scope]}委托上限
                        <select
                            disabled={busy}
                            value={ceiling ?? ""}
                            onChange={(event) => {
                                const value = event.target.value;
                                const next =
                                    value === "" ? null : Number(value);
                                setCeiling(next);
                                if (
                                    scope === "project" &&
                                    next !== null &&
                                    preferred !== null &&
                                    next < preferred
                                )
                                    setPreferred(next);
                            }}
                        >
                            {scope === "item" && (
                                <option value="">继承上限（L{max}）</option>
                            )}
                            {options(max)}
                        </select>
                    </label>
                    {scope === "project" && (
                        <label>
                            项目默认模式
                            <select
                                value={preferred ?? 1}
                                disabled={busy}
                                onChange={(event) =>
                                    setPreferred(Number(event.target.value))
                                }
                            >
                                {options(Math.min(ceiling ?? 0, max))}
                            </select>
                        </label>
                    )}
                    <p className="meta">
                        提高上限不会开启
                        AI、授予权限或恢复旧行动。每次委托仍需确认范围与费用。
                    </p>
                    {ceiling !== null && ceiling < view.effectiveCeiling && (
                        <p role="alert">
                            保存会立即撤销本{labels[scope]}
                            超出新上限的委托。已发出的请求可能无法撤回，请核对运行状态与费用。
                        </p>
                    )}
                </>
            )}
            {error && <Notice>{error}</Notice>}
            <div className="line">
                {view.editable && (
                    <button
                        type="button"
                        disabled={
                            busy ||
                            unchanged ||
                            (ceiling !== null && ceiling > max)
                        }
                        onClick={save}
                    >
                        保存{labels[scope]}委托设置
                    </button>
                )}
                <button type="button" disabled={busy} onClick={reload}>
                    刷新委托设置
                </button>
            </div>
        </div>
    );
}
function ReadSettings({
    scope,
    path,
    onSaved,
}: {
    scope: DelegationScope;
    path: string;
    onSaved?: () => void;
}) {
    const load = useRead(path, delegationSettings, path);
    return (
        <ReadResult load={load}>
            {(view) => (
                <Settings
                    scope={scope}
                    path={path}
                    view={view}
                    reload={() => {
                        load.reload();
                        onSaved?.();
                    }}
                />
            )}
        </ReadResult>
    );
}
export function DelegationPanel({
    scope,
    id,
    onSaved,
}: {
    scope: DelegationScope;
    id: string;
    onSaved?: () => void;
}) {
    const [open, setOpen] = useState(false);
    return (
        <details
            className={scope === "project" ? undefined : "section"}
            onToggle={(event) => setOpen(event.currentTarget.open)}
        >
            <summary>{labels[scope]}委托设置</summary>
            {open && (
                <ReadSettings
                    onSaved={onSaved}
                    scope={scope}
                    path={`/${scope}s/${id}/delegation`}
                />
            )}
        </details>
    );
}
