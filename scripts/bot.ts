// A scripted collaborator, for demos and manual testing:
//   npx tsx scripts/bot.ts <document URL> [username] [password]
// Logs in (registering if needed), joins the document, moves its cursor and
// types a snippet one keystroke at a time, like a person would.
import WebSocket from "ws";
import { SyncClient, type SocketLike } from "@pairpad/client";

const [docUrl, username = "bob_demo", password = "demo-pass-bob-2026"] = process.argv.slice(2);
if (!docUrl) {
  console.error("usage: tsx scripts/bot.ts <document URL> [username] [password]");
  process.exit(2);
}
const url = new URL(docUrl);
const docId = url.pathname.split("/").pop()!;
// In development the web app (5173) proxies to the API server; talk to the API directly.
const api = process.env.API ?? (url.port === "5173" ? `${url.protocol}//${url.hostname}:3001` : url.origin);

async function login(): Promise<string> {
  for (const path of ["/api/auth/login", "/api/auth/register"]) {
    const res = await fetch(api + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (res.ok) return res.headers.get("set-cookie")!.split(";")[0]!;
  }
  throw new Error("could not log in or register");
}

const SNIPPET = `
// ${username}: O(n) with a hash map
function twoSum(nums, target) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const need = target - nums[i];
    if (seen.has(need)) return [seen.get(need), i];
    seen.set(nums[i], i);
  }
  return null;
}
console.log(twoSum([2, 7, 11, 15], 9));
`;

const cookie = await login();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const client: SyncClient = await new Promise((resolve) => {
  const c = new SyncClient({
    url: `${api.replace(/^http/, "ws")}/ws/docs/${docId}`,
    createSocket: (u) => new WebSocket(u, { headers: { cookie } }) as unknown as SocketLike,
    onReady: () => resolve(c),
    onFatal: (code, reason) => {
      console.error("rejected:", code, reason);
      process.exit(1);
    },
  });
});
console.log(`${username} joined; document has ${client.doc!.length} chars`);
let pos = client.doc!.length;
for (const ch of SNIPPET) {
  pos = Math.min(pos, client.doc!.length);
  client.insert(pos, ch);
  pos++;
  client.setCursor({ anchor: pos, head: pos });
  await sleep(25 + Math.random() * 40);
}
await client.whenSaved();
console.log(`${username} done; document has ${client.doc!.length} chars`);
console.log("BOT_TEXT_HASH", client.doc!.toString().length, Buffer.from(client.doc!.toString()).toString("base64").slice(-24));
// Stay connected so the cursor stays visible.
await sleep(Number(process.env.STAY_MS ?? 60_000));
client.close();
