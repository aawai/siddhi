import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const fixture = fileURLToPath(
    new URL("../fixtures/software/", import.meta.url),
);

// Reproducible standalone regression. Never seed an agent checkout with the
// reference patch used to test the manual Git review surface.
export async function softwareFixture(root: string, repair = false) {
    const source = await mkdtemp(join(root, "sample-"));
    const remote = source + ".git";
    await cp(fixture, source, { recursive: true });
    const env = {
        PATH: process.env.PATH,
        HOME: source,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Siddhi QA",
        GIT_COMMITTER_NAME: "Siddhi QA",
        GIT_AUTHOR_EMAIL: "qa@example.invalid",
        GIT_COMMITTER_EMAIL: "qa@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    };
    const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: source, env })).stdout.trim();
    await git("init", "--quiet", "-b", "main");
    await git("add", "--", "src", "test");
    await git("commit", "-qm", "Retain the lost response regression");
    const baseline = await git("rev-parse", "HEAD");
    if (repair) {
        await git("switch", "-qc", "repair");
        const file = join(source, "src", "save.ts");
        const body = await readFile(file, "utf8");
        const start = body.indexOf("    const id = await api.create");
        if (start < 0)
            throw new Error("Expected the uncorrected regression fixture");
        await writeFile(
            file,
            body.slice(0, start) +
                [
                    "    const prior = await api.find(session.operation);",
                    "    const id = prior ?? await api.create(session.operation, session.submitted);",
                    "    const document = await api.read(id);",
                    '    if (!document) return { state: "denied" };',
                    '    if (session.draft !== session.submitted) return { state:"conflict", document, draft:session.draft };',
                    '    return { state: "saved", document };',
                    "}",
                    "",
                ].join("\n"),
        );
        await git(
            "commit",
            "-qam",
            "Look up the receipt and preserve unsent work",
        );
        await git("switch", "-q", "main");
    }
    await git("clone", "--bare", "--no-local", "--quiet", source, remote);
    return { source, remote, baseline };
}
