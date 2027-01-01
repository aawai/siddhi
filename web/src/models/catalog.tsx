import { useState } from "react";
import type {
    ModelChange,
    ModelInfo,
    ModelView,
    ProviderView,
} from "../../../shared/providers.ts";
import { receipt } from "../../../shared/items.ts";
import { useIntent } from "../operations.ts";
import { Dialog, Form } from "../ui.tsx";

const abilities = {
    text: "文本",
    tools: "工具",
    vision: "视觉",
    image: "生图",
};
const fields = Object.keys(abilities) as (keyof typeof abilities)[];
const source = { provider: "服务商返回", manual: "人工填写", unknown: "未知" };
const prices = {
    inputMicrosPerMillion: "输入",
    outputMicrosPerMillion: "输出",
};
const format = (n: number | null) =>
    n === null ? "未知" : n.toLocaleString("zh-CN");
function describe({ supported, source: origin }: ModelInfo["text"]) {
    return supported === null
        ? "未知"
        : `${supported ? "支持" : "不支持"}（${source[origin]}）`;
}

// Adapted from Searcher web/src/app/ai-settings-models.ts and
// web/src/features/ai-settings/ai-settings-helpers.ts @ cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a.
function rank(m: ModelView) {
    return m.enabled ? (m.isDefault ? 0 : 1) : 2;
}
function visibleModels(models: ModelView[], providerId: string, query: string) {
    const q = query.trim().toLowerCase();
    return models
        .filter(
            (m) =>
                m.providerId === providerId &&
                (!q ||
                    m.name.toLowerCase().includes(q) ||
                    m.displayName.toLowerCase().includes(q)),
        )
        .sort((a, b) => rank(a) - rank(b));
}

type Editor = { provider: ProviderView; model?: ModelView };
export function ModelList({
    provider,
    models,
    query,
    filter,
    edit,
}: {
    provider: ProviderView;
    models: ModelView[];
    query: string;
    filter: (text: string) => void;
    edit: (value: Editor) => void;
}) {
    const shown = visibleModels(models, provider.id, query);
    return (
        <div className="stack">
            <div className="row wrap between">
                <h3>模型清单</h3>
                <button type="button" onClick={() => edit({ provider })}>
                    手填模型
                </button>
            </div>
            <label>
                筛选模型
                <input
                    type="search"
                    placeholder="显示名称或模型 ID"
                    value={query}
                    onChange={(e) => filter(e.target.value)}
                />
            </label>
            {!provider.enabled && shown.some((m) => m.enabled) && (
                <p className="meta">
                    服务商已停用。要编辑已启用的模型，请先启用服务商。
                </p>
            )}
            {!shown.length && (
                <p className="meta">
                    {query.trim()
                        ? "没有匹配的模型。"
                        : "还没有模型。可手填模型 ID，或核对目标后刷新清单。"}
                </p>
            )}
            <div>
                {shown.map((m) => (
                    <article
                        key={m.id}
                        className="line model-entry"
                        aria-label={m.displayName}
                    >
                        <div>
                            <strong>{m.displayName}</strong> ·{" "}
                            {m.isDefault
                                ? "空间默认"
                                : m.enabled
                                  ? "已启用"
                                  : "已停用"}
                            {m.name !== m.displayName && (
                                <p className="meta">{m.name}</p>
                            )}
                            <p className="meta">
                                {fields
                                    .map(
                                        (k) =>
                                            `${abilities[k]}：${describe(m.info[k])}`,
                                    )
                                    .join(" · ")}
                            </p>
                            <p className="meta">
                                上下文：
                                {m.info.contextTokens === null
                                    ? "未知"
                                    : `${format(m.info.contextTokens)} 词元（${source[m.info.contextSource]}）`}
                            </p>
                            <p className="meta">
                                每百万词元（微美元）：输入{" "}
                                {format(m.inputMicrosPerMillion)} · 输出{" "}
                                {format(m.outputMicrosPerMillion)}
                            </p>
                        </div>
                        <button
                            type="button"
                            disabled={!provider.enabled && m.enabled}
                            onClick={() => edit({ provider, model: m })}
                        >
                            编辑模型
                        </button>
                    </article>
                ))}
            </div>
        </div>
    );
}
function number(data: FormData, key: string) {
    const value = data.get(key);
    return value ? Number(value) : null;
}
function infoFrom(data: FormData, original?: ModelInfo): ModelInfo {
    function ability(key: keyof typeof abilities): ModelInfo["text"] {
        const value = data.get(key);
        const supported = value === "" ? null : value === "yes";
        if (original?.[key].supported === supported) return original[key];
        return { supported, source: supported === null ? "unknown" : "manual" };
    }
    const contextTokens = number(data, "contextTokens");
    return {
        text: ability("text"),
        tools: ability("tools"),
        vision: ability("vision"),
        image: ability("image"),
        contextTokens,
        contextSource:
            contextTokens === null
                ? "unknown"
                : original?.contextTokens === contextTokens
                  ? original.contextSource
                  : "manual",
    };
}
export function ModelEditor({
    path,
    provider,
    model,
    close,
    reload,
    saved,
}: Editor & {
    path: string;
    close: () => void;
    reload: () => void;
    saved: () => void;
}) {
    const submit = useIntent();
    const [enabled, setEnabled] = useState(model?.enabled ?? provider.enabled);
    const [isDefault, setDefault] = useState(model?.isDefault ?? false);
    async function save(data: FormData) {
        const name = String(data.get("name")).trim();
        try {
            await submit(
                path + "/models",
                {
                    providerId: provider.id,
                    providerRevision: provider.revision,
                    modelId: model?.id ?? null,
                    revision: model?.revision ?? 0,
                    name,
                    displayName: String(data.get("displayName")).trim() || name,
                    enabled,
                    isDefault,
                    info: infoFrom(data, model?.info),
                    inputMicrosPerMillion: number(
                        data,
                        "inputMicrosPerMillion",
                    ),
                    outputMicrosPerMillion: number(
                        data,
                        "outputMicrosPerMillion",
                    ),
                } satisfies Omit<ModelChange, "operationId">,
                receipt,
            );
        } catch (error) {
            reload();
            throw error;
        }
        saved();
    }
    return (
        <Dialog title={model ? "编辑模型" : "手填模型"} onClose={close}>
            <Form submit="保存模型" onSubmit={save}>
                <p className="meta">
                    {provider.name} ·
                    未知能力不视为支持。修改后的能力与上下文标为人工填写。
                </p>
                <div className="model-fields">
                    <label>
                        模型 ID
                        <input
                            required
                            name="name"
                            maxLength={256}
                            readOnly={!!model}
                            defaultValue={model?.name}
                        />
                    </label>
                    <label>
                        显示名称
                        <input
                            name="displayName"
                            maxLength={256}
                            defaultValue={model?.displayName}
                            placeholder="默认与模型 ID 相同"
                        />
                    </label>
                    {fields.map((k) => {
                        const ability = model?.info[k];
                        return (
                            <label key={k}>
                                {abilities[k]}
                                <select
                                    name={k}
                                    defaultValue={
                                        ability?.supported == null
                                            ? ""
                                            : ability.supported
                                              ? "yes"
                                              : "no"
                                    }
                                >
                                    <option value="">未知</option>
                                    <option value="yes">支持</option>
                                    <option value="no">不支持</option>
                                </select>
                            </label>
                        );
                    })}
                </div>
                <label>
                    上下文上限（词元）
                    <input
                        type="number"
                        min={1}
                        max={Number.MAX_SAFE_INTEGER}
                        name="contextTokens"
                        defaultValue={model?.info.contextTokens ?? ""}
                        placeholder="未知"
                    />
                </label>
                <p className="meta">
                    每百万词元价格（微美元）。留空表示未知，填 0 表示免费。
                </p>
                <div className="model-fields">
                    {Object.entries(prices).map(([key, label]) => (
                        <label key={key}>
                            {label}单价
                            <input
                                type="number"
                                min={0}
                                max={1_000_000_000_000}
                                name={key}
                                defaultValue={
                                    model?.[key as keyof typeof prices] ?? ""
                                }
                                placeholder="未知"
                            />
                        </label>
                    ))}
                </div>
                <div className="row wrap">
                    <label className="check">
                        <input
                            type="checkbox"
                            disabled={!provider.enabled}
                            checked={enabled}
                            onChange={(e) => {
                                setEnabled(e.target.checked);
                                if (!e.target.checked) setDefault(false);
                            }}
                        />
                        启用模型
                    </label>
                    <label className="check">
                        <input
                            type="checkbox"
                            disabled={!enabled}
                            checked={isDefault}
                            onChange={(e) => setDefault(e.target.checked)}
                        />
                        设为空间默认模型
                    </label>
                </div>
                <p className="meta">
                    {!provider.enabled && "请先启用服务商。"}
                    默认选择会替换原默认值，不授予调用权限。停用后不自动改用其他模型。
                </p>
            </Form>
        </Dialog>
    );
}
