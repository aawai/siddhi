import { useRef, useState } from "react";
import {
    endpoint,
    type ProviderChange,
    type ProviderView,
} from "../../../shared/providers.ts";
import { receipt } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { Dialog, Form } from "../ui.tsx";
import { uuid } from "../uuid.ts";

export const credentialLabel = {
    configured: "已配置密钥",
    missing: "未配置密钥",
    anonymous: "匿名连接",
    reauthorize: "需要重新授权",
};
export const protocols = { openai: "OpenAI 兼容", anthropic: "Anthropic 兼容" };

export function ProviderEditor({
    path,
    provider,
    close,
    reload,
    saved,
}: {
    path: string;
    provider?: ProviderView;
    close: () => void;
    reload: () => void;
    saved: (id: string) => void;
}) {
    const { api } = useLogin();
    const [protocol, setProtocol] = useState(provider?.protocol ?? "openai");
    const [baseUrl, setUrl] = useState(provider?.baseUrl ?? "");
    const [mode, setMode] = useState("keep");
    const secret = useRef<HTMLInputElement>(null);
    const changed =
        provider &&
        (provider.protocol !== protocol || provider.baseUrl !== baseUrl);
    const [addressError, setAddressError] = useState("");
    // The server compares the full payload on replay. Retain only the ID,
    // never the submitted credential, for the lifetime of this editor.
    const [operationId] = useState(uuid);
    function resetCredential() {
        setMode("keep");
        if (secret.current) secret.current.value = "";
    }
    async function save(data: FormData) {
        // This field deliberately has no name. Never put it in FormData or an intent.
        const key = secret.current?.value;
        if (secret.current) secret.current.value = "";
        try {
            const result = await api.post(
                path + "/providers",
                {
                    operationId,
                    providerId: provider?.id ?? null,
                    revision: provider?.revision ?? 0,
                    name: String(data.get("name")).trim(),
                    protocol,
                    baseUrl,
                    enabled: data.has("enabled"),
                    ...(mode === "anonymous"
                        ? { anonymous: true }
                        : mode === "clear"
                          ? { key: null, anonymous: false }
                          : mode === "replace"
                            ? { key }
                            : {}),
                } satisfies ProviderChange,
                receipt,
            );
            saved(result.id);
        } catch (error) {
            // A dropped reply may hide a committed change. Keep this editor and its ID.
            reload();
            throw error;
        }
    }
    return (
        <Dialog title={provider ? "编辑服务商" : "添加服务商"} onClose={close}>
            <Form submit="保存服务商" onSubmit={save}>
                <div className="model-fields">
                    <label>
                        服务商名称
                        <input
                            name="name"
                            required
                            maxLength={100}
                            defaultValue={provider?.name}
                        />
                    </label>
                    <label>
                        接口协议
                        <select
                            value={protocol}
                            onChange={(e) => {
                                resetCredential();
                                setProtocol(
                                    e.target.value as ProviderView["protocol"],
                                );
                            }}
                        >
                            {Object.entries(protocols).map(([value, label]) => (
                                <option key={value} value={value}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
                <label>
                    基础地址
                    <input
                        type="url"
                        autoComplete="off"
                        required
                        maxLength={2048}
                        placeholder="https://example.org/v1"
                        value={baseUrl}
                        onChange={(e) => {
                            resetCredential();
                            setUrl(e.target.value);
                            const target = endpoint.safeParse(e.target.value);
                            const error =
                                target.success || !e.target.value
                                    ? ""
                                    : target.error.issues[0].message;
                            setAddressError(error);
                            e.target.setCustomValidity(error);
                        }}
                    />
                </label>
                {addressError ? (
                    <p className="model-warning" role="alert">
                        {addressError}
                    </p>
                ) : (
                    <p className="meta">
                        请包含版本路径，不要附加模型清单路径或密钥。保存不会发出请求。
                    </p>
                )}
                {changed && (
                    <p className="model-warning">
                        更换地址或协议后，旧密钥和模型授权不再适用。请重新填写密钥或明确选择匿名。
                    </p>
                )}
                <label>
                    连接凭据
                    <select
                        required
                        value={changed && mode === "keep" ? "" : mode}
                        onChange={(e) => setMode(e.target.value)}
                    >
                        {changed ? (
                            <option disabled value="">
                                请选择新凭据
                            </option>
                        ) : (
                            <option value="keep">
                                {provider
                                    ? "保持现状 · " +
                                      credentialLabel[provider.credential]
                                    : "暂不配置"}
                            </option>
                        )}
                        <option value="replace">
                            {provider ? "替换密钥" : "填写密钥"}
                        </option>
                        <option value="anonymous">匿名连接，不发送密钥</option>
                        {provider && !changed && (
                            <option value="clear">清除密钥，暂停连接</option>
                        )}
                    </select>
                </label>
                {mode === "replace" && (
                    <label>
                        新密钥
                        <input
                            type="password"
                            ref={secret}
                            autoComplete="new-password"
                            required
                            maxLength={8192}
                            pattern="[\x21-\x7e]+"
                            title="仅限可见的英文字符、数字和符号，不含空格"
                        />
                    </label>
                )}
                <label className="check">
                    <input
                        name="enabled"
                        type="checkbox"
                        defaultChecked={provider?.enabled ?? true}
                    />
                    启用服务商
                </label>
            </Form>
        </Dialog>
    );
}
