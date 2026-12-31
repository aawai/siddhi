import { z } from "zod";
import { modelSettings } from "../../shared/models.ts";

const catalog = z.object({
    data: z
        .array(
            z.object({
                id: z
                    .string()
                    .trim()
                    .min(1)
                    .max(256)
                    .regex(/^[^\p{Cc}]+$/u),
            }),
        )
        .max(10000),
});
const credential = z.string().regex(/^[\x21-\x7e]+$/);
export class ModelConnection {
    readonly #url: URL;
    readonly #key: string;
    constructor(settings: z.input<typeof modelSettings>, apiKey: string) {
        const { baseUrl } = modelSettings.parse(settings);
        if (!credential.safeParse(apiKey).success)
            throw new Error("需要有效的模型 API 密钥。");
        this.#url = baseUrl;
        this.#key = apiKey;
    }
    get insecure() {
        return this.#url.protocol === "http:";
    }
    get origin() {
        return this.#url.origin;
    }
    // Only the read-only catalogue is exposed before the execution and metering gates.
    async list(signal?: AbortSignal) {
        const target = new URL(this.#url);
        target.pathname = target.pathname.replace(/\/+$/, "") + "/models";
        const timeout = AbortSignal.timeout(10000);
        const response = await fetch(target, {
            method: "GET",
            headers: {
                authorization: "Bearer " + this.#key,
                accept: "application/json",
            },
            redirect: "manual",
            cache: "no-store",
            credentials: "omit",
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) {
            await response.body?.cancel();
            if (response.status >= 300 && response.status < 400)
                throw new Error("模型上游重定向已拒绝。");
            throw new Error("模型目录请求失败：HTTP " + response.status);
        }
        if (!response.body) throw new Error("模型上游未返回目录。");
        const decoder = new TextDecoder();
        let bytes = 0,
            raw = "";
        for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > 2 * 1024 * 1024)
                throw new Error("模型目录超过 2 MiB。");
            raw += decoder.decode(chunk, { stream: true });
        }
        raw += decoder.decode();
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            throw new Error("模型目录不是合法 JSON。");
        }
        const parsed = catalog.safeParse(value);
        if (!parsed.success) throw new Error("模型目录格式不符。");
        return parsed.data.data.map((model) => model.id);
    }
}
