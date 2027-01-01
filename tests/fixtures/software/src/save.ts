export type Document = { id: string; version: number; body: string };
export type Session = { operation: string; submitted: string; draft: string };
export type Api = {
    find(operation: string): Promise<string | null>;
    read(id: string): Promise<Document | null>;
    create(operation: string, body: string): Promise<string>;
};
export type Result =
    | { state: "saved"; document: Document }
    | { state: "conflict"; document: Document; draft: string }
    | { state: "denied" };

// Recover a new document after the response to create was lost.
// A null read means access was revoked. Do not return a denied draft.
export async function recover(api: Api, session: Session): Promise<Result> {
    const id = await api.create(session.operation, session.submitted);
    const document = await api.read(id);
    if (!document) return { state: "denied" };
    return { state: "saved", document };
}
