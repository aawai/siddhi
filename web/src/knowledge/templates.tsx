import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
    templateVersion,
    type TemplateRules,
    type TemplateVersion,
} from "../../../shared/knowledge.ts";
import { Disclosure, Read } from "./disclosure.tsx";

export const kinds = {
    team: "团队",
    software: "软件",
    comic: "漫画转动漫",
    novel: "小说转视频",
} satisfies Record<TemplateRules["kind"], string>;
export const catalog = templateVersion.array();
const instance = templateVersion.nullable();

export function VersionDetails({
    entry,
    itemId,
}: {
    entry: TemplateVersion;
    itemId?: string;
}) {
    const { documentId, title, revision, maintainer, rules, version } = entry;
    return (
        <div className="stack">
            <strong>
                {kinds[rules.kind]} · {rules.name} · V{version}
            </strong>
            <div className="meta">
                维护者：{maintainer} · 来源：
                <Link
                    to="/documents/$id"
                    params={{ id: documentId }}
                    search={{ revision, fromItem: itemId }}
                >
                    {title} · 修订 {revision}
                </Link>
            </div>
            <p className="prose-text">适用范围：{rules.scope}</p>
            {rules.exclusions && (
                <p className="prose-text">不包含：{rules.exclusions}</p>
            )}
            {rules.preserve && (
                <p className="prose-text">保持不变：{rules.preserve}</p>
            )}
            <ol>
                {rules.checks.map((check) => (
                    <li key={check} className="prose-text">
                        {check}
                    </li>
                ))}
            </ol>
        </div>
    );
}
export function AgreementTemplate({
    itemId,
    agreementId,
}: {
    itemId: string;
    agreementId: string;
}) {
    return (
        <Disclosure title="核对模板来源">
            <Read
                path={`/items/${itemId}/agreements/${agreementId}/template`}
                schema={instance}
            >
                {(entry) =>
                    entry ? (
                        <VersionDetails entry={entry} itemId={itemId} />
                    ) : (
                        <p className="meta">没有可查看的模板来源。</p>
                    )
                }
            </Read>
        </Disclosure>
    );
}

export type Selection = Pick<
    TemplateVersion,
    "templateId" | "version" | "projectId"
> & {
    rules: Omit<TemplateRules, "name" | "kind">;
};
export function TemplateChooser({
    itemId,
    choose,
}: {
    itemId: string;
    choose: (selected: Selection) => void;
}) {
    const [selected, setSelected] = useState("");
    return (
        <Disclosure title="从模板起草">
            <Read path={`/items/${itemId}/templates`} schema={catalog}>
                {(entries) => {
                    if (!entries.length)
                        return (
                            <p className="meta">
                                没有可选模板。文档作者可在文档的「知识关联与模板」中发布独立规则。
                            </p>
                        );
                    const entry = entries.find(
                        (v) => `${v.templateId}:${v.version}` === selected,
                    );
                    return (
                        <>
                            <label>
                                选择验收模板
                                <select
                                    data-browse-only=""
                                    value={entry ? selected : ""}
                                    onChange={(e) =>
                                        setSelected(e.target.value)
                                    }
                                >
                                    <option value="">请选择来源与版本</option>
                                    {entries.map((v) => {
                                        const key = `${v.templateId}:${v.version}`;
                                        return (
                                            <option key={key} value={key}>
                                                {kinds[v.rules.kind]} ·{" "}
                                                {v.rules.name} · V{v.version} ·{" "}
                                                {v.title}
                                            </option>
                                        );
                                    })}
                                </select>
                            </label>
                            {entry && (
                                <>
                                    <VersionDetails
                                        entry={entry}
                                        itemId={itemId}
                                    />
                                    <p className="meta">
                                        仅带入范围、保护项与必需检查。请重新核对参与人；保存草案不代表确认或验收。
                                    </p>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const {
                                                scope,
                                                preserve,
                                                exclusions,
                                                checks,
                                            } = entry.rules;
                                            choose({
                                                templateId: entry.templateId,
                                                projectId: entry.projectId,
                                                version: entry.version,
                                                rules: {
                                                    scope,
                                                    preserve,
                                                    exclusions,
                                                    checks,
                                                },
                                            });
                                        }}
                                    >
                                        使用 V{entry.version} 起草
                                    </button>
                                </>
                            )}
                        </>
                    );
                }}
            </Read>
        </Disclosure>
    );
}
