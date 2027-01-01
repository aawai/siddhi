import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";

export const themes = ["standard", "clarify", "pixel"] as const;
type Theme = (typeof themes)[number];
type Action = {
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
    inside: boolean;
    unobstructed: boolean;
    overflow: number;
};
type Control = {
    parentElement: Control | null;
    scrollLeft: number;
    ownerDocument: {
        defaultView: { innerWidth: number; innerHeight: number };
        elementFromPoint(x: number, y: number): unknown;
    };
    scrollIntoView(options: {
        block: string;
        inline: string;
        behavior: string;
    }): void;
    contains(target: unknown): boolean;
    getBoundingClientRect(): {
        x: number;
        y: number;
        width: number;
        height: number;
        right: number;
        bottom: number;
    };
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
};
export function evidence(page: Page, output: string, scheme: "light" | "dark") {
    const viewport = page.viewportSize()!;
    const name = `${viewport.width}x${viewport.height}-${scheme}`;
    const issues: string[] = [];
    const screens: object[] = [];
    const network = {
        requests: 0,
        sockets: 0,
        external: 0,
        pageErrors: 0,
        serverErrors: 0,
    };
    const report = { viewport, scheme, network, screens, issues };
    const root = page.locator("html");
    async function networkGuard(origin: string) {
        // As in localTraffic, count rather than store URLs. The standalone lab
        // has no Playwright TestInfo and writes counts into its own JSON.
        const context = page.context();
        await context.route("**/*", (route) => {
            network.requests++;
            if (new URL(route.request().url()).origin === origin)
                return route.continue();
            network.external++;
            return route.abort();
        });
        await context.routeWebSocket(/.*/, async (socket) => {
            network.sockets++;
            const url = new URL(socket.url());
            url.protocol = url.protocol === "wss:" ? "https:" : "http:";
            if (url.origin === origin) socket.connectToServer();
            else {
                network.external++;
                await socket.close();
            }
        });
        context.on("weberror", () => network.pageErrors++);
        context.on("response", (response) => {
            if (response.status() >= 500) network.serverErrors++;
        });
    }
    async function capture(
        theme: Theme,
        screen: string,
        controls: Record<string, Locator>,
        state: object = {},
    ) {
        const png = `${name}-${theme}-${screen}.png`;
        await expect(root).toHaveAttribute("data-theme", theme);
        await expect(root).toHaveAttribute("data-color-scheme", scheme);
        await page.evaluate("document.fonts.ready.then(() => undefined)");
        const layout = await page.evaluate<{
            width: number;
            height: number;
            scrollWidth: number;
            scale: number;
            colorScheme: string;
            reduced: boolean;
            moving: number;
        }>(`(() => {
            const html = document.documentElement;
            return { width: innerWidth, height: innerHeight, scrollWidth: html.scrollWidth,scale:visualViewport.scale,
                colorScheme: getComputedStyle(html).colorScheme,
                reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
                moving: document.getAnimations().filter(a => a.playState === 'running').length };
        })()`);
        if (
            layout.scale !== 1 ||
            layout.scrollWidth > layout.width ||
            layout.width !== viewport.width ||
            layout.height !== viewport.height
        )
            issues.push(png + ": 视口尺寸异常或整页横向溢出");
        if (layout.colorScheme !== scheme || !layout.reduced || layout.moving)
            issues.push(png + ": 明暗或减少动效异常");
        const probe = (control: Locator, label: string) =>
            control.evaluate<Action, string>((element, label) => {
                const el = element as Control;
                const document = el.ownerDocument;
                const { innerWidth, innerHeight } = document.defaultView;
                const { x, y, width, height, right, bottom } =
                    el.getBoundingClientRect();
                const points = [
                    [x + width / 2, y + height / 2],
                    [x + 2, y + height / 2],
                    [right - 2, y + height / 2],
                    [x + width / 2, y + 2],
                    [x + width / 2, bottom - 2],
                ];
                return {
                    label,
                    x,
                    y,
                    width,
                    height,
                    inside:
                        x >= 0 &&
                        y >= 0 &&
                        right <= innerWidth &&
                        bottom <= innerHeight,
                    unobstructed: points.every(([x, y]) =>
                        el.contains(document.elementFromPoint(x, y)),
                    ),
                    overflow: Math.max(
                        0,
                        el.scrollWidth - el.clientWidth,
                        el.scrollHeight - el.clientHeight,
                    ),
                };
            }, label);

        const reached: Action[] = [];
        for (const [label, control] of Object.entries(controls)) {
            await expect(control).toBeVisible();
            await expect(control).toBeEnabled();
            // Vertical scrolling is normal. Do not scroll horizontally to hide
            // overflow. Probe actual hit targets through sticky bars and clips.
            const movedHorizontally = await control.evaluate((element) => {
                const el = element as Control;
                const parents: [Control, number][] = [];
                for (let at: Control | null = el; at; at = at.parentElement)
                    parents.push([at, at.scrollLeft]);
                el.scrollIntoView({
                    block: "center",
                    inline: "nearest",
                    behavior: "instant",
                });
                return parents.some(([at, left]) => left !== at.scrollLeft);
            });
            if (movedHorizontally)
                issues.push(png + ": " + label + " 需要横向滚动");
            const action = await probe(control, label);
            reached.push(action);
            if (!action.inside || !action.unobstructed || action.overflow > 1)
                issues.push(`${png}: ${label} 被裁切、遮挡或内容溢出`);
        }
        // Keep screenshot coordinates separate from the earlier reachability
        // checks: scrolling to a later action may have moved the first one.
        const actions = await Promise.all(
            Object.entries(controls).map(([label, control]) =>
                probe(control, label),
            ),
        );
        await page.screenshot({ path: join(output, png) });
        screens.push({ theme, screen, png, layout, actions, reached, state });
    }
    // Always make the closing pixel → standard transition too, and verify
    // the same focused control and business state *after* each transition.
    async function cycle(
        focus: Locator,
        inspect: (theme: Theme, closing: boolean) => Promise<void>,
    ) {
        await expect(root).toHaveAttribute("data-theme", "standard");
        await expect(focus).toBeFocused();
        await inspect("standard", false);
        for (const theme of ["clarify", "pixel", "standard"] as const) {
            await page.keyboard.press("Alt+Shift+t");
            await expect(root).toHaveAttribute("data-theme", theme);
            await expect(focus).toBeFocused();
            await inspect(theme, theme === "standard");
        }
    }
    return { report, networkGuard, capture, cycle };
}
