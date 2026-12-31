import { expect, type Page, type TestInfo } from "@playwright/test";
export const password = "account-only-for-this-run";
export async function fillCredentials(page: Page, handle: string) {
    await page.getByLabel("账号名").fill(handle);
    await page.getByLabel(/口令/).fill(password);
}
export async function ownerLogin(page: Page, path = "/") {
    await page.goto(path);
    await fillCredentials(page, "甲");
    await page
        .getByRole("button", { name: /^创建并进入工作台$|^登录$/ })
        .click();
}
export async function inviteMember(
    owner: Page,
    member: Page,
    handle: string,
    teamOnly = false,
) {
    await owner.getByRole("button", { name: "邀请成员" }).click();
    if (teamOnly) await owner.getByLabel("邀请范围").selectOption("");
    await owner.getByRole("button", { name: "生成邀请链接" }).click();
    const invite = await owner.getByLabel("一次性邀请链接").inputValue();
    await owner.getByRole("button", { name: "关闭" }).click();
    await member.goto(invite);
    await expect(
        member.getByRole("heading", { name: "加入团队" }),
    ).toBeVisible();
    expect(new URL(member.url()).hash).toBe("");
    await fillCredentials(member, handle);
    await member.getByRole("button", { name: "兑换邀请并加入" }).click();
    await expect(member.getByRole("heading", { name: "工作台" })).toBeVisible();
}
export async function createTeam(owner: Page, name: string, project: string) {
    await owner.getByRole("button", { name: "新建团队" }).click();
    await owner.getByLabel("团队名称").fill(name);
    await owner.getByRole("button", { name: "创建团队" }).click();
    await expect(
        owner.getByLabel("切换空间").locator("option:checked"),
    ).toHaveText(name);
    await owner.getByRole("button", { name: "新建项目" }).click();
    await owner.getByLabel("项目名称").fill(project);
    await expect(owner.getByLabel("私有项目", { exact: false })).toBeChecked();
    await owner.getByRole("button", { name: "创建项目" }).click();
    await expect(owner.getByRole("heading", { name: project })).toBeVisible();
    return owner.url();
}
export async function capture(page: Page, info: TestInfo, name: string) {
    await page.evaluate("document.fonts.ready.then(()=>undefined)");
    const fits = await page.evaluate<boolean>(
        "document.documentElement.scrollWidth<=innerWidth",
    );
    expect(fits, "整页不应横向溢出").toBe(true);
    await page.screenshot({
        path: info.outputPath(name + ".png"),
        animations: "disabled",
    });
}
