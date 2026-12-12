// Measures the memory of the app's whole process tree at a few moments. Window parked, guard reporting only.
//   node scripts/mem.mjs            idle, locked with a page, Claude running, Claude idle
import { _electron as electron } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Every process as { ProcessId, ParentProcessId, Name, CommandLine, bytes }; private bytes on Windows, resident ones elsewhere. */
function processes() {
  if (process.platform !== "win32") {
    return execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { maxBuffer: 64e6 })
      .toString()
      .split("\n")
      .flatMap((l) => {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l);
        return m ? [{ ProcessId: Number(m[1]), ParentProcessId: Number(m[2]), bytes: Number(m[3]) * 1024, CommandLine: m[4], Name: path.basename(m[4].split(" --")[0]) }] : [];
      });
  }
  const ps = `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,CommandLine | ConvertTo-Json -Compress`;
  const all = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", ps], { maxBuffer: 64e6 }).toString());
  const priv = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process | Select-Object Id,PrivateMemorySize64 | ConvertTo-Json -Compress"], { maxBuffer: 64e6 }).toString());
  const privOf = new Map(priv.map((p) => [p.Id, p.PrivateMemorySize64]));
  return all.map((p) => ({ ...p, bytes: privOf.get(p.ProcessId) ?? 0 }));
}

function tree(rootPid) {
  const all = processes();
  const out = [];
  const walk = (pid) => {
    for (const p of all.filter((x) => x.ParentProcessId === pid)) {
      out.push(p);
      walk(p.ProcessId);
    }
  };
  const root = all.find((x) => x.ProcessId === rootPid);
  if (root) out.push(root);
  walk(rootPid);
  return out.map((p) => {
    const type = /--type=([\w-]+)/.exec(p.CommandLine ?? "")?.[1];
    const sub = /--utility-sub-type=([\w.]+)/.exec(p.CommandLine ?? "")?.[1];
    return { name: p.Name + (type ? `:${sub ?? type}` : ""), mb: Math.round(p.bytes / 1048576) };
  });
}

function report(label, pid) {
  const rows = tree(pid);
  const total = rows.reduce((a, r) => a + r.mb, 0);
  console.log(`\n${label}: ${total} MB, ${rows.length} processes`);
  const byName = new Map();
  for (const r of rows) byName.set(r.name, [...(byName.get(r.name) ?? []), r.mb]);
  for (const [name, v] of [...byName].sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0))) console.log(`  ${String(v.reduce((x, y) => x + y, 0)).padStart(5)}  ${name}${v.length > 1 ? ` x${v.length}` : ""}`);
  return total;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = await electron.launch({ args: ["."], env: { ...process.env, FOCUS_TEST: "1", FOCUS_DATA: mkdtempSync(path.join(tmpdir(), "focus-mem-")), ...(process.env.FOCUS_IDLE_MS ? {} : {}) } });
const pid = app.process().pid;
const win = await app.firstWindow();
const say = async (t) => { await win.locator("#input").fill(t); await win.locator("#input").press("Enter"); };
await win.waitForSelector(".hello");
await sleep(3000);
report("idle, no Claude", pid);

await say('/tool start_lockdown {"goal":"Read","tabs":["https://en.wikipedia.org/wiki/Opera","https://en.wikipedia.org/wiki/Quiz_bowl","https://en.wikipedia.org/wiki/Anki_(software)"]}');
await win.waitForSelector("body.locked");
await sleep(8000);
report("locked, 3 wikipedia tabs", pid);

await say("what is 2+2? one word.");
await win.waitForSelector(".msg.claude", { timeout: 90000 });
await sleep(3000);
report("after a Claude reply", pid);

const wait = Number(process.argv[2] ?? 0);
if (wait) {
  await sleep(wait * 1000);
  report(`${wait}s later`, pid);
}
await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
