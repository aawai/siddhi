import type { DocumentDetail, Source } from "../../../shared/documents.ts";
import { DocumentKnowledge } from "../knowledge/panel.tsx";
import { SuggestionPanel } from "../suggestions/panel.tsx";

export function DocumentTools(props: {
    doc: DocumentDetail;
    clean: boolean;
    readOnly: boolean;
    selection?: Omit<Source, "revision" | "documentId">;
}) {
    return (
        <>
            {!props.readOnly && <SuggestionPanel {...props} />}
            <DocumentKnowledge doc={props.doc} readOnly={props.readOnly} />
        </>
    );
}
