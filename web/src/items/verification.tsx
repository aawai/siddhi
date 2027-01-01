import { useState } from "react";
import { MemberSelect } from "../member-select.tsx";
import type { StandardProps } from "./standard.ts";

type Agreement = StandardProps["item"]["agreements"][number];
type Condition = Agreement["conditions"][number];
const categories = {
    quality: "成果质量",
    permission: "权限",
    isolation: "数据隔离",
    budget: "费用上限",
};

export function endpointLabel(s: Agreement["snapshot"]) {
    return s.endpoint === "publish"
        ? `发布至 ${s.publishTarget}，另行授权并核对回执`
        : "候选稿";
}

export function ruleLabel(c: Condition, person: StandardProps["person"]) {
    const lines = [categories[c.category ?? "quality"]];
    if (c.riskOwnerId)
        lines.push(`可申请例外，风险承担人：${person(c.riskOwnerId)}`);
    else lines.push("不可豁免");
    if (c.match) {
        lines.push(`受托核对文件：${c.match.path}`);
        for (const text of c.match.includes)
            lines.push(`须包含：${JSON.stringify(text)}`);
        for (const text of c.match.excludes)
            lines.push(`不得包含：${JSON.stringify(text)}`);
    }
    return lines.join(" · ");
}

export function DeliveryTerms({
    base,
    members,
}: Pick<StandardProps, "members"> & { base?: Agreement }) {
    const [independent, setIndependent] = useState(!!base?.snapshot.verifierId);
    const [publish, setPublish] = useState(
        base?.snapshot.endpoint === "publish",
    );
    return (
        <>
            <label className="check">
                <input
                    type="checkbox"
                    name="separateVerifier"
                    defaultChecked={!!base?.snapshot.verifierId}
                    onChange={(e) => setIndependent(e.target.checked)}
                />
                指定独立验证人
            </label>
            {independent && (
                <label>
                    验证人（不得是执行人，只有本人可记录验证）
                    <MemberSelect
                        name="verifierId"
                        members={members}
                        initialId={base?.snapshot.verifierId ?? ""}
                        placeholder="请选择验证人"
                    />
                </label>
            )}
            <label>
                交付终点
                <select
                    name="endpoint"
                    defaultValue={base?.snapshot.endpoint ?? "candidate"}
                    onChange={(e) => setPublish(e.target.value === "publish")}
                >
                    <option value="candidate">候选稿</option>
                    <option value="publish">发布并核对回执</option>
                </select>
            </label>
            {publish && (
                <label>
                    发布目标
                    <input
                        name="publishTarget"
                        required
                        maxLength={300}
                        defaultValue={base?.snapshot.publishTarget}
                    />
                    <span className="meta">
                        写明目标环境和位置。验收通过后另行授权，系统不会代为发布。
                    </span>
                </label>
            )}
        </>
    );
}

export function readRule(data: FormData, key: number) {
    return {
        category: data.get(`category-${key}`) as NonNullable<
            Condition["category"]
        >,
        riskOwnerId: data.has(`allow-${key}`)
            ? data.get(`risk-${key}`)?.toString()
            : undefined,
        match: data.has(`match-${key}`)
            ? {
                  path: String(data.get(`path-${key}`)),
                  includes: data.getAll(`includes-${key}`).map(String),
                  excludes: data.getAll(`excludes-${key}`).map(String),
              }
            : undefined,
    };
}

function Literals({
    name,
    label,
    values,
}: {
    name: string;
    label: string;
    values?: string[];
}) {
    const [rows, setRows] = useState(() =>
        (values ?? []).map((text, id) => ({ text, id })),
    );
    return (
        <>
            {rows.map(({ text, id }, i) => (
                <div key={id} className="stack">
                    <label>
                        {label} {i + 1}
                        <textarea
                            name={name}
                            required
                            rows={2}
                            maxLength={1024}
                            defaultValue={text}
                        />
                    </label>
                    <button
                        type="button"
                        onClick={() =>
                            setRows(rows.filter((row) => row.id !== id))
                        }
                    >
                        移除{label} {i + 1}
                    </button>
                </div>
            ))}
            <button
                type="button"
                data-conditions-changed={
                    rows.length !== (values?.length ?? 0) ||
                    rows.some((row, i) => row.id !== i)
                }
                disabled={rows.length >= 32}
                onClick={() =>
                    setRows([
                        ...rows,
                        { text: "", id: (rows.at(-1)?.id ?? -1) + 1 },
                    ])
                }
            >
                添加{label}
            </button>
        </>
    );
}

export function RuleEditor({
    condition,
    index,
    row,
    members,
}: Pick<StandardProps, "members"> & {
    condition?: Condition;
    index: number;
    row: number;
}) {
    const [quality, setQuality] = useState(
        (condition?.category ?? "quality") === "quality",
    );
    const [required, setRequired] = useState(condition?.required ?? true);
    const [machine, setMachine] = useState(!!condition?.match);
    const [risk, setRisk] = useState(!!condition?.riskOwnerId);
    return (
        <>
            <label className="check">
                <input
                    type="checkbox"
                    name={`required-${row}`}
                    defaultChecked={condition?.required ?? true}
                    onChange={(e) => {
                        setRequired(e.target.checked);
                        setRisk(false);
                    }}
                />
                必需
            </label>
            <details
                className="extra rule-editor"
                open={
                    !!condition?.match ||
                    !!condition?.riskOwnerId ||
                    (condition?.category ?? "quality") !== "quality"
                }
            >
                <summary>AC{index} 验证规则与例外</summary>
                <div className="stack">
                    <label>
                        条件类别
                        <select
                            name={`category-${row}`}
                            defaultValue={condition?.category ?? "quality"}
                            onChange={(e) => {
                                setQuality(e.target.value === "quality");
                                setRisk(false);
                            }}
                        >
                            {Object.entries(categories).map(
                                ([value, label]) => (
                                    <option value={value} key={value}>
                                        {label}
                                    </option>
                                ),
                            )}
                        </select>
                    </label>
                    <label className="check">
                        <input
                            type="checkbox"
                            name={`match-${row}`}
                            defaultChecked={!!condition?.match}
                            onChange={(e) => {
                                setMachine(e.target.checked);
                                setRisk(false);
                            }}
                        />
                        启用文件内容核对
                    </label>
                    {machine && (
                        <>
                            <p className="meta">
                                仅用于 L3、L4 受托自检。指定一个允许编辑的 Git
                                文件，任务文件材料合计不超过 256 KiB。按 UTF-8
                                字面文本核对，区分大小写、空格和换行。至少添加一段，不支持目录、通配符或正则。不会执行代码或判断语义；L4
                                可自动记录证据并送验，仍须人工终验。
                            </p>
                            <label>
                                仓库相对文件路径
                                <input
                                    name={`path-${row}`}
                                    required
                                    maxLength={1024}
                                    defaultValue={condition?.match?.path}
                                />
                            </label>
                            <Literals
                                name={`includes-${row}`}
                                label="必含片段"
                                values={condition?.match?.includes}
                            />
                            <Literals
                                name={`excludes-${row}`}
                                label="禁用片段"
                                values={condition?.match?.excludes}
                            />
                        </>
                    )}
                    {quality && required && !machine ? (
                        <>
                            <label className="check">
                                <input
                                    type="checkbox"
                                    name={`allow-${row}`}
                                    checked={risk}
                                    data-conditions-changed={
                                        risk !== !!condition?.riskOwnerId
                                    }
                                    onChange={(e) => setRisk(e.target.checked)}
                                />
                                允许限时例外
                            </label>
                            {risk && (
                                <label>
                                    风险承担人
                                    <MemberSelect
                                        name={`risk-${row}`}
                                        members={members}
                                        initialId={condition?.riskOwnerId ?? ""}
                                        placeholder="请选择风险承担人"
                                    />
                                </label>
                            )}
                        </>
                    ) : (
                        <p className="meta">
                            只有人工验证的必需质量条件可预设例外。权限、数据隔离和费用上限不可豁免。
                        </p>
                    )}
                </div>
            </details>
        </>
    );
}
