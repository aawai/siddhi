import { useMemo } from "react";
import { diffLines } from "diff";
type Side = { label: string; text: string };
export function Compare({ before, after }: { before: Side; after: Side }) {
    const changes = useMemo(
        () =>
            diffLines(before.text, after.text, {
                maxEditLength: 1000,
                timeout: 80,
            }),
        [before.text, after.text],
    );
    return (
        <div className="compare">
            <div>
                <h3>{before.label}</h3>
                <div className="prose-text">
                    {changes
                        ? changes.map((change, i) =>
                              change.added ? null : change.removed ? (
                                  <del key={i}>{change.value}</del>
                              ) : (
                                  change.value
                              ),
                          )
                        : before.text}
                </div>
            </div>
            <div>
                <h3>{after.label}</h3>
                <div className="prose-text">
                    {changes
                        ? changes.map((change, i) =>
                              change.removed ? null : change.added ? (
                                  <ins key={i}>{change.value}</ins>
                              ) : (
                                  change.value
                              ),
                          )
                        : after.text}
                </div>
            </div>
        </div>
    );
}
