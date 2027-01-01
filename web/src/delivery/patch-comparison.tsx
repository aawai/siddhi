import { useState } from "react";
import { gitRevision, type GitRevision } from "../../../shared/git.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import { Compare } from "../compare.tsx";
import { Notice } from "../ui.tsx";
import { useMaterials } from "./materials.tsx";

type Candidate = ItemDetail["candidates"][number];
type Pair = { itemId: string; before: Candidate; after: Candidate };
const status = { A: "新增", M: "修改", D: "删除" };

function matches(candidate: Candidate, file?: GitRevision) {
    const ref = candidate.git;
    return ref
        ? file &&
              file.id === ref.id &&
              file.digest === ref.digest &&
              file.commit === ref.commit &&
              file.baseline === ref.baseline
        : !file;
}

function side(candidate: Candidate, data?: GitRevision) {
    return {
        label: "V" + candidate.version + (data?.commit ? " · 提交" : " · 补丁"),
        text: data
            ? [
                  "基线 " + data.baseline,
                  ...data.files.map((f) => status[f.status] + " · " + f.path),
                  "",
                  data.patch,
              ].join("\n")
            : "未附 Git 版本",
    };
}

function Patches({ itemId, before, after }: Pair) {
    const path = (c: Candidate) =>
        c.git ? `/items/${itemId}/git/revisions/${c.git.id}` : undefined;
    const a = useMaterials(path(before), gitRevision);
    const shared = before.git?.id === after.git?.id;
    const other = useMaterials(shared ? undefined : path(after), gitRevision);
    const b = shared ? a : other;
    if (a?.error || b?.error) return <Notice>{a?.error || b?.error}</Notice>;
    if ((before.git && !a) || (after.git && !b))
        return <p role="status">正在核对冻结版本…</p>;
    if (!matches(before, a?.data) || !matches(after, b?.data))
        return <Notice>补丁与候选引用不符，请刷新后重新核对。</Notice>;
    return (
        <>
            {a?.data &&
                b?.data &&
                (a.data.baseline !== b.data.baseline ? (
                    <p className="notice">
                        基线不同。下方对照的是两份提交材料，不是从旧版直接应用到新版的补丁。
                    </p>
                ) : a.data.digest === b.data.digest ? (
                    <p className="meta">基线及补丁内容一致。</p>
                ) : null)}
            <Compare
                before={side(before, a?.data)}
                after={side(after, b?.data)}
            />
        </>
    );
}

export function PatchComparison(props: Pair) {
    const [open, setOpen] = useState(false);
    return (
        <section className="stack delivery-patches" aria-label="代码差异">
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
            >
                比较代码补丁
            </button>
            {open && <Patches {...props} />}
        </section>
    );
}
