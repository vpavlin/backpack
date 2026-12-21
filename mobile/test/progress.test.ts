// progress.test.ts — a running install shows only on the card of the repo it comes from (ADR 0017).
// Run: node --experimental-strip-types test/progress.test.ts
//
// The 2026-12-21 report: Shrooms Agents installed vc 73, its source "vpavlin's dev repo" lists 0.72.0
// (vc 74, 174 MB), "vpavlin's apps" lists 0.52.0 (vc 50, 55 MB). The update came from the dev repo,
// but the "vpavlin's apps" card showed the download too, as if it were updating from both.
import { installView, cancelCid, type Running } from "../src/progress.ts";
import { updateSource } from "../src/source.ts";

let fail = 0;
const ok = (c: boolean, what: string) => { if (!c) { fail++; console.log("FAIL", what); } };

const P = "xyz.vpavlin.shrooms.agents", DEV = "BmWXKk-dev", APPS = "0xO-S-apps";
const running: Running = { [P]: { repo: DEV, cid: "cid-0.72.0", versionName: "0.72.0" } };

ok(installView(P, DEV, running).kind === "here", "the source repo's card shows the download");
const other = installView(P, APPS, running);
ok(other.kind === "elsewhere", "the other repo's card doesn't show the download as its own");
ok(other.kind === "elsewhere" && other.repo === DEV && other.versionName === "0.72.0", "it names the repo and version that are installing");
ok(installView(P, APPS, {}).kind === "idle", "nothing running: idle");
ok(installView("other.pkg", DEV, running).kind === "idle", "another package: idle");

ok(cancelCid(P, running) === "cid-0.72.0", "Cancel stops the CID that is downloading");
// the second symptom ("I could not cancel the running download"): Cancel on the "vpavlin's apps" card
// used that card's own version, so it cancelled 0.52.0's CID while 0.72.0's kept downloading
ok(cancelCid(P, running) !== "cid-0.52.0", "Cancel never targets the tapped card's (other repo's) version");
ok(cancelCid("other.pkg", running) === null, "nothing to cancel for another package");

// and the update itself comes only from the source (pendingUpdates in src/repo.ts filters on updateSource)
ok(updateSource(P, [APPS, DEV], { [P]: DEV }) === DEV, "both repos list it, source = dev repo: updates from it alone");
ok(updateSource(P, [APPS, DEV], {}) === null, "both list it, none chosen: no automatic update");

if (fail) { console.log(`${fail} failed`); process.exit(1); }
console.log("progress: all ok");
