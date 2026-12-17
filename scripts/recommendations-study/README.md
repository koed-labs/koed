# Koed recommendations study · v2

Help us learn which suggestions you would find useful and how you would like
to receive them. You will review suggestions from your own Personal Memory.
Nothing is applied to Koed. You choose whether to share your results.

## 1. Before you start

- Choose the ZIP for your system. Use your own standalone local Koed installation,
  PostgreSQL 17, an active Personal API Token and at least one named Project
  with captured activity. Team, replicated and remote deployments are excluded.
  The archive includes Node, PostgreSQL and pgvector. You do not need a
  checkout, developer tools, Docker or a Koed upgrade.
- **Linux and WSL 2** require x86-64, glibc 2.35 or newer, OpenSSL 3 and
  the standard C++ runtime. Ubuntu 22.04 is the build target. Use your usual
  Linux account in the same distribution as Koed. Run without sudo.
  For optional AI review, sign in to the Linux Codex CLI there.
- **macOS** requires an Apple silicon Mac and the Mac ZIP. This internal
  build is not notarised. If macOS blocks it, follow your organisation's
  software approval process.
- Choose a private folder outside shared or synced storage. Keep at least
  15 GiB free **in addition to** space for a temporary copy of your database.
  On WSL, check the free space on the Windows drive holding your Linux
  distribution too. The Linux disk can grow during a copy.
- Optional AI reviews require a signed-in Codex CLI on your PATH, a ChatGPT
  account and access to GPT-6 Luna. You can take part without these.
- **Optional private list.** Before seeing any suggestions, write down up to
  five requests you often repeat or frustrations you encounter. Keep the
  list to yourself. If you did not prepare one, you can skip those questions.

## 2. Check and run the package

Unzip the participant ZIP once. Keep the inner .tar.gz archive and its
.sha256 file together. Open a terminal in their folder. Use a fresh folder
for each platform because both archives have the same inner filenames.

**On WSL 2**, copy the two files into a private folder in your Linux home
directory first. For example, from the unzipped folder in a WSL shell, run

```sh
study_dir=$(mktemp -d "$HOME/koed-participant.XXXXXX")
cp Koed-Study-v2.tar.gz Koed-Study-v2.tar.gz.sha256 "$study_dir/"
cd "$study_dir"
```

Keep the extracted package, your existing Koed home and results on the
Linux filesystem. Windows drives such as /mnt/c are unsupported. Use a
Koed home created in Linux. Do not copy a Windows or Mac database into WSL.

**Linux and WSL 2** use

```sh
sha256sum -c Koed-Study-v2.tar.gz.sha256
```

**macOS** uses

```sh
shasum -a 256 -c Koed-Study-v2.tar.gz.sha256
```

Continue only if verification prints `Koed-Study-v2.tar.gz: OK`.
Extract the archive and open the study folder.

```sh
tar -xzf Koed-Study-v2.tar.gz
cd Koed-Study-v2
```

Choose **one** of these commands.

For the full study with optional reviews, run

```sh
./koed-recommendations-study
```

To keep all analysis on your computer, run

```sh
./koed-recommendations-study --local-only
```

The runner uses KOED_HOME or ~/.koed. Add `--koed-home "/path/to/koed-home"`
to choose a different installation. Results go into a new private Koed-study
folder in your home directory. The runner prints the exact location.

### What happens during the study

The runner reads up to 90 days of activity. Short histories can yield fewer
suggestions. Only the temporary copy is migrated and scanned.

- With Koed running, the study takes a read-only local backup and restores
  it privately. Leave Koed running during the backup.
- With Koed cleanly stopped, leave it stopped until the scan finishes.
  Linux needs space for a full copy under your Linux home directory plus
  1 GiB of working space and the 15 GiB reserve. macOS uses APFS cloning
  on the same volume as /private/tmp.

The full study chooses one Project for comparison, favouring a ready review
and then the largest filtered sample. Local-only mode covers all selected
Projects. Before each optional AI review you will see the request count
and estimated input tokens. Check the selected Project before consenting.

**Each confirmation sends filtered historical requests to OpenAI** via
your Codex account using GPT-6 Luna at medium reasoning. Personal details
may remain. Only agree if you are comfortable sharing that material and
permitted to do so. Type REVIEW for one production review or DISCOVER for
one independent discovery call when prompted. Press Enter to decline either.
Each call uses your quota. Starting a fresh study may use quota again.

## 3. Rate your suggestions privately

Copy the **full rating command printed at the end** into the same Terminal
window. It looks like this, with your own results folder in place of the example.

```sh
./koed-recommendations-study --rate "/path/to/results"
```

The command shows the suggestions in shuffled order. You can also read
Review.md privately. Leave the JSON files closed until you finish so that
you do not see which method produced each suggestion.

- Say whether you prepared a list before seeing the suggestions. Only a
  Yes leads to questions about whether an idea appeared on that list.
- Rate usefulness from 1 to 5 using the labels shown. Press Enter to skip
  an entire suggestion. Skipped suggestions can be rated later.
- Tell us whether you would save the preference and whether you would welcome
  an unsolicited suggestion. Choose your preferred way to receive it, even
  if several would be acceptable.
- Type yes or no (y or n also work). **Enter skips an unanswered question.**
  Check each summary. Press E to change your answers or Enter to save them.
  Saved ratings are final. Repeat the rating command to resume at skipped
  or unfinished suggestions. Rating never starts a new scan or model call.

## 4. Return one file

**Inspect and send only `anonymous.json` to the person who invited you.**
Even a result with zero suggestions is helpful. The report contains counts
of suggestions and answers, study scope, whether a list was prepared, method status,
calls and token usage. It excludes the list itself, suggestions, source
material, names and IDs. Small samples may still be recognisable. Nothing
is sent to the organiser automatically.

Keep the rest of the results folder private, including Review.md,
study.private.json and usage.private.json. Do not send the folder or
screenshots. Delete your results and the extracted package when finished.
The temporary database is removed on normal exit and handled interruptions.
A force quit may leave private folders matching `/private/tmp/koed-study-*`
on macOS or `/tmp/koed-study-*` and `~/.koed-study-db-*` on Linux or WSL.
Contact the organiser for help before deleting any database files.
