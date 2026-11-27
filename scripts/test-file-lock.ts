import { mkdtemp, rm, utimes, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withFileLock } from "../src/lib/file-lock";

let fails = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
  if (!ok) fails++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), "filelock-"));
  const file = path.join(dir, "x.lock");
  try {
    // 1) souběh: nikdy dva držitelé naráz
    let inside = 0;
    let maxInside = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withFileLock(file, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await sleep(15);
          inside--;
          done++;
        }, { waitMs: 20_000 }),
      ),
    );
    check("souběh: max 1 držitel", maxInside === 1);
    check("souběh: všech 12 doběhlo", done === 12);

    // 2) převzetí opuštěného zámku
    await writeFile(file, JSON.stringify({ owner: "dead", token: "dead", at: 0 }));
    const old = new Date(Date.now() - 120_000);
    await utimes(file, old, old);
    let ran = false;
    await withFileLock(file, async () => { ran = true; }, { staleMs: 1000, waitMs: 2000, onTimeout: "skip" });
    check("stale zámek se převezme", ran);

    // 3) souběžné převzetí stale: jen jeden najednou
    await writeFile(file, JSON.stringify({ owner: "dead", token: "dead", at: 0 }));
    await utimes(file, old, old);
    inside = 0;
    maxInside = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withFileLock(file, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await sleep(20);
          inside--;
        }, { staleMs: 1000, waitMs: 10_000 }),
      ),
    );
    check("souběžné převzetí stale: max 1 držitel", maxInside === 1);

    // 4) cizí (převzatý) zámek se při dokončení nesmaže
    await withFileLock(file, async () => {
      await rm(file, { force: true });
      await writeFile(file, JSON.stringify({ owner: "other", token: "other", at: Date.now() }));
    });
    const left = (await readdir(dir)).includes("x.lock");
    check("cizí zámek po převzetí zůstane", left);
    await rm(file, { force: true });

    // 5) skip při obsazeném zámku
    await writeFile(file, JSON.stringify({ owner: "other", token: "other", at: Date.now() }));
    const r = await withFileLock(file, async () => 1, { waitMs: 150, onTimeout: "skip" });
    check("skip při držené čerstvé zámce", r === undefined);
    check("po skipu nezůstaly .stale soubory", !(await readdir(dir)).some((f) => f.includes(".stale.")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (fails) {
    console.error(`${fails} selhání`);
    process.exit(1);
  }
  console.log("file-lock: vše OK");
}
void main();
