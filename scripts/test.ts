import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const files = globSync("tests/" + process.argv[2] + "/**/*.test.ts");
if (files.length === 0) throw new Error("No test files found");
const stream = run({ files });
let passed = 0;
stream.on("test:fail", () => {
    process.exitCode = 1;
});
stream.on("test:pass", ({ skip, todo }) => {
    if (skip || todo) process.exitCode = 1;
    else passed++;
});
stream.on("end", () => {
    if (!passed) process.exitCode = 1;
});
stream.compose(spec).pipe(process.stdout);
