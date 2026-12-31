import { globSync } from "node:fs";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const files = globSync("tests/" + process.argv[2] + "/**/*.test.ts");
if (!files.length) throw new Error("No test files found");
const stream = run({ files, concurrency: 3 });
let passed = 0;
stream.on("test:fail", () => {
    process.exitCode = 1;
});
stream.on("test:pass", ({ name, skip, todo, details }) => {
    // Node reports a file without any test declarations as a passing file.
    if (skip || todo || files.includes(name)) {
        console.error("Skipped or empty required test:", name);
        process.exitCode = 1;
    } else if (details.type === "test") passed++;
});
stream.on("end", () => {
    if (!passed) process.exitCode = 1;
});
stream.compose(spec).pipe(process.stdout);
