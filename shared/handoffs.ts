import { z } from "zod";
import { operation, revision } from "./documents.ts";
import { id } from "./identity.ts";
import { handoffRecord } from "./team.ts";

export const addOwner = operation.extend({ toId: id });
export const transferProject = addOwner.extend({ projectId: id });
export const handoffHistory = handoffRecord.array();
export const transferAnswer = addOwner.extend({ questionId: id, revision });
export const answerDuties = z.strictObject({
    revision,
    pending: id.array(),
    history: z.array(
        z.strictObject({
            questionId: id,
            fromId: id,
            toId: id,
            issuerId: id,
            revision,
            createdAt: z.string(),
        }),
    ),
});
export type AnswerDuties = z.infer<typeof answerDuties>;
export type TransferAnswer = z.infer<typeof transferAnswer>;
