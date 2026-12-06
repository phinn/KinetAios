#!/usr/bin/env python3
"""winget #475205 终态 + 最近评论"""
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

def api(url):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

d = api("https://api.github.com/repos/microsoft/winget-pkgs/pulls/475205")
print("state:", d["state"], "| merged:", d.get("merged"), "| merged_at:", d.get("merged_at"))
print("closed_at:", d.get("closed_at"), "| labels:", [l["name"] for l in d.get("labels",[])])
print("mergeable_state:", d.get("mergeable_state"), "| head:", d["head"]["sha"][:10])
print()
cs = api("https://api.github.com/repos/microsoft/winget-pkgs/issues/475205/comments?per_page=100")
recent = [c for c in cs if c["created_at"] >= "2026-11-10"]
print(f"11-10 之后评论 {len(recent)} 条(总共 {len(cs)}):")
for c in recent[-8:]:
    body = (c.get("body") or "").replace("\n", " ")[:150]
    print(f"  {c['created_at'][:16]} {c['user']['login']:<40} {body}")
