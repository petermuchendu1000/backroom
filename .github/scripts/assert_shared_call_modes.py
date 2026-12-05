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
    return 0


if __name__ == "__main__":
    sys.exit(main())
