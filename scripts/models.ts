import { ModelConnection } from "../src/models/connection.ts";
import { modelSettings } from "../shared/models.ts";

const settings = {
    baseUrl: process.env.SIDDHI_MODEL_URL ?? "",
    httpOrigin: process.env.SIDDHI_MODEL_HTTP_ORIGIN,
};
const validation = modelSettings.safeParse(settings);
if (!validation.success) {
    console.error(
        "设置 SIDDHI_MODEL_URL 为合法的 HTTP(S) 模型 API 基地址，禁止携带凭据、参数或片段。HTTP 会以明文传输密钥；仅在可信网络中将 SIDDHI_MODEL_HTTP_ORIGIN 设为确切来源（协议、主机和端口）。",
    );
    process.exitCode = 1;
} else if (!process.env.SIDDHI_MODEL_KEY) {
    console.error("未提供 SIDDHI_MODEL_KEY。");
    process.exitCode = 1;
} else {
    try {
        const connection = new ModelConnection(
            settings,
            process.env.SIDDHI_MODEL_KEY,
        );
        if (connection.insecure)
            console.error("警告：使用明文 HTTP，密钥与内容在传输中可见。");
        const names = await connection.list();
        console.log(
            JSON.stringify({
                origin: connection.origin,
                count: names.length,
                models: names.filter(
                    (name) => !name.includes(process.env.SIDDHI_MODEL_KEY!),
                ),
            }),
        );
    } catch (error) {
        console.error(
            error instanceof Error && error.message.startsWith("模型")
                ? error.message
                : "读取模型目录失败，请检查目标地址、凭据与网络。",
        );
        process.exitCode = 1;
    }
}
