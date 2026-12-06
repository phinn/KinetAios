#!/usr/bin/env python3
"""状态翻转的 PR:查 merged 还是 rejected,最后一条评论"""
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

def api(url):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

targets = [
    ("FlorianBruniaux/claude-code-ultimate-guide", 102),
    ("FlorianBruniaux/claude-code-ultimate-guide", 100),
    ("Shubhamsaboo/awesome-llm-apps", 1293),
    ("Shubhamsaboo/awesome-llm-apps", 1286),
    ("hashgraph-online/hol-guard", 8135),
    ("getagentseal/codeburn", 1538),
    ("getagentseal/codeburn", 1540),
]
for repo, num in targets:
    d = api(f"https://api.github.com/repos/{repo}/pulls/{num}")
    merged = d.get("merged")
    closed_at = (d.get("closed_at") or "")[:10]
    cs = api(f"https://api.github.com/repos/{repo}/issues/{num}/comments?per_page=100")
    last = ""
    if cs:
        lc = cs[-1]
        last = f"{lc['user']['login']}: " + (lc.get("body") or "").replace("\n"," ")[:100]
    else:
        # 没评论时看关闭事件是谁关的
        ev = api(f"https://api.github.com/repos/{repo}/issues/{num}/events?per_page=100")
        closers = [e for e in ev if e.get("event")=="closed"]
        if closers:
            last = f"(closed by {closers[-1]['actor']['login']}, no comments)"
    tag = "✅ MERGED" if merged else "❌ closed"
    print(f"{repo}#{num} [{tag}] closed_at={closed_at}")
    if last:
        print(f"    {last}")
    print()
