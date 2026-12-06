#!/usr/bin/env python3
"""winget #475205 30 天 inactivity 防关闭 bump"""
import json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

body = """Friendly ping to keep this in the review queue — the three manifests are unchanged since validation passed on 2026-11-09 (`Azure-Pipeline-Passed` / `Validation-Completed` / `New-Package` all green). Could a maintainer take a look when the queue allows? Thank you!"""

req = urllib.request.Request(
    "https://api.github.com/repos/microsoft/winget-pkgs/issues/475205/comments",
    data=json.dumps({"body": body}).encode(),
    headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=60) as r:
    d = json.load(r)
print("comment posted:", d.get("html_url"))
