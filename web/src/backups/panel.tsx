import { useState } from "react";
import { backupStatus } from "../../../shared/backups.ts";
import { useRead, ReadResult } from "../planning/read.tsx";
import { useLogin } from "../identity/session.tsx";
import { Form, Notice } from "../ui.tsx";
import { DiagnosticsPanel } from "../diagnostics/panel.tsx";
const targets = {
    local: "仅本机",
    mount: "本机与外部挂载目录",
    s3: "本机与 S3 兼容存储",
    invalid: "配置不可用",
};
function reason(error: string) {
    switch (error) {
        case "ENOSPC":
            return "空间不足，请释放存储后重试。";
        case "INVALID_BACKUP_TARGET":
            return "请在宿主检查目标配置文件及其权限。";
        case "BACKUP_TARGET_UNAVAILABLE":
            return "未连接到指定备份卷或存储服务，请检查挂载与访问权限。";
        case "BACKUP_UPLOAD_FAILED":
            return "外部副本未写完，请检查连接与写入权限。";
        case "BACKUP_DOWNLOAD_FAILED":
        case "BACKUP_COPY_MISMATCH":
            return "外部副本读回校验失败，请检查存储完整性。";
        default:
            return error + "，请检查备份目录、可用空间和附件完整性。";
    }
}
const date = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "medium",
});
export function BackupPanel() {
    const { api } = useLogin();
    const load = useRead("/backups", backupStatus, api);
    const [notice, notify] = useState("");
    return (
        <>
            <section className="section">
                <h2>实例备份</h2>
                <p className="muted">
                    包含所有空间的正文和附件。外部副本由宿主管理员配置。
                </p>
                <ReadResult load={load}>
                    {(value) => {
                        const error = value.lastError;
                        const recent = value.verifiedHere;
                        return (
                            <div className="stack">
                                <p>
                                    <strong>{targets[value.target]}</strong> ·
                                    本机可用{" "}
                                    {(value.availableBytes / 1024 ** 3).toFixed(
                                        2,
                                    )}{" "}
                                    GiB
                                </p>
                                {(value.target === "local" ||
                                    (!recent &&
                                        value.lastSuccess?.target ===
                                            "local")) && (
                                    <p className="muted">
                                        仅本机备份不防整盘损坏。
                                    </p>
                                )}
                                {value.target === "invalid" ? (
                                    <Notice>
                                        {reason("INVALID_BACKUP_TARGET")}
                                        未自动改为仅本机备份。
                                    </Notice>
                                ) : (
                                    <>
                                        <p>
                                            当前目标最近校验成功：
                                            {recent
                                                ? date.format(
                                                      new Date(
                                                          recent.finishedAt,
                                                      ),
                                                  )
                                                : "暂无已校验副本"}
                                        </p>
                                        {recent && (
                                            <p className="meta">
                                                备份编号：
                                                <code>{recent.id}</code>
                                            </p>
                                        )}
                                    </>
                                )}
                                {value.lastSuccess &&
                                    value.lastSuccess.id !== recent?.id && (
                                        <p className="muted">
                                            其他目标最近成功：
                                            {
                                                targets[
                                                    value.lastSuccess.target
                                                ]
                                            }{" "}
                                            ·{" "}
                                            {date.format(
                                                new Date(
                                                    value.lastSuccess
                                                        .finishedAt,
                                                ),
                                            )}
                                        </p>
                                    )}
                                {error &&
                                    !(
                                        value.target === "invalid" &&
                                        error === "INVALID_BACKUP_TARGET"
                                    ) && (
                                        <Notice>
                                            上次备份失败：{reason(error)}{" "}
                                            已有副本未被替换。
                                        </Notice>
                                    )}
                                <div className="row wrap">
                                    <p>
                                        下次备份：
                                        {value.nextAt
                                            ? date.format(
                                                  new Date(value.nextAt),
                                              )
                                            : "服务启动后自动安排"}
                                    </p>
                                    <button
                                        type="button"
                                        className="quiet"
                                        onClick={load.reload}
                                    >
                                        刷新备份状态
                                    </button>
                                </div>
                                <Form
                                    submit="保存备份计划"
                                    onSubmit={async (data) => {
                                        const runNow = data.has("runNow");
                                        await api.post(
                                            "/backups/schedule",
                                            {
                                                intervalMinutes: Number(
                                                    data.get("minutes"),
                                                ),
                                                expectedNext: value.nextAt,
                                                runNow,
                                            },
                                            backupStatus,
                                        );
                                        notify(
                                            runNow
                                                ? "已安排本次备份，稍后刷新查看校验结果。"
                                                : "已更新备份计划。",
                                        );
                                        load.reload();
                                    }}
                                >
                                    <label>
                                        备份间隔（分钟）
                                        <input
                                            type="number"
                                            name="minutes"
                                            defaultValue={value.intervalMinutes}
                                            min="1"
                                            max="10080"
                                            step="1"
                                            required
                                        />
                                    </label>
                                    <label className="check">
                                        <input type="checkbox" name="runNow" />
                                        保存后立即安排一次备份
                                    </label>
                                </Form>
                            </div>
                        );
                    }}
                </ReadResult>
                {notice && <p role="status">{notice}</p>}
            </section>
            <DiagnosticsPanel />
        </>
    );
}
