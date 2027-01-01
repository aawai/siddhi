export const statuses = {
    open: "待澄清",
    clarified: "已有澄清",
    stale: "依据已变",
    withdrawn: "已撤下",
    applied: "旧记录已落地（applied）",
    unverified: "未核验",
};

export function importStatus(state: string) {
    return Object.hasOwn(statuses, state)
        ? statuses[state as keyof typeof statuses]
        : "未核验";
}
