#!/usr/bin/env python3
"""Prune a Logos Storage node that hosts Backpack repos: delete Backpack files no repo uses any more.

Why: a Storage node announces at most ~500 manifests on the DHT (nim-libp2p kademlia's default
capacity). Past that, phones that find files only through the DHT get "Failed to fetch manifest …
Key doesn't exist". Every publish adds an index and a mirror list, so a busy repo crosses 500 fast.

What is kept:
  * every file that is not a Backpack file (by filename: backpack-*.json, *.apk, *.apk.bpe, *.icon.bpe);
  * for every repo key with a mirror list on the node: the newest mirror list and every CID it lists
    (the mirror list is the repo's own "keep these" set, including its current index);
  * every CID referenced by a local repo.json given with --repos (globs).
Everything else of Backpack type is deleted. Dry run unless --apply; --backup DIR saves each file first
(re-uploading the same bytes with the same filename, mimetype and blockSize gives the same CID).

  prune_node.py --api http://[…]:8480/api/storage/v1 --repos '~/.backpack*/*/repo.json' [--backup DIR] [--apply]
"""
import argparse, glob, json, os, re, sys, urllib.request

BP = re.compile(r"^(backpack-(index|mirror|keys)\.json|.+\.apk(\.bpe)?|.+\.icon\.bpe)$")
CID = re.compile(r"zDvZ[1-9A-HJ-NP-Za-km-z]{40,60}")


def get(api, path, timeout=60):
    with urllib.request.urlopen(api + path, timeout=timeout) as r:
        return r.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", required=True)
    ap.add_argument("--repos", action="append", default=[], help="glob of local repo.json files to keep")
    ap.add_argument("--backup", help="save each file here before deleting")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--min-left", type=int, default=0, help="refuse if fewer manifests would remain")
    a = ap.parse_args()
    api = a.api.rstrip("/")

    content = json.loads(get(api, "/data"))["content"]
    man = {x["cid"]: x["manifest"] for x in content}
    name = {c: m.get("filename") or "" for c, m in man.items()}

    latest = {}
    for c, n in name.items():
        if n != "backpack-mirror.json":
            continue
        try:
            d = json.loads(get(api, f"/data/{c}"))
        except Exception as e:
            print(f"can't read mirror list {c}: {e}; keeping it", file=sys.stderr)
            latest.setdefault(("?", c), (0, c, []))
            continue
        k = d.get("key")
        if k and (k not in latest or d["seq"] > latest[k][0]):
            latest[k] = (d["seq"], c, d.get("cids", []))
    keep = set()
    for k, (seq, c, cids) in latest.items():
        keep.add(c); keep.update(cids)
        print(f"repo {str(k)[:12]}: mirror seq {seq}, {len(cids)} CIDs")
    if not latest:
        sys.exit("no mirror lists on the node: refusing (nothing tells which files are current)")
    for pat in a.repos:
        for rj in glob.glob(os.path.expanduser(pat)):
            keep.update(CID.findall(open(rj).read()))

    drop = [c for c, n in name.items() if BP.match(n) and c not in keep]
    left = len(man) - len(drop)
    print(f"{len(man)} manifests; deleting {len(drop)} ({sum(man[c]['datasetSize'] for c in drop)/1e6:.0f} MB); {left} left")
    if left < a.min_left:
        sys.exit(f"would leave {left} < --min-left {a.min_left}: refusing")
    if not a.apply:
        for c in drop:
            print("  would delete", c, name[c])
        return
    if a.backup:
        os.makedirs(a.backup, exist_ok=True)
        json.dump([{"cid": c, "manifest": man[c]} for c in drop], open(os.path.join(a.backup, "manifests.json"), "w"))
    failed = 0
    for c in drop:
        try:
            if a.backup:
                p = os.path.join(a.backup, c)
                if not (os.path.exists(p) and os.path.getsize(p) == man[c]["datasetSize"]):
                    open(p, "wb").write(get(api, f"/data/{c}", timeout=600))
                if os.path.getsize(p) != man[c]["datasetSize"]:
                    raise RuntimeError("backup size mismatch")
            req = urllib.request.Request(api + f"/data/{c}", method="DELETE")
            urllib.request.urlopen(req, timeout=60).read()
        except Exception as e:
            failed += 1
            print(f"  {c} {name[c]}: {e}", file=sys.stderr)
    print(f"deleted {len(drop) - failed}, failed {failed}")


if __name__ == "__main__":
    main()
