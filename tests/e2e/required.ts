import type { FullResult, Reporter, Suite } from "@playwright/test/reporter";

export default class Required implements Reporter {
    private suite!: Suite;
    onBegin(_config: unknown, suite: Suite) {
        this.suite = suite;
    }
    async onEnd(result: FullResult) {
        const tests = this.suite.allTests();
        if (
            result.status === "passed" &&
            (!tests.length ||
                tests.some(
                    (entry) =>
                        entry.outcome() !== "expected" ||
                        entry.expectedStatus !== "passed",
                ))
        ) {
            console.error(
                "Every required browser test must pass without skips or retries.",
            );
            return { status: "failed" as const };
        }
    }
}
