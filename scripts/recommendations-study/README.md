# Koed recommendations study

Internal, opt-in build for Apple silicon Macs. Use your own trusted, standalone
local Koed home with PostgreSQL 17, Personal Memory, an active Personal API
Token and named Projects. Team, replicated and remote deployments are excluded.
Node, PostgreSQL, pgvector, the study code and migrations are in the archive.
You do not need a checkout, Homebrew, original transcripts or a Koed upgrade.
The optional AI experiments require a signed-in Codex CLI on PATH, a ChatGPT
account and access to GPT-6 Luna at medium reasoning.

## Before you start

Privately write down five requests you repeat, recurring friction and what your
existing instructions or skills already cover. Keep that list out of the tool.
Choose a private local destination outside any shared or synced folder.
Do not run the study with another person's data.

1. Put the archive and its matching SHA-256 file in the same folder. In
   Terminal, open that folder and run the commands below. Stop if verification
   fails. This internal archive is not notarised. Follow your organisation's
   software approval process if macOS blocks it.
2. Read the Project and request counts before each optional confirmation.
3. Review the shuffled suggestions privately before opening the method results.

```sh
shasum -a 256 -c Koed-Study.tar.gz.sha256
tar -xzf Koed-Study.tar.gz
cd Koed-Study
./koed-recommendations-study
```

The runner uses KOED_HOME or ~/.koed. To choose another home or stay offline
with respect to model use, run one of these alternatives.

```sh
./koed-recommendations-study --koed-home "/path/to/koed-home"
./koed-recommendations-study --local-only
```

Use --output with a new folder in an existing directory. By default the
runner creates a private Koed-study folder in your user directory. Repeat
--project UUID to restrict the scan to particular named Projects. Use
--until with an exclusive UTC timestamp ending in Z for historical studies.
An optional --exclude-session ID omits a known research Conversation in the
copy. Short histories work. Empty or immature histories can yield no cards.

## What happens

The runner takes a local database snapshot. If Koed is stopped cleanly, it
requires APFS cloning on the same volume as /private/tmp. Leave Koed stopped
during cloning. When Koed is running, the runner makes a consistent read-only
backup over loopback. This can take much longer and needs temporary space
for a full restore. The runner reserves 15 GiB of free space plus an estimate
for the online restore. Close Koed normally first if space is limited.

Only the temporary database is migrated and scanned. Capture, embeddings,
summaries and scheduling are never started. Each scan covers up to 90 days.
A repeat verifies that unchanged events need no more processing.

- **A · Local** uses the production rules and no model.
- **B · Hybrid** adds a production review of unresolved examples. Type
  REVIEW to confirm one batch or press Enter to skip it.
- **C · Discovery** looks independently for repeated word pairs across
  Conversations and asks the model for recurring preferences in up to
  72 selected examples. Type DISCOVER to confirm or press Enter to skip it.
  This is a bounded sample. It can miss rare patterns and paraphrases.

With multiple Projects, the runner scans them in groups of up to 16.
To keep the comparison affordable, it compares all three methods in one
Project, favouring a ready hybrid review and then the largest filtered sample.
Local-only mode includes all selected Projects. Each model confirmation sends
filtered historical requests to OpenAI through your Codex account. Personal
details may remain. The estimates cover input only. There is no automatic
retry. A separate run can consume quota again. A noninteractive run stays
local. An unavailable model leaves local results usable.

## Rate the results

Open Review.md in the printed results folder. Use the same executable to
record your assessment, replacing the example path below.

```sh
./koed-recommendations-study --rate "/path/to/results"
```

Choose very useful, useful with minor changes, already covered, irrelevant
or incorrect. Answer the comfort and baseline questions for each suggestion.
Press Enter at a rating to skip it. Rerun --rate to finish skipped items.
Ratings never apply a preference or start another study.

**Only anonymous.json is intended for sharing.** Inspect it first. It
contains aggregate method counts, ratings and token usage. Small samples
can still be recognisable. No result is uploaded automatically. Keep
Review.md, study.private.json and usage.private.json private. They can
contain proposals or reveal the methods. Missing usage is unknown.

The temporary database is removed on normal exit and handled interruptions.
A crash or force quit may leave a private /private/tmp/koed-study-* folder.
Do not remove a database while its server is running. Contact the study
organiser for recovery. Delete the extracted package and your results when
finished. The study never installs a service or changes your Koed settings.
