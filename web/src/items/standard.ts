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
