import { useRef } from "react";
import {
    diagnosticBundle,
    diagnosticLimit,
} from "../../../shared/diagnostics.ts";
import { useLogin } from "../identity/session.tsx";
import { Form } from "../ui.tsx";

export function DiagnosticsPanel() {
    const { api } = useLogin();
    const panel = useRef<HTMLElement>(null);
    return (
        <section ref={panel} className="section">
            <h2>实例诊断</h2>
            <p className="muted">
                仅本机所有者可下载。包含构建与平台信息、请求错误码和关联编号、备份与恢复步骤结果，每类最多{" "}
                {diagnosticLimit} 条。请求错误仅保留本次服务启动后的记录。
            </p>
            <p className="muted">
                不含原始日志、正文、附件或凭据。下载操作将记入审计。
            </p>
            <Form
                submit="下载诊断包"
                onSubmit={async (data) => {
                    const bundle = await api.post(
                        "/diagnostics",
                        { minutes: Number(data.get("minutes")) },
                        diagnosticBundle,
                    );
                    if (!panel.current) return;
                    const link = document.createElement("a");
                    const url = URL.createObjectURL(
                        new Blob([JSON.stringify(bundle, null, 2)], {
                            type: "application/json",
                        }),
                    );
                    link.href = url;
                    link.download = "siddhi-diagnostics.json";
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                }}
            >
                <label>
                    诊断时段
                    <select name="minutes" defaultValue="60">
                        <option value="15">最近 15 分钟</option>
                        <option value="60">最近 1 小时</option>
                        <option value="360">最近 6 小时</option>
                        <option value="1440">最近 24 小时</option>
                    </select>
                </label>
            </Form>
        </section>
    );
}
