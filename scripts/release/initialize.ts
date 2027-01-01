import { credentials } from "../../shared/identity.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { provisionOwner } from "../../src/identity/accounts.ts";
import { Rejection, transaction } from "../../src/write.ts";

// A container bridge must never qualify as a loopback browser. Provision
// from the stopped installation's console, without issuing a session.
async function initialize() {
    if (process.stdin.isTTY || process.argv.length !== 2) throw new Error();
    let text = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
        text += chunk;
        if (text.length > 4096) throw new Error();
    }
    const owner = credentials.parse(JSON.parse(text));
    const db = await openDatabase();
    try {
        if (db.safeMode) throw new Error();
        await transaction(db.pool, (client) => provisionOwner(client, owner));
    } finally {
        await db.stop();
    }
    console.log("管理员已创建，请启动服务后登录。");
}
try {
    await initialize();
} catch (error) {
    console.error(
        error instanceof Rejection
            ? error.code
            : "初始化失败，请检查标准输入、数据目录和停服状态。",
    );
    process.exitCode = 1;
}
