#!/usr/bin/env python3
"""Contents API 更新 phinn/KinetAios README(加 Glama badge),用户已授权"""
import base64, json, subprocess, urllib.request

cred = subprocess.run(["git","credential","fill"], input="protocol=https\nhost=github.com\n\n", capture_output=True, text=True).stdout
T = [l.split("=",1)[1] for l in cred.splitlines() if l.startswith("password=")][0]

REPO = "phinn/KinetAios"
PATH = "README.md"
BADGE = '[![phinn/KinetAios MCP server](https://glama.ai/mcp/servers/phinn/KinetAios/badges/score.svg)](https://glama.ai/mcp/servers/phinn/KinetAios)'
ANCHOR = '[![Mac App Store](https://img.shields.io/badge/Download_on_the-Mac_App_Store-007AFF)](https://apps.apple.com/app/id6809450051)'

def api(url, method="GET", data=None):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {T}", "Accept": "application/vnd.github+json", "User-Agent": "phinn"}, method=method)
    if data:
        req.data = json.dumps(data).encode()
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

d = api(f"https://api.github.com/repos/{REPO}/contents/{PATH}?ref=main")
sha = d["sha"]
content = base64.b64decode(d["content"]).decode("utf-8")

if "glama.ai/mcp/servers/phinn" in content:
    print("badge 已存在,跳过")
else:
    assert ANCHOR in content, "anchor 行未找到,README 结构变了"
    new = content.replace(ANCHOR, ANCHOR + "\n" + BADGE, 1)
    r = api(f"https://api.github.com/repos/{REPO}/contents/{PATH}", "PUT", {
        "message": "docs: add Glama MCP server score badge (backlink for punkpeye/awesome-mcp-servers#14667)",
        "content": base64.b64encode(new.encode("utf-8")).decode(),
        "sha": sha,
    })
    print("README updated:", r["commit"]["sha"][:10], r["content"]["html_url"])
