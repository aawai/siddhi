import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { ArrowRight, ShieldCheck } from "lucide-react";
import {
    session,
    inviteCode,
    success,
    type Session,
} from "../../../shared/identity.ts";
import { createApiClient, message, type ApiClient } from "../api.ts";
import { Brand, Form, Notice } from "../ui.tsx";

// Read an invite fragment once before the router initializes. It never appears
// in the request URL, referrer, query cache or browser storage.
function incomingInvite() {
    if (!location.hash.startsWith("#invite=")) return null;
    const token = location.hash.slice(8);
    history.replaceState(
        history.state,
        "",
        location.pathname + location.search,
    );
    return inviteCode.safeParse(token).success ? token : "";
}
const originalInvite = incomingInvite();

const discovery = createApiClient();
type ActiveSession = Extract<Session, { epoch: string }>;
type Login = {
    api: ApiClient;
    session: ActiveSession;
    refresh: () => Promise<Session>;
    signOut: () => Promise<void>;
};
const Context = createContext<Login | null>(null);
export function useLogin() {
    const value = useContext(Context);
    if (!value) throw new Error("需要登录");
    return value;
}
const modes = {
    setup: {
        title: "创建本机所有者",
        intro: "设置第一个账号，管理这台电脑上的工作空间。",
        submit: "创建并进入工作台",
    },
    redeem: {
        title: "加入团队",
        intro: "用一次性邀请创建账号，请设置自己的新口令。",
        submit: "兑换邀请并加入",
    },
    login: {
        title: "登录悉地",
        intro: "使用本机账号，回到你的工作空间。",
        submit: "登录",
    },
};
function Credentials({
    current,
    invite,
    onComplete,
    onCancel,
}: {
    current: Session;
    invite: string | null;
    onComplete: () => Promise<void>;
    onCancel: () => void;
}) {
    const setup = !current.initialized;
    if (setup && !current.localSetup)
        return (
            <>
                <h1>等待本机设置</h1>
                <p>请先在安装悉地的电脑上创建所有者账号，再开启团队访问。</p>
                <a href="/">重新检查</a>
            </>
        );
    if (invite !== null && !invite)
        return (
            <>
                <h1>邀请链接不完整</h1>
                <p>请向邀请人索取新的链接。</p>
                <button type="button" onClick={onCancel}>
                    返回
                </button>
            </>
        );
    const joining = !!invite && !setup;
    const action = setup ? "setup" : joining ? "redeem" : "login";
    const newAccount = setup || joining;
    const copy = modes[action];
    return (
        <>
            <h1>{copy.title}</h1>
            <p className="muted">{copy.intro}</p>
            <Form
                submit={copy.submit}
                onSubmit={async (data) => {
                    const credentials = {
                        handle: data.get("handle"),
                        password: data.get("password"),
                    };
                    await discovery.post(
                        "/" + action,
                        joining
                            ? { ...credentials, token: invite }
                            : credentials,
                        success,
                    );
                    await onComplete();
                }}
            >
                <label>
                    账号名
                    <input
                        name="handle"
                        autoComplete="username"
                        required
                        maxLength={64}
                        pattern="[\p{L}\p{N}_.\-]+"
                        title="使用文字、数字、点、下划线或短横线"
                        placeholder="输入账号名"
                    />
                </label>
                <label>
                    {newAccount ? "设置口令" : "口令"}
                    <input
                        type="password"
                        name="password"
                        autoComplete={
                            newAccount ? "new-password" : "current-password"
                        }
                        required
                        minLength={10}
                        maxLength={256}
                        placeholder={newAccount ? "至少 10 个字符" : "输入口令"}
                    />
                </label>
            </Form>
            {joining ? (
                <button type="button" className="quiet" onClick={onCancel}>
                    改为登录 <ArrowRight />
                </button>
            ) : (
                <div className="fine-print">
                    <ShieldCheck />
                    账号和工作资料保存在本机
                </div>
            )}
        </>
    );
}
export function SessionGate({ children }: { children: ReactNode }) {
    const [current, setCurrent] = useState<Session>();
    const [error, setError] = useState("");
    const [invite, setInvite] = useState(originalInvite);
    const version = useRef(0);
    const updates = useRef<BroadcastChannel | null>(null);
    const active = useRef<ApiClient | null>(null);
    const refresh = useCallback(async (client = discovery) => {
        if (client !== discovery && active.current !== client)
            throw new DOMException("登录已改变", "AbortError");
        const request = ++version.current;
        const next = await client.get("/session", session);
        if (request === version.current) {
            setCurrent(next);
            setError("");
        }
        return next;
    }, []);
    const check = useCallback(() => {
        if (document.visibilityState === "visible")
            void refresh().catch((e) => setError(message(e)));
    }, [refresh]);
    const clear = useCallback(() => {
        version.current++;
        active.current = null;
        setCurrent(undefined);
        check();
    }, [check]);
    useEffect(() => {
        const channel = new BroadcastChannel("siddhi:session");
        updates.current = channel;
        channel.onmessage = clear;
        window.addEventListener("focus", check);
        window.addEventListener("pageshow", check);
        document.addEventListener("visibilitychange", check);
        check();
        return () => {
            version.current++;
            updates.current = null;
            channel.close();
            window.removeEventListener("focus", check);
            window.removeEventListener("pageshow", check);
            document.removeEventListener("visibilitychange", check);
        };
    }, [check, clear]);
    function broadcast() {
        updates.current?.postMessage("refresh");
    }
    const userId = current?.user?.id;
    const epoch = current?.epoch;
    const api = useMemo(() => {
        if (!userId || !epoch) return null;
        const client = createApiClient({
            userId,
            epoch,
            onExpired() {
                if (active.current === client) clear();
            },
        });
        return client;
    }, [userId, epoch, clear]);
    useLayoutEffect(() => {
        active.current = api;
        return () => {
            active.current = null;
        };
    }, [api]);
    const login = useMemo<Login | null>(() => {
        if (current?.epoch == null || !api) return null;
        return {
            api,
            session: current,
            refresh: () => refresh(api),
            async signOut() {
                await api.post("/logout", {}, success);
                if (active.current !== api) return;
                broadcast();
                clear();
            },
        };
    }, [api, current, refresh, clear]);
    const warning = current?.insecure && (
        <div role="alert" className="insecure">
            当前为明文 HTTP 连接。口令与内容在传输时未加密，请只在可信内网使用。
        </div>
    );
    if (!login || invite !== null)
        return (
            <div className="entry">
                {warning}
                <header>
                    <Brand />
                </header>
                <main className="sign-in">
                    {error ? (
                        <>
                            <h1>暂时无法连接</h1>
                            <Notice>{error}</Notice>
                            <a href="/">重试</a>
                        </>
                    ) : !current ? (
                        <p role="status">正在连接本机服务…</p>
                    ) : login ? (
                        <>
                            <h1>切换账号加入团队</h1>
                            <p>
                                已登录为 {login.session.user.handle}
                                。请先退出，再用邀请创建新账号。
                            </p>
                            <Form submit="退出登录" onSubmit={login.signOut} />
                            <button
                                className="quiet"
                                type="button"
                                onClick={() => setInvite(null)}
                            >
                                返回工作台
                            </button>
                        </>
                    ) : (
                        <Credentials
                            current={current}
                            invite={invite}
                            onCancel={() => setInvite(null)}
                            onComplete={async () => {
                                await refresh();
                                setInvite(null);
                                broadcast();
                            }}
                        />
                    )}
                </main>
            </div>
        );
    return (
        <Context key={`${userId}:${epoch}`} value={login}>
            {warning}
            {error && <Notice>{error}</Notice>}
            {children}
        </Context>
    );
}
