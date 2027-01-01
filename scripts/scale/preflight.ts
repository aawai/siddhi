import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
    readFile,
    readdir,
    readlink,
    realpath,
    writeFile,
} from "node:fs/promises";
import { availableParallelism, cpus, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { formal } from "./isolation.ts";
import { parameters } from "./reference.ts";

const output = process.env.S19_OUTPUT!;
const mode = process.env.S19_MODE;
const text = async (path: string) => (await readFile(path, "utf8")).trim();
const sha = process.env.S19_SHA;
const files: Record<string, string> = {};
const inputs = [
    ...(await readdir("scripts/scale"))
        .filter((name) => /\.(ts|sh)$/.test(name))
        .map((name) => "scripts/scale/" + name),
    ...["client", "sample", "sample-worker"].map(
        (name) => `scripts/private-node/${name}.ts`,
    ),
    ...["private-node", "execution", "identity", "database", "delivery"].map(
        (name) => `tests/support/${name}.ts`,
    ),
    "scripts/offline.ts",
    "scripts/install-pg.ts",
    "src/database/distributions.ts",
    "src/database/runtime.ts",
    "src/database/cluster.ts",
    "src/database/supervisor.ts",
    ".github/workflows/scale.yml",
    "package.json",
    "pnpm-lock.yaml",
];
for (const path of inputs.sort())
    files[path] = hash("sha256", await readFile(path));
const runner = "ubuntu-26.04";
const clientTopology = "shared-4-vcpu/separate-services-cgroups-netns/veth";
const image = process.env.S19_IMAGE;
const imageVersion = process.env.S19_IMAGE_VERSION;
const hosted = process.env.S19_HOSTED;
const visibility = process.env.S19_VISIBILITY;
const group = await text("/proc/self/cgroup");
const path = join("/sys/fs/cgroup", group.replace(/^0::/, ""));
const memoryMax = await text(join(path, "memory.max"));
const swapMax = await text(join(path, "memory.swap.max"));
const cpuMax = await text(join(path, "cpu.max"));
const [quota, period] = cpuMax.split(" ").map(Number);
const logicalCpus = cpus().length;
const available = availableParallelism();
const memoryBytes = totalmem();
const netns = await readlink("/proc/self/ns/net");
const client = JSON.parse(await text(join(tmpdir(), "client.json")));
const mount = (column: string) =>
    execFileSync("/usr/bin/findmnt", ["-n", "-o", column, "-T", tmpdir()], {
        encoding: "utf8",
    }).trim();
const filesystem = mount("FSTYPE");
const device = mount("MAJ:MIN");
const block = await realpath("/sys/dev/block/" + device).catch(() => null);
const rota = block
    ? await text(join(block, "queue/rotational")).catch(() =>
          text(join(block, "../queue/rotational")).catch(() => null),
      )
    : null;
const ping = await text(join(output, "rtt.txt"));
const rttMs = [...ping.matchAll(/icmp_seq=(\d+) .*time=([\d.]+) ms/g)].map(
    (m) => ({ seq: Number(m[1]), ms: Number(m[2]) }),
);
const freezePath = "scripts/scale/freeze.json";
const raw = await readFile(freezePath, "utf8").catch(() => null);
let frozen;
try {
    frozen = raw && JSON.parse(raw);
} catch {
    frozen = null;
}
const ssdEvidence =
    typeof frozen?.ssdEvidence === "string" &&
    /^https:\/\/docs\.github\.com\/[\w/#.-]+$/.test(frozen.ssdEvidence)
        ? frozen.ssdEvidence
        : null;
const checks = {
    candidate: !!sha && /^[0-9a-f]{40}$/.test(sha),
    freeze:
        frozen?.verified === true &&
        frozen.runner === runner &&
        frozen.clientTopology === clientTopology &&
        isDeepStrictEqual(frozen.files, files) &&
        isDeepStrictEqual(frozen.parameters, parameters),
    runner:
        hosted === "github-hosted" &&
        visibility === "public" &&
        image === "ubuntu26" &&
        !!imageVersion &&
        process.platform === "linux" &&
        process.arch === "x64",
    // ROTA describes the virtual disk, not the hosted backing medium.
    localSsd:
        !!ssdEvidence &&
        !!block &&
        rota !== null &&
        ["ext4", "xfs"].includes(filesystem),
    cpu:
        logicalCpus === parameters.vcpus &&
        available === parameters.vcpus &&
        quota / period === parameters.vcpus,
    memory:
        memoryBytes >= parameters.memoryBytes &&
        Number(memoryMax) === parameters.memoryBytes &&
        swapMax === "0",
    independent:
        client.available === parameters.vcpus &&
        client.netns !== netns &&
        client.group !== group &&
        client.pid !== process.pid,
    rtt:
        rttMs.length === parameters.rttCount &&
        rttMs.every(
            ({ seq, ms }, i) =>
                seq === i + 1 && ms > 0 && ms <= parameters.maxRttMs,
        ),
};
const accepted = formal && Object.values(checks).every(Boolean);
const report = {
    mode,
    accepted,
    checks,
    parameters,
    sha,
    files,
    freezeSha256: raw && hash("sha256", raw),
    ssdEvidence,
    started: new Date().toISOString(),
    runner,
    clientTopology,
    hosted,
    visibility,
    image,
    imageVersion,
    kernel: release(),
    arch: process.arch,
    node: process.version,
    cpu: cpus()[0].model,
    logicalCpus,
    available,
    cpuMax,
    memoryBytes,
    memoryMax,
    swapMax,
    filesystem,
    device,
    rota,
    group,
    netns,
    client,
    rttMs,
    network:
        "isolated veth 10.19.0.1/30 (service) and 10.19.0.2/30 (client); no default route; private-node loopback TCP bridges",
    api: "node --import ./scripts/offline.ts --import reylo/register src/main.ts --api-only; NODE_ENV=production HOST=10.19.0.1 PORT=3080 SIDDHI_ORIGIN=http://10.19.0.1:3080 SIDDHI_ALLOW_HTTP=1",
    transfer:
        "node --import ./scripts/offline.ts --import reylo/register scripts/private-node/sample.ts; privateFixture, API only",
    postgres:
        "bundled; Unix socket only; effective settings in api/environment.json and transfers.jsonl",
};
await writeFile(
    join(output, "reference.json"),
    JSON.stringify(report, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
);
if ((formal && !accepted) || !checks.independent || !checks.rtt)
    process.exitCode = 1;
