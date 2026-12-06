#!/usr/bin/env python3
"""The Go server and the Android app must spell the call modes identically.

Quiet Mode is one string on the wire. The server writes it into the share, the
preview and both matchMade payloads; the app reads it to decide whether to open a
microphone or a keyboard. The two sides compare it as a string and nothing else.

A mismatch does not fail loudly. The app sends mode "text", the server does not
recognise it, NormalizeCallMode turns it into voice — exactly as designed, because
that is how clients released before Quiet Mode are handled — and the person who
asked for a silent call gets a live microphone in whatever room they are sitting in.
No error, no log worth reading, and the only symptom is on the phone of someone who
chose Quiet Mode because they could not speak.

This is the third such pair in this repository. The JWT default and the TURN secret
both shipped out of step, both failed silently, and both now have a guard beside this
one. A comment asking the next person to keep two languages in step is not a
mechanism.

Exits non-zero, naming what disagrees.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

GO_MODELS = "backend/ws-signaling/internal/models/messages.go"
KT_CLIENT = "app/src/main/java/com/ongero/app/data/network/SignalingClient.kt"
GO_FCM = "backend/ws-signaling/internal/fcm/fcm.go"

# The modes that must exist on both sides, by the name each language gives them.
#   logical name -> (Go constant, Kotlin enum constant)
MODES = {
    "voice": ("CallModeVoice", "VOICE"),
    "text": ("CallModeText", "TEXT"),
}


def read(rel):
    path = ROOT / rel
    if not path.is_file():
        sys.exit(f"FAIL: {rel} does not exist. Was it moved?")
    return path.read_text(encoding="utf-8")


def go_modes(source):
    """{Go constant: wire string} from `CallModeVoice CallMode = "voice"`."""
    pattern = r'^\s*(CallMode\w+)\s+CallMode\s*=\s*"([^"]*)"'
    return dict(re.findall(pattern, source, re.MULTILINE))


def kotlin_modes(source):
    """{enum constant: wire string} from `VOICE("voice"),` inside enum CallMode."""
    body = re.search(
        r"enum\s+class\s+CallMode\s*\([^)]*\)\s*\{(.*?)\n\s*companion\s+object",
        source,
        re.DOTALL,
    )
    if not body:
        sys.exit(
            f"FAIL: could not find `enum class CallMode` in {KT_CLIENT}.\n"
            "       If it was renamed or restructured, update this guard too —\n"
            "       do not delete it."
        )
    return dict(re.findall(r'^\s*(\w+)\("([^"]*)"\)', body.group(1), re.MULTILINE))


def go_titles(source):
    """{mode: title} from SendIncomingPreview's `title :=` / `title =` lines."""
    body = re.search(
        r"func \(c \*FCMClient\) SendIncomingPreview\(.*?\n\}", source, re.DOTALL
    )
    if not body:
        sys.exit(
            f"FAIL: could not find SendIncomingPreview in {GO_FCM}.\n"
            "       If it was renamed, update this guard too — do not delete it."
        )
    text = body.group(0)
    titles = {}
    default = re.search(r'title\s*:=\s*"([^"]*)"', text)
    if default:
        titles["voice"] = default.group(1)
    # `if mode == "text" { title = "..." }`
    for mode, title in re.findall(
        r'if\s+mode\s*==\s*"([^"]*)"\s*\{\s*\n\s*title\s*=\s*"([^"]*)"', text
    ):
        titles[mode] = title
    return titles


def kotlin_titles(source):
    """{enum constant lowercased: title} from CallMode.incomingTitle's when-branches."""
    body = re.search(
        r"val\s+incomingTitle\s*:\s*String\s*\n?\s*get\(\)\s*=\s*when\s*\(this\)\s*\{(.*?)\n\s*\}",
        source,
        re.DOTALL,
    )
    if not body:
        sys.exit(
            f"FAIL: could not find CallMode.incomingTitle in {KT_CLIENT}.\n"
            "       This is the single definition of the listener-facing title.\n"
            "       If it moved, update this guard too — do not delete it."
        )
    return {
        name.lower(): title
        for name, title in re.findall(r'(\w+)\s*->\s*"([^"]*)"', body.group(1))
    }


def main():
    go = go_modes(read(GO_MODELS))
    kt = kotlin_modes(read(KT_CLIENT))

    problems = []

    for logical, (go_name, kt_name) in MODES.items():
        go_value = go.get(go_name)
        kt_value = kt.get(kt_name)

        if go_value is None:
            problems.append(f"{GO_MODELS}: {go_name} is missing")
        if kt_value is None:
            problems.append(f"{KT_CLIENT}: CallMode.{kt_name} is missing")
        if go_value is None or kt_value is None:
            continue

        if go_value != kt_value:
            problems.append(
                f"mode '{logical}' disagrees:\n"
                f"    {GO_MODELS}: {go_name} = {go_value!r}\n"
                f"    {KT_CLIENT}: CallMode.{kt_name} = {kt_value!r}"
            )
        elif go_value != logical:
            # Both sides agree but on something unexpected. Not fatal to the call,
            # but it means this guard's own table is stale and would stop catching
            # the thing it exists to catch.
            problems.append(
                f"mode '{logical}' is spelled {go_value!r} on both sides; "
                f"update MODES in this script so it keeps guarding the right value"
            )

    # A mode added on one side only is just as broken as one spelled differently,
    # and is the likelier mistake: someone adds "video" to the server and the app
    # silently treats every video call as voice.
    extra_go = set(go.values()) - set(MODES)
    extra_kt = set(kt.values()) - set(MODES)
    if extra_go != extra_kt:
        problems.append(
            f"the two sides know about different modes:\n"
            f"    only in Go:      {sorted(extra_go - extra_kt) or '(none)'}\n"
            f"    only in Kotlin:  {sorted(extra_kt - extra_go) or '(none)'}\n"
            f"    If a mode was added, add it to both and to MODES in this script."
        )

    # The listener-facing title is the other string these two languages must agree
    # on, and it has already drifted once: the server learned to say "Someone wants
    # to chat" for a text share while three places on the phone — both notification
    # builders and the in-app dialog — still said "Someone wants to talk". The push
    # is what a locked phone shows, so the drift was invisible in the app.
    go_t = go_titles(read(GO_FCM))
    kt_t = kotlin_titles(read(KT_CLIENT))

    for logical in MODES:
        g, k = go_t.get(logical), kt_t.get(logical)
        if g is None:
            problems.append(f"{GO_FCM}: no push title for mode '{logical}'")
        if k is None:
            problems.append(f"{KT_CLIENT}: CallMode.incomingTitle has no branch for '{logical}'")
        if g is not None and k is not None and g != k:
            problems.append(
                f"the listener-facing title for '{logical}' disagrees:\n"
                f"    {GO_FCM} (lock screen): {g!r}\n"
                f"    {KT_CLIENT} (in app):    {k!r}\n"
                f"    These are the same moment seen from two places."
            )

    if problems:
        print("FAIL: the call modes are not shared between the server and the app.\n")
        for p in problems:
            print(f"  - {p}")
        print(
            "\nA mode the two sides spell differently is read as unrecognised and "
            "becomes a voice call,\nwhich opens a microphone for someone who asked "
            "for silence."
        )
        return 1

    agreed = ", ".join(f"{k}={go[v[0]]!r}" for k, v in sorted(MODES.items()))
    print(f"OK: the server and the app agree on every call mode ({agreed}).")
    titles = ", ".join(f"{k}={go_t[k]!r}" for k in sorted(MODES) if k in go_t)
    print(f"OK: and on every listener-facing title ({titles}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
