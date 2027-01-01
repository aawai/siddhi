import { useRef } from "react";
import { receipt } from "../../../shared/items.ts";
import type { Milestones, QueueItem } from "../../../shared/planning.ts";
import { useLogin } from "../identity/session.tsx";
import { uuid } from "../uuid.ts";

// Keep the original operation across an explicit retry of an uncertain write.
export function usePlanningWrite() {
    const { api } = useLogin();
    const pending = useRef(new Map<string, string>());
    return async (path: string, data: object) => {
        const key = JSON.stringify([path, data]);
        const operationId = pending.current.get(key) ?? uuid();
        pending.current.set(key, operationId);
        const result = await api.post(path, { ...data, operationId }, receipt);
        pending.current.delete(key);
        return result;
    };
}
export const priorities = ["未设置", "普通", "高", "紧急"];
export function planValues(data: FormData) {
    return {
        priority: Number(data.get("priority")),
        tags: Array.from(
            new Set(
                String(data.get("tags") ?? "")
                    .split(/[,，]/)
                    .map((value) => value.trim())
                    .filter(Boolean),
            ),
        ),
        plannedRelease: String(data.get("plannedRelease") ?? "").trim(),
        dueAt: String(data.get("dueAt") ?? "") || null,
        milestoneId: String(data.get("milestoneId") ?? "") || null,
    };
}
export function Fields({
    item,
    milestones,
    only,
}: {
    item?: QueueItem;
    milestones: Milestones;
    only?: string;
}) {
    return (
        <>
            {(!only || only === "priority") && (
                <label>
                    优先级
                    <select name="priority" defaultValue={item?.priority}>
                        {priorities.map((label, index) => (
                            <option key={label} value={index}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {(!only || only === "tags") && (
                <label>
                    标签（逗号分隔，最多 20 个）
                    <input name="tags" defaultValue={item?.tags.join("，")} />
                </label>
            )}
            {(!only || only === "dueAt") && (
                <label>
                    截止日期
                    <input
                        type="date"
                        name="dueAt"
                        defaultValue={item?.dueAt ?? ""}
                    />
                </label>
            )}
            {(!only || only === "plannedRelease") && (
                <label>
                    计划交付版本
                    <input
                        name="plannedRelease"
                        maxLength={120}
                        defaultValue={item?.plannedRelease}
                    />
                </label>
            )}
            {(!only || only === "milestoneId") && (
                <label>
                    里程碑
                    <select
                        name="milestoneId"
                        defaultValue={item?.milestoneId ?? ""}
                    >
                        <option value="">未设置</option>
                        {milestones.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.name}
                            </option>
                        ))}
                    </select>
                </label>
            )}
        </>
    );
}
