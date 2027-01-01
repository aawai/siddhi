import { useState } from "react";
import type { Receipt } from "../../../shared/items.ts";
import { ApiError } from "../api.ts";
import type { DocumentDetail } from "../../../shared/documents.ts";
import { Link } from "@tanstack/react-router";
import {
    templateRules,
    type TemplateRules,
    type TemplateVersion,
} from "../../../shared/knowledge.ts";
import { useLogin } from "../identity/session.tsx";
import { usePublication } from "./publication.ts";
import { Form, Notice } from "../ui.tsx";
import { Read } from "./disclosure.tsx";
import { catalog, kinds, VersionDetails } from "./templates.tsx";

const suggestions: Record<TemplateRules["kind"], string[]> = {
    team: [
        "对照交付范围逐项展示结果，列出未完成项和复核依据。",
        "提供保护项的前后对照，说明回退步骤。",
    ],
    software: [
        "核对固定提交及补丁，逐条附回归命令、环境和实际结果。",
        "模拟断网与并发写入，核对重试不重复且不覆盖他人修改。",
        "以受限身份复查读写拒绝和日志脱敏。",
    ],
    comic: [
        "对照分镜与成片时间码，检查人物表情、动作连续性和对白同步。",
        "核对锁定镜头的版本标识，提交局部修订前后片段及审片意见。",
    ],
    novel: [
        "逐段核对原文、剧本与成片时间码，说明删改和人物动机。",
        "检查台词修订涉及的配音、字幕和镜头，附关联片段复验结果。",
    ],
};
function Publish({
    doc,
    base,
    publish,
}: {
    doc: DocumentDetail;
    base?: TemplateVersion;
    publish: ReturnType<typeof usePublication>["publish"];
}) {
    const [revision, setRevision] = useState(doc.revision);
    const stale = doc.revision !== revision;
    const [kind, setKind] = useState<TemplateRules["kind"]>(
        base?.rules.kind ?? "team",
    );
    const [checks, setChecks] = useState(base?.rules.checks.join("\n") ?? "");
    return (
        <Form
            submit={`发布模板 V${(base?.version ?? 0) + 1}`}
            onSubmit={async (data) => {
                if (stale)
                    throw new ApiError(409, {
                        code: "KNOWLEDGE_STALE",
                        message: "请先对照并确认新的来源修订。",
                        details: {},
                    });
                const parsed = templateRules.safeParse({
                    kind,
                    name: data.get("name"),
                    scope: data.get("scope"),
                    exclusions: data.get("exclusions"),
                    preserve: data.get("preserve"),
                    checks: checks.split(/\r?\n/).filter((line) => line.trim()),
                });
                if (!parsed.success)
                    throw new ApiError(400, {
                        code: "INVALID_INPUT",
                        message:
                            "请填写范围和 1 至 30 条不重复的检查，每条最多 2000 字。",
                        details: {},
                    });
                await publish({
                    revision,
                    previous: base
                        ? { templateId: base.templateId, version: base.version }
                        : null,
                    rules: parsed.data,
                    independentRules: true,
                });
            }}
        >
            <p className="meta">
                来源：
                <Link
                    to="/documents/$id"
                    params={{ id: doc.id }}
                    search={{ revision }}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    {doc.versions.find((v) => v.revision === revision)?.title} ·
                    已保存修订 {revision}
                </Link>
                。仅能阅读本文档的人可选用模板。复用后的规则会独立保留在目标事项中。
            </p>
            {stale && (
                <div className="stack">
                    <Notice>
                        正文已更新，模板草稿仍对应修订 {revision}
                        。请对照当前正文后再发布。
                    </Notice>
                    <button
                        type="button"
                        onClick={() => setRevision(doc.revision)}
                    >
                        已对照，改用修订 {doc.revision}
                    </button>
                </div>
            )}
            <label>
                模板类别
                <select
                    value={kind}
                    onChange={(e) =>
                        setKind(e.target.value as TemplateRules["kind"])
                    }
                >
                    {Object.entries(kinds).map(([value, label]) => (
                        <option key={value} value={value}>
                            {label}
                        </option>
                    ))}
                </select>
            </label>
            <label>
                模板名称
                <input
                    name="name"
                    required
                    maxLength={120}
                    defaultValue={base?.rules.name}
                />
            </label>
            <label>
                适用范围
                <textarea
                    name="scope"
                    required
                    maxLength={2000}
                    defaultValue={base?.rules.scope}
                />
            </label>
            <label>
                不包含
                <textarea
                    name="exclusions"
                    maxLength={2000}
                    defaultValue={base?.rules.exclusions}
                />
            </label>
            <label>
                保持不变
                <textarea
                    name="preserve"
                    maxLength={2000}
                    defaultValue={base?.rules.preserve}
                />
            </label>
            <label>
                必需检查（每行一项）
                <textarea
                    required
                    rows={5}
                    value={checks}
                    onChange={(e) => setChecks(e.target.value)}
                />
            </label>
            <button
                type="button"
                onClick={() =>
                    setChecks(
                        [
                            ...new Set([
                                ...checks.split("\n"),
                                ...suggestions[kind],
                            ]),
                        ]
                            .filter(Boolean)
                            .join("\n"),
                    )
                }
            >
                补充{kinds[kind]}检查示例
            </button>
            <label className="check">
                <input
                    key={revision}
                    type="checkbox"
                    name="independentRules"
                    required
                />
                确认范围和检查项可独立公开复用，不含原文或私有信息
            </label>
        </Form>
    );
}
export function Maintenance({
    doc,
    readOnly,
}: {
    doc: DocumentDetail;
    readOnly: boolean;
}) {
    const { session } = useLogin();
    const [editing, setEditing] = useState<TemplateVersion | null>();
    const [published, setPublished] = useState<Receipt>();
    const publication = usePublication(doc.id, (result, owned) => {
        if (owned) setEditing(undefined);
        if (owned || editing === undefined) setPublished(result);
    });
    const author =
        !readOnly &&
        doc.authorId === session.user.id &&
        doc.revision === doc.versions[0]?.revision;
    return (
        <>
            <h3>验收模板</h3>
            {published && (
                <p role="status">
                    模板 V{published.revision} 已发布。已使用的约定不会变化。
                </p>
            )}
            {author && publication.error && (
                <Notice>{publication.error}</Notice>
            )}
            {author && publication.operation && (
                <div className="stack">
                    <p role="status">
                        {!publication.owned &&
                            editing !== undefined &&
                            "其他页面有待核对的发布，本页可继续编辑但尚不能提交。"}
                        {publication.busy
                            ? "正在核对发布结果…"
                            : publication.stop
                              ? "暂未查到回执。重开后未保留正文，请确认停止原操作再起草。"
                              : publication.retry
                                ? "暂未查到回执，只能用原操作和原内容重试。"
                                : "发布结果未知。请先核对原操作，勿再次发布。"}
                    </p>
                    <button
                        type="button"
                        disabled={publication.busy}
                        onClick={publication.reconcile}
                    >
                        {publication.stop
                            ? "核对并停止原操作"
                            : publication.retry
                              ? "按原操作重试"
                              : "核对原发布"}
                    </button>
                </div>
            )}
            {author && editing !== undefined ? (
                <div
                    className="stack"
                    inert={publication.owned}
                    hidden={publication.owned}
                >
                    <button type="button" onClick={() => setEditing(undefined)}>
                        放弃模板编辑
                    </button>
                    <Publish
                        doc={doc}
                        base={editing ?? undefined}
                        publish={publication.publish}
                    />
                </div>
            ) : (
                <Read
                    key={`${published?.operationId}:${publication.catalogGeneration}`}
                    path={`/documents/${doc.id}/templates`}
                    schema={catalog}
                >
                    {(entries) => (
                        <>
                            {author
                                ? publication.operation === null && (
                                      <button
                                          type="button"
                                          onClick={() => {
                                              setPublished(undefined);
                                              setEditing(null);
                                          }}
                                      >
                                          新建验收模板
                                      </button>
                                  )
                                : !readOnly && (
                                      <p className="meta">
                                          文档作者可从最新修订发布模板。
                                      </p>
                                  )}
                            {entries
                                .filter(
                                    (v) =>
                                        !readOnly ||
                                        v.revision === doc.revision,
                                )
                                .map((entry, index) => (
                                    <details
                                        key={`${entry.templateId}:${entry.version}`}
                                        className="extra"
                                    >
                                        <summary>
                                            {kinds[entry.rules.kind]} ·{" "}
                                            {entry.rules.name} · V
                                            {entry.version}
                                        </summary>
                                        <VersionDetails entry={entry} />
                                        {author &&
                                            publication.operation === null &&
                                            entry.maintainerId ===
                                                session.user.id &&
                                            entries[index - 1]?.templateId !==
                                                entry.templateId && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setPublished(undefined);
                                                        setEditing(entry);
                                                    }}
                                                >
                                                    修订模板
                                                </button>
                                            )}
                                    </details>
                                ))}
                        </>
                    )}
                </Read>
            )}
        </>
    );
}
