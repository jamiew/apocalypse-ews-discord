#!/usr/bin/env bash
# Pull runtime data (SQLite db + log) from the prod bot on megatron to a local dir for
# analysis or backup. Reads through `mega ews run`: a one-off container from the bot's
# image with its data mounted, so it needs no sudo and never starts a second bot.
# The db is snapshotted with SQLite's `VACUUM INTO`, a consistent copy even while the
# bot keeps writing. Files travel as base64 so nothing on the way can mangle the bytes.
#
# Usage:
#   ./scripts/sync-from-prod.sh [destination]
#
# Override the destination via positional arg or DEST env (default ./data-prod).
# The default matches the data-*/ gitignore pattern, so synced data won't
# accidentally land in a commit.

set -euo pipefail

cd "$(dirname "$0")/.."

command -v mega >/dev/null || {
	echo "needs mega on PATH (mediacenter-apps/megatron/tools/mega)" >&2
	exit 1
}

DEST="${1:-${DEST:-./data-prod}}"

# Refuse to clobber the dev data dir. Compare resolved absolute paths so all
# input shapes (./data, data, /abs/path/data) collapse to the same comparison.
mkdir -p "$DEST"
dest_abs="$(cd "$DEST" && pwd)"
if [ "$dest_abs" = "$(pwd)/data" ]; then
	echo "refusing to overwrite the dev data dir ($dest_abs); pick another destination" >&2
	exit 1
fi

echo ">>> Snapshotting ews.db on megatron..."
mega ews run bot bun -e '
import { Database } from "bun:sqlite";
const db = new Database("/app/data/ews.db", { readonly: true });
db.run("VACUUM INTO '\''/tmp/ews.db'\''");
db.close();
process.stdout.write(Buffer.from(await Bun.file("/tmp/ews.db").arrayBuffer()).toString("base64"));
' | base64 -d >"$DEST/ews.db.part"
mv "$DEST/ews.db.part" "$DEST/ews.db"

echo ">>> Pulling ews.log..."
mega ews run bot base64 -w0 /app/data/ews.log | base64 -d >"$DEST/ews.log.part"
mv "$DEST/ews.log.part" "$DEST/ews.log"

echo
echo "Synced to $DEST"
du -sh "$DEST"/*
echo
echo "Inspect with:"
echo "  sqlite3 -readonly $DEST/ews.db 'SELECT * FROM events ORDER BY id DESC LIMIT 20;'"
echo "  tail -f $DEST/ews.log | jq ."
