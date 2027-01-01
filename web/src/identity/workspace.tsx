import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
    ListChecks,
    ChevronDown,
    Copy,
    Folder,
    House,
    LockKeyhole,
    LogOut,
    PanelLeft,
    Plus,
    Settings2,
    UserRound,
    UserRoundPlus,
    UsersRound,
} from "lucide-react";
import {
    created,
    invitation,
    success,
    type Workspace,
    type Person,
} from "../../../shared/identity.ts";
import { message } from "../api.ts";
import { Brand, Dialog, Form, Notice } from "../ui.tsx";
import { Appearance, ThemeSwitch } from "../appearance.tsx";
import { SearchPanel } from "../search/panel.tsx";
import { InboxPanel } from "../inbox/panel.tsx";
import { TeamMembership } from "../handoffs/panel.tsx";
import { ProjectArchive } from "../planning/panel.tsx";
import { StoragePanel } from "../attachments/panel.tsx";
import { DelegationPanel } from "../delegation/panel.tsx";
import { ExecutorSettings } from "../execution/settings.tsx";
import { ModelSettings } from "../models/settings.tsx";
import { BudgetSettings } from "../metering/settings.tsx";
import { BackupPanel } from "../backups/panel.tsx";
import { useLogin } from "./session.tsx";

type Project = Workspace["projects"][number];
type WindowName = "team" | "project" | "invite";
function Invitation({
    workspace,
    projectId,
}: {
    workspace: Workspace;
    projectId?: string;
}) {
    const { api, session } = useLogin();
    const [link, setLink] = useState("");
    const [copied, setCopied] = useState("");
    if (!link)
        return (
            <Form
                submit="生成邀请链接"
                onSubmit={async (data) => {
                    const { token } = await api.post(
                        "/workspaces/" + workspace.id + "/invitations",
                        { projectId: data.get("project") || null },
                        invitation,
                    );
                    setLink(location.origin + "/#invite=" + token);
                }}
            >
                <label>
                    邀请范围
                    <select name="project" defaultValue={projectId ?? ""}>
                        <option value="">仅加入团队</option>
                        {workspace.projects
                            .filter(
                                (p) =>
                                    p.private && p.ownerId === session.user.id,
                            )
                            .map((p) => (
                                <option key={p.id} value={p.id}>
                                    团队与私有项目：{p.name}
                                </option>
                            ))}
                    </select>
                </label>
                <p className="muted">
                    成员将能查看团队共享内容。链接仅可兑换一次，24 小时内有效。
                </p>
            </Form>
        );
    return (
        <div className="stack">
            <label>
                一次性邀请链接
                <input
                    value={link}
                    readOnly
                    onFocus={(event) => event.currentTarget.select()}
                />
            </label>
            <p>请通过可信渠道交给新成员。关闭后将无法再次查看。</p>
            <button
                type="button"
                className="primary"
                onClick={async () => {
                    try {
                        await navigator.clipboard.writeText(link);
                        setCopied("已复制");
                    } catch {
                        setCopied("请选中链接并手动复制。");
                    }
                }}
            >
                <Copy />
                复制链接
            </button>
            {copied && <p role="status">{copied}</p>}
        </div>
    );
}
function NewSpace({
    mode,
    workspace,
    project,
    onClose,
}: {
    mode: WindowName;
    workspace: Workspace;
    project?: Project;
    onClose: () => void;
}) {
    const { api, refresh } = useLogin();
    const navigate = useNavigate();
    const team = mode === "team";
    return (
        <Dialog
            title={
                team ? "新建团队" : mode === "invite" ? "邀请成员" : "新建项目"
            }
            onClose={onClose}
        >
            {mode === "invite" ? (
                <Invitation
                    workspace={workspace}
                    projectId={project?.private ? project.id : undefined}
                />
            ) : (
                <Form
                    submit={team ? "创建团队" : "创建项目"}
                    onSubmit={async (data) => {
                        const name = data.get("name");
                        const { id } = team
                            ? await api.post("/teams", { name }, created)
                            : await api.post(
                                  "/workspaces/" + workspace.id + "/projects",
                                  { name, private: data.has("private") },
                                  created,
                              );
                        await refresh();
                        onClose();
                        if (team)
                            await navigate({
                                to: "/spaces/$spaceId",
                                params: { spaceId: id },
                            });
                        else
                            await navigate({
                                to: "/projects/$projectId",
                                params: { projectId: id },
                            });
                    }}
                >
                    <label>
                        {team ? "团队名称" : "项目名称"}
                        <input
                            name="name"
                            required
                            maxLength={120}
                            pattern=".*\S.*"
                        />
                    </label>
                    {!team && !workspace.personal && (
                        <label className="check">
                            <input
                                name="private"
                                type="checkbox"
                                defaultChecked
                            />
                            私有项目，仅对授权成员可见
                        </label>
                    )}
                </Form>
            )}
        </Dialog>
    );
}
export function NotFound({ title = "页面不存在" }: { title?: string }) {
    return (
        <main className="standalone stack">
            <h1>{title}</h1>
            <p>内容不存在，或当前账号无权查看。</p>
            <Link to="/">返回工作台</Link>
        </main>
    );
}
export function SpaceShell({
    workspace,
    project,
    settings = false,
    children,
}: {
    workspace: Workspace;
    project?: Project;
    settings?: boolean;
    children: ReactNode;
}) {
    const { session, signOut } = useLogin();
    const navigate = useNavigate();
    const [panel, setPanel] = useState<WindowName>();
    const [error, setError] = useState("");
    const owner = workspace.role === "owner";
    const trigger = useRef<HTMLButtonElement>(null);
    const desk = useRef<HTMLElement>(null);
    const [expanded, setExpanded] = useState(false);
    const route = useRouterState({
        select: (state) => state.location.pathname,
    });
    useLayoutEffect(() => {
        setExpanded(false);
        if (!desk.current?.contains(document.activeElement))
            desk.current?.focus({ preventScroll: true });
    }, [route]);
    return (
        <>
            <a className="skip-link" href="#content">
                跳到正文
            </a>
            <header className="topbar">
                <div className="row">
                    <button
                        ref={trigger}
                        type="button"
                        className="icon rail-toggle"
                        aria-expanded={expanded}
                        aria-controls="workspace-nav"
                        aria-label="工作空间导航"
                        onKeyDown={(e) => {
                            if (e.key === "Escape") setExpanded(false);
                        }}
                        onClick={() => setExpanded((value) => !value)}
                    >
                        <PanelLeft />
                    </button>
                    <Link className="brand-link" to="/" aria-label="悉地工作台">
                        <Brand />
                    </Link>
                </div>
                <div className="row account">
                    <ThemeSwitch />
                    <span className="avatar" aria-hidden="true">
                        {Array.from(session.user.handle)[0]}
                    </span>
                    <span className="truncate">{session.user.handle}</span>
                    <button
                        className="icon"
                        type="button"
                        aria-label="退出登录"
                        title="退出登录"
                        onClick={() =>
                            void signOut().catch((e) => setError(message(e)))
                        }
                    >
                        <LogOut />
                    </button>
                </div>
            </header>
            {error && <Notice>{error}</Notice>}
            <div className="layout">
                <nav
                    id="workspace-nav"
                    aria-label="工作空间"
                    className="rail"
                    data-open={expanded}
                    onKeyDown={(e) => {
                        if (
                            e.key === "Escape" &&
                            expanded &&
                            !(
                                e.target instanceof Element &&
                                e.target.closest("dialog")
                            )
                        ) {
                            e.preventDefault();
                            setExpanded(false);
                            trigger.current?.focus();
                        }
                    }}
                >
                    <div className="switcher">
                        {workspace.personal ? <UserRound /> : <UsersRound />}
                        <select
                            aria-label="切换空间"
                            value={workspace.id}
                            onChange={(event) =>
                                void navigate({
                                    to: "/spaces/$spaceId",
                                    params: { spaceId: event.target.value },
                                })
                            }
                        >
                            {session.workspaces.map((w) => (
                                <option key={w.id} value={w.id}>
                                    {w.name}
                                </option>
                            ))}
                        </select>
                        <ChevronDown />
                    </div>
                    <Link
                        className={
                            !project && !settings && !route.endsWith("/review")
                                ? "rail-link selected"
                                : "rail-link"
                        }
                        to="/spaces/$spaceId"
                        params={{ spaceId: workspace.id }}
                    >
                        <House />
                        工作台
                    </Link>
                    <SearchPanel
                        key={"search:" + workspace.id}
                        workspace={workspace}
                    />
                    <InboxPanel
                        key={"inbox:" + workspace.id}
                        workspace={workspace}
                    />
                    {project ? (
                        <Link
                            className={
                                route.endsWith("/review")
                                    ? "rail-link selected"
                                    : "rail-link"
                            }
                            to="/projects/$projectId/review"
                            params={{ projectId: project.id }}
                        >
                            <ListChecks />
                            连续复核
                        </Link>
                    ) : (
                        <Link
                            className={
                                route.endsWith("/review")
                                    ? "rail-link selected"
                                    : "rail-link"
                            }
                            to="/spaces/$spaceId/review"
                            params={{ spaceId: workspace.id }}
                        >
                            <ListChecks />
                            连续复核
                        </Link>
                    )}
                    <Link
                        className={
                            settings ? "rail-link selected" : "rail-link"
                        }
                        to="/spaces/$spaceId/settings"
                        params={{ spaceId: workspace.id }}
                    >
                        <Settings2 />
                        空间设置
                    </Link>
                    <div className="rail-section">
                        <div className="row between">
                            <span>项目</span>
                            {owner && (
                                <button
                                    className="icon"
                                    type="button"
                                    title="新建项目"
                                    aria-label="新建项目"
                                    onClick={() => setPanel("project")}
                                >
                                    <Plus />
                                </button>
                            )}
                        </div>
                        <div className="project-list">
                            {workspace.projects.map((p) => (
                                <Link
                                    key={p.id}
                                    className={
                                        project?.id === p.id &&
                                        !route.endsWith("/review")
                                            ? "rail-link selected"
                                            : "rail-link"
                                    }
                                    to="/projects/$projectId"
                                    params={{ projectId: p.id }}
                                >
                                    {p.private ? <LockKeyhole /> : <Folder />}
                                    <span className="truncate">{p.name}</span>
                                </Link>
                            ))}
                            {!workspace.projects.length && (
                                <span className="rail-empty">暂无项目</span>
                            )}
                        </div>
                    </div>
                    <div className="rail-bottom">
                        {owner && !workspace.personal && (
                            <button
                                className="rail-link"
                                type="button"
                                onClick={() => setPanel("invite")}
                            >
                                <UserRoundPlus />
                                邀请成员
                            </button>
                        )}
                        <button
                            className="rail-link"
                            type="button"
                            onClick={() => setPanel("team")}
                        >
                            <Plus />
                            新建团队
                        </button>
                    </div>
                </nav>
                <main
                    id="content"
                    ref={desk}
                    tabIndex={-1}
                    className="desk"
                    key={workspace.id}
                >
                    {children}
                </main>
            </div>
            {panel && (
                <NewSpace
                    mode={panel}
                    workspace={workspace}
                    project={project}
                    onClose={() => setPanel(undefined)}
                />
            )}
        </>
    );
}
function ProjectAccess({
    workspace,
    project,
}: {
    workspace: Workspace;
    project: Project;
}) {
    const { api, session, refresh } = useLogin();
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const editable =
        workspace.role === "owner" &&
        session.user.id === project.ownerId &&
        project.private;
    const memberIds = new Set(project.memberIds);
    async function change(userId: string, grant: boolean) {
        setBusy(true);
        setError("");
        try {
            await api.post(
                "/projects/" + project.id + "/access",
                { userId, grant },
                success,
            );
            await refresh();
        } catch (e) {
            setError(message(e));
        } finally {
            setBusy(false);
        }
    }
    return (
        <div className="line project-access">
            <span className="row">
                {project.private ? <LockKeyhole /> : <Folder />}
                <Link
                    to="/projects/$projectId"
                    params={{ projectId: project.id }}
                >
                    {project.name}
                </Link>
            </span>
            {editable ? (
                <div className="row wrap">
                    {workspace.members.map((m) => (
                        <label className="check" key={m.id}>
                            <input
                                checked={memberIds.has(m.id)}
                                disabled={busy || m.id === project.ownerId}
                                type="checkbox"
                                onChange={(event) =>
                                    void change(m.id, event.target.checked)
                                }
                            />
                            {m.handle}
                        </label>
                    ))}
                </div>
            ) : (
                <span className="meta">
                    {project.private ? "私有项目" : "空间共享"}
                </span>
            )}
            <DelegationPanel scope="project" id={project.id} />
            {error && <Notice>{error}</Notice>}
        </div>
    );
}
export function SpaceSettings({ workspace }: { workspace: Workspace }) {
    const { api, session, refresh } = useLogin();
    const [target, setTarget] = useState<Person>();
    return (
        <SpaceShell workspace={workspace} settings>
            <h1>空间设置</h1>
            <p className="muted">{workspace.name}</p>
            <Appearance />
            <section className="section">
                <h2>成员</h2>
                {workspace.members.map((member) => (
                    <div key={member.id} className="line">
                        <span className="row">
                            <span className="avatar" aria-hidden="true">
                                {Array.from(member.handle)[0]}
                            </span>
                            {member.handle}
                        </span>
                        <div className="row">
                            <span className="meta">
                                {member.role === "owner" ? "所有者" : "成员"}
                            </span>
                            {session.localOwner &&
                                !workspace.personal &&
                                workspace.role === "owner" &&
                                member.id !== session.user.id && (
                                    <button
                                        type="button"
                                        className="quiet warn"
                                        onClick={() => setTarget(member)}
                                    >
                                        停用账号
                                    </button>
                                )}
                        </div>
                    </div>
                ))}
            </section>
            <section className="section">
                <h2>项目访问权限</h2>
                {workspace.projects.length ? (
                    workspace.projects.map((p) => (
                        <ProjectAccess
                            key={p.id}
                            workspace={workspace}
                            project={p}
                        />
                    ))
                ) : (
                    <p className="muted">还没有可访问的项目。</p>
                )}
            </section>
            <TeamMembership workspace={workspace} />
            <ProjectArchive workspace={workspace} />
            {workspace.role === "owner" && (
                <ModelSettings key={workspace.id} workspace={workspace} />
            )}
            <DelegationPanel scope="workspace" id={workspace.id} />
            <ExecutorSettings workspace={workspace} />
            {workspace.role === "owner" && (
                <BudgetSettings workspace={workspace} />
            )}
            <StoragePanel workspace={workspace} />
            {session.localOwner && <BackupPanel />}
            {target && (
                <Dialog title="停用账号" onClose={() => setTarget(undefined)}>
                    <Form
                        danger
                        submit="确认停用"
                        onSubmit={async () => {
                            await api.post(
                                "/workspaces/" + workspace.id + "/disable",
                                { userId: target.id },
                                success,
                            );
                            setTarget(undefined);
                            await refresh();
                        }}
                    >
                        <p>
                            停用「{target.handle}
                            」后，此账号将在所有空间退出，无法再次登录，已发出的未使用邀请也会失效。
                        </p>
                    </Form>
                </Dialog>
            )}
        </SpaceShell>
    );
}
