import type { ItemCommand, ItemSummary } from "./items.ts";
type Status = ItemSummary["status"];
type Command = ItemCommand["type"];
// Command preconditions also depend on role, the locked revision and the exact delivery basis.
const editable = ["pending", "working"] as const;
const open = ["pending", "working", "review"] as const;
const allowed: Record<Command, readonly Status[]> = {
    expand: editable,
    start: ["pending"],
    assign: editable,
    reselect: open,
    ask: open,
    answer: open,
    decide: open,
    propose: open,
    requestConfirmation: editable,
    activate: editable,
    submit: open,
    abandon: ["working", "review"],
    restoreCandidate: ["working"],
    approveException: ["working"],
    approvePublish: ["working"],
    recordPublish: ["working"],
    verify: ["working"],
    requestReview: ["working"],
    accept: ["review"],
    return: ["review"],
    expandRevision: ["working"],
    cancel: open,
    restore: ["cancelled"],
    reopen: ["done"],
};
export function canCommand(status: Status, command: Command) {
    return allowed[command].includes(status);
}
