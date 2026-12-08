# SBD Build, from Claude Code

An MCP server that puts the `/build` board inside your terminal. Read the queue, answer
dates, mark work done, read Ignacio's answers and file the end of day report without
opening a browser or writing a status update by hand.

Version 1.2.0 covers all five boards on the one record:

| Program | Board | New item numbers |
|---|---|---|
| `belt` | WIP (Belt) | under 1000 |
| `psop` | PSOP | 1001 to 1999 |
| `otis` | OTIS | 2001 to 2999 (rows moved on 19 Nov keep 239 to 281) |
| `blueops` | Blue Ops | 3001 to 3999 (rows moved on 19 Nov keep 226 to 238) |
| `david` | David OG | 4001 to 4999 (rows moved on 19 Nov keep their numbers) |

## Upgrading from 1.1.0 (the zip)

1.1.0 was handed over as a zip and never lived in this repo. Replace it with this folder:
pull the repo, run `npm install` in `mcp/`, then remove the old server and add this one
with the command below. Your `SBD_WHO` and `SBD_PROGRAM` settings carry over as they were.

```bash
claude mcp remove sbd-build
```

## Install

Node 18 or newer. From the repo root:

```bash
cd mcp
npm install
```

Then register it with Claude Code, putting your own name in so confirmations and
questions land with the right person on them:

```bash
claude mcp add sbd-build \
  --env SBD_WHO="Shawn" \
  -- node /absolute/path/to/sbdops/mcp/server.js
```

Sriman and Asif each run the same command with their own name. Nothing else needs configuring: the
project URL and the publishable key are already in the server, exactly as they are in
the page source.

To make a different board your default, add `--env SBD_PROGRAM="otis"` (or `psop`,
`blueops`, `david`). Without it the default is the WIP board. Either way, every tool
takes a `program` to work on another board for one call, so one install covers all five.

Check it came up:

```bash
claude mcp list
```

## Start every session with one call

```
sbd_status
```

It returns everything that is out of date or waiting on you in one shot: items past
their agreed date, proposed dates that need an answer, whether an end of day report is
missing, how many of Ignacio's answers are unread, and on the WIP board whether the
sprint tracker spreadsheet is behind. If `all_current` comes back true, the board
matches the work and there is nothing to clear.

`sbd_status program=all` does the same for every board at once, broken out per board.
A missing EOD is only flagged on a board the team is actively building (one with an EOD
filed or a date agreed), so a board nobody has started does not nag every day.

## The tools

**Reading**

| Tool | What it gives you |
|---|---|
| `sbd_programs` | The five boards, their number series, and open, overdue and date counts on each. |
| `sbd_status` | Everything out of date or waiting on you. Start here. Takes `all`. |
| `sbd_queue` | Open work in board order. `overdue_only` narrows it. Takes `all`. |
| `sbd_item` | One item in full on any board, with its note, how to check it and its history. |
| `sbd_dates_to_answer` | Dates Ignacio proposed that still need a yes or a different date. |
| `sbd_answers` | Ignacio's decisions with his reasoning, and whether each is read. |
| `sbd_brief` | The morning brief for a board in full, plus anything he added after it. |
| `sbd_feature_briefs` | The long read for one feature. Lists them, or one in full by id. |
| `sbd_specs` | Which items carry a detail write-up. |
| `sbd_spec` | One write-up in full, as markdown. |
| `sbd_releases` | Releases already recorded, so the same one is not recorded twice. |

Every reading tool takes `program`. Tools that act on an item by number
(`sbd_item`, `sbd_confirm_date`, `sbd_counter_date`, `sbd_mark_done`, `sbd_ask_ignacio`)
work on any board, because item numbers are unique across the record.

**Dates**

| Tool | What it does |
|---|---|
| `sbd_confirm_date` | Accept the proposed date. |
| `sbd_counter_date` | Send back a date you can hit, with the reason. Required. |

`sbd_counter_date` also works on an item whose date has already passed. That is how a
slip gets reported instead of going quiet, and it is never treated as a failure.

**Work**

| Tool | What it does |
|---|---|
| `sbd_mark_done` | Close an item. Evidence required, see below. |
| `sbd_ask_ignacio` | Ask a question against an item. It shows as waiting on him. |
| `sbd_post_release` | Record what shipped and how it was verified. |
| `sbd_tracker_synced` | Say the sprint tracker spreadsheet is up to date. |

**Answers from Ignacio**

| Tool | What it does |
|---|---|
| `sbd_got_it` | Mark an answer read so he can see it landed. |
| `sbd_not_clear` | Say it is not enough to build from. Raises a linked question. |
| `sbd_propose_from_answer` | Turn an answer into a dated tracker item. |

**End of day**

`sbd_post_eod` takes what was completed, what was verified, what is still in flight with
expected dates, and anything blocked on Ignacio. What goes under `needs_ignacio` becomes
a decision on his board rather than a line he might skim past.

One EOD per board per day. If the day's work touched OTIS and PSOP, file one with
`program=otis` and one with `program=psop`. Filing again for the same board and day
replaces that day's report. `sbd_post_release` is per board the same way, and its
outcome is `live` (the default) or `rolled-back`.

The sprint tracker spreadsheet is the WIP board's ledger only. The other boards have no
sheet; the board is their record.

## Items that carry a write-up

Where an item needs more than a line of context, there is a full write-up behind it: what it is,
why it is dated where it is, what already exists in the codebase to copy, and the evidence that
will close it. Those also appear under **More details** on the board.

```
sbd_specs          # what has one
sbd_spec 135       # read it in full
```

Read it before starting the item. It usually names the existing pattern to copy, which is normally
the difference between a day and a week.

## The one rule worth reading

`sbd_mark_done` asks for evidence, and it means it. Say how you checked the thing is live
in the running system, not that you believe it is. That line is published to leadership as
the proof the item shipped.

Good: *read the column straight back out of the live database.*
Good: *signed in as a granted assessor and reached the Assessment Queue screen.*
Not enough: *done*, *tested*, *works.*

## What this cannot do

Scope is narrow on purpose. Every tool calls one of the database functions the `/build`
page already calls, with the same publishable key that already sits in that page's
source. So this server can do nothing a person with the `/build` URL could not already do
in a browser.

It cannot answer a decision, which is Ignacio's and stays his. It cannot read or write
intake. It cannot delete anything. And it has no path of any kind to the Belt platform
database, which is read only from the ops side and stays that way.

## Environment

| Variable | Default | For |
|---|---|---|
| `SBD_WHO` | none | Your name on confirmations, questions, EODs. Set it. |
| `SBD_PROGRAM` | `belt` | The board a call uses when it does not name one: `belt`, `psop`, `otis`, `blueops` or `david`. |
| `SBD_URL` | the SBD OPS project URL | Only if the project ever moves. |
| `SBD_KEY` | the publishable key | Only if the key is ever rotated. |

The key is publishable by design. It is not a secret, which is why this needs no
credential setup and no `.env` file.
