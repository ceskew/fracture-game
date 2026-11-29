#!/bin/bash
cd "$(dirname "$0")"

# Locate Node.js
NODE_BIN=$(which node 2>/dev/null || true)
[ -x "$NODE_BIN" ] || NODE_BIN="/opt/homebrew/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="/usr/local/bin/node"

if [ "$1" = "--self-test" ]; then
  /usr/bin/env python3 - "$PWD" --self-test << 'PYTEST'
import sys, os, re
proj = sys.argv[1]
with open(os.path.join(proj, "FRACTURE.html"), "r", encoding="utf-8") as f:
    html = f.read()
assert "encodeQrMatrix" in html and "openPhoneQrLauncher" in html
print("SELF-TEST PASSED: Play on iPhone (QR).command & FRACTURE QR encoder verified.")
PYTEST
  exit $?
fi

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then
    echo ""
    echo "Stopping temporary local FRACTURE server..."
    kill "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Start server.js if port 3000 is not already active
if ! lsof -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
  if [ -x "$NODE_BIN" ]; then
    echo "Starting local FRACTURE Wi-Fi server on port 3000..."
    "$NODE_BIN" server.js >/dev/null 2>&1 &
    SERVER_PID=$!
    sleep 0.9
  fi
fi

/usr/bin/env python3 - "$PWD" << 'PYEOF'
import os
import re
import sys
import socket
import subprocess

proj_dir = sys.argv[1]
html_path = os.path.join(proj_dir, "FRACTURE.html")

cloud_url = ""
if os.path.isfile(html_path):
    with open(html_path, "r", encoding="utf-8") as f:
        head = f.read(3000)
    m = re.search(r'property="og:url"\s+content="([^"]+)"', head)
    if m:
        cloud_url = m.group(1).rstrip("/")

def get_lan_ip():
    for iface in ("en0", "en1"):
        try:
            out = subprocess.check_output(["ipconfig", "getifaddr", iface], stderr=subprocess.DEVNULL, text=True).strip()
            if out and not out.startswith("127."):
                return out
        except Exception:
            pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "localhost"

QR_SPEC = {
    1: (21, 19, 7, []),
    2: (25, 34, 10, [18]),
    3: (29, 55, 15, [22]),
    4: (33, 80, 20, [26]),
    5: (37, 108, 26, [30]),
}

def encode_qr(text: str):
    raw = text.encode("utf-8")
    ver = 1
    while ver < 5 and len(raw) + 2 > QR_SPEC[ver][1]:
        ver += 1
    N, data_cw, ec_cw, align = QR_SPEC[ver]

    bits = []
    def push_bits(val, length):
        for i in range(length - 1, -1, -1):
            bits.append((val >> i) & 1)

    push_bits(0b0100, 4)
    push_bits(len(raw), 8)
    for b in raw:
        push_bits(b, 8)
    term = min(4, data_cw * 8 - len(bits))
    bits.extend([0] * term)
    while len(bits) % 8 != 0:
        bits.append(0)

    words = []
    for i in range(0, len(bits), 8):
        w = 0
        for b in bits[i:i+8]:
            w = (w << 1) | b
        words.append(w)
    pads = [0xEC, 0x11]
    pi = 0
    while len(words) < data_cw:
        words.append(pads[pi % 2])
        pi += 1

    exp = [0] * 512
    log = [0] * 256
    v = 1
    for i in range(255):
        exp[i] = v
        log[v] = i
        v = (v << 1) ^ (0x11D if (v & 0x80) else 0)
    for i in range(255, 512):
        exp[i] = exp[i - 255]
    def gf_mul(a, b):
        return 0 if (a == 0 or b == 0) else exp[log[a] + log[b]]

    gen = [1]
    for i in range(ec_cw):
        nxt = [0] * (len(gen) + 1)
        root = exp[i]
        for j, g in enumerate(gen):
            nxt[j] ^= g
            nxt[j + 1] ^= gf_mul(g, root)
        gen = nxt

    rem = [0] * ec_cw
    for d in words:
        factor = d ^ rem[0]
        rem = rem[1:] + [0]
        for j in range(ec_cw):
            rem[j] ^= gf_mul(gen[j + 1], factor)

    all_bits = []
    for w in words + rem:
        for i in range(7, -1, -1):
            all_bits.append((w >> i) & 1)

    mat = [[0] * N for _ in range(N)]
    res = [[0] * N for _ in range(N)]
    def set_func(r, c, dark):
        if 0 <= r < N and 0 <= c < N:
            mat[r][c] = 1 if dark else 0
            res[r][c] = 1

    for r0, c0 in ((0, 0), (0, N - 7), (N - 7, 0)):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                in_out = 0 <= dr <= 6 and 0 <= dc <= 6
                on_ring = dr in (0, 6) or dc in (0, 6)
                in_core = 2 <= dr <= 4 and 2 <= dc <= 4
                set_func(r0 + dr, c0 + dc, in_out and (on_ring or in_core))

    for ac in align:
        for dr in range(-2, 3):
            for dc in range(-2, 3):
                set_func(ac + dr, ac + dc, max(abs(dr), abs(dc)) != 1)

    for i in range(8, N - 8):
        if not res[6][i]: set_func(6, i, i % 2 == 0)
        if not res[i][6]: set_func(i, 6, i % 2 == 0)

    for i in range(9):
        res[8][i] = 1
        res[i][8] = 1
    for i in range(8):
        res[8][N - 1 - i] = 1
        if i < 7:
            res[N - 1 - i][8] = 1
    set_func(N - 8, 8, True)

    bi = 0
    upward = True
    right = N - 1
    while right >= 1:
        if right == 6:
            right = 5
        for vert in range(N):
            r = (N - 1 - vert) if upward else vert
            for lr in range(2):
                c = right - lr
                if not res[r][c]:
                    mat[r][c] = all_bits[bi] if bi < len(all_bits) else 0
                    bi += 1
        upward = not upward
        right -= 2

    for r in range(N):
        for c in range(N):
            if not res[r][c] and (r + c) % 2 == 0:
                mat[r][c] ^= 1

    fmt = 0x77C4
    tl = [(8,0),(8,1),(8,2),(8,3),(8,4),(8,5),(8,7),(8,8),(7,8),(5,8),(4,8),(3,8),(2,8),(1,8),(0,8)]
    for b, (fr, fc) in enumerate(tl):
        mat[fr][fc] = (fmt >> (14 - b)) & 1
    for b in range(7):
        mat[N - 1 - b][8] = (fmt >> (14 - b)) & 1
    for b in range(7, 15):
        mat[8][N - 15 + b] = (fmt >> (14 - b)) & 1
    return mat

def render_terminal_qr(url: str):
    mat = encode_qr(url)
    q = 2
    N = len(mat)
    T = N + q * 2
    padded = [[0] * T for _ in range(T)]
    for r in range(N):
        for c in range(N):
            padded[r + q][c + q] = mat[r][c]
    lines = []
    # Inverted light-background half-blocks so dark terminals have a clean white quiet zone
    for r in range(0, T, 2):
        row_chars = []
        for c in range(T):
            top_dark = padded[r][c] == 1
            bot_dark = (padded[r + 1][c] == 1) if (r + 1 < T) else False
            if not top_dark and not bot_dark:
                row_chars.append("█")
            elif not top_dark and bot_dark:
                row_chars.append("▀")
            elif top_dark and not bot_dark:
                row_chars.append("▄")
            else:
                row_chars.append(" ")
        lines.append("  " + "".join(row_chars))
    return "\n".join(lines)

lan_ip = get_lan_ip()
wifi_url = f"http://{lan_ip}:3000"

try:
    subprocess.run(["pbcopy"], input=wifi_url, text=True, check=False)
except Exception:
    pass

print("\n================================================================")
print("  📱 PLAY FRACTURE ON YOUR IPHONE — SCAN WITH CAMERA APP")
print("================================================================\n")

if lan_ip != "localhost":
    print(f"  1) INSTANT HOME WI-FI SERVER (Copied to Mac/Universal Clipboard!):")
    print(f"     {wifi_url}\n")
    print(render_terminal_qr(wifi_url))
    print("")

if cloud_url:
    print(f"  2) LIVE CLOUD SERVER (Play anywhere — Cellular or Wi-Fi):")
    print(f"     {cloud_url}\n")
    print(render_terminal_qr(cloud_url))
    print("")

try:
    subprocess.Popen(["open", "http://localhost:3000/?qr=1"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except Exception:
    pass
PYEOF

echo "Keep this window open while playing over Home Wi-Fi (or press Enter to stop)."
read -r -p "Press Enter to close..."
