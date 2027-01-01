import { useState } from "react";
import { exportPath } from "../../../shared/exports.ts";
import { success } from "../../../shared/identity.ts";
import { useLogin } from "../identity/session.tsx";
import type { Place } from "../resource.tsx";
import { Form } from "../ui.tsx";

export function ExportPanel({ workspace, project }: Place) {
    const { api, session } = useLogin();
    const [started, setStarted] = useState(false);
    const scope = project ? "项目" : "空间";
    async function download() {
        setStarted(false);
        const query = {
            userId: session.user.id,
            epoch: session.epoch,
            ...(project && { projectId: project.id }),
        };
        await api.get(
            exportPath(workspace.id, { ...query, check: "1" }),
            success,
        );
        // Let the browser stream directly to disk instead of collecting a Blob.
        const link = document.createElement("a");
        link.href = "/api/v1" + exportPath(workspace.id, query);
        link.download = "";
        link.click();
        setStarted(true);
    }
    return (
        <details className="section">
            <summary>导出{scope}资料</summary>
            <Form submit="下载 TAR 归档" onSubmit={download}>
                <p>
                    导出「{project?.name ?? workspace.name}
                    」中你可查看的文档及历史版本、事项记录和已上传的附件。
                    {project
                        ? "不包含其他项目的资料。"
                        : "包括可访问的未归档项目。"}
                </p>
                <p className="muted">
                    解包后可离线阅读 Markdown，按 JSON
                    记录追溯版本。请妥善保管副本，权限变更不会撤回已下载的文件。
                </p>
                {started && (
                    <p role="status">
                        已请求下载，请在浏览器中查看进度。解包后请用
                        manifest.json 核对文件大小和
                        SHA-256；缺少清单请重新下载。
                    </p>
                )}
            </Form>
        </details>
    );
}
