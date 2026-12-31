import { z } from "zod";

export const modelSettings = z
    .strictObject({
        baseUrl: z
            .url({ protocol: /^https?$/ })
            .transform((text) => new URL(text)),
        httpOrigin: z.string().optional(),
    })
    .superRefine(({ baseUrl, httpOrigin }, ctx) => {
        if (
            baseUrl.username ||
            baseUrl.password ||
            baseUrl.search ||
            baseUrl.hash ||
            baseUrl.href.includes("?") ||
            baseUrl.href.includes("#")
        ) {
            ctx.addIssue({
                code: "custom",
                message: "模型地址不允许包含凭据、查询或片段。",
            });
        }
        if (baseUrl.protocol === "http:" && httpOrigin !== baseUrl.origin) {
            ctx.addIssue({
                code: "custom",
                message:
                    "明文 HTTP 会暴露密钥与请求内容，需管理员逐个来源显式允许。",
            });
        }
    });
