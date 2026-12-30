import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

async function checkApi() {
    try {
        const response = await fetch("/api/health", {
            signal: AbortSignal.timeout(5000),
            cache: "no-store",
        });
        return response.ok && (await response.json()).status === "ok";
    } catch {
        return false;
    }
}

function App() {
    const [connected, setConnected] = useState<boolean | null>(null);
    useEffect(() => {
        void checkApi().then(setConnected);
    }, []);

    return (
        <main className="grid min-h-dvh place-items-center bg-stone-50 px-6 text-stone-900 selection:bg-teal-200 selection:text-stone-950 dark:bg-stone-950 dark:text-stone-100">
            <div className="w-full max-w-lg">
                <h1 className="font-serif text-5xl font-semibold sm:text-6xl">
                    悉地{" "}
                    <span lang="en" className="font-normal italic">
                        Siddhi
                    </span>
                </h1>
                <p className="mt-5 text-lg leading-relaxed text-pretty text-stone-700 dark:text-stone-300">
                    从提出需求到验收交付，团队决定哪些工作交给 AI。
                </p>
                <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-stone-300 pt-5 text-sm dark:border-stone-700">
                    <p role="status">
                        {connected === null ? (
                            "正在连接 API…"
                        ) : connected ? (
                            <span className="inline-flex items-center gap-2 text-teal-800 dark:text-teal-300">
                                <span className="size-2 rounded-full bg-current" />
                                API 已连接
                            </span>
                        ) : (
                            <span className="text-red-800 dark:text-red-300">
                                API 无法连接。
                                <a
                                    className="underline underline-offset-4"
                                    href="/"
                                >
                                    重试
                                </a>
                            </span>
                        )}
                    </p>
                    <a
                        className="underline underline-offset-4 hover:text-teal-700 focus-visible:outline-offset-4 dark:hover:text-teal-300"
                        href="https://github.com/aawai/siddhi/blob/main/docs/plans/SIDDHI_PROJECT_PLAN.md"
                    >
                        查看项目计划
                    </a>
                </div>
            </div>
        </main>
    );
}

createRoot(document.getElementById("root")!).render(<App />);
