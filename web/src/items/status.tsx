import {
    Circle,
    CircleCheck,
    CircleDashed,
    CircleDot,
    CircleSlash,
} from "lucide-react";
import type { ItemSummary } from "../../../shared/items.ts";
const states = {
    pending: ["待处理", Circle],
    working: ["进行中", CircleDot],
    review: ["待验收", CircleDashed],
    done: ["已完成", CircleCheck],
    cancelled: ["已取消", CircleSlash],
} as const;
export function Status({ value }: { value: ItemSummary["status"] }) {
    const [label, Icon] = states[value];
    return (
        <span className={"row status " + value}>
            <Icon />
            {label}
        </span>
    );
}
