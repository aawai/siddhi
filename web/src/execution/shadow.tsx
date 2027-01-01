import { useState } from "react";
import { gitOverview } from "../../../shared/git.ts";
import { Compare } from "../compare.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Dialog } from "../ui.tsx";

type Props = { itemId: string; checkoutId: string; patch: string };
function CompareShadow({ itemId, checkoutId, patch }: Props) {
    const load = useRead("/items/" + itemId + "/git", gitOverview, checkoutId);
    const [selected, choose] = useState("");
    return (
        <ReadResult load={load}>
            {(view) => {
                const checkout = view.checkouts.find(
                    (c) => c.id === checkoutId,
                );
                if (!checkout) return <p>无权查看此基线。</p>;
                const options = view.revisions.filter(
                    (r) =>
                        r.baseline === checkout.baseline &&
                        view.checkouts.some(
                            (c) =>
                                c.id === r.checkoutId &&
                                c.repository === checkout.repository,
                        ),
                );
                const reference = options.find((r) => r.id === selected);
                return (
                    <div className="stack">
                        <p className="exec-text">
                            基线 {checkout.baseline} ·
                            只比较差异文本，不能采纳影子结果。
                        </p>
                        {options.length > 0 && (
                            <label>
                                对照版本
                                <select
                                    value={selected}
                                    onChange={(e) => choose(e.target.value)}
                                >
                                    <option value="">基线（无改动）</option>
                                    {options.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            {r.commit ?? r.digest}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                        <Compare
                            before={{
                                label: reference
                                    ? "对照差异"
                                    : "基线（无改动）",
                                text: reference?.patch ?? "",
                            }}
                            after={{ label: "影子差异", text: patch }}
                        />
                    </div>
                );
            }}
        </ReadResult>
    );
}
export function Shadow(props: Props) {
    const [open, show] = useState(false);
    return (
        <>
            <button type="button" onClick={() => show(true)}>
                对比影子差异
            </button>
            {open && (
                <Dialog title="影子对照" onClose={() => show(false)}>
                    <CompareShadow {...props} />
                </Dialog>
            )}
        </>
    );
}
