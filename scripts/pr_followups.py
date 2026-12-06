#!/usr/bin/env python3
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

def api(url):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

# 1) indiedeveloper #6 终态
d = api("https://api.github.com/repos/indiedeveloper-org/awesome-indie-developers/pulls/6")
print("indiedeveloper #6:", d["state"], "| merged:", d.get("merged"), "| merged_at:", d.get("merged_at"))

# 2) punkpeye #14667 的 11-09 之后评论
cs = api("https://api.github.com/repos/punkpeye/awesome-mcp-servers/issues/14667/comments?per_page=100")
print(f"\npunkpeye #14667 共 {len(cs)} 条评论,11-09 之后:")
for c in cs:
    if c["created_at"] >= "2026-11-09":
        body = (c.get("body") or "").replace("\n", " ")[:180]
        print(f"  {c['created_at'][:16]} {c['user']['login']:<30} {body}")

# 3) hol-guard intake issue #8285 现状
try:
    i = api("https://api.github.com/repos/hashgraph-online/hol-guard/issues/8285")
    print(f"\nhol-guard intake #8285: state={i['state']} | {i['title'][:60]}")
    ics = api("https://api.github.com/repos/hashgraph-online/hol-guard/issues/8285/comments?per_page=20")
    for c in ics[-3:]:
        body = (c.get("body") or "").replace("\n", " ")[:150]
        print(f"  {c['created_at'][:16]} {c['user']['login']:<25} {body}")
except Exception as e:
    print("\nhol-guard #8285:", e)
