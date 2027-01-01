import { z } from "zod";
import { searchHit } from "./team.ts";

export const maxQueryLength = 120;
export const searchQuery = z.strictObject({
    q: z
        .string()
        .trim()
        .min(1)
        .max(maxQueryLength)
        .refine((q) => !q.includes("\0") && !/\p{Cs}/u.test(q)),
    limit: z
        .string()
        .regex(/^[1-9]\d?$/)
        .transform(Number)
        .pipe(z.int().max(50))
        .default(20),
    offset: z
        .string()
        .regex(/^(0|[1-9]\d{0,8})$/)
        .transform(Number)
        .default(0),
});
export const searchResponse = z.strictObject({
    count: z.int().nonnegative(),
    hits: z.array(
        searchHit.extend({
            start: z.int().nonnegative().nullable(),
            end: z.int().positive().nullable(),
        }),
    ),
});
export type SearchResponse = z.infer<typeof searchResponse>;
