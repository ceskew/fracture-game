#!/bin/bash
cd "$(dirname "$0")"
exec /usr/bin/env python3 - "$PWD" "$@" << 'PYEOF'
import os
import re
import sys
import time
import glob
import shutil
import select
import subprocess

PROJECT_DIR = os.path.abspath(sys.argv[1])
DEST_DIR = os.path.join(PROJECT_DIR, "assets", "portraits")
ICONS_DIR = os.path.join(PROJECT_DIR, "assets", "icons")
os.makedirs(DEST_DIR, exist_ok=True)
os.makedirs(ICONS_DIR, exist_ok=True)

SELF_TEST = "--self-test" in sys.argv[2:]

SLOTS = [
    ("vanguard",          "Vanguard — Fresh (>66% HP)"),
    ("striker",           "Striker  — Fresh (>66% HP)"),
    ("arcanist",          "Arcanist — Fresh (>66% HP)"),
    ("catalyst",          "Catalyst — Fresh (>66% HP)"),
    ("saboteur",          "Saboteur — Fresh (>66% HP)"),
    ("vanguard_bloodied", "Vanguard — Bloodied (34%–66% HP)"),
    ("striker_bloodied",  "Striker  — Bloodied (34%–66% HP)"),
    ("arcanist_bloodied", "Arcanist — Bloodied (34%–66% HP)"),
    ("catalyst_bloodied", "Catalyst — Bloodied (34%–66% HP)"),
    ("saboteur_bloodied", "Saboteur — Bloodied (34%–66% HP)"),
    ("vanguard_critical", "Vanguard — Critical (<=33% HP)"),
    ("striker_critical",  "Striker  — Critical (<=33% HP)"),
    ("arcanist_critical", "Arcanist — Critical (<=33% HP)"),
    ("catalyst_critical", "Catalyst — Critical (<=33% HP)"),
    ("saboteur_critical", "Saboteur — Critical (<=33% HP)"),
]

# Exact IDs from the 15 generated FRACTURE v5.0 portraits in chat
EXACT_CHAT_IDS = {
    "9704303864333464151":  "vanguard",
    "1563628813139531909":  "striker",
    "15597278763959147044": "arcanist",
    "9202299971036614044":  "catalyst",
    "17912139286864297596": "saboteur",
    "4482146102706999072":  "vanguard_bloodied",
    "3251100987290516775":  "striker_bloodied",
    "10228760769585288821": "arcanist_bloodied",
    "7547464052789503314":  "catalyst_bloodied",
    "4717188421622766105":  "saboteur_bloodied",
    "9292077895568146117":  "vanguard_critical",
    "326477884760733538":   "striker_critical",
    "16144136335101043651": "arcanist_critical",
    "6697028793247575264":  "catalyst_critical",
    "15228624562252849759": "saboteur_critical",
}

# Painted FRACTURE iOS Home Screen App Icon ID from chat
ICON_CHAT_IDS = {"504690960722568458"}

VALID_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
ROLES = ["vanguard", "striker", "arcanist", "catalyst", "saboteur"]


def normalize_ext(ext: str) -> str:
    ext = ext.lower()
    return ".jpg" if ext == ".jpeg" else ext


def is_ready_image(path: str) -> bool:
    name = os.path.basename(path)
    if name.startswith("."):
        return False
    _, ext = os.path.splitext(name)
    if ext.lower() not in VALID_EXTS:
        return False
    try:
        st = os.stat(path)
        return os.path.isfile(path) and st.st_size > 1024
    except OSError:
        return False


def match_slot_from_filename(filename: str):
    stem, ext = os.path.splitext(os.path.basename(filename))
    if ext.lower() not in VALID_EXTS:
        return None
    for chat_id, slot in EXACT_CHAT_IDS.items():
        if chat_id in stem:
            return slot
    low = stem.lower()
    matched_roles = [r for r in ROLES if r in low]
    if len(matched_roles) != 1:
        return None
    role = matched_roles[0]
    if any(k in low for k in ("critical", "_crit", "-crit", " crit", "awaken", "last stand", "glass edge", "martyr", "deadman")):
        return f"{role}_critical"
    if any(k in low for k in ("bloodied", "bloody", "damaged", "_mid", "-mid")):
        return f"{role}_bloodied"
    return role


def is_icon_filename(filename: str) -> bool:
    stem, ext = os.path.splitext(os.path.basename(filename))
    if ext.lower() not in VALID_EXTS:
        return False
    for cid in ICON_CHAT_IDS:
        if cid in stem:
            return True
    low = stem.lower()
    return any(k in low for k in ("fracture_icon", "fracture-icon", "app_icon", "app-icon", "homescreen_icon"))


def install_app_icon_suite(src_path: str) -> bool:
    sips_bin = "/usr/bin/sips"
    if not os.path.isfile(sips_bin):
        return False
    targets = [
        ("apple-touch-icon.png", 180),
        ("icon-192.png", 192),
        ("icon-512.png", 512),
        ("favicon-32.png", 32),
    ]
    ok = True
    for out_name, sz in targets:
        out_p = os.path.join(ICONS_DIR, out_name)
        res = subprocess.run(
            [sips_bin, "-s", "format", "png", "-z", str(sz), str(sz), src_path, "--out", out_p],
            capture_output=True, text=True
        )
        if res.returncode != 0:
            ok = False
    return ok


def existing_slot_file(slot: str):
    for ext in (".png", ".webp", ".jpg"):
        p = os.path.join(DEST_DIR, f"{slot}{ext}")
        if os.path.isfile(p) and os.path.getsize(p) > 512:
            return p
    return None


def install_to_slot(src_path: str, slot: str) -> str:
    _, raw_ext = os.path.splitext(src_path)
    ext = normalize_ext(raw_ext)
    if ext not in (".jpg", ".png", ".webp"):
        ext = ".jpg"
    # Wait briefly if browser is still flushing bytes
    try:
        s1 = os.path.getsize(src_path)
        time.sleep(0.12)
        s2 = os.path.getsize(src_path)
        if s2 != s1:
            time.sleep(0.25)
    except OSError:
        pass
    # Clear older conflicting extensions for the same slot so FRACTURE loads the latest
    for other_ext in (".png", ".webp", ".jpg"):
        old_p = os.path.join(DEST_DIR, f"{slot}{other_ext}")
        if os.path.isfile(old_p) and os.path.abspath(old_p) != os.path.abspath(src_path):
            try:
                os.remove(old_p)
            except OSError:
                pass
    dest_path = os.path.join(DEST_DIR, f"{slot}{ext}")
    if os.path.abspath(src_path) != os.path.abspath(dest_path):
        shutil.copy2(src_path, dest_path)
    return dest_path


def scan_and_auto_import(search_dirs):
    candidates = {}
    best_icon = None
    for d in search_dirs:
        if not os.path.isdir(d):
            continue
        try:
            entries = [os.path.join(d, f) for f in os.listdir(d)]
        except OSError:
            continue
        for p in entries:
            if not is_ready_image(p):
                continue
            mtime = os.path.getmtime(p)
            if is_icon_filename(p):
                if best_icon is None or mtime > best_icon[0]:
                    best_icon = (mtime, p)
                continue
            slot = match_slot_from_filename(p)
            if not slot:
                continue
            if slot not in candidates or mtime > candidates[slot][0]:
                candidates[slot] = (mtime, p)

    imported = []
    if best_icon:
        marker = os.path.join(ICONS_DIR, ".imported_icon_source")
        src_sig = f"{os.path.basename(best_icon[1])}:{os.path.getsize(best_icon[1])}"
        prev_sig = open(marker).read().strip() if os.path.isfile(marker) else ""
        if src_sig != prev_sig and install_app_icon_suite(best_icon[1]):
            with open(marker, "w") as mf:
                mf.write(src_sig)
            imported.append(("app_icon", os.path.basename(best_icon[1]), "icons/apple-touch-icon.png (+192/512/32)"))

    for slot, (_, src_p) in candidates.items():
        cur = existing_slot_file(slot)
        if cur and os.path.getsize(cur) == os.path.getsize(src_p):
            continue
        out_p = install_to_slot(src_p, slot)
        imported.append((slot, os.path.basename(src_p), os.path.basename(out_p)))
    return imported


def print_board():
    print("\n================================================================")
    print("  FRACTURE v5.0 — PORTRAIT IMPORTER & LIVE DOWNLOADS WATCHER")
    print("================================================================")
    print(f"  Target folder: {DEST_DIR}\n")
    print(f"  {'ROLE':<12} {'FRESH (>66%)':<18} {'BLOODIED (34-66%)':<20} {'CRITICAL (<=33%)':<18}")
    print("  " + "-" * 68)
    found_count = 0
    for r in ROLES:
        cells = []
        for suffix in ("", "_bloodied", "_critical"):
            slot = f"{r}{suffix}"
            p = existing_slot_file(slot)
            if p:
                found_count += 1
                cells.append(f"✓ {os.path.basename(p)}")
            else:
                cells.append("· missing")
        print(f"  {r.capitalize():<12} {cells[0]:<18} {cells[1]:<20} {cells[2]:<18}")
    print("  " + "-" * 68)
    print(f"  Installed: {found_count} / 15 portrait slots\n")
    return found_count


def snapshot_downloads(dl_dir: str):
    snap = {}
    if not os.path.isdir(dl_dir):
        return snap
    try:
        for f in os.listdir(dl_dir):
            p = os.path.join(dl_dir, f)
            if is_ready_image(p):
                snap[p] = os.path.getmtime(p)
    except OSError:
        pass
    return snap


def run_self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        fake_img = os.path.join(td, "watermarked_img_9704303864333464151.jpg")
        with open(fake_img, "wb") as fh:
            fh.write(b"\xff\xd8\xff\xe0" + b"0" * 2048)
        assert match_slot_from_filename(fake_img) == "vanguard"
        assert match_slot_from_filename("Striker - Critical Awakening.png") == "striker_critical"
        assert match_slot_from_filename("catalyst_bloodied (1).webp") == "catalyst_bloodied"
        assert is_icon_filename("watermarked_img_504690960722568458.jpg") is True
        print("SELF-TEST PASSED: Portrait slots + FRACTURE iOS icon ID matcher verified.")
    return 0


def maybe_git_commit():
    try:
        st = subprocess.run(
            ["git", "status", "--porcelain", "assets/portraits"],
            cwd=PROJECT_DIR, capture_output=True, text=True
        )
        if not st.stdout.strip():
            return
        ans = input("\nStage & commit imported portraits to git so 'Push to GitHub.command' deploys them? [Y/n]: ").strip().lower()
        if ans in ("", "y", "yes"):
            subprocess.run(["git", "add", "assets/portraits"], cwd=PROJECT_DIR, check=False)
            subprocess.run(
                ["git", "commit", "-m", "Add custom painted Role portraits to assets/portraits"],
                cwd=PROJECT_DIR, check=False
            )
            print("✓ Committed to main! Double-click 'Push to GitHub.command' anytime to deploy live.")
    except Exception:
        pass


def main():
    if SELF_TEST:
        return run_self_test()

    home = os.path.expanduser("~")
    dl_dir = os.path.join(home, "Downloads")
    desktop_dir = os.path.join(home, "Desktop")
    search_dirs = [dl_dir, desktop_dir, PROJECT_DIR]

    imported = scan_and_auto_import(search_dirs)
    if imported:
        print("\n✨ Auto-detected & imported saved portraits:")
        for slot, src_name, dst_name in imported:
            print(f"   • {src_name}  -->  assets/portraits/{dst_name}")

    count = print_board()
    missing = [(slot, label) for slot, label in SLOTS if not existing_slot_file(slot)]

    if not missing:
        print("🎉 All 15 Fresh, Bloodied, and Critical Role portraits are installed!")
        maybe_git_commit()
        input("\nPress Enter to close...")
        return 0

    print("HOW TO FILL REMAINING SLOTS AUTOMATICALLY:")
    print("  • Guided Live Watch is now watching your ~/Downloads folder!")
    print("  • Right-click (or click Download on) the requested portrait in chat -> Save to Downloads.")
    print("    Even if the browser names it 'unnamed.jpg' or 'Gemini_Generated_Image...',")
    print("    this script will grab it the instant it lands and rename it to the active slot!")
    print("  • Or type 's' + Enter to skip a slot, 'r' + Enter to re-scan, or 'q' + Enter to finish.\n")

    baseline = snapshot_downloads(dl_dir)
    idx = 0
    while idx < len(missing):
        slot, label = missing[idx]
        if existing_slot_file(slot):
            idx += 1
            continue
        print(f"👉 [{idx + 1}/{len(missing)}] Waiting in ~/Downloads for: {label}  (assets/portraits/{slot}.jpg)")
        print("   (Save image to Downloads now, drag a file path here + Enter, or [s]kip / [q]uit): ", end="", flush=True)

        while True:
            # Check for newly saved image in ~/Downloads every 0.35s
            cur_snap = snapshot_downloads(dl_dir)
            new_files = [
                p for p, mt in cur_snap.items()
                if p not in baseline or mt > baseline[p] + 0.01
            ]
            if new_files:
                new_files.sort(key=lambda p: cur_snap[p])
                picked = new_files[-1]
                baseline = cur_snap
                auto_slot = match_slot_from_filename(picked) or slot
                out_p = install_to_slot(picked, auto_slot)
                print(f"\n   ✓ Captured '{os.path.basename(picked)}' -> assets/portraits/{os.path.basename(out_p)}!")
                if auto_slot == slot:
                    idx += 1
                break

            # Non-blocking check for keyboard commands or dragged file paths
            rlist, _, _ = select.select([sys.stdin], [], [], 0.35)
            if rlist:
                line = sys.stdin.readline().strip()
                unquoted = line.strip("'\"").replace("\\ ", " ")
                if line.lower() in ("q", "quit", "exit"):
                    idx = len(missing)
                    break
                if line.lower() in ("s", "skip", "n", "next"):
                    print("   ↷ Skipped.")
                    idx += 1
                    break
                if line.lower() in ("r", "rescan"):
                    extra = scan_and_auto_import(search_dirs)
                    for _, s_nm, d_nm in extra:
                        print(f"   ✓ Imported {s_nm} -> assets/portraits/{d_nm}")
                    baseline = snapshot_downloads(dl_dir)
                    break
                if unquoted and is_ready_image(unquoted):
                    out_p = install_to_slot(unquoted, slot)
                    print(f"   ✓ Imported dragged file -> assets/portraits/{os.path.basename(out_p)}!")
                    baseline = snapshot_downloads(dl_dir)
                    idx += 1
                    break
                print("   (Save image to Downloads, drag an image file, or type 's' to skip / 'q' to finish): ", end="", flush=True)

    print_board()
    maybe_git_commit()
    input("\nDone! Refresh or open FRACTURE.html to see your portraits live. Press Enter to close...")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
PYEOF
