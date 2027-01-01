import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";

const roots = [
    "@hono/node-server",
    "aws4fetch",
    "diff",
    "hono",
    "mdast-util-gfm",
    "mdast-util-to-markdown",
    "pg",
    "reylo",
    "zod",
];

interface Dependency {
    name: string;
    version: string;
    license: string;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
}

function copyModule(source: string, dest: string) {
    const notices: string[] = [];
    function copy(dir: string) {
        for (const entry of readdirSync(join(source, dir), {
            withFileTypes: true,
        })) {
            const name = entry.name;
            const path = join(dir, name);
            if (path === "src/cli.js" && dest.endsWith("/reylo")) continue;
            if (
                /^(node_modules|tests?|__tests__|spec|play|benchmarks?)$/.test(
                    name,
                )
            )
                continue;
            if (entry.isDirectory()) {
                copy(path);
                continue;
            }
            if (!entry.isFile() || /\.node$/i.test(name))
                throw new Error(`不支持的 npm 二进制或链接：${path}`);
            if (/^(licen[cs]e|notice|copyright)\b/i.test(name))
                notices.push(path);
            else if (
                path !== "bin/reylo" &&
                (!/\.(?:[cm]?js|json)$/.test(name) ||
                    /(?:^|\.)(?:test|spec|bench)\.[cm]?js$/.test(name))
            )
                continue;
            mkdirSync(join(dest, dir), { recursive: true });
            copyFileSync(join(source, path), join(dest, path));
        }
    }
    copy("");
    if (!notices.length) {
        // pgpass, for example, publishes its full MIT notice inside README.
        const readme = readFileSync(join(source, "README.md"), "utf8");
        const notice = readme.match(/^## License\s+([\s\S]+)/im)?.[1];
        if (!notice) throw new Error(`缺少许可文本：${source}`);
        writeFileSync(join(dest, "LICENSE"), notice);
        notices.push("LICENSE");
    }
    return notices.sort();
}

// Resolve through the installed pnpm graph (including packages hiding their
// package.json via exports), never a global npm store or another checkout.
export function copyDependencies(root: string, dest: string, target: string) {
    const inventory = new Map<
        string,
        { name: string; version: string; license: string; notices: string[] }
    >();
    const engine = `@reylosql/engine-${target}`;
    function visit(parent: string, request: string) {
        const paths = createRequire(join(parent, "package.json")).resolve.paths(
            request,
        );
        const candidate = paths?.find(
            (dir) =>
                dir.startsWith(join(root, "node_modules")) &&
                existsSync(join(dir, request, "package.json")),
        );
        if (!candidate) throw new Error(`未安装运行时依赖：${request}`);
        const source = realpathSync(join(candidate, request));
        const pkg: Dependency = JSON.parse(
            readFileSync(join(source, "package.json"), "utf8"),
        );
        const { name, version, license } = pkg;
        if (name !== request || !version || !license)
            throw new Error(`依赖包声明不完整：${request}`);
        // Only flatten if the locked graph has one version of each package.
        const previous = inventory.get(name);
        if (previous) {
            if (previous.version !== version)
                throw new Error(`运行时版本冲突：${name}`);
            return;
        }
        const output = join(dest, "node_modules", name);
        const notices = copyModule(source, output).map((file) =>
            relative(dest, join(output, file)),
        );
        inventory.set(name, { name, version, license, notices });
        for (const dependency of Object.keys(pkg.dependencies ?? {}).sort()) {
            if (!dependency.startsWith("@types/")) visit(source, dependency);
        }
        if (name === "reylo") {
            visit(source, engine);
            if (
                inventory.get(engine)?.version !==
                pkg.optionalDependencies?.[engine]
            )
                throw new Error("Reylo 引擎版本不匹配。");
        }
    }
    for (const request of roots) visit(root, request);
    return [...inventory.values()];
}
