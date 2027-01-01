import type { TestContext } from "node:test";
import { claimAction } from "../../src/execution/service.ts";
import { fingerprint } from "../../src/write.ts";
import { accountView } from "../../shared/accounts.ts";
import { type OrderIntent } from "../../shared/metering.ts";
import { executionFixture } from "./execution.ts";

const id = () => crypto.randomUUID();
export async function toolFixture(
    t: TestContext,
    db?: import("../../src/database/instance.ts").Database,
    {
        maxCalls = 8,
        budgetMicros = 20,
        limitMicros = 10,
        estimateMicros = 0,
    } = {},
) {
    const limits = {
        budgetMicros,
        maxCalls,
        maxParallel: 2,
        maxSeconds: 600,
        retries: 1,
    };
    const run = await executionFixture(
        t,
        false,
        {
            capability: {
                permissions: ["read", "tool", "submit"],
                metering: "gateway",
                estimateMicros,
                limits,
            },
            plan: { limits },
            accountLimitMicros: limitMicros,
        },
        db,
    );
    const {
        a,
        workspaceId,
        projectId,
        as,
        node,
        available,
        capability,
        registration,
        flow,
    } = run;
    const root = "/workspaces/" + workspaceId + "/metering";
    const request = await available();
    const { lease } = await as(node, (c, p) => claimAction(c, p, request));
    const grant = async (quoteMicros: number): Promise<OrderIntent> => {
        const parametersDigest = fingerprint({ fixture: id() });
        const parameters = {
            action: "paid_tool",
            quoteMicros,
            parametersDigest,
        };
        const bounds = {
            ...lease,
            action: parameters.action,
            target: capability.key,
            version: fingerprint(capability),
            params: fingerprint(parameters),
            maxMicros: quoteMicros,
            expiresAt: new Date(Date.now() + 45000).toISOString(),
        };
        const approvals = flow.path + "/approvals";
        const approval = await a.write(approvals, {
            operationId: id(),
            bounds,
            parameters,
        });
        await a.write(approvals + "/decisions", {
            operationId: id(),
            approvalId: approval.id,
            bounds,
            allow: true,
            reason: "仅限本次合成样例",
        });
        return {
            ...lease,
            operationId: id(),
            kind: "tool",
            providerId: registration.id,
            model: null,
            estimateMicros: quoteMicros,
            requestDigest: parametersDigest,
            approvalId: approval.id,
        };
    };
    const account = async () =>
        accountView.parse(await a.read(root + "?projectId=" + projectId));
    return { ...run, root, account, grant, lease };
}
