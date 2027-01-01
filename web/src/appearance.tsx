import { useSyncExternalStore } from "react";
import { PanelsTopLeft } from "lucide-react";

const themes = {
    standard: "Searcher 标准",
    clarify: "spec-clarify 工作台",
    pixel: "Searcher 像素",
};
const schemes = { system: "跟随系统", light: "浅色", dark: "深色" };
type Preference = { theme: keyof typeof themes; scheme: keyof typeof schemes };
const defaults: Preference = { theme: "standard", scheme: "system" };
const storageKey = "siddhi.appearance.v1";
const listeners = new Set<() => void>();
let selection = defaults;
let stored = true;
let composing = false;
let delayed: Preference | undefined;

function read(raw: string | null): Preference {
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || !parsed) return defaults;
    const { theme, scheme } = parsed as Preference;
    if (
        typeof theme !== "string" ||
        !Object.hasOwn(themes, theme) ||
        typeof scheme !== "string" ||
        !Object.hasOwn(schemes, scheme)
    )
        return defaults;
    return { theme, scheme };
}
function paint(next: Preference) {
    if (composing) {
        delayed = next;
        return;
    }
    selection = next;
    document.documentElement.dataset.theme = next.theme;
    document.documentElement.dataset.colorScheme = next.scheme;
    for (const notify of listeners) notify();
}
function choose(next: Preference) {
    try {
        localStorage.setItem(storageKey, JSON.stringify(next));
        stored = true;
    } catch {
        stored = false;
    }
    paint(next);
}
function cycle() {
    const current = delayed ?? selection;
    const list = Object.keys(themes) as Array<keyof typeof themes>;
    choose({
        ...current,
        theme: list[(list.indexOf(current.theme) + 1) % list.length],
    });
}
function subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
}
const snapshot = () => selection;
function useAppearance() {
    return useSyncExternalStore(subscribe, snapshot);
}

// CSS is the only owner of layout. The router and editor never remount on a
// preference change. Do not disturb the composition selection or commit IME text.
try {
    paint(read(localStorage.getItem(storageKey)));
} catch {
    stored = false;
}
window.addEventListener("storage", (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    try {
        paint(read(event.newValue));
    } catch {
        stored = false;
    }
});
document.addEventListener(
    "compositionstart",
    () => {
        composing = true;
    },
    true,
);
document.addEventListener(
    "compositionend",
    () => {
        composing = false;
        if (delayed) {
            const next = delayed;
            delayed = undefined;
            paint(next);
        }
    },
    true,
);
document.addEventListener(
    "keydown",
    (event) => {
        if (
            event.code === "KeyT" &&
            event.altKey &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.repeat
        ) {
            event.preventDefault();
            cycle();
        }
    },
    true,
);
export function ThemeSwitch() {
    const { theme } = useAppearance();
    return (
        <button
            className="icon theme-switch"
            type="button"
            title={"切换风格 · " + themes[theme] + "（Alt+Shift+T）"}
            aria-label={"切换风格，当前为 " + themes[theme]}
            aria-keyshortcuts="Alt+Shift+T"
            onMouseDown={(e) => e.preventDefault()}
            onClick={cycle}
        >
            <PanelsTopLeft />
        </button>
    );
}
export function Appearance() {
    const current = useAppearance();
    return (
        <section className="section appearance" aria-label="外观">
            <h2>外观</h2>
            <div className="row wrap">
                <label>
                    视觉风格
                    <select
                        value={current.theme}
                        onChange={(e) =>
                            choose({
                                ...current,
                                theme: e.target.value as Preference["theme"],
                            })
                        }
                    >
                        {Object.entries(themes).map(([id, title]) => (
                            <option key={id} value={id}>
                                {title}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    明暗模式
                    <select
                        value={current.scheme}
                        onChange={(e) =>
                            choose({
                                ...current,
                                scheme: e.target.value as Preference["scheme"],
                            })
                        }
                    >
                        {Object.entries(schemes).map(([id, title]) => (
                            <option key={id} value={id}>
                                {title}
                            </option>
                        ))}
                    </select>
                </label>
            </div>
            <p className="meta" role="status">
                {stored
                    ? "仅保存在此设备。编辑时可用 Alt + Shift + T 切换风格。"
                    : "当前浏览器禁止保存偏好，外观只在本页生效。"}
            </p>
        </section>
    );
}
