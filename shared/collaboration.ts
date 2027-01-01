import { z } from "zod";
import { revision } from "./documents.ts";

// An invalidation is not a save receipt or a basis for a write.
export const documentSignal = z.strictObject({ revision });
export const watchDocument = z.strictObject({
    revision: z
        .string()
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(revision),
});
