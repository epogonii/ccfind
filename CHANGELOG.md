# Changelog

Versions up to 0.16.3 are dated 2026-08-25: the project went from first commit
to the plugin directory in one sitting, and this log keeps the real steps.

## Unreleased

- `search constructor` died with "Cannot read properties of undefined" on a
  history that never used the word: a query term was looked up on a plain
  object, which answers with Object's own `constructor`. `__proto__` was lost
  at build time the same way, assigned as the prototype instead of stored as a
  term. Both were there in 0.19.0. Terms are now looked up among own keys and
  stored in an object without a prototype.

- The snippet was placed by how many query words a window held, so the most
  common ones decided: "в" and "не" pulled it away from "grafana". It is now
  placed by the same weight a word has in the score, and a word counts only
  where the window holds it whole. The printed window is centred on the
  matches it counted and widened to whole words, where before it sat 20
  characters left of the scored one and could cut the match off at the right
  edge; the median text after a match went from 98 to 152 characters. The table's
  fragment starts at the rarest word the snippet holds, and `terms` in the JSON
  lists the words rarest first.

- `index` no longer rebuilds everything when one transcript changes. Inside a
  live session that was every search: the current transcript always grows, so
  the whole history was read again each time, 11.3 s on a 1.5 GB history.
  Transcripts only ever grow, so the index now keeps, per file, how far it has
  read, the parser's state at that point and a hash of the kilobyte before it.
  An update reads only the new bytes and merges them in: 0.33 s on the same
  history after the live session grew. A transcript that shrank or whose
  earlier bytes changed is read again whole, and a deleted one takes its
  documents with it. Whichever way it gets there, an update writes the index a
  full rebuild of the same files would. The tests compare the two whole after
  growth on and off a line boundary, a title set or changed later, a deletion,
  a rewrite, a shrink and two updates at once.

- The index is a binary file, `index.bin`, in place of gzipped JSON: a JSON
  header for sessions and resume state, then the arrays, read back as views on
  the file's bytes instead of parsed. On that history a cold search takes 0.12 s
  and 95 MB where the JSON index took 0.43 s and 430 MB, and a full build about
  7 s and 500 MB where 0.19 took 11.3 s and 720 MB. Postings store counts and
  take the field weight from the chunk at query time, the product the JSON
  index stored, so every score is the same double: 114 queries print byte for
  byte what the JSON index printed. The file is 36 MB where the gzipped JSON was
  18. A damaged file is caught by its structure - magic, trailer, lengths,
  postings order - and reported unreadable, as gzip's checksum did before. The
  first `index` after the update is a full build, and it removes
  `index.json.gz` and `state.json`.

- Transcripts are split on newline bytes instead of by readline, which also
  breaks lines at U+2028 and U+2029. JSON leaves those characters unescaped, so
  an entry that quoted one was cut in two, neither half parsed, and the entry
  was never indexed. On the history above that lost three entries of one
  session.

- A Russian word in a query also matches the other forms of it. The index
  keeps words as written, and at query time a Cyrillic word adds one term made
  of every indexed form sharing its Snowball stem, at 0.35 of the weight of an
  exact hit, so the exact form still ranks first. A stem hit can add to a
  session's coverage but never lowers it. Measured as the mean reciprocal rank
  of the session a question is about: on 20 Russian paraphrases the design was
  tuned on, 0.841 to 0.898 with none ranked lower; on 20 Cyrillic-only
  paraphrases written before any run, 0.675 to 0.845, seven ranking higher and
  one lower (5th to 8th). On 27 queries taken from session summaries nothing
  moved, and queries without Cyrillic rank exactly as before. The cost is a
  longer table: about 10% more hits clear the relevance bar on Russian queries,
  some of them sessions that only used another form of the words and some
  noise. Stemming the index itself was tried first and dropped: it pulled long
  sessions full of generic words to the top and took MRR to 0.772.

- Words in more than 40% of chunks are skipped when ranking rather than dropped
  from the index, since an update cannot bring back a list a build threw away.
  Sessions are indexed in sorted path order, so hits with exactly equal scores
  can list in a different order than before. The index format changed, so the
  first `index` after the update is a full build.

## 0.19.0

- The answer looked different on every model, because every model wrote its own
  table: Fable writes no text next to a tool call, and Opus 5.5 under a terse
  output style dropped the table for one sentence and put the hits in the picker
  options, even though `search` had told it to print the table. `search --json`
  now returns the finished answer as `rendered` - the table, the counts line and
  the top hit's full `/resume` line, aligned to at most 110 terminal cells - and
  SKILL.md has the model paste it verbatim inside a code fence instead of
  composing one. A model only has to copy text, and terse styles leave code
  blocks alone, so the answer comes out the same on every model. `client.layout`
  now decides only where the answer goes - message text, or, on models that
  write no text next to a tool call, the picker's question as
  `renderedCompact` (the same rows one per line, since that string may not keep
  runs of spaces) - never what it says. A session with no title now shows the
  turn it began from instead of the project name.
  `--lang en|ru` picks the language of the block; without it the script guesses
  from the query's alphabet.

## 0.18.2

- Two sessions starting together is the ordinary case - SKILL.md has every
  session run `index` before it searches - and the build wrote docs.jsonl,
  index.json.gz and state.json straight into place. Two builders could
  interleave their writes, and a search running during a rebuild could read
  offsets from one index against another's documents, which would surface as
  "Unexpected token" from JSON.parse or a stack trace from gunzip, then heal
  itself on the next rebuild and look like flakiness. The build now writes to
  per-process staging files and renames them into place - documents first, then
  the index that points into them, then the state that says both are current -
  so a reader never sees a partial file and a build that dies leaves the
  previous index intact. One build runs at a time behind `index.lock`; a waiter
  re-checks whether the build it waited for already covers its transcripts and
  takes that result instead of repeating the work. A lock left by a dead process
  is broken as soon as its pid is gone, or after five minutes regardless.

- The index records the size of its document file, so a truncated docs.jsonl is
  rebuilt rather than served. When an index is unreadable or does not match its
  documents, `search`, `show`, `open`, `stats` and `bench` say so in one line
  ending in "run: ccfind.mjs index" instead of a stack trace, and `index`
  rebuilds it even though no transcript changed. `stats` no longer dies on a
  missing docs.jsonl.

- `open` quoted the working directory for the shell with JSON.stringify, which
  looks like shell quoting and is not: a `$` in a directory name expanded and a
  backtick ran. It is single-quoted now.

- The launcher that `ccfind install` writes looked for installed_plugins.json
  under ~/.claude only. With CLAUDE_CONFIG_DIR set it never found the registry,
  fell back to the version it was installed from, and died with "plugin files
  not found" after the next `claude plugin update`. It now reads the registry
  where Claude Code keeps it. `install` reports a directory it cannot create or
  a launcher it cannot write in a sentence rather than a stack trace.

- A flag given with no value - a bare `--limit`, `--turns`, `--group` - was
  parsed as `true`, and `true` coerces to the number one, so `--limit` returned
  a single hit and `--turns` showed one message. Such a flag now means its
  default, and a note on stderr says it was ignored and why; `--project`,
  `--session`, `--field` and `--exclude` without a value get the same note.
  A bare `--days` still means one day, on purpose.

## 0.18.1

- 0.18.0's `client` block never arrived in the case it was written for. A model
  is free to chain `index && search` into a single tool call, and on the first
  turn of a fresh session that leaves the transcript with no assistant entry to
  read - so the search could not tell who was asking, stayed silent, and the
  layout fell back to the table that model would not print. Run as two separate
  calls, the second one sees the first, which is why the same query worked
  everywhere it was tested and failed in a real session.

  Two fixes. SKILL.md now says the two commands are two tool calls and must not
  be chained, with the reason. And when the transcript really is empty, `client`
  no longer disappears: it comes back as `layout: "unknown"` with a note saying
  to re-run `search` on its own, so the next call recovers instead of guessing.

## 0.18.0

- The search now knows which model is asking, and says how to lay the answer
  out. `search --json` grows a `client` block - `model`, a `layout` of `table`
  or `in-question`, and a note - read from the calling session's own transcript:
  `CLAUDE_CODE_SESSION_ID` names the file, and the assistant message carrying
  the tool call is already on disk when the tool runs, so this works on the first
  search of a fresh session, which is where the answer was being lost.

  Why it exists: some models emit no message text at all in a turn that also
  calls a tool. The table is message text, the picker is the tool call, so those
  models print a picker with nothing above it - three titles where twelve rows
  should be. Six releases of prompt wording did not move that, including a rule
  in 0.17.3 telling them to drop the picker instead. What they do honour is the
  content of the tool call itself, so for them the hits now ride inside the
  picker's `question` string, and everyone else keeps the table.

  This is a real fork in the output, so it is measured rather than assumed: no
  session id, an unknown one, or a model that writes text all take the table
  path, and the pattern list is one regex with a comment recording the evidence
  behind it. Eight tests cover the fork, including a session id with a path in
  it.

## 0.17.3

- 0.17.2's headless check had a hole: `claude -p` does not offer
  `AskUserQuestion`, so in that harness the table was the only thing the model
  could produce, and the exact condition that loses it - a picker call sitting
  where message text should be - never arose. In a real session a weak model
  still goes straight to the picker and writes nothing.

  So the picker stops being mandatory. The skill now says the picker is the
  optional half of the turn and the table is not: if anything makes a model
  unwilling to send text before a tool call, it should drop the picker and print
  the table as the final message. Every row carries an id and the recommendation
  carries the whole `/resume` line, so a table with no picker still works,
  whereas a picker with no table answers nothing.

## 0.17.2

- Two prompt fixes aimed at the missing table. They hold on their own terms - a
  model that writes the table writes a better one - but read 0.17.3 before
  trusting the verification claimed here. `claude -p "<a search>"` with `--model`
  and a `--settings` file that switches a plugin off isolates one variable at a
  time, which is genuinely useful; what it cannot do is show the failure, since
  the picker does not exist in that mode.

  Two conditions have to hold together. Weaker models drop the table unless
  SKILL.md states outright that it is the answer rather than an optional
  flourish, and a terse-output style plugin that bans "decorative tables" takes
  this one with it, because from inside that rule a table is a table. So the
  Answering section now opens by saying the reply *is* the table, and says the
  table is data, not decoration - a house style demanding compression governs the
  sentences around it, not the columns. The bullet that used to open "no
  preamble" now says "open with the table itself": the old phrasing read, to a
  model already inclined to say less, as permission to print nothing.

  Measured on the same query across four headless runs: weak model without the
  style plugin, with it, and a strong model with it - table in all three after
  the change, absent in the control before it. That is a real result about
  wording, and not the fix it was announced as.

## 0.17.1

- The table is back in front of the picker, where 0.16.5 had it. 0.17.0 moved
  the hit list into the `question` string on the theory that Claude Code
  collapses pre-tool-call text into "(summarized)" - that theory was wrong.
  "(summarized)" is the away-recap, the thing the UI shows when you come back
  to a session after a few minutes away, not a rule about mid-turn text; and
  in the sessions where the table went missing the model had written no text at
  all, so there was nothing to collapse. The question string does render
  multiline, but a paragraph of run-together hits reads worse than the table it
  was standing in for. SKILL.md now says why the pre-picker text is legitimate
  (an answer is not a progress note) and that the question stays one line.

## 0.17.0

- The hits moved into the picker itself. Claude Code 2.1.246 collapses any
  message text written before a tool call into a one-line "(summarized)" stub,
  so the table-before-picker layout - however firmly the skill demanded it -
  can never be seen there: the model's text, when it wrote one at all, was
  swallowed by the UI (older versions, e.g. on Linux, still render it, which
  is why the same skill looked fine on one machine and broken on another).
  The `AskUserQuestion` question string is the one surface guaranteed to
  render in full, and it renders multiline (verified), so it now carries a
  numbered hit list - title, date, project, request count, snippet fragment -
  plus the counts line. The full table moved to the turn's final message after
  the pick, the only message the UI never collapses, and a cancelled picker
  gets the table as the final message too.

## 0.16.5

- The table-before-picker rule now argues with the reason it was being broken.
  With 0.16.4's wording loaded, a high-effort model still answered a search
  with the bare picker: its harness tells it mid-turn text may not be shown and
  everything belongs in the final message, so it deferred the table to after
  the pick - where a cancelled picker means the user gets nothing at all.
  SKILL.md now states that text before a tool call is rendered above the
  picker, that the user needs the table *to* pick, and that a turn whose only
  visible output is the `AskUserQuestion` call is wrong every time.

## 0.16.4

- The answer's table cannot be skipped in favour of the picker. On one machine
  the model went straight from the search result to `AskUserQuestion`, so the
  user saw a picker with three titles and nothing else - no table, no counts,
  no recommendation, and no answer to what they asked. SKILL.md now spells out
  the order: the table, the counts line and the recommendation as message text
  first, the picker call after, and that reasoning text does not count as
  output.
- `open` refuses a session id that is not a plain file name. The id is a
  transcript's file name and is interpolated unquoted into the `sh -lc` command
  the new terminal window runs, so a stray file with shell metacharacters in
  its name would have executed them. Ids are now validated against
  `[A-Za-z0-9._-]` before anything is launched.

## 0.16.3

- The generated launcher is CommonJS. It was written with `import` statements
  and no `.mjs` extension, so Node only accepted it where it guesses the module
  kind from the syntax - a feature that landed in 20.19. On Node 18, which the
  skill documents as the floor, `ccfind` died with
  `SyntaxError: Cannot use import statement outside a module` on every run: the
  command existed and never worked. It now uses `require` for the three built-ins
  and a dynamic `import()` for the plugin script, which runs on every supported
  version. Verified on Node 18 as well as 20 and 22.
- A test asserts the launcher's source has no top-level `import`. Running the
  launcher is not enough of a check on a modern Node, where the syntax guess
  hides exactly this bug - which is how it shipped in the first place. 113 tests.

## 0.16.2

- `install` names the startup file the user's own shell reads. It printed
  `>> ~/.zshrc && exec zsh` unconditionally, which is right on a default macOS
  and wrong everywhere bash is the shell: the user edits a file that is never
  sourced, `ccfind` still does not exist afterwards, and that looks like the
  launcher failed rather than like the advice being wrong. `$SHELL` now decides -
  `~/.bashrc` under bash on Linux, `~/.bash_profile` under bash on macOS, where
  terminals start login shells, `fish_add_path` under fish, `~/.zshrc` under zsh,
  and a bare `export PATH` line plus the shell's name for anything else.
- The 0.16.1 documentation quoted only bash's wording of the error. zsh, the
  macOS default, says `zsh: command not found: ccfind` - the same words in a
  different order, which is enough for a reader to conclude the page is about
  someone else's problem. Both forms are now named.
- `install` and `uninstall` have tests: 27 of them, over the launcher's contents
  and executable bit, the version it resolves to, the per-shell PATH advice, and
  both refusals to touch a file ccfind did not write. They run against a
  throwaway `CCFIND_BIN_DIR`, so the suite never writes to a real bin directory,
  and they run on macOS in CI, which is where the shell difference lives. 112
  tests in total.

## 0.16.1

- Documented the one step a new user cannot guess. The plugin installs a skill,
  not a binary, so `ccfind pick` in a fresh terminal answers
  `bash: ccfind: command not found` - which reads like a broken install rather
  than a missing one-time command. The exact string now appears where someone who
  just saw it will look: the terminal blurb at the top, the end of `## Install`,
  and the first line of `Terminal command`. No new instructions were invented; the
  existing section is simply reachable from where the problem is met.
- The skill now checks `command -v ccfind` before recommending `pick`, and offers
  `install` in the same breath when the command is missing, instead of leaving the
  user to hit the error first. It still runs `install` only on request or on that
  offer being taken, because the launcher is the one file ccfind writes outside
  the plugin directory.
- A plugin `bin/` directory would not have helped: Claude Code puts
  `<plugin>/bin` on the PATH of the shells it spawns itself, and `pick` needs a
  real terminal, which is exactly the PATH that entry never reaches.

## 0.16.0

- `pick` gained an incremental filter. `/` opens a line under the list, prefilled
  with the query already showing, and every keystroke re-runs the search:
  backspace deletes, ctrl-u clears, Enter keeps the new query and returns to
  moving through the list, Escape puts the old list back. Measured on the author's
  own corpus: about 2.8 ms per keystroke, because the index is already in memory
  by the time the picker draws and a re-query reads no file. The filter line is
  drawn below the list and the list gives up two rows to it, so the screen row a
  click lands on still means the same row. An empty or unmatched filter is a state
  the screen survives rather than an exit: no cursor, no detail pane, Enter opens
  nothing, and backspace types back into a list that matches.
- The picker's key handling is now one function, and `CCFIND_PICK_KEYS` replays a
  key script into it, so the filter is covered by the normal test suite instead of
  needing a pseudo-terminal. `\e` is Escape, `\r` is Enter, `\b` is Backspace,
  `\xNN` is that byte; when the script runs out, `pick` prints the query it ended
  on and the session it left selected. 16 new tests, 85 in total.
- Nothing about the terminal launch changed: `open` and its per-platform command
  lines are the same bytes as 0.15.4 on Linux, macOS and tmux.

## 0.15.4

- Fixed the rest of what 0.15.2 and 0.15.3 were aiming at: a Linux window opened
  by `open` still closed without the confirmation the same terminal shows for
  every other window. Keeping a shell above `claude` was necessary but not
  sufficient. A VTE terminal decides whether anything is running by comparing the
  pty's foreground process group with the process it spawned, and a shell handed
  `-c` runs its command in its own process group unless job control is on, so the
  two matched and the terminal saw an idle window. Measured: without `set -m` the
  child's pgid is the shell's own, with it the child leads its own group - which is
  exactly the shape an interactive shell produces, and confirmed in a real ptyxis
  window, which then asked before closing. The Linux command is now
  `sh -lc 'set -m; cd <cwd> && claude --resume <id>; exit $?'`. Both halves are
  needed: `set -m` for the process group, the trailing builtin to stop the shell
  from replacing itself with `claude`. macOS and tmux are untouched - their command
  lines are byte-identical to 0.15.1's.

## 0.15.3

- Fixed a regression in 0.15.2 that only showed on macOS. The `; exit $?` added to
  keep a shell above the resumed session went onto the command for every platform,
  and on macOS that command is not run by a shell we spawn - `do script` types it
  into a new window's *interactive* shell, which normally stays at a prompt once
  `claude` quits. Exiting it would have closed that window instead, losing the
  shell the user was left with. macOS never needed the guard anyway: `claude` is
  already a child of that interactive shell, which is exactly what Terminal and
  iTerm look for when they warn about closing a window. The trailing builtin now
  goes only to the Linux emulator ladder, and tmux is left out too, since
  `kill-window` never asks. Verified by forcing the platform: the macOS and tmux
  command lines are byte-identical to 0.15.1's.

## 0.15.2

- Fixed: closing a window that `open` had launched killed the session without the
  confirmation every other window of the same terminal shows. The launch ran
  `sh -lc "cd ... && claude --resume <id>"`, and a shell handed `-c` replaces
  itself with the last command instead of forking it, so `claude` became the
  terminal's own process. Emulators that offer to confirm closing - ptyxis,
  gnome-terminal, konsole - look for a child process still running, found none,
  and closed on the first click. The command now ends in `; exit $?`, which keeps
  the shell above `claude` where those emulators look; the exit status is still
  `claude`'s.

- Docs: the indexing cost was wrong everywhere it was stated. `README.md` and the
  skill both claimed a full rebuild of a 90 MB corpus took about 2 seconds, an
  implied 45 MB/s that does not hold. Measured on a 250 MB history of 93
  transcripts: a full rebuild takes about 19 s, roughly 13 MB/s. Two related
  claims were wrong with it - a cold search is 1.2 s on that history rather than
  the benchmark corpus's 133 ms, because the figure is dominated by reading the
  index back and this index is 9.3 MB rather than 3.9 MB; and an unchanged corpus
  is not skipped "instantly", since the skip still starts a process, stats every
  transcript and loads the index, costing about as much as a search. The skill now
  states the throughput instead of a single total, and tells the model to say the
  indexing step is running when the history is large, rather than leaving a tool
  call that looks stuck. No behaviour change.

## 0.15.1

- Fixed: a session opened by `open` stopped saving its transcript. The terminal
  was launched with this process's environment, so Claude Code's per-session
  markers came along, and `CLAUDE_CODE_CHILD_SESSION` told the resumed session
  it was a child run - which turns transcript persistence off. Every window
  `open` produced therefore discarded its own conversation and could never be
  indexed or found again. The launch now hands the terminal an environment with
  those markers removed: `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, the session
  id, entrypoint, exec path, messaging socket and token, and `CLAUDE_PID`.
  Configuration the user chose, `CLAUDE_CONFIG_DIR` included, is untouched.
  `pick` handed the same environment to `claude --resume` and is fixed with it.

## 0.15.0

- Fixed: `open` had no way to open a window on a current GNOME desktop. The
  emulator list predated ptyxis (GNOME's terminal since Fedora 41) and GNOME
  Console, so a box with either and nothing else fell through every candidate
  and printed the fallback. It now asks `xdg-terminal-exec` first - the
  freedesktop dispatcher, which honours whichever terminal the user chose - and
  knows ptyxis, kgx, foot, terminator and xfce4-terminal.
- Fixed: `open` blocked for as long as the window it opened stayed open. A
  foreground terminal (kitty, foot, xterm) *is* the window and does not exit
  while it is up, and `open` runs from inside a tool call, which hung with it.
  The launch is asynchronous now and lets go of the terminal it started.
- Fixed: `open` counted a terminal killed by a signal as a window that opened,
  and reported success with nothing on screen.
- Fixed: a non-numeric or negative `--days` silently either dropped the filter
  (`--days abc`) or matched nothing (`--days -3`). Both now mean no date filter
  and say so on stderr, so `--json` output stays clean. A fractional window
  (`--days 0.5` for the last twelve hours) still filters.
- Indexing no longer rescans the whole exchange list once per transcript, which
  was quadratic in the size of the corpus: 1500 sessions and 21 000 exchanges
  went from 3.9 s to 2.9 s, for a byte-identical index.
- Tests: `node test/run.mjs` builds its own corpus in a temporary directory and
  covers indexing, search, every filter, the relevance gate, `show`, `pick` and
  all four outcomes of a terminal launch. It never reads or writes a real
  `~/.claude`. GitHub Actions runs it on Node 18, 20 and 22, Linux and macOS.

## 0.14.2

- Fixed: `--self` no longer discards an explicit `--exclude` list; it only
  lifts the automatic current-session exclusion.
- Fixed: a non-numeric `--limit` or `--turns` falls back to the default
  instead of silently returning nothing.
- Fixed: an empty search result now carries the same `group` key as a
  non-empty one.
- `pick` usage line documents `--all`.
- Manifest: `repository`, `license`, `$schema` for the plugin directory.
- README: prerequisites and a terminal-install pointer that works outside a
  Claude Code session.

## 0.14.1

- Crisp SVG wordmark (the pixel art blurred under fractional scaling).
- Search-result table names the turn count `Requests`.

## 0.14.0

- Relevance gate: hits scoring below 25% of the top one are hidden and
  counted as `weak`; `--all` returns them. Results carry
  `relevant`/`weak`/`total`.

## 0.13.0

- Demo recordings (vhs) against a synthetic corpus; README shows them.

## 0.12.0

- `CLAUDE_CONFIG_DIR` honoured for corpus and index; `CCFIND_CONFIG_DIR`
  overrides it for ccfind alone.

## 0.11.0

- Dropped the duplicate slash command - the skill itself is user-invocable
  as `/ccfind:ccfind`.

## 0.10.0

- Mouse support in the terminal picker: click to select, wheel to scroll.

## 0.9.x

- 0.9.3: the picked session opens immediately instead of asking first.
- 0.9.2: the `/resume <id>` line is always the full id, never abbreviated.
- 0.9.1: `open` names the terminal app it used, not the mechanism.
- 0.9.0: `open <id>` - a new terminal window resumed on that session
  (tmux, iTerm2, Terminal, or the installed Linux emulator).

## 0.8.0

- Answers hand back `/resume <id>` so a picked session can open in place.

## 0.7.0

- The installed `ccfind` launcher resolves the plugin version at run time,
  so a plugin update needs no reinstall.
- Output language: English by default, the user's language in answers.

## 0.6.0

- Markdown-table answers; recovered a plugin.json truncated by a bad patch.

## 0.5.0

- Aligned single-block search output; every hit listed, not the top three.

## 0.4.0

- `install`/`uninstall`: puts a `ccfind` command on PATH, no alias needed.

## 0.3.x

- 0.3.1: the picker is always offered; the picked session answers the
  original question.
- 0.3.0: `pick` - an arrow-key session picker for the terminal; Enter runs
  `claude --resume` on the selection.

## 0.2.0

- `show <id>`: a session's user turns in order, without opening the
  transcript; every match reported and described.

## 0.1.x

- 0.1.1: readable search output, clearer install docs.
- 0.1.0: BM25 index and search over the local transcripts in
  `~/.claude/projects/`, JSON and human output, `stats` and `bench`.
