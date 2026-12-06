#!/usr/bin/env python3
"""punkpeye #14667:回应两条 triage(Glama 评分已设置 + 回链 badge 已加)"""
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

body = """Both checklist items are now addressed:

- **Glama scores**: already evaluated and claimed — [glama.ai/mcp/servers/phinn/kinetaios](https://glama.ai/mcp/servers/phinn/kinetaios) (maintenance rated B, badge shows "claimed by its maintainer").
- **Backlink**: the score badge is now in the repo README ([phinn/KinetAios@main](https://github.com/phinn/KinetAios/blob/main/README.md), commit e510af1), linking back to the Glama listing.

Ready for re-review whenever the queue allows. Thanks!"""

req = urllib.request.Request(
    "https://api.github.com/repos/punkpeye/awesome-mcp-servers/issues/14667/comments",
    data=json.dumps({"body": body}).encode(),
    headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=60) as r:
    d = json.load(r)
print("comment posted:", d.get("html_url"))
