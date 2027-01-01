import type { ItemDetail } from "../../../shared/items.ts";
type Evidence = ItemDetail["candidates"][number]["implementations"];
export function decisionText(item: ItemDetail) {
    const decisions = new Map<string, string>();
    for (const question of item.questions)
        for (const decision of question.decisions)
            decisions.set(decision.id, decision.body);
    return decisions;
}
export function readEvidence(data: FormData, ids: string[]) {
    return ids.map((decisionId) => ({
        decisionId,
        change: String(data.get("change-" + decisionId)),
        evidence: String(data.get("proof-" + decisionId)),
    }));
}
export function DecisionFields({
    ids,
    decisions,
    initial,
}: {
    ids: string[];
    decisions: Map<string, string>;
    initial?: Evidence;
}) {
    return ids.map((id, i) => {
        const current = initial?.find((r) => r.decisionId === id);
        return (
            <div key={id} className="delivery-receipt">
                <p className="prose-text">
                    <strong>决定 {i + 1}：</strong>
                    {decisions.get(id)}
                </p>
                <label>
                    改动位置 {i + 1}
                    <textarea
                        rows={2}
                        name={"change-" + id}
                        defaultValue={current?.change}
                        required
                        maxLength={100000}
                    />
                </label>
                <label>
                    落地证据 {i + 1}
                    <textarea
                        name={"proof-" + id}
                        defaultValue={current?.evidence}
                        rows={2}
                        required
                        maxLength={100000}
                    />
                </label>
            </div>
        );
    });
}
