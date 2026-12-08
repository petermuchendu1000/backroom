#!/usr/bin/env python3
"""
Generate the data-retention table from the live schema.

Owner decision D3 moved this product away from data minimisation deliberately, and
the cost the owner accepted was that every retained field must be ENUMERABLE —
"an open category cannot be published". A hand-written list satisfies that for
exactly as long as nobody adds a column.

So the list is not hand-written. Every column of every table carries a COMMENT
that begins RETAINED: or EPHEMERAL:, this script reads them out of the catalog,
and deploy/test-migrations.sh fails if the checked-in document no longer matches
what the migrations actually create. Adding a column without saying which it is
turns the migration suite red.

    python3 deploy/retention-table.py            # print to stdout
    python3 deploy/retention-table.py --check    # exit 1 if docs/ is stale

SCOPE: THE WHOLE SCHEMA, NOT A CURATED LIST.

This script used to document six conversation tables and sweep up any
RETAINED-commented column found elsewhere. That split was a scope decision taken
when only the chat feature was enumerated, and it had a measured hole: a column
in an unlisted table was invisible to the document AND to the test guarding it
unless somebody had already commented it, so the guard could only catch a
half-finished job, never a missing one.

The owner was asked whether to extend the enumeration to all 19 tables and
answered YES. 009_retention_comments.sql commented the remaining 130 columns, so
the generator now reads EVERY table in the public schema. There is no longer an
"outside the document" to fall into: a table nobody has classified into a group
below still appears, under "Other tables", and its columns are still checked.
That is the property worth keeping — coverage is structural, not a list someone
maintains.

The old second sweep is therefore gone, but what it protected is not: render()
asserts that the number of columns it emitted equals the number the catalog
returned, so a grouping bug that silently dropped a table would fail loudly
rather than publish a shorter document.

READABILITY IS A REQUIREMENT, NOT A NICETY.

195 columns in one flat list is not a document a person reads, and this one is
read by people in distress. So the output is grouped: the chat tables the
reader came for stay first and keep their own per-table sections, and the rest
of the schema follows in named groups with a contents list to jump from. The
grouping changes the order and the headings only — never which columns appear.

It reads PGHOST/PGPORT/PGUSER/PGDATABASE from the environment like every other
tool here, and shells out to psql rather than importing a driver, because psycopg
is not a dependency of this repo and a documentation generator is not a good
reason to make it one.
"""

import argparse
import os
import subprocess
import sys

# The conversation tables. Still named explicitly, for two reasons that are no
# longer about scope: they are what the reader came for, so they go first, and
# their absence is what makes a generated document dangerous (see rows()).
CORE_TABLES = [
    "conversations",
    "conversation_members",
    "conversation_outbox",
    "conversation_media",
    "report_evidence",
    "device_signing_keys",
]

# How the document is grouped. Each entry is (heading, standfirst, tables).
#
# THIS IS PRESENTATION, NOT SCOPE. Every table in the schema is rendered
# whatever this list says; a table missing from here lands in the fallback group
# below, which is why adding a table cannot quietly remove it from the document.
# Order within a group follows the order written here, then column order.
GROUPS = [
    (
        "The conversation itself",
        "The chat feature: the thread, who is in it, the messages still waiting to "
        "be delivered, the files, the evidence a report copies, and the per-device "
        "signing keys. This is where message bodies live, and it is the only place "
        "anything is EPHEMERAL.",
        CORE_TABLES,
    ),
    (
        "Your account",
        "What exists because the app was opened on this phone. `users` is one row "
        "per install; `profiles` was drawn up for accounts with names and nothing "
        "in this build ever writes to it.",
        ["users", "profiles"],
    ),
    (
        "Asking to be listened to, and the call",
        "A request to be heard, the pairing it led to, and what was said about it "
        "afterwards. Read the account-deletion wording in these tables carefully: "
        "a `shares` row is destroyed with the account, while a `calls` or "
        "`feedbacks` row is not. `boundaries` and `listener_availability` are a "
        "listener's own limits and on/off switch, and nothing in this build "
        "writes to either of them.",
        ["shares", "calls", "feedbacks", "boundaries", "listener_availability"],
    ),
    (
        "Blocking and reporting",
        "Safety records. A report is one person's account of another, it is not "
        "checked by anyone, and it outlives both accounts — only the links naming "
        "who the two people were are emptied.",
        ["reports", "blocks"],
    ),
    (
        "Paying",
        "Ordinary commercial records, kept on a different basis from everything "
        "above, and the only place in this database that holds a real phone "
        "number. These rows are deleted with the account.",
        ["payments", "subscriptions"],
    ),
    (
        "Logs, and the parts that are not about you",
        "An activity log that nothing in this build writes to, and the published "
        "list of crisis helplines, which holds no information about any person.",
        ["audit_logs", "crisis_resources"],
    ),
]

# Tables the schema has and GROUPS does not mention. Nothing lands here at this
# commit; it exists so that a new table is DOCUMENTED BY DEFAULT rather than
# dropped, and so that whoever added it sees an unhelpful heading and files it
# properly.
FALLBACK_GROUP = (
    "Other tables",
    "Tables not yet filed into a section above. They are listed in full because "
    "a retention document that omits a column is the thing D3 exists to prevent.",
)

# NOT PART OF THE PRODUCT'S SCHEMA. deploy/migrate.sh keeps its own ledger of
# which migration files it has applied, and that table is in the public schema
# like any other.
#
# It is excluded here for a reason that is about correctness, not tidiness.
# `schema_migrations` holds the FILENAME, SHA256, timestamp and adopted-flag of
# files in this repository — nothing about any person, nothing a user ever
# supplied. And it only exists in a database that migrate.sh built: applying
# backend/migrations/*.sql directly with psql, which is how the suite's fixtures
# and the instructions in 009's header do it, produces the same product schema
# with no ledger. So a generator that documented it would emit a DIFFERENT
# document depending on how the database happened to be created, and `--check`
# would be unsatisfiable against one of them.
#
# 009_retention_comments.sql deliberately does not comment it either: the table
# does not exist at the point a direct psql run reaches 009, so a COMMENT ON
# COLUMN naming it would make the migration fail.
#
# THIS IS A LIST OF ONE AND IT IS NOT AN ESCAPE HATCH. Anything else absent from
# GROUPS still appears under "Other tables" and still counts as UNDOCUMENTED, so
# the way to keep a new product table out of this document is not to add it
# here — it is to classify its columns.
NON_PRODUCT_TABLES = ["schema_migrations"]

# EVERY column of EVERY ordinary table in the public schema, bar the migration
# ledger above. One query; the grouping happens in Python, so there is no way for
# a table to be in the schema and absent from the document.
ALL_COLUMNS_QUERY = """
SELECT c.relname || '\t' || a.attname || '\t' ||
       format_type(a.atttypid, a.atttypmod) || '\t' ||
       coalesce(col_description(c.oid, a.attnum), '')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND NOT (c.relname = ANY('{%s}'::text[]))
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY c.relname, a.attnum
""" % ",".join(NON_PRODUCT_TABLES)

# Are the conversation tables there at all? Asked separately from the big query
# because the answer decides whether this script is allowed to emit anything:
# see rows().
CORE_PRESENT_QUERY = """
SELECT count(*)::text || '\t' || 'core' || '\t' || 'core' || '\t' || 'core'
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relname = ANY('{%s}'::text[])
  AND a.attnum > 0
  AND NOT a.attisdropped
""" % ",".join(CORE_TABLES)

HEADER = """<!--
  GENERATED by deploy/retention-table.py from the column comments in
  backend/migrations/. Do not edit by hand: deploy/test-migrations.sh regenerates
  it against a real database and fails if this file does not match.

  To change what this says, change the COMMENT ON COLUMN in the migration that
  owns the column — which means changing it in a NEW migration, because
  deploy/migrate.sh refuses a file whose contents moved after it was applied.
-->

# What Ongero keeps, field by field

Owner decision **D3** moved this product away from data minimisation deliberately,
and accepted one obligation in exchange: every retained field is named here. An
open category — "metadata", "usage data", "technical information" — is exactly
what this document exists instead of.

This page covers **every column of every table**, not a selection. It began as a
statement about the chat feature; the owner agreed to extend it to the whole
database, and `009_retention_comments.sql` classified the remaining 130 columns
so that it could be.

Two words do the work:

- **RETAINED** — the row outlives the message bodies it describes. Deleting your
  account removes or anonymises your link to it; it does not remove the row.
- **EPHEMERAL** — destroyed when the recipient's device confirms it has the body.
  Not kept, not backed up, not readable by us afterwards.

Several consequences are stated plainly rather than left to be inferred. Each one
was measured against a real database, not read off a column name:

1. **A stable per-device signing key makes an anonymous account linkable across
   every conversation that device has had.** That is what makes a pasted
   transcript provable, and it is what `device_signing_keys` is for.
2. **A report's evidence outlives both accounts.** One person, acting alone, can
   create a record about another that neither can remove, for 90 days.
3. **A message copied into evidence survives the deletion of the message.** The
   body is destroyed on delivery; the copy is not the same row.
4. **Deleting your account does not erase every trace of it.** Call records,
   feedback and reports survive; what is removed is the link saying which of them
   was yours. A call row keeps its times and outcome, a feedback row keeps its
   rating and up to 500 characters of free text, and a report keeps its reason
   and up to 1000 characters written about you.
5. **Two people who have deleted their accounts cannot be told apart in a call
   record.** Both are replaced by the same single placeholder identifier.
6. **If you pay, we hold your real phone number** for as long as the account
   exists. It is the one field here that could be matched to your name, and it
   is deleted when you delete your account.
7. **Three tables are empty by construction.** `profiles`, `boundaries` and
   `blocks` have no writer anywhere in this build — the settings they were drawn
   up for are kept on your own phone, and blocking is held in a short-lived
   cache. They are listed anyway, because an empty column a future version could
   fill is exactly the open category D3 refuses to publish.

"""


def rows(dsn_env, query, allow_empty=False):
    out = subprocess.run(
        ["psql", "-tA", "-F", "\x1f", "-v", "ON_ERROR_STOP=1", "-c", query],
        capture_output=True,
        text=True,
        env=dsn_env,
    )
    if out.returncode != 0:
        sys.stderr.write(out.stderr)
        raise SystemExit("psql failed; is PGDATABASE a migrated database?")
    parsed = []
    for line in out.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) != 4:
            raise SystemExit(f"unparseable catalog row: {line!r}")
        parsed.append(parts)
    if not parsed and not allow_empty:
        raise SystemExit("no columns found: the database has no conversation tables")
    return parsed


def catalog(dsn_env):
    """Every column, having first established that this is a real schema.

    THE REFUSAL IS THE POINT OF THIS FUNCTION. An empty result rendered as a
    document would say we keep nothing, which is the most dangerous possible
    output of this script — worse than no document, because it reads as a
    promise. So two separate conditions both have to hold before anything is
    emitted: the schema has columns at all, and the conversation tables in
    particular are present. A database that has lost `conversations` but kept
    `crisis_resources` would otherwise publish a cheerful page about helplines
    and omit every message body in the product.
    """
    core = rows(dsn_env, CORE_PRESENT_QUERY, allow_empty=True)
    core_columns = int(core[0][0]) if core else 0
    if core_columns == 0:
        raise SystemExit("no columns found: the database has no conversation tables")
    return rows(dsn_env, ALL_COLUMNS_QUERY)


def grouped(parsed):
    """Arrange the catalog into (heading, standfirst, [(table, [rows])]) groups.

    Every table in `parsed` comes back in exactly one group. A table GROUPS does
    not name goes to FALLBACK_GROUP rather than nowhere.
    """
    by_table = {}
    for row in parsed:
        by_table.setdefault(row[0], []).append(row)

    placed = set()
    out = []
    for heading, standfirst, tables in GROUPS:
        section = []
        for table in tables:
            if table in by_table:
                section.append((table, by_table[table]))
                placed.add(table)
        if section:
            out.append((heading, standfirst, section))

    leftover = sorted(t for t in by_table if t not in placed)
    if leftover:
        out.append(
            (
                FALLBACK_GROUP[0],
                FALLBACK_GROUP[1],
                [(t, by_table[t]) for t in leftover],
            )
        )
    return out


def render(parsed):
    sections = grouped(parsed)
    out = [HEADER]
    undocumented = []
    counts = {"RETAINED": 0, "EPHEMERAL": 0}
    emitted = 0

    # Contents. 195 columns across 19 tables is not scrollable prose, and a
    # person looking for one thing should not have to read the rest.
    out.append("## Contents\n")
    for heading, _, section in sections:
        anchor = heading.lower().replace(",", "").replace(" ", "-")
        tables = ", ".join(f"`{t}`" for t, _ in section)
        out.append(f"- [{heading}](#{anchor}) — {tables}")
    out.append("")

    for heading, standfirst, section in sections:
        out.append(f"\n## {heading}\n")
        out.append(standfirst)
        for table, table_rows in section:
            out.append(f"\n### `{table}`\n")
            out.append("| Column | Type | Kept? | What it is |")
            out.append("|---|---|---|---|")
            for _, column, type_, comment in table_rows:
                emitted += 1
                if comment.startswith("RETAINED:"):
                    kept = "RETAINED"
                    text = comment[len("RETAINED:"):].strip()
                    counts["RETAINED"] += 1
                elif comment.startswith("EPHEMERAL:"):
                    kept = "EPHEMERAL"
                    text = comment[len("EPHEMERAL:"):].strip()
                    counts["EPHEMERAL"] += 1
                else:
                    kept = "**UNDOCUMENTED**"
                    text = comment or "_no comment on this column_"
                    undocumented.append(f"{table}.{column}")
                text = text.replace("|", "\\|").replace("\n", " ")
                out.append(f"| `{column}` | `{type_}` | {kept} | {text} |")

    # WHAT THE OLD SECOND SWEEP WAS REALLY FOR. It existed because columns could
    # be in the schema and not in the document. Grouping makes that structurally
    # impossible, and this assertion is what proves it stayed impossible: if a
    # future edit to GROUPS or grouped() dropped a table, the count would not
    # match and this raises instead of publishing a document that is short by
    # however many columns nobody noticed.
    if emitted != len(parsed):
        raise SystemExit(
            f"grouping dropped columns: the catalog returned {len(parsed)} but "
            f"{emitted} were rendered. Refusing to publish an incomplete table."
        )

    out.append("")
    out.append(
        f"\n{counts['RETAINED']} retained, {counts['EPHEMERAL']} ephemeral, "
        f"{len(undocumented)} undocumented, "
        f"{len(parsed)} columns in total across "
        f"{len({r[0] for r in parsed})} tables."
    )
    if undocumented:
        out.append(
            "\n> **This document is not publishable while any column is UNDOCUMENTED.**\n> "
            + ", ".join(f"`{u}`" for u in undocumented)
        )
    return "\n".join(out) + "\n", undocumented


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="exit 1 if the doc is stale")
    ap.add_argument("--out", default="docs/14_DATA_RETENTION.md")
    args = ap.parse_args()

    env = dict(os.environ)
    text, undocumented = render(catalog(env))

    if args.check:
        # AN UNDOCUMENTED COLUMN IS REPORTED FIRST, BEFORE STALENESS, and the
        # order matters more than it looks.
        #
        # Adding a column makes the document stale AND leaves that column
        # unclassified, so both conditions fire at once. Reported staleness-first,
        # the operator is told "does not match the schema. Regenerate it." — which
        # is the one instruction that cannot help: regenerating produces a
        # document with **UNDOCUMENTED** in it that still exits 1, and the name of
        # the field nobody classified never appears. MEASURED by planting
        # `conversations.risk_score` on a migrated database: the old order printed
        # the regenerate line and not the column.
        #
        # So the D3 breach is named first and explicitly. The person who added a
        # field is told which field they have not said anything about.
        if undocumented:
            print(
                "columns with no RETAINED/EPHEMERAL comment: "
                + ", ".join(undocumented)
                + "\nEvery column must say whether it is RETAINED or EPHEMERAL "
                + "(owner decision D3). Add a COMMENT ON COLUMN in a new "
                + "migration, then regenerate this document."
            )
            return 1
        try:
            with open(args.out, encoding="utf-8") as fh:
                have = fh.read()
        except FileNotFoundError:
            print(f"{args.out} does not exist; run this script without --check")
            return 1
        if have != text:
            print(f"{args.out} does not match the schema. Regenerate it.")
            return 1
        print(f"{args.out} matches the schema ({len(text.splitlines())} lines)")
        return 0

    sys.stdout.write(text)
    return 1 if undocumented else 0


if __name__ == "__main__":
    raise SystemExit(main())
