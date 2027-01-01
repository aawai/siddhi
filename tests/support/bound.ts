import type { Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";

export async function boundHeaders(page: Page, origin: string) {
    const response = await page.request.get(
        new URL("/api/v1/session", origin).href,
    );
    const { user, epoch } = session.parse(await response.json());
    if (!user || !epoch) throw new Error("请先登录");
    return {
        Origin: origin,
        "X-Expected-User-Id": user.id,
        "X-Expected-Epoch": epoch,
    };
}
