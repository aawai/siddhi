import { useState } from "react";
import { backupStatus } from "../../../shared/backups.ts";
import { useRead, ReadResult } from "../planning/read.tsx";
import { useLogin } from "../identity/session.tsx";
import { Form, Notice } from "../ui.tsx";
const date = new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium",
    timeStyle: "medium",
});
export function BackupPanel() {
    const { api } = useLogin();
    const load = useRead("/backups", backupStatus, api);
    const [notice, notify] = useState("");
    return (
        <section className="section">
            <h2>实例备份</h2>
            <p className="muted">
                包含所有空间的正文和附件。仅本机备份不防整盘损坏。
            </p>
            <ReadResult load={load}>
                {(value) => {
                    const error = value.lastError ?? value.lastAttempt?.error;
                    return (
                        <div className="stack">
                            <p>
                                本机磁盘可用{" "}
                                {(value.availableBytes / 1024 ** 3).toFixed(2)}{" "}
                                GiB · 最近校验成功：
                                {value.lastSuccess
                                    ? date.format(
                                          new Date(
                                              value.lastSuccess.finishedAt,
                                          ),
                                      )
                                    : "暂无已校验副本"}
                            </p>
                            {error && (
                                <Notice>
                                    上次备份失败：
                                    {error === "ENOSPC"
                                        ? "空间不足，请释放存储后重试。"
                                        : error +
                                          "，请检查备份目录、可用空间和附件完整性。"}{" "}
                                    已有副本未被替换。
                                </Notice>
                            )}
                            <div className="row wrap">
                                <p>
                                    下次备份：
                                    {value.nextAt
                                        ? date.format(new Date(value.nextAt))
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
    );
}
