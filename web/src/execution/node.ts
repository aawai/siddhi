import type { NodeView } from "../../../shared/execution.ts";
export function nodeLabel(n: NodeView) {
    return (
        n.name +
        " · " +
        (n.kind === "node" ? "私有节点" : "外部 API / MCP") +
        " · " +
        n.id.slice(-12)
    );
}
