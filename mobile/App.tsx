// Backpack — install Android apps from repositories that live in Logos Storage.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { CameraView, useCameraPermissions } from "expo-camera";
import QRCode from "qrcode";
import * as member from "./src/member";
import { ActivityIndicator, Alert, AppState, Image, Linking as RNLinking, Modal, Pressable, Switch, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as R from "./src/repo";
import * as storage from "./src/storage";
import * as delivery from "./src/delivery";
import * as settingsStore from "./src/settings";
import * as LoamSetup from "./src/loam-setup";
import { installView, cancelCid, type Running } from "./src/progress";

const C = { bg: "#14161a", card: "#1d2026", line: "#2a2e36", text: "#e8e6e3", dim: "#9aa0a8", accent: "#e0a458", ok: "#7fbf7f", err: "#e07a6a" };
const mb = (n: number) => `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;

export default function App() {
  return (<SafeAreaProvider><StatusBar style="light" /><Guard><Main /></Guard></SafeAreaProvider>);
}

// Last line of defence (audit BP-4): whatever a repo's data does to rendering, the user gets a way out
// instead of a crash on every launch. (Stored indexes are also re-validated on load.)
class Guard extends React.Component<{ children: React.ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: any) { return { err: String(e?.message ?? e) }; }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <SafeAreaView style={[s.root, { padding: 20 }]}>
        <Text style={s.title}>Something in a repository broke the screen</Text>
        <Text style={[s.hint, { marginVertical: 12 }]}>{this.state.err}</Text>
        <Pressable style={s.btn} onPress={async () => { await R.saveRepos([]); this.setState({ err: null }); }}>
          <Text style={s.btnT}>Remove all repositories and start over</Text>
        </Pressable>
        <Pressable style={[s.btnGhost, { marginTop: 10 }]} onPress={() => this.setState({ err: null })}><Text style={s.btnGhostT}>Try again</Text></Pressable>
      </SafeAreaView>
    );
  }
}

function Main() {
  const [repos, setRepos] = useState<R.Repo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);   // repo-level activity line
  const [adding, setAdding] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [camPerm, requestCamPerm] = useCameraPermissions();
  const scanned = useRef(false);
  // the QR codes the Basecamp app, the website and the CLI print are backpack:// repo links
  const startScan = async () => {
    const p = camPerm?.granted ? camPerm : await requestCamPerm();
    if (!p.granted) { Alert.alert("Camera not allowed", "Backpack needs the camera only to read a repository's QR code. You can allow it in Android's app settings, or paste the link instead."); return; }
    scanned.current = false; setScanning(true);
  };
  const onScanned = ({ data }: { data: string }) => {
    if (scanned.current) return;
    if (!/^backpack:\/\/repo\?/i.test(String(data).trim())) return;   // keep scanning: not a Backpack repo code
    scanned.current = true; setScanning(false); setLink(String(data).trim()); add(String(data).trim());
  };
  const [link, setLink] = useState("");
  const [installed, setInstalled] = useState<Record<string, number>>({});
  const [sources, setSources] = useState<R.Sources>({});   // package → repo it updates from (ADR 0017)
  const [stage, setStage] = useState<Record<string, string>>({}); // app id → install stage
  const [prog, setProg] = useState<Record<string, storage.Progress>>({}); // app id → download progress
  // app id → the repo (and CID) its running install comes from: only that repo's card shows the
  // progress and Cancel; other repos listing the same package say where it's coming from (src/progress.ts)
  const [running, setRunning] = useState<Running>({});
  const runningRef = useRef<Running>({});
  const setRun = (pkg: string, r: Running[string] | null) => {
    const n = { ...runningRef.current }; if (r) n[pkg] = r; else delete n[pkg];
    runningRef.current = n; setRunning(n);
  };
  const [icons, setIcons] = useState<Record<string, string>>({});
  // repos folded to their header line (tap the header); remembered on the device
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  useEffect(() => { AsyncStorage.getItem("backpack.folded").then((v) => v && setFolded(JSON.parse(v))).catch(() => {}); }, []);
  const toggleFold = (key: string) => setFolded((m) => { const n = { ...m, [key]: !m[key] }; AsyncStorage.setItem("backpack.folded", JSON.stringify(n)).catch(() => {}); return n; });
  const [showDiag, setShowDiag] = useState(false);
  const [prefs, setPrefs] = useState<settingsStore.Settings>(settingsStore.DEFAULTS);
  const [showSettings, setShowSettings] = useState(false);
  const [detail, setDetail] = useState<{ repo: R.Repo; app: R.App } | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);  // "Updating Kith (1 of 2)…"
  const updatingRef = useRef(false);
  const lastRefresh = useRef(0);
  // Live pointers over Logos Delivery (ADR 0007): a newer seq than we hold → refresh (and auto-update).
  const listen = (rs: R.Repo[]) => delivery.watch(rs.map((r) => ({ key: r.key, readKey: r.readKey })), async (p) => {
    const known = (await R.loadRepos()).find((r) => r.key === p.key);
    if (!known) return;                     // a removed repo (audit BP-21)
    const have = known.seq ?? 0;
    // show it in the repo's sources line right away, newer or not
    const name = `Delivery (${delivery.arrivedVia(p.key) ?? "live"})`;
    setRepos((cur) => cur.map((r) => r.key !== p.key ? r : { ...r, sources: [{ name, seq: p.seq }, ...(r.sources ?? []).filter((x) => !x.name.startsWith("Delivery"))] }));
    if (p.seq > have && !updatingRef.current) refreshRef.current?.();
  });
  const refreshRef = useRef<(() => void) | null>(null);
  const refreshing = useRef(false);
  const again = useRef(false);
  const retry = useRef<{ timer: ReturnType<typeof setTimeout> | null; n: number }>({ timer: null, n: 0 });
  const [diagTick, setDiagTick] = useState(0);
  const [nodeLine, setNodeLine] = useState("");
  useEffect(() => storage.onDiag(() => setDiagTick((t) => t + 1)), []);
  useEffect(() => {
    if (!showDiag) return;
    let live = true;
    const poll = async () => { const l = await storage.nodeSummary(); if (live) setNodeLine(l); };
    poll(); const iv = setInterval(poll, 5000);
    return () => { live = false; clearInterval(iv); };
  }, [showDiag]);

  const scanInstalled = useCallback(async (rs: R.Repo[]) => {
    const out: Record<string, number> = {};
    if (!R.installer.available()) return out;
    for (const r of rs) for (const a of r.index?.apps ?? []) out[a.id] = await R.installer.installedVersion(a.id);
    setInstalled(out);
    setSources(await R.loadSources());
    return out;
  }, []);

  const loadIcons = useCallback(async (rs: R.Repo[]) => {
    for (const r of rs) for (const a of r.index?.apps ?? []) {
      if (!a.icon) continue;
      R.iconPath(r, a).then((p) => p && setIcons((m) => ({ ...m, [a.id]: `file://${p}` }))).catch(() => {});
    }
  }, []);

  // A link opened from outside (another app, a browser, a QR scanner) is a REQUEST: show what it is and
  // add only if the user says so (audit BP-9). A link pasted into "+ Repo" is the user's own action.
  const confirmAdd = (l: string) => {
    let r: R.Repo;
    try { r = R.parseLink(l); } catch (e: any) { Alert.alert("Not a valid repository link", String(e?.message ?? e)); return; }
    R.loadRepos().then((rs) => {
      const known = rs.find((x) => x.key === r.key);
      Alert.alert(known ? `Update "${known.name}"?` : `Add "${r.name}"?`,
        `${known ? "You already have this repository; Backpack will check it for a newer list." : "Only add repositories from people you trust: Backpack will offer the apps it lists."}${r.readKey ? "\n\n🔒 This is a private repository link: it carries the key that reads it. Keep it to yourself." : ""}\n\nPublisher key\n${r.key}`,
        [{ text: "Cancel", style: "cancel" }, { text: known ? "Check" : "Add", onPress: () => add(l) }]);
    });
  };

  const add = useCallback(async (l: string) => {
    setBusy("Adding repository…");
    try {
      const rs = await R.addFromLink(l, await R.loadRepos(), (s) => setBusy(`Index: ${s}…`));
      setRepos(rs); setAdding(false); setLink(""); listen(rs);
      scanInstalled(rs); loadIcons(rs);
    } catch (e: any) { Alert.alert("Couldn't add the repository", String(e?.message ?? e)); }
    finally { setBusy(null); }
  }, [scanInstalled, loadIcons]);

  const refreshAll = useCallback(async () => {
    // one at a time: two overlapping runs each save their own copy of the list, and the slower one
    // wrote back the older state (seen on the emulator: header #2 while #3 was installing)
    // A request that comes in meanwhile (a new note, a pull) runs once more right after.
    if (refreshing.current) { again.current = true; return; }
    refreshing.current = true;
    try {
      setBusy("Asking Logos Delivery…");
      const rsNow = await R.loadRepos();
      await delivery.pullAndWait(rsNow.map((r) => r.key));   // Store first: the note usually comes from there
      setBusy("Refreshing…");
      const out: R.Repo[] = [];
      for (const r of await R.loadRepos()) {
        try { out.push(await R.refresh(r, (s) => setBusy(`${r.name}: ${s}…`))); }
        catch (e: any) { out.push({ ...r, error: String(e?.message ?? e) }); }
      }
      await R.saveRepos(out); setRepos(out); setBusy(null); lastRefresh.current = Date.now();
      scheduleRetry(out);
      listen(out);
      loadIcons(out);
      autoUpdate(out, await scanInstalled(out));
    } finally {
      refreshing.current = false; setBusy(null);
      if (again.current) { again.current = false; setTimeout(() => refreshRef.current?.(), 0); }
    }
  }, [scanInstalled, loadIcons]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A source says there's a newer list than the one we hold, but fetching it failed (a network change
  // mid-download, Loam restarted…): try again by itself, backing off, while Backpack is open. The note
  // that told us is saved (delivery.ts), so it isn't needed a second time.
  const scheduleRetry = (rs: R.Repo[]) => {
    if (retry.current.timer) clearTimeout(retry.current.timer);
    retry.current.timer = null;
    const behind = rs.filter((r) => Math.max(0, ...(r.sources ?? []).map((x) => x.seq ?? 0)) > (r.seq ?? 0));
    if (!behind.length) { retry.current.n = 0; return; }
    const delay = RETRY_S[Math.min(retry.current.n++, RETRY_S.length - 1)] * 1000;
    storage.diag(`newer list not fetched yet (${behind.map((r) => r.name).join(", ")}): trying again in ${delay / 1000} s`);
    retry.current.timer = setTimeout(() => {
      retry.current.timer = null;
      if (AppState.currentState === "active" && !updatingRef.current && !refreshing.current) refreshRef.current?.();
    }, delay);
  };
  refreshRef.current = refreshAll;

  // first load + backpack:// links (opened from a message, a QR scan, a browser)
  // Loam (ADR 0016): without it Backpack hears about updates only through web addresses (off by default).
  // Install it from your repos, else from the built-in source; if that list can't be fetched, offer its
  // web address once. The APK is checked like any other (signed index sha256, pinned Loam signer).
  const [loamMissing, setLoamMissing] = useState(false);
  const checkLoam = useCallback(() => { LoamSetup.loamInstalled().then((ok) => setLoamMissing(!ok)).catch(() => {}); }, []);
  const installLoam = useCallback(async (web = false) => {
    setBusy(web ? "Finding Loam (web address)…" : "Finding Loam…");
    try {
      const { repo, app } = await LoamSetup.findLoam(await R.loadRepos(), (s) => setBusy(`Loam: ${s}…`), web);
      const v = app.versions[0];
      let stage = "starting";
      const res = await R.install(repo, app, v, (s) => { stage = s; setBusy(`Loam ${v.versionName}: ${s}…`); },
        (p) => { if (p.total > 0) setBusy(`Loam ${v.versionName}: ${stage} ${Math.min(100, Math.round(p.bytes * 100 / p.total))}% of ${(p.total / 1e6).toFixed(0)} MB…`); });
      setBusy(null);
      if (res === "needs-permission") Alert.alert("Allow installs", `Loam is downloaded and checked. Android needs your permission for Backpack to install apps: turn on "Allow from this source", then come back and tap Install Loam again in Settings (it won't download again).`,
        [{ text: "Later", style: "cancel" }, { text: "Open settings", onPress: () => R.installer.openSettings() }]);
    } catch (e: any) {
      setBusy(null);
      const msg = String(e?.message ?? e);
      if (!web) Alert.alert("Couldn't get Loam", `${msg}\n\nBackpack can ask the built-in repository's web address for its newest list instead, this once. Only that signed note comes from the web; Loam itself still comes from Logos Storage and is checked against Loam's key.`,
        [{ text: "Not now", style: "cancel" }, { text: "Use the web address", onPress: () => installLoam(true) }]);
      else Alert.alert("Couldn't get Loam", msg);
    }
    finally { checkLoam(); }
  }, [checkLoam]);
  const askLoam = useCallback(async () => {
    if (!(await LoamSetup.shouldAsk())) return;
    await LoamSetup.markAsked();
    setLoamMissing(true);
    Alert.alert("Install Loam too?",
      "Loam is the Logos app that keeps your phone on the Logos network for all your Logos apps.\n\nWith it, Backpack hears about new app versions over Logos Delivery, even ones published while it was closed. Without it, Backpack only finds updates through repositories' web addresses, which are off unless you turn them on in Settings.\n\nBackpack downloads Loam over Logos Storage and checks it against Loam's signing key.",
      [{ text: "Not now", style: "cancel" }, { text: "Install Loam", onPress: () => installLoam(false) }]);
  }, [installLoam]);

  useEffect(() => {
    storage.lastCrash().then((c) => c && Alert.alert("Backpack stopped last time", `It crashed inside the Logos Storage call: ${c}. Please tell the developer.`));
    // on start: show what we have, then ask each repo's pointers for anything newer (ADR 0003)
    // (opened by a link: adding it refreshes that repo — don't race it with a refresh of all)
    Promise.all([R.loadRepos(), Linking.getInitialURL(), settingsStore.load()]).then(([rs, u, st]) => {
      setPrefs(st);
      setRepos(rs); scanInstalled(rs); loadIcons(rs);
      if (rs.length) listen(rs);   // start Delivery first: its Store pull runs while the web sources answer
      if (u && u.startsWith("backpack://repo")) confirmAdd(u);
      else if (rs.length) refreshAll();
      checkLoam();
      setTimeout(() => { askLoam().catch(() => {}); }, 1500);   // after the first screen is up
    });
    const sub = Linking.addEventListener("url", ({ url }) => { if (url.startsWith("backpack://repo")) confirmAdd(url); });
    // back in the foreground: rescan (an install or uninstall may have finished), and look for
    // updates again if the last check is more than 15 minutes old
    const st = AppState.addEventListener("change", (s) => {
      if (s !== "active") return;
      checkLoam();   // back from installing Loam (or from removing it)
      // an install whose Android dialog was dismissed sends no answer: offer to show it again (Confirm)
      setTimeout(async () => {
        const waiting = await R.installer.awaitingInstalls();
        if (waiting.length) setStage((m) => { const n = { ...m }; for (const pkg of waiting) if (n[pkg]) n[pkg] = AWAITING; return n; });
      }, 1500);
      // (or sooner when a newer list is known but not fetched yet: a retry is due)
      const due = retry.current.n > 0 && !retry.current.timer;
      if ((due || Date.now() - lastRefresh.current > 15 * 60_000) && !updatingRef.current && !refreshing.current) refreshAll();
      else R.loadRepos().then(scanInstalled);
    });
    return () => { sub.remove(); st.remove(); };
  }, [add, refreshAll, scanInstalled, loadIcons, checkLoam, askLoam]);

  // One install per app at a time (an automatic update, a refresh triggered by a new note and a tap could
  // each start one: the first to finish deleted the shared file and Android asked several times). A second
  // request for the same app joins the running one.
  const running = useRef(new Map<string, Promise<string>>());
  const install = (repo: R.Repo, app: R.App, quiet = false, confirmedSwitch = false): Promise<string> => {
    const cur = running.current.get(app.id);
    if (cur) return cur;
    const p = installOnce(repo, app, quiet, confirmedSwitch).finally(() => running.current.delete(app.id));
    running.current.set(app.id, p);
    return p;
  };
  const installOnce = async (repo: R.Repo, app: R.App, quiet = false, confirmedSwitch = false): Promise<string> => {
    const v = app.versions[0];
    const set = (s: string | null) => setStage((m) => { const n = { ...m }; if (s) n[app.id] = s; else delete n[app.id]; return n; });
    let res = "failed";
    try {
      setRun(app.id, { repo: repo.key, cid: v.cid, versionName: v.versionName });
      set("starting");
      res = await R.install(repo, app, v, set, (p) => setProg((m) => ({ ...m, [app.id]: p })), { confirmedSwitch });
      if (res === "cancelled" && !quiet) Alert.alert("Not installed", "The install was cancelled.");
      if (res === "needs-permission") Alert.alert("Allow installs", `${app.label} is downloaded and checked. Android needs your permission for Backpack to install apps: turn on "Allow from this source", then come back and tap Install again (it won't download again).`,
        [{ text: "Later", style: "cancel" }, { text: "Open settings", onPress: () => R.installer.openSettings() }]);
    } catch (e: any) {
      // ADR 0017: the app updates from another repo (or several list it and none is chosen). Only the
      // user can move it, here, after seeing both repos; an automatic update never does.
      if (e instanceof R.SourceMismatch) {
        if (quiet) storage.diag(`auto-update ${app.id}: ${e.message}`);
        else confirmSwitch(repo, app, () => { install(repo, app, false, true); });
        return "source-mismatch";
      }
      // automatic updates never pop alerts (audit BP-19): log it; the user sees it when they tap Update
      if (quiet) storage.diag(`auto-update ${app.id}: ${e?.message ?? e}`);
      else Alert.alert(`Couldn't install ${app.label}`, String(e?.message ?? e));
    }
    finally { set(null); setRun(app.id, null); setProg((m) => { const n = { ...m }; delete n[app.id]; return n; }); scanInstalled(await R.loadRepos()); }
    return res;
  };

  // ADR 0017: moving an installed app to another repo. Shows where it updates from now and which repo
  // it would come from; on yes, `then` runs (an install with the switch confirmed, or just the choice).
  const confirmSwitch = (repo: R.Repo, app: R.App, then: () => void) => {
    const listed = R.listedBy(repos, app.id), st = R.sourceState(app.id, listed, sources);
    const name = (k: string) => { const r = repos.find((x) => x.key === k); return r ? `"${r.name}" (key ${keyShort(r.key)})` : `a removed repository (key ${keyShort(k)})`; };
    const now = st.kind === "chosen" || st.kind === "gone" || st.kind === "only" ? `It updates from ${name(st.repo)}${st.kind === "gone" ? ", which no longer lists it" : ""}.`
      : st.kind === "ambiguous" ? `${st.repos.length} repositories list it: ${st.repos.map(name).join(", ")}. You haven't chosen one yet.` : "";
    Alert.alert(`Get ${app.label} from "${repo.name}"?`,
      `${now}\n\nFrom now on ${app.label} would install and update only from ${name(repo.key)}. Switch only if you trust this publisher: a repository can ship any build signed with the app's key.`,
      [{ text: "Cancel", style: "cancel" }, { text: "Switch", style: "destructive", onPress: then }]);
  };
  const chooseSource = (repo: R.Repo, app: R.App) => confirmSwitch(repo, app, async () => {
    setSources(await R.setSource(app.id, repo.key));
    autoUpdate(await R.loadRepos(), installed);   // a newer version there is installed as usual
  });

  // Cancel a running download (the stages before "checking": nothing is installed yet).
  const cancelDownload = (app: R.App) => {
    if (stage[app.id] === AWAITING) { R.installer.abandon(app.id); return; }
    const cid = cancelCid(app.id, runningRef.current); if (cid) storage.cancel(cid);
  };
  const cancellable = (st?: string) => !!st && !/^(checking|installing)/.test(st);

  // After every refresh: download and install updates for installed apps, one at a time. Android asks
  // to confirm each one, except for apps Backpack itself installed (Android 12+ updates those silently).
  const autoUpdate = async (rs: R.Repo[], inst: Record<string, number>) => {
    if (updatingRef.current || !settingsStore.get().autoInstall) return;
    const ups = await R.pendingUpdates(rs, inst);
    if (!ups.length) return;
    updatingRef.current = true;
    try {
      for (const [i, u] of ups.entries()) {
        setUpdating(`Updating ${u.app.label} to ${u.v.versionName} from "${u.repo.name}"${ups.length > 1 ? ` (${i + 1} of ${ups.length})` : ""}…`);
        const res = await install(u.repo, u.app, true);
        if (res === "needs-permission") break;   // install() already explained; the rest would ask again
        // cancelled (download, or Android's install prompt): don't start it again by itself (audit BP-20)
        if (res === "download-cancelled" || res === "cancelled") await R.skipVersion(u.app.id, u.v.versionCode);
      }
    } finally { updatingRef.current = false; setUpdating(null); }
  };

  // ADR 0017 helpers for rendering
  const isSource = (r: R.Repo, a: R.App) => {
    const st = R.sourceState(a.id, R.listedBy(repos, a.id), sources);
    return (st.kind === "chosen" || st.kind === "only") && st.repo === r.key;
  };
  const sourceLine = (a: R.App): { text: string; warn: boolean } => {
    const st = R.sourceState(a.id, R.listedBy(repos, a.id), sources);
    const nm = (k: string) => repos.find((x) => x.key === k)?.name ?? "a removed repository";
    if (st.kind === "chosen") return { text: `updates from "${nm(st.repo)}"`, warn: false };
    if (st.kind === "gone") return { text: `its repository "${nm(st.repo)}" no longer lists it`, warn: true };
    if (st.kind === "ambiguous") return { text: `several repositories list it: choose one`, warn: true };
    return { text: "", warn: false };
  };
  const ambiguousCount = Object.keys(installed).filter((pkg) => (installed[pkg] ?? -1) >= 0
    && R.sourceState(pkg, R.listedBy(repos, pkg), sources).kind === "ambiguous").length;

  const remove = (r: R.Repo) => Alert.alert(`Remove "${r.name}"?`, "Apps you installed from it stay installed.", [
    { text: "Cancel", style: "cancel" },
    { text: "Remove", style: "destructive", onPress: async () => { const rs = repos.filter((x) => x.key !== r.key); await R.saveRepos(rs); setRepos(rs); delivery.unwatch([r.key]); } },
  ]);

  return (
    <SafeAreaView style={s.root} edges={["top", "bottom"]}>
      <View style={s.head}>
        <Text style={s.title}>🎒 Backpack</Text>
        <Pressable onPress={() => setShowSettings(true)} style={[s.headBtn, { marginRight: 8 }]}><Text style={s.headBtnT}>⚙</Text></Pressable>
        <Pressable onPress={() => setShowDiag((d) => !d)} style={[s.headBtn, { marginRight: 8 }]}><Text style={s.headBtnT}>{showDiag ? "Hide log" : "Log"}</Text></Pressable>
        <Pressable onPress={() => setAdding((a) => !a)} style={s.headBtn}><Text style={s.headBtnT}>{adding ? "Close" : "+ Repo"}</Text></Pressable>
      </View>
      {ambiguousCount > 0 && <Text style={[s.banner, { color: C.err }]}>{ambiguousCount === 1 ? "1 installed app is" : `${ambiguousCount} installed apps are`} listed by several repositories and won't update until you choose one: open the app and pick where it updates from.</Text>}
      {!storage.available() && <Text style={[s.banner, { color: C.err }]}>Logos Storage isn't in this build — Backpack needs an arm64 phone.</Text>}
      {showDiag && (
        <View style={[s.card, { maxHeight: 320 }]}>
          <View style={s.row}>
            <Text style={[s.label, { flex: 1 }]}>Storage log</Text>
            <Pressable style={s.btnGhost} onPress={async () => { await Clipboard.setStringAsync(`${storage.diagText()}\n\n${await storage.nodeDebug()}`); Alert.alert("Copied", "The log and the node's state are on the clipboard."); }}><Text style={s.btnGhostT}>Copy</Text></Pressable>
          </View>
          <Text style={[s.hint, { fontFamily: "monospace", fontSize: 11 }]} numberOfLines={3}>{nodeLine || "node: …"}</Text>
          <ScrollView key={diagTick}>
            <Text style={[s.hint, { fontFamily: "monospace", fontSize: 11 }]}>{storage.diagText() || "nothing yet"}</Text>
          </ScrollView>
        </View>
      )}
      {busy && <View style={s.busy}><ActivityIndicator color={C.accent} size="small" /><Text style={s.busyT}>{busy}</Text></View>}
      {updating && !busy && <View style={s.busy}><ActivityIndicator color={C.accent} size="small" /><Text style={s.busyT}>{updating}</Text></View>}

      {adding && (
        <View style={s.card}>
          <Text style={s.label}>Repository link</Text>
          <TextInput value={link} onChangeText={setLink} placeholder="backpack://repo?i=…" placeholderTextColor={C.dim} style={s.input} autoCapitalize="none" autoCorrect={false} multiline />
          <View style={s.row}>
            <Pressable style={s.btnGhost} onPress={startScan}><Text style={s.btnGhostT}>Scan QR</Text></Pressable>
            <Pressable style={s.btnGhost} onPress={async () => setLink(await Clipboard.getStringAsync())}><Text style={s.btnGhostT}>Paste</Text></Pressable>
            <Pressable style={[s.btn, !link && { opacity: 0.4 }]} disabled={!link || !!busy} onPress={() => add(link)}><Text style={s.btnT}>Add</Text></Pressable>
          </View>
          <Text style={s.hint}>Or just open a backpack:// link on this phone.</Text>
        </View>
      )}
      {scanning && (   // rendered only while scanning: a hidden Modal still mounts its body (and the camera)
        <Modal visible animationType="slide" onRequestClose={() => setScanning(false)}>
          <View style={{ flex: 1, backgroundColor: "#000" }}>
            <CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={onScanned} />
            <View style={{ position: "absolute", left: 0, right: 0, bottom: 40, alignItems: "center", gap: 12 }}>
              <Text style={{ color: "#fff", fontSize: 15, textAlign: "center", paddingHorizontal: 24 }}>Point the camera at a Backpack repository's QR code</Text>
              <Pressable style={s.btnGhost} onPress={() => setScanning(false)}><Text style={s.btnGhostT}>Cancel</Text></Pressable>
            </View>
          </View>
        </Modal>
      )}

      <ScrollView contentContainerStyle={{ padding: 12, paddingBottom: 40 }} refreshControl={<RefreshControl refreshing={false} onRefresh={refreshAll} tintColor={C.accent} />}>
        {repos.length === 0 && !adding && (
          <View style={s.empty}>
            <Text style={s.emptyT}>Your backpack is empty.</Text>
            <Text style={s.hint}>Add a repository with "+ Repo". Everything it holds — the list, the icons, the APKs — comes from Logos Storage.</Text>
          </View>
        )}
        {repos.map((r) => (
          <View key={r.key} style={{ marginBottom: 18 }}>
            <Pressable onPress={() => toggleFold(r.key)} onLongPress={() => remove(r)} style={s.repoHead}>
              <Text style={s.repoName}>{folded[r.key] ? "▸ " : "▾ "}{r.name}</Text>
              <Text style={s.repoMeta}>{r.index ? `${r.index.apps.length} apps${folded[r.key] ? (() => { const n = r.index!.apps.filter((a) => (installed[a.id] ?? -1) >= 0 && (installed[a.id] ?? -1) < (a.versions[0]?.versionCode ?? 0) && isSource(r, a)).length; return n ? ` (${n} update${n > 1 ? "s" : ""})` : ""; })() : ""} · #${r.seq ?? 0} · ${new Date(r.index.created).toLocaleDateString()}${r.checkedAt ? ` · checked ${new Date(r.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}` : "not fetched"}</Text>
              <Text style={s.repoKey}>{r.members ? "👥 members · " : r.readKey ? "🔒 private · " : ""}publisher key {keyShort(r.key)}</Text>
              {!!r.sources?.length && (
                <Text style={s.repoKey}>
                  {r.via ? `#${r.seq ?? 0} came from ${r.via} · ` : ""}
                  {r.sources.map((x) => `${x.name} ${x.error ? `✗ ${x.error}` : `✓ #${x.seq}`}`).join(" · ")}
                </Text>
              )}
            </Pressable>
            {r.error && <Text style={[s.hint, { color: C.err }]}>{r.error}</Text>}
            {(folded[r.key] ? [] : r.index?.apps ?? []).map((a) => {
              const v = a.versions[0]; const have = installed[a.id] ?? -1;
              // a running install shows only on the card of the repo it comes from (src/progress.ts)
              const iv = installView(a.id, r.key, running), st = iv.kind === "here" ? stage[a.id] : undefined;
              const busyElsewhere = iv.kind === "elsewhere" ? `installing ${iv.versionName} from "${repos.find((x) => x.key === iv.repo)?.name ?? "another repository"}"` : null;
              const mine = have < 0 || isSource(r, a);   // ADR 0017: installed apps update only from their source
              const action = have < 0 ? "Install" : have < v.versionCode && mine ? "Update" : "Open";
              return (
                <Pressable key={a.id} style={s.app} onPress={() => setDetail({ repo: r, app: a })}>
                  {icons[a.id] ? <Image source={{ uri: icons[a.id] }} style={s.icon} /> : <View style={[s.icon, s.iconPh]}><Text style={{ color: C.dim }}>{a.label.slice(0, 1)}</Text></View>}
                  <View style={{ flex: 1 }}>
                    <Text style={s.appName} numberOfLines={1}>{a.label}</Text>
                    <Text style={s.appMeta} numberOfLines={1}>{v.versionName} · {mb(v.size)}{have >= 0 ? ` · installed ${have === v.versionCode ? "" : `(${have})`}` : ""}</Text>
                    {!mine && <Text style={[s.appMeta, { color: sourceLine(a).warn ? C.err : C.dim }]} numberOfLines={1}>{sourceLine(a).text}</Text>}
                    {busyElsewhere && <Text style={[s.appMeta, { color: C.dim }]} numberOfLines={1}>{busyElsewhere}…</Text>}
                    {st && !prog[a.id] && <Text style={[s.appMeta, { color: C.accent }]}>{st}…</Text>}
                    {st && prog[a.id] && <ProgressBar p={prog[a.id]} stage={st} />}
                  </View>
                  {st === AWAITING ? (
                    <Pressable style={s.btn} onPress={() => R.installer.reconfirm(a.id)}><Text style={s.btnT}>Confirm</Text></Pressable>
                  ) : cancellable(st) ? (
                    <Pressable style={s.btnGhost} onPress={() => cancelDownload(a)}><Text style={[s.btnGhostT, { color: C.err }]}>Cancel</Text></Pressable>
                  ) : (
                    <Pressable disabled={!!st || (!!busyElsewhere && action !== "Open")} style={[action === "Open" ? s.btnGhost : s.btn, (st || (busyElsewhere && action !== "Open")) && { opacity: 0.4 }]}
                      onPress={() => (action === "Open" ? R.installer.launch(a.id) : install(r, a))}>
                      {st ? <ActivityIndicator color={C.bg} size="small" /> : <Text style={action === "Open" ? s.btnGhostT : s.btnT}>{action}</Text>}
                    </Pressable>
                  )}
                </Pressable>
              );
            })}
          </View>
        ))}
      </ScrollView>
      {showSettings && (
        <Modal visible animationType="slide" onRequestClose={() => setShowSettings(false)}>
          <SettingsScreen prefs={prefs} onClose={() => setShowSettings(false)} loamMissing={loamMissing} onInstallLoam={() => { setShowSettings(false); installLoam(false); }}
            onChange={async (patch) => { const next = await settingsStore.set(patch); setPrefs(next); if (patch.webPointers) refreshAll(); }} />
        </Modal>
      )}
      {/* rendered only while open: a hidden RN Modal still renders its body */}
      {detail && (
        <Modal visible animationType="slide" onRequestClose={() => setDetail(null)}>
          <AppDetail repo={detail.repo} app={detail.app} repos={repos} icon={icons[detail.app.id]} have={installed[detail.app.id] ?? -1}
            {...(() => {
              // only the repo the install comes from shows its progress and Cancel (src/progress.ts)
              const iv = installView(detail.app.id, detail.repo.key, running);
              const here = iv.kind === "here", st = here ? stage[detail.app.id] : undefined;
              return {
                stage: st, prog: here ? prog[detail.app.id] : undefined,
                busyElsewhere: iv.kind === "elsewhere" ? `Installing ${iv.versionName} from "${repos.find((x) => x.key === iv.repo)?.name ?? "another repository"}"` : undefined,
                onCancel: cancellable(st) ? () => cancelDownload(detail.app) : undefined,
              };
            })()}
            onClose={() => setDetail(null)}
            sources={sources} onChooseSource={(r) => chooseSource(r, detail.app)}
            onInstall={() => install(detail.repo, detail.app)} />
        </Modal>
      )}
    </SafeAreaView>
  );
}

function SettingsScreen({ prefs, onChange, onClose, loamMissing, onInstallLoam }: { prefs: settingsStore.Settings; onChange: (p: Partial<settingsStore.Settings>) => void; onClose: () => void; loamMissing: boolean; onInstallLoam: () => void }) {
  const Row = ({ title, body, value, onValue }: { title: string; body: string; value: boolean; onValue: (v: boolean) => void }) => (
    <View style={[s.card, { flexDirection: "row", alignItems: "center" }]}>
      <View style={{ flex: 1, marginRight: 12 }}>
        <Text style={s.appName}>{title}</Text>
        <Text style={[s.hint, { marginTop: 4 }]}>{body}</Text>
      </View>
      <Switch value={value} onValueChange={onValue} trackColor={{ true: C.accent, false: C.line }} thumbColor={C.text} />
    </View>
  );
  return (
    <SafeAreaView style={s.root} edges={["top", "bottom"]}>
      <View style={s.head}>
        <Pressable onPress={onClose} style={s.headBtn}><Text style={s.headBtnT}>‹ Back</Text></Pressable>
        <Text style={[s.title, { marginLeft: 12, fontSize: 20 }]}>Settings</Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: 12 }}>
        {loamMissing && (
          <View style={s.card}>
            <Text style={s.appName}>Loam isn't installed</Text>
            <Text style={[s.hint, { marginTop: 4 }]}>Without Loam, Backpack only learns about new app versions through repositories' web addresses (the switch below). Loam brings Logos Delivery for that, and shares one network connection and download cache with your other Logos apps.</Text>
            <Pressable style={[s.btn, { marginTop: 10 }]} onPress={onInstallLoam}><Text style={s.btnT}>Install Loam</Text></Pressable>
          </View>
        )}
        <Row title="Install app updates automatically" value={prefs.autoInstall} onValue={(v) => onChange({ autoInstall: v })}
          body="Repositories are always checked when Backpack opens. With this on, updates for apps you have installed are then downloaded and installed too (Android may still ask you to confirm). Off: you tap Update yourself." />
        <MemberCode />
        <Row title="Also check repositories' web addresses" value={prefs.webPointers} onValue={(v) => onChange({ webPointers: v })}
          body="How Backpack learns about a new repository version. Off: only over Logos Delivery, through the Loam app. On: also from each repository's HTTPS address. Only the small signed update note ever comes from the web; the app list and the APKs always come from Logos Storage, and every note is checked against the repository's key." />
      </ScrollView>
    </SafeAreaView>
  );
}

// A QR drawn with Views (no native module): runs of dark modules per row become one View each.
function Qr({ text, size }: { text: string; size: number }) {
  const m = QRCode.create(text, { errorCorrectionLevel: "M" }).modules;
  const n = m.size, quiet = 3, cell = size / (n + 2 * quiet);
  const rows = [];
  for (let y = 0; y < n; y++) {
    const runs = []; let x = 0;
    while (x < n) {
      if (!m.data[y * n + x]) { x++; continue; }
      let e = x; while (e < n && m.data[y * n + e]) e++;
      runs.push(<View key={x} style={{ position: "absolute", left: (x + quiet) * cell, width: (e - x) * cell, top: 0, bottom: 0, backgroundColor: "#000" }} />);
      x = e;
    }
    rows.push(<View key={y} style={{ position: "absolute", top: (y + quiet) * cell, height: cell + 0.5, left: 0, right: 0 }}>{runs}</View>);
  }
  return <View style={{ width: size, height: size, backgroundColor: "#fff", borderRadius: 8 }}>{rows}</View>;
}

// This phone's member code (ADR 0013): the publisher of a member repo scans it to give this phone access.
function MemberCode() {
  const [link, setLink] = useState("");
  const [shown, setShown] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { member.memberLink("Backpack phone").then(setLink).catch((e) => setErr(String(e?.message ?? e))); }, []);
  return (
    <View style={s.card}>
      <Text style={s.appName}>This phone's member code</Text>
      <Text style={[s.hint, { marginTop: 4 }]}>For repos shared with members: the publisher scans this (or you send them the link) and adds this phone. It isn't secret: it only lets someone give this phone access.</Text>
      {shown && !!link && <View style={{ alignItems: "center", marginVertical: 10 }}><Qr text={link} size={260} /></View>}
      {!!err && <Text style={[s.hint, { color: C.err }]}>Can't make this phone's key: {err}</Text>}
      <View style={s.row}>
        <Pressable style={s.btnGhost} onPress={() => setShown((v) => !v)}><Text style={s.btnGhostT}>{shown ? "Hide code" : "Show code"}</Text></Pressable>
        <Pressable style={s.btnGhost} disabled={!link} onPress={async () => { await Clipboard.setStringAsync(link); Alert.alert("Copied", "Send it to the repo's publisher."); }}><Text style={s.btnGhostT}>Copy link</Text></Pressable>
      </View>
    </View>
  );
}

const AWAITING = "waiting for you to confirm the install";
const RETRY_S = [30, 60, 120, 300, 600];   // retry a newer list we couldn't fetch: 30 s, 1, 2, 5, then every 10 min
const cidShort = (c?: string) => (c ? `${c.slice(0, 10)}…${c.slice(-6)}` : "—");
const keyShort = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
const certShort = (h?: string) => (h ? `${h.slice(0, 8)}…${h.slice(-8)}` : "not pinned");

function AppDetail({ repo, app, repos, icon, have, stage, prog, busyElsewhere, sources, onChooseSource, onClose, onInstall, onCancel }: {
  repo: R.Repo; app: R.App; repos: R.Repo[]; icon?: string; have: number; stage?: string; prog?: storage.Progress; busyElsewhere?: string;
  sources: R.Sources; onChooseSource: (r: R.Repo) => void;
  onClose: () => void; onInstall: () => void; onCancel?: () => void;
}) {
  const v = app.versions[0];
  const [installedBy, setInstalledBy] = useState<string>("");
  const [installedSigners, setInstalledSigners] = useState<string[] | null>(null);
  useEffect(() => {
    if (have < 0) { setInstalledSigners([]); setInstalledBy(""); return; }
    R.installer.installedSigners(app.id).then(setInstalledSigners).catch(() => setInstalledSigners([]));
    R.installer.installerOf(app.id).then(setInstalledBy).catch(() => {});
  }, [app.id, have]);
  const sameKey = installedSigners && v.signer ? installedSigners.includes(v.signer) : null;
  const others = R.publishersOf(repos, app.id).filter((p) => p.repo.key !== repo.key);
  // ADR 0017: where this app installs and updates from
  const listed = R.listedBy(repos, app.id);
  const src = R.sourceState(app.id, listed, sources);
  const srcKey = src.kind === "chosen" || src.kind === "only" ? src.repo : null;
  const fromHere = have < 0 || srcKey === repo.key;
  const action = have < 0 ? "Install" : have < v.versionCode ? (fromHere ? "Update" : "Get it from here") : null;
  return (
    <SafeAreaView style={s.root} edges={["top", "bottom"]}>
      <View style={s.head}>
        <Pressable onPress={onClose} style={s.headBtn}><Text style={s.headBtnT}>‹ Back</Text></Pressable>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <View style={[s.row, { alignItems: "center", marginBottom: 14 }]}>
          {icon ? <Image source={{ uri: icon }} style={s.iconBig} /> : <View style={[s.iconBig, s.iconPh]}><Text style={{ color: C.dim, fontSize: 24 }}>{app.label.slice(0, 1)}</Text></View>}
          <View style={{ flex: 1, marginLeft: 14 }}>
            <Text style={s.detailTitle}>{app.label}</Text>
            <Text style={s.appMeta}>{app.id}</Text>
            <Text style={s.appMeta}>{v.versionName} · {mb(v.size)}{have >= 0 ? ` · installed ${have === v.versionCode ? "(latest)" : `vc ${have}`}` : ""}</Text>
          </View>
        </View>
        {stage && prog && <ProgressBar p={prog} stage={stage} />}
        {stage && !prog && <Text style={[s.appMeta, { color: C.accent }]}>{stage}…</Text>}
        {!!busyElsewhere && <Text style={[s.appMeta, { color: C.dim }]}>{busyElsewhere}…</Text>}
        <View style={[s.row, { marginVertical: 12 }]}>
          {onCancel && <Pressable style={[s.btnGhost, { flex: 1, marginRight: 8 }]} onPress={onCancel}><Text style={[s.btnGhostT, { color: C.err }]}>Cancel download</Text></Pressable>}
          {action && !onCancel && <Pressable disabled={!!stage || !!busyElsewhere} style={[s.btn, { flex: 1, marginRight: 8 }, (stage || busyElsewhere) && { opacity: 0.4 }]} onPress={onInstall}><Text style={s.btnT}>{action}</Text></Pressable>}
          {have >= 0 && <Pressable style={[s.btnGhost, { flex: 1, marginRight: 8 }]} onPress={() => R.installer.launch(app.id)}><Text style={s.btnGhostT}>Open</Text></Pressable>}
          {have >= 0 && <Pressable style={[s.btnGhost, { flex: 1 }]} onPress={() => R.installer.uninstall(app.id)}><Text style={[s.btnGhostT, { color: C.err }]}>Uninstall</Text></Pressable>}
        </View>
        {!!app.summary && <Text style={s.summary}>{app.summary}</Text>}
        {!!app.description && <Text style={s.desc}>{app.description}</Text>}

        <Text style={s.section}>Publisher</Text>
        <Text style={s.kv}>Repository  <Text style={s.kvV}>{repo.name}</Text></Text>
        <Text style={s.kv}>Repository key  <Text style={s.kvV}>{keyShort(repo.key)}</Text></Text>
        <Text style={s.kv}>APK signed by  <Text style={s.kvV}>{certShort(v.signer)}</Text></Text>
        {have >= 0 && sameKey !== null && (
          <Text style={[s.kv, { color: sameKey ? C.ok : C.err }]}>
            {sameKey ? "✓ Same signing key as the app installed on this phone" : "✗ The installed app is signed by a different key: Android won't update it from this repository"}
          </Text>
        )}
        {have >= 0 && !!installedBy && <Text style={s.kv}>Installed by  <Text style={s.kvV}>{installedBy === "xyz.vpavlin.backpack" ? "Backpack" : installedBy}</Text></Text>}
        {others.map((o) => (
          <Text key={o.repo.key} style={[s.kv, { color: o.signer && v.signer && o.signer !== v.signer ? C.err : C.dim }]}>
            {o.signer && v.signer && o.signer !== v.signer
              ? `⚠ "${o.repo.name}" (key ${keyShort(o.repo.key)}) also lists ${app.label}, signed by a different key (${certShort(o.signer)}). Only one of them is the real publisher.`
              : `Also in "${o.repo.name}" (${o.versionName}), same signing key.`}
          </Text>
        ))}

        {have >= 0 && (
          <>
            <Text style={s.section}>Where it updates from</Text>
            <Text style={[s.kv, { color: src.kind === "ambiguous" || src.kind === "gone" ? C.err : C.dim }]}>
              {src.kind === "chosen" || src.kind === "only"
                ? `Only from "${repos.find((x) => x.key === src.repo)?.name}" (key ${keyShort(src.repo)}). Other repositories that list ${app.label} are ignored.`
                : src.kind === "gone"
                  ? `You chose a repository (key ${keyShort(src.repo)}) that no longer lists ${app.label}. It won't update until you choose another.`
                  : src.kind === "ambiguous"
                    ? `${listed.length} repositories list ${app.label}. It won't update until you choose one.`
                    : `No repository lists ${app.label}.`}
            </Text>
            {listed.filter((k) => k !== srcKey).map((k) => {
              const r = repos.find((x) => x.key === k)!; const a = r.index?.apps.find((x) => x.id === app.id);
              return (
                <View key={k} style={[s.row, { alignItems: "center", marginTop: 6 }]}>
                  <Text style={[s.kv, { flex: 1 }]}>"{r.name}" · key {keyShort(r.key)}{a?.versions[0] ? ` · ${a.versions[0].versionName}` : ""}</Text>
                  <Pressable style={s.btnGhost} onPress={() => onChooseSource(r)}><Text style={s.btnGhostT}>Use this one</Text></Pressable>
                </View>
              );
            })}
          </>
        )}

        <Text style={s.section}>From Logos Storage</Text>
        <Text style={s.kv}>App list (index)  <Text style={s.kvV}>{cidShort(repo.loadedCid ?? repo.indexCid)}</Text></Text>
        <Text style={s.kv}>Icon  <Text style={s.kvV}>{app.icon ? cidShort(app.icon) : "none"}</Text></Text>
        <Text style={s.kv}>APK  <Text style={s.kvV}>{cidShort(v.cid)}</Text></Text>
        <Text style={[s.kv, { fontSize: 11 }]}>Content IDs: each file is fetched by its hash from Logos Storage nodes{" "}
          (through the Loam app when it runs Storage), then checked against the signed list.</Text>

        <Text style={s.section}>Details</Text>
        {!!app.license && app.license !== "Unknown" && <Text style={s.kv}>Licence  <Text style={s.kvV}>{app.license}</Text></Text>}
        {!!app.source && <Text style={s.kv} onPress={() => app.source && RNLinking.openURL(app.source)}>Source  <Text style={[s.kvV, { color: C.accent }]}>{app.source}</Text></Text>}
        <Text style={s.kv}>Needs Android  <Text style={s.kvV}>{sdkName(v.minSdk)}+</Text></Text>
        {!!v.abis?.length && <Text style={s.kv}>Built for  <Text style={s.kvV}>{v.abis.join(", ")}</Text></Text>}
        <Text style={s.kv}>SHA-256  <Text style={s.kvV}>{certShort(v.sha256)}</Text></Text>

        <Text style={s.section}>Versions in this repository</Text>
        {app.versions.map((x) => (
          <Text key={x.versionCode} style={s.kv}>{x.versionName}  <Text style={s.kvV}>vc {x.versionCode} · {mb(x.size)}{x.added ? ` · ${new Date(x.added).toLocaleDateString()}` : ""}</Text></Text>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const sdkName = (n: number) => ({ 21: "5.0", 22: "5.1", 23: "6", 24: "7", 25: "7.1", 26: "8", 27: "8.1", 28: "9", 29: "10", 30: "11", 31: "12", 32: "12L", 33: "13", 34: "14", 35: "15", 36: "16" } as Record<number, string>)[n] ?? `API ${n}`;

function ProgressBar({ p, stage }: { p: storage.Progress; stage: string }) {
  const frac = p.total ? Math.min(1, p.bytes / p.total) : 0;
  const left = p.rate > 512 && p.total ? Math.max(0, (p.total - p.bytes) / p.rate) : -1;
  const eta = left < 0 ? "" : left < 90 ? ` · ${Math.ceil(left)} s left` : ` · ${Math.ceil(left / 60)} min left`;
  // fetch returns once the manifest is in and the blocks mostly arrive during the write (download_stream),
  // so both phases are "downloading" to the user; the bytes are measured where they land in each phase.
  const busy = stage.startsWith("fetching") || stage.startsWith("writing");
  const retry = / \(try \d+\)/.exec(stage)?.[0] ?? "";
  const label = busy
    ? `downloading${retry} ${mb(p.bytes)}${p.total ? ` / ${mb(p.total)} · ${Math.floor(frac * 100)}%` : ""} · ${(p.rate / 1024).toFixed(0)} KB/s${eta}`
    : `${stage}…`;
  // the bar only while bytes are actually moving: "connecting…" next to a half-full bar read as a lie
  if (!busy) return <Text style={[s.appMeta, { color: C.accent, marginTop: 4 }]}>{label}</Text>;
  return (
    <View style={{ marginTop: 4 }}>
      <View style={s.barBg}><View style={[s.barFg, { width: `${Math.round(frac * 100)}%` }]} /></View>
      <Text style={[s.appMeta, { color: C.accent }]} numberOfLines={2}>{label}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  repoKey: { color: C.dim, fontSize: 11, fontFamily: "monospace", width: "100%" },
  iconBig: { width: 64, height: 64, borderRadius: 14 },
  detailTitle: { color: C.text, fontSize: 22, fontWeight: "700" },
  summary: { color: C.text, fontSize: 16, fontWeight: "600", marginBottom: 6 },
  desc: { color: C.text, fontSize: 14, lineHeight: 20, marginBottom: 6 },
  section: { color: C.accent, fontSize: 12, fontWeight: "700", letterSpacing: 1, textTransform: "uppercase", marginTop: 18, marginBottom: 6 },
  kv: { color: C.dim, fontSize: 13, lineHeight: 20, marginBottom: 2 },
  kvV: { color: C.text, fontFamily: "monospace", fontSize: 12 },
  barBg: { height: 6, borderRadius: 3, backgroundColor: C.line, overflow: "hidden", marginBottom: 3 },
  barFg: { height: 6, borderRadius: 3, backgroundColor: C.accent },
  root: { flex: 1, backgroundColor: C.bg },
  head: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.line },
  title: { flex: 1, color: C.text, fontSize: 22, fontWeight: "700" },
  headBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: C.accent },
  headBtnT: { color: C.accent, fontWeight: "600" },
  banner: { padding: 12 },
  busy: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 8, backgroundColor: C.card },
  busyT: { color: C.dim },
  card: { margin: 12, padding: 12, backgroundColor: C.card, borderRadius: 12, gap: 8 },
  label: { color: C.dim, fontSize: 12, textTransform: "uppercase", letterSpacing: 1 },
  input: { color: C.text, backgroundColor: C.bg, borderRadius: 8, padding: 10, minHeight: 60, borderWidth: 1, borderColor: C.line, fontFamily: "monospace", fontSize: 12 },
  row: { flexDirection: "row", gap: 8, justifyContent: "flex-end" },
  btn: { backgroundColor: C.accent, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, minWidth: 76, alignItems: "center" },
  btnT: { color: C.bg, fontWeight: "700" },
  btnGhost: { borderWidth: 1, borderColor: C.line, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, minWidth: 76, alignItems: "center" },
  btnGhostT: { color: C.text, fontWeight: "600" },
  hint: { color: C.dim, fontSize: 13, lineHeight: 18 },
  empty: { padding: 24, gap: 8, alignItems: "center" },
  emptyT: { color: C.text, fontSize: 17 },
  repoHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", paddingVertical: 6 },
  repoName: { flex: 1, color: C.accent, fontSize: 15, fontWeight: "700" },
  repoMeta: { color: C.dim, fontSize: 12 },
  app: { flexDirection: "row", alignItems: "center", gap: 12, padding: 10, backgroundColor: C.card, borderRadius: 12, marginTop: 8 },
  icon: { width: 44, height: 44, borderRadius: 10 },
  iconPh: { backgroundColor: C.line, alignItems: "center", justifyContent: "center" },
  appName: { color: C.text, fontSize: 16, fontWeight: "600" },
  appMeta: { color: C.dim, fontSize: 12, marginTop: 2 },
});
