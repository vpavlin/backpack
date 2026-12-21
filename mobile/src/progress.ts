// progress.ts — which repo's card shows a running install (ADR 0017).
//
// One install runs per package at a time, from one repo. When several repos list the package, only the
// card (and the detail screen) of the repo it comes from shows the progress bar and the Cancel button.
// Before this, the stage and the progress were kept per package only, so every repo's card for that
// package showed the download: an older repo's card said "0.52.0 … downloading 174 MB" while the
// 0.72.0 update came from the app's source repo, and its Cancel cancelled that repo's CID, not the
// one downloading.
//
// Pure functions only (no React Native), so Node tests cover them.

/** package name → the install running for it: which repo it comes from, and what it downloads. */
export type Running = Record<string, { repo: string; cid: string; versionName: string }>;

export type InstallView =
  | { kind: "idle" }                                              // nothing runs for this package
  | { kind: "here" }                                              // it runs from this repo: show the progress
  | { kind: "elsewhere"; repo: string; versionName: string };     // it runs from another repo: say so, no progress

/** What the card or detail screen of `pkg` in repo `repoKey` shows about a running install. */
export function installView(pkg: string, repoKey: string, running: Running): InstallView {
  const r = running[pkg];
  if (!r) return { kind: "idle" };
  return r.repo === repoKey ? { kind: "here" } : { kind: "elsewhere", repo: r.repo, versionName: r.versionName };
}

/** The CID Cancel must stop for `pkg`: the one actually downloading, whichever card was tapped. */
export function cancelCid(pkg: string, running: Running): string | null {
  return running[pkg]?.cid ?? null;
}
