import type { AgreementSnapshot, ItemDetail } from "../../../shared/items.ts";
import type { Send } from "./page.tsx";

export type StandardProps = {
    item: ItemDetail;
    send: Send;
    userId: string;
    person: (id: string) => string;
    members: { id: string; handle: string }[];
};
export function sourceCurrent(item: ItemDetail) {
    return item.sourceStatus === "none" || item.sourceStatus === "current";
}
export function basisMatches(item: ItemDetail, snapshot: AgreementSnapshot) {
    if (
        !sourceCurrent(item) ||
        snapshot.sourceRevision !== (item.source?.revision ?? null)
    )
        return false;
    let index = 0;
    for (const question of item.questions) {
        const decision = question.decisions.at(-1);
        if (!decision) {
            if (question.blocking) return false;
        } else if (
            decision.sourceRevision !== snapshot.sourceRevision ||
            decision.id !== snapshot.decisionIds[index++]
        )
            return false;
    }
    return index === snapshot.decisionIds.length;
}

export function deliveryBlock(
    item: ItemDetail,
    active: ItemDetail["agreements"][number],
    members: StandardProps["members"],
) {
    if (
        item.agreements.some(
            (a) => a.status === "pending" || a.status === "draft",
        )
    )
        return "新约定固定后再交稿。";
    if (!basisMatches(item, active.snapshot))
        return "验收依据已变化，请复核原文、决定和约定。";
    if (
        [
            active.snapshot.assigneeId,
            active.acceptorId,
            ...(active.snapshot.signerIds ?? []),
        ].some((id) => !members.some((m) => m.id === id))
    )
        return "执行人或签署人已无权限，请负责人重拟约定并重新派发。";
    return item.assigneeId !== active.snapshot.assigneeId
        ? "等待负责人指派 " +
              members.find((m) => m.id === active.snapshot.assigneeId)!.handle +
              "。"
        : null;
}
