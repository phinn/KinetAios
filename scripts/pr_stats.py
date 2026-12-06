#!/usr/bin/env python3
"""精确统计 + 与 tracker 基线对比"""
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

def api(url):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

prs, page = [], 1
while True:
    d = api(f"https://api.github.com/search/issues?q=author:phinn+type:pr&per_page=100&page={page}")
    items = d.get("items", [])
    prs.extend(items)
    if len(items) < 100 or page >= 5:
        break
    page += 1

from collections import Counter
states = Counter(p["state"] for p in prs)
merged_n = 0
for p in prs:
    if p["state"] == "closed":
        repo = p["repository_url"].split("repos/")[-1]
        try:
            d2 = api(f"https://api.github.com/repos/{repo}/pulls/{p['number']}")
            if d2.get("merged"):
                merged_n += 1
        except Exception:
            pass

closed_n = states["closed"] - merged_n
print(f"total={len(prs)}  open={states['open']}  merged={merged_n}  closed(被拒/弃)={closed_n}")
print()
print("── 全部 open ──")
for p in sorted([p for p in prs if p["state"]=="open"], key=lambda x: x.get("updated_at",""), reverse=True):
    repo = p["repository_url"].split("repos/")[-1]
    print(f"  {p.get('updated_at','')[:10]}  #{p['number']:<7} {repo:<45} 💬{p.get('comments',0)}  {p['title'][:42]}")
