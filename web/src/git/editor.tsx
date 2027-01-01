import { useRef, useState } from "react";
import {
    checkout,
    sourceRevision,
    mergeRequest,
    ciEvent,
    gitReceipt,
    gitSync,
    type GitCheckout,
    type GitCI,
} from "../../../shared/git.ts";
import { ApiError } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Dialog, Form } from "../ui.tsx";
import { uuid } from "../uuid.ts";

type Target = { base: GitCheckout; commit: string; revisionId: string };
export type Editor =
    | { action: "checkouts"; repositories: string[]; revision: number }
    | { action: "revisions"; base: GitCheckout; revision: number }
    | ({ action: "ci" | "requests" | "sync" } & Target);

export const statuses = {
    pending: "排队中",
    running: "运行中",
    passed: "通过",
    failed: "失败",
    cancelled: "已取消",
} satisfies Record<GitCI["status"], string>;

const titles = {
    checkouts: "新建检出",
    revisions: "添加候选",
    ci: "登记外部 CI",
    requests: "关联已有 PR 或 MR",
    sync: "同步 GitHub",
};
const submits = {
    checkouts: "检出基线",
    revisions: "提交候选",
    ci: "保存 CI 回执",
    requests: "保存关联",
    sync: "读取 PR 与 CI",
};
const schemas = {
    checkouts: checkout,
    revisions: sourceRevision,
    ci: ciEvent,
    requests: mergeRequest,
    sync: gitSync,
};
const errors = {
    checkouts:
        "请检查分支、标签或 SHA 和相对路径。每类最多 100 条，不支持通配符。",
    revisions: "请提供完整的小写提交 SHA 或有效的 Git 补丁。",
    ci: "请检查名称、编号及 HTTPS 链接，不要包含凭据、查询参数或片段。",
    requests: "请填写 HTTPS 链接，不要包含凭据、查询参数或片段。",
    sync: "候选已变化，请刷新工作区。",
};

function fields(editor: Editor, data: FormData) {
    const get = (name: string) => String(data.get(name) ?? "");
    const lines = (name: string) => get(name).split(/\r?\n/).filter(Boolean);
    if (editor.action === "checkouts")
        return {
            revision: editor.revision,
            repository: get("repository"),
            ref: get("ref").trim(),
            paths: { allow: lines("allow"), deny: lines("deny") },
        };
    if (editor.action === "revisions")
        return {
            revision: editor.revision,
            checkoutId: editor.base.id,
            baseline: editor.base.baseline,
            ...(get("mode") === "commit"
                ? { commit: get("commit").trim() }
                : { patch: get("patch") }),
        };
    const { revisionId, commit } = editor;
    if (editor.action === "sync") return { revisionId };
    const link = { revisionId, commit, url: get("url").trim() };
    if (editor.action === "requests") return { ...link, kind: get("kind") };
    return {
        ...link,
        name: get("name"),
        externalId: get("externalId"),
        status: get("status"),
    };
}

function Inputs({ editor }: { editor: Editor }) {
    const [mode, select] = useState("commit");
    switch (editor.action) {
        case "checkouts":
            return (
                <>
                    <label>
                        授权仓库
                        <select name="repository" required defaultValue="">
                            <option value="" disabled>
                                选择仓库
                            </option>
                            {editor.repositories.map((repository) => (
                                <option key={repository} value={repository}>
                                    {repository}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label>
                        分支、标签或提交 SHA
                        <input
                            name="ref"
                            placeholder="main"
                            required
                            maxLength={240}
                            spellCheck={false}
                        />
                    </label>
                    <p className="meta">
                        每行一条相对路径，目录以 / 结尾，例如
                        src/。允许修改的路径也可浏览，禁止项优先。允许列表留空只记录基线，不能浏览文件、添加候选或新建分支。
                    </p>
                    <div className="git-paths">
                        <label>
                            允许修改
                            <textarea
                                name="allow"
                                rows={3}
                                placeholder="src/save.ts"
                                spellCheck={false}
                            />
                        </label>
                        <label>
                            禁止修改
                            <textarea
                                name="deny"
                                rows={3}
                                placeholder="src/config/"
                                spellCheck={false}
                            />
                        </label>
                    </div>
                </>
            );
        case "revisions":
            return (
                <>
                    <label>
                        提交方式
                        <select
                            name="mode"
                            value={mode}
                            onChange={(event) => select(event.target.value)}
                        >
                            <option value="commit">仓库中的提交</option>
                            <option value="patch">粘贴 Git 补丁</option>
                        </select>
                    </label>
                    <label hidden={mode !== "commit"}>
                        完整提交 SHA
                        <input
                            name="commit"
                            disabled={mode !== "commit"}
                            required
                            maxLength={64}
                            spellCheck={false}
                        />
                    </label>
                    <label hidden={mode !== "patch"}>
                        统一差异补丁
                        <textarea
                            className="git-code"
                            disabled={mode !== "patch"}
                            name="patch"
                            required
                            rows={10}
                            spellCheck={false}
                            placeholder="diff --git a/… b/…"
                        />
                    </label>
                    <p className="meta">
                        将与检出基线对照并检查全部路径。提交成功后成为当前 Git
                        候选，不推送或合并。
                    </p>
                </>
            );
        case "ci":
            return (
                <>
                    <p className="meta">
                        仅登记外部结果，不代表系统验证或验收通过。
                    </p>
                    <label>
                        检查名称
                        <input name="name" required maxLength={200} />
                    </label>
                    <label>
                        外部运行编号
                        <input name="externalId" required maxLength={300} />
                    </label>
                    <label>
                        检查状态
                        <select name="status">
                            {Object.entries(statuses).map(([value, name]) => (
                                <option key={value} value={value}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label>
                        检查链接
                        <input
                            name="url"
                            type="url"
                            required
                            maxLength={2048}
                            placeholder="https://"
                        />
                    </label>
                </>
            );
        case "requests":
            return (
                <>
                    <label>
                        请求类型
                        <select name="kind">
                            {editor.base.github && (
                                <option value="github">GitHub PR</option>
                            )}
                            <option value="external">外部 MR</option>
                        </select>
                    </label>
                    <label>
                        请求链接
                        <input
                            name="url"
                            type="url"
                            required
                            maxLength={2048}
                            placeholder="https://"
                        />
                    </label>
                    <p className="meta">
                        仅记录人工引用，未核实实际提交。不创建、合并或发布。
                    </p>
                </>
            );
        case "sync":
            return (
                <p>
                    将向 GitHub 查询此提交对应的公开 PR 和 CI
                    状态。不写入远程仓库。
                </p>
            );
    }
}

export function GitEditor({
    editor,
    path,
    close,
    saved,
    denied,
}: {
    editor: Editor;
    path: string;
    close: () => void;
    saved: (id: string) => void;
    denied: () => void;
}) {
    const { api } = useLogin();
    const prior = useRef<{ key: string; operationId: string } | null>(null);
    async function send(data: FormData) {
        const body = fields(editor, data);
        const key = JSON.stringify(body);
        if (prior.current?.key !== key)
            prior.current = { key, operationId: uuid() };
        const result = schemas[editor.action].safeParse({
            ...body,
            operationId: prior.current.operationId,
        });
        if (!result.success)
            throw new ApiError(400, {
                code: "INVALID_INPUT",
                message: errors[editor.action],
                details: {},
            });
        try {
            const receipt = await api.post(
                path + "/" + editor.action,
                result.data,
                gitReceipt,
            );
            saved(receipt.id);
        } catch (error) {
            if (
                error instanceof ApiError &&
                [401, 403, 404].includes(error.status)
            )
                denied();
            throw error;
        }
    }
    return (
        <Dialog title={titles[editor.action]} onClose={close}>
            <Form
                submit={submits[editor.action]}
                onSubmit={send}
                className="stack git-form"
            >
                {editor.action !== "checkouts" && (
                    <p className="meta">
                        {editor.base.repository} ·{" "}
                        {editor.action === "revisions" ? "基线" : "提交"}
                        <br />
                        <code>
                            {editor.action === "revisions"
                                ? editor.base.baseline
                                : editor.commit}
                        </code>
                    </p>
                )}
                <Inputs editor={editor} />
            </Form>
        </Dialog>
    );
}
