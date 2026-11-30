#!/usr/bin/env node
/**
 * SBD Build MCP server, 1.2.0
 *
 * The dev team's half of the SBD OPS board, exposed to Claude Code so the queue can
 * be worked from the same place the code is written.
 *
 * One board, five programs: WIP (belt), PSOP, OTIS, Blue Ops and David OG. Every
 * reading tool takes a `program` (or "all"), every item tool works on any item number
 * whatever its program, and EODs, releases and briefs are filed and read per program.
 *
 * Scope is deliberate and narrow. This is the board and only the board. Every tool here
 * calls one of the database functions or reads one of the views that the /build page
 * already uses, with the same publishable key that already sits in that page's source.
 * So this server can do nothing a person with the /build URL could not already do in a
 * browser, and nothing at all to the WIP platform, to intake, or to anyone else's surface.
 *
 * What it deliberately cannot do:
 *   - answer a decision (that is Ignacio's, and it stays his)
 *   - read or write intake
 *   - touch the WIP platform, its database or its code in any way
 *   - delete anything
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const VERSION = '1.2.0';
const SB_URL = process.env.SBD_URL || 'https://uwgpjjbbfwqiumzfkwuy.supabase.co';
const SB_KEY = process.env.SBD_KEY || 'sb_publishable_USi4uTOHHwrNjKXB3-bbDQ_Gzk7PN2q';
/** Whose name goes on a confirmation, a question or an EOD when the caller omits it. */
const WHO = process.env.SBD_WHO || '';

/* ------------------------------------------------------------- programs */

/** What each program is called on the board and where its new numbers come from. */
const PROGRAMS = {
  belt: { label: 'WIP', board: 'WIP (Belt) board', series: 'under 1000' },
  psop: { label: 'PSOP', board: 'PSOP board', series: '1001 to 1999' },
  otis: {
    label: 'OTIS', board: 'OTIS board',
    series: 'new items 2001 to 2999; rows moved from the WIP board on 19 Nov 2026 keep their numbers (239 to 281)',
  },
  blueops: {
    label: 'Blue Ops', board: 'Blue Ops board',
    series: 'new items 3001 to 3999; rows moved from the WIP board on 19 Nov 2026 keep their numbers (226 to 238)',
  },
  david: {
    label: 'David OG', board: 'David OG board',
    series: 'new items 4001 to 4999; rows moved from the WIP board on 19 Nov 2026 keep their numbers',
  },
};
const KNOWN = Object.keys(PROGRAMS);

const envProgram = String(process.env.SBD_PROGRAM || 'belt').trim().toLowerCase();
const DEFAULT_PROGRAM = KNOWN.includes(envProgram) ? envProgram : 'belt';
if (!KNOWN.includes(envProgram)) {
  console.error(`SBD_PROGRAM "${process.env.SBD_PROGRAM}" is not a board program; using belt. ` +
    `Use one of: ${KNOWN.join(', ')}.`);
}

/**
 * The program a call is about. `all` is allowed only where the tool says so.
 * An unknown name is refused rather than silently falling back, so a typo never
 * files an EOD on the wrong board.
 */
function progOf(a, { allowAll = false } = {}) {
  const raw = a && a.program != null ? String(a.program).trim().toLowerCase() : '';
  const p = raw === 'wip' ? 'belt' : raw === 'blue ops' || raw === 'blue_ops' ? 'blueops' : raw;
  if (!p) return DEFAULT_PROGRAM;
  if (p === 'all') {
    if (allowAll) return 'all';
    throw new Error('This tool works on one program at a time. Give belt, psop, otis, blueops or david.');
  }
  if (!KNOWN.includes(p)) {
    throw new Error(`"${a.program}" is not a board program. Use belt (WIP), psop, otis, blueops or david.`);
  }
  return p;
}
/** PostgREST filter for one program, or nothing for all of them. */
const pf = (p) => (p === 'all' ? '' : `&program=eq.${p}`);

const programSchema = (allowAll) => ({
  type: 'string',
  enum: allowAll ? [...KNOWN, 'all'] : KNOWN,
  description: allowAll
    ? `Which board: belt (WIP), psop, otis, blueops, david, or all. Defaults to SBD_PROGRAM (${DEFAULT_PROGRAM}).`
    : `Which board this belongs to: belt (WIP), psop, otis, blueops or david. Defaults to SBD_PROGRAM (${DEFAULT_PROGRAM}).`,
});

/* ----------------------------------------------------------------- http */

const headers = () => ({
  'Content-Type': 'application/json',
  apikey: SB_KEY,
  Authorization: `Bearer ${SB_KEY}`,
  Prefer: 'return=representation',
});

/** Errors from the database are written for humans. Pass them through unchanged. */
async function call(path, init) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    cache: 'no-store',
    ...init,
    headers: headers(),
  });
  let body = null;
  try { body = await res.json(); } catch { /* empty body is fine */ }
  if (!res.ok) {
    const msg = (body && (body.message || body.hint || body.details)) || res.statusText;
    throw new Error(`${msg} (${res.status})`);
  }
  return body;
}
const rpc = (fn, args = {}) =>
  call(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
const query = (path) => call(path, { method: 'GET' });

/* ---------------------------------------------------------------- dates */

/** The board runs on Central time, so "today" and "overdue" do too. */
const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const days = (d) =>
  Math.round((new Date(`${d}T12:00:00`) - new Date(`${today()}T12:00:00`)) / 86400000);
/** The date in force: what they sent back if they sent one, otherwise what was proposed. */
const agreed = (t) => (t.date_state === 'countered' ? t.counter_on : t.proposed_on);
/** The most recent weekday before today; on a Monday that is Friday. */
function lastWeekday() {
  const d0 = new Date(`${today()}T12:00:00`);
  do { d0.setDate(d0.getDate() - 1); } while (d0.getDay() === 0 || d0.getDay() === 6);
  return d0.toISOString().slice(0, 10);
}

/* --------------------------------------------------------------- shapes */

const ITEM_COLS =
  'number,title,status,priority,sprint,rank,origin,note,how_to_check,proposed_on,' +
  'date_state,counter_on,counter_note,answered_by,answered_at,shipped_on,verified_note,' +
  'updated_at,question_note,question_by,question_at,reply_note,reply_by,reply_at,program';

const DEC_COLS =
  'ref,question,blocks,note,raised_on,status,answer,reasoning,verdict,answered_on,' +
  'review_on,seen_at,seen_by,parent_ref,asked_by,program';

const openItems = (rows) => rows.filter((t) => t.status !== 'shipped');
const decidedOf = (dec) => dec.filter((d) => d.status !== 'open' && String(d.answer || '').trim());

/** One shape for an item everywhere, so the model never has to guess field names. */
function shapeItem(t) {
  const d = agreed(t);
  return {
    number: t.number,
    program: t.program,
    board: PROGRAMS[t.program] ? PROGRAMS[t.program].board : t.program,
    title: t.title,
    status: t.status,
    priority: t.priority,
    sprint: t.sprint,
    date: d || null,
    date_state: t.date_state || 'none',
    days_until: d ? days(d) : null,
    overdue: !!(d && days(d) < 0 && t.status !== 'shipped'),
    origin: t.origin || null,
    note: t.note || null,
    how_to_check: t.how_to_check || null,
    shipped_on: t.shipped_on || null,
    verified: t.verified_note || null,
    question_open: !!(t.question_at && !t.reply_at),
    question: t.question_note || null,
    reply: t.reply_note || null,
  };
}

function boardOrder(rows) {
  const p = { critical: 0, high: 1, medium: 2, low: 3 };
  return [...rows].sort((x, y) => {
    if ((x.rank == null) !== (y.rank == null)) return x.rank == null ? 1 : -1;
    if (x.rank != null && y.rank != null && x.rank !== y.rank) return x.rank - y.rank;
    const dx = agreed(x), dy = agreed(y);
    if (!!dx !== !!dy) return dx ? -1 : 1;
    if (dx && dy && dx !== dy) return dx < dy ? -1 : 1;
    return (p[x.priority] ?? 9) - (p[y.priority] ?? 9) || x.number - y.number;
  });
}

const ok = (data) => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});
const text = (s) => ({ content: [{ type: 'text', text: s }] });

/* ------------------------------------------------------------------ tools */

const whoSchema = (what) => ({ type: 'string', description: `${what} Defaults to SBD_WHO.` });

const TOOLS = [
  {
    name: 'sbd_programs',
    description:
      'The five boards on the SBD OPS record (WIP, PSOP, OTIS, Blue Ops, David OG): what each is ' +
      'called, which number series its new items use, and how many items are open, overdue and ' +
      'waiting on a date answer on each. Use it to see where the work is before picking a board.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sbd_status',
    description:
      'Everything on a board that is out of date or waiting on the dev team, in one call. ' +
      'Start here: items past their date, proposed dates that need an answer, a missing end of ' +
      'day report, unread answers from Ignacio, and (WIP board only) whether the sprint tracker ' +
      'spreadsheet is behind. Use program "all" for every board at once, broken out per board.',
    inputSchema: { type: 'object', properties: { program: programSchema(true) } },
  },
  {
    name: 'sbd_queue',
    description:
      'The open work on a board, in the order the board puts it: ranked items first, then by ' +
      'agreed date, then by priority. Use this to answer "what should I pick up". Program "all" ' +
      'gives every board in one list, each item labelled with its board.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(true),
        overdue_only: { type: 'boolean', description: 'Only items whose agreed date has passed.' },
        limit: { type: 'number', description: 'Cap the rows returned. Default 50.' },
      },
    },
  },
  {
    name: 'sbd_item',
    description:
      'One item in full, by its number, on any board: its note, how to check it, its date, and ' +
      'the history of questions, answers and date changes on it.',
    inputSchema: {
      type: 'object',
      properties: { number: { type: 'number', description: 'The item number, e.g. 122 or 2001.' } },
      required: ['number'],
    },
  },
  {
    name: 'sbd_dates_to_answer',
    description:
      'Dates Ignacio has proposed that are still waiting on the dev team to confirm or send back. ' +
      'These block his planning, so they are the cheapest thing to clear.',
    inputSchema: { type: 'object', properties: { program: programSchema(true) } },
  },
  {
    name: 'sbd_confirm_date',
    description:
      'Accept the date Ignacio proposed on an item (any board). Use only when the date is genuinely ' +
      'achievable. If it is not, use sbd_counter_date instead, which is never treated as a failure.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Item number.' },
        who: whoSchema('Who is confirming.'),
      },
      required: ['number'],
    },
  },
  {
    name: 'sbd_counter_date',
    description:
      'Send back a different date, with the reason. The reason is required and is taken as given, ' +
      'so write the real one. Works on an item whose date is still pending and on one whose ' +
      'agreed date has already passed, which is how a slip gets reported rather than going quiet.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Item number.' },
        date: { type: 'string', description: 'The date you can hit, as YYYY-MM-DD.' },
        reason: { type: 'string', description: 'Why it needs to move. Required.' },
        who: whoSchema('Who is sending it back.'),
      },
      required: ['number', 'date', 'reason'],
    },
  },
  {
    name: 'sbd_mark_done',
    description:
      'Mark an item done and take it off the queue. Evidence is required: say how you checked it ' +
      'is live in the running system, not that you believe it is. That line is published to leaders ' +
      'as the proof the item shipped, so write it for them.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Item number.' },
        evidence: {
          type: 'string',
          description:
            'How you checked it is live. For example "read the column straight back out of the ' +
            'live database" or "signed in as a granted assessor and reached the screen".',
        },
        date: { type: 'string', description: 'Date it went live, YYYY-MM-DD. Defaults to today.' },
        who: whoSchema('Who checked it.'),
      },
      required: ['number', 'evidence'],
    },
  },
  {
    name: 'sbd_ask_ignacio',
    description:
      'Ask a question against an item. The item shows as waiting on Ignacio until he replies, ' +
      'and stops counting against you. Use this rather than guessing at an ambiguous requirement. ' +
      'Questions for the day go up by 6 PM Central.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Item number.' },
        question: { type: 'string', description: 'What you need decided, in plain words.' },
        who: whoSchema('Who is asking.'),
      },
      required: ['number', 'question'],
    },
  },
  {
    name: 'sbd_answers',
    description:
      "Ignacio's answered decisions for a board, newest first, with his reasoning and whether the " +
      'team has marked each one read. Anything unread is something he is waiting to hear landed.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(true),
        unread_only: { type: 'boolean', description: 'Only answers nobody has marked read yet.' },
      },
    },
  },
  {
    name: 'sbd_got_it',
    description:
      'Mark one of Ignacio\'s answers read, so he can see it reached the team and stops chasing it. ' +
      'Only do this once the answer has actually been read and is clear enough to build from.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Decision reference, e.g. D-022.' },
        who: whoSchema('Who read it.'),
      },
      required: ['ref'],
    },
  },
  {
    name: 'sbd_not_clear',
    description:
      'Say an answer is not enough to build from. Raises a new question linked to the original and ' +
      'puts it on Ignacio\'s board. Be specific about the gap: a vague follow up costs a round trip.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Decision reference the answer is on, e.g. D-022.' },
        question: { type: 'string', description: 'What is missing, and what you would need to know.' },
        who: whoSchema('Who is asking.'),
      },
      required: ['ref', 'question'],
    },
  },
  {
    name: 'sbd_propose_from_answer',
    description:
      'Turn one of Ignacio\'s answers into a dated item. Use when an answer means something has to ' +
      'get built. The item lands on the same board as the decision, numbered in that board\'s series. ' +
      'You set the date you can hit; it reaches Ignacio as a date sent to him and he agrees it or ' +
      'sends back a different one. The decision is kept as the item\'s origin.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Decision reference the work comes from, e.g. D-022.' },
        title: { type: 'string', description: 'What gets built, in one line.' },
        date: { type: 'string', description: 'The date you can hit, as YYYY-MM-DD.' },
        reason: { type: 'string', description: 'Optional. Anything Ignacio should know about the date.' },
        priority: {
          type: 'string',
          enum: ['critical', 'high', 'medium', 'low'],
          description: 'Defaults to medium.',
        },
        who: whoSchema('Who is proposing.'),
      },
      required: ['ref', 'title', 'date'],
    },
  },
  {
    name: 'sbd_specs',
    description:
      'The write-ups behind items on a board. Where an item needs more than a line of context, ' +
      'the full detail lives here: what it is, why it is dated where it is, what already exists to ' +
      'copy, and how it will be judged done. This lists them. Use sbd_spec to read one in full.',
    inputSchema: { type: 'object', properties: { program: programSchema(true) } },
  },
  {
    name: 'sbd_spec',
    description:
      'One write-up in full, as markdown. Read this before starting an item that has one, because ' +
      'it usually names the existing pattern to copy and the evidence that will close the item. ' +
      'Give it either the item number or the slug.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Item number, e.g. 135 or 2001.' },
        slug: { type: 'string', description: 'Slug from sbd_specs, e.g. curriculum-135-grant.' },
      },
    },
  },
  {
    name: 'sbd_brief',
    description:
      "The latest morning brief from Ignacio for a board, in full, plus anything he added after it " +
      'went out. It carries the day\'s priorities, what is specifically not being asked for, and ' +
      'the questions he wants answered in tonight\'s EOD.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(false),
        limit: { type: 'number', description: 'How many briefs back. Default 1.' },
      },
    },
  },
  {
    name: 'sbd_feature_briefs',
    description:
      'Feature briefs for a board: the long read for one feature, kept apart from the daily brief. ' +
      'Without a number, lists them. With id, returns that one in full.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(true),
        id: { type: 'string', description: 'Feature brief id from the list, to read it in full.' },
      },
    },
  },
  {
    name: 'sbd_releases',
    description:
      'Releases already recorded on a board, newest first, with the items each one covers. Check ' +
      'here before sbd_post_release so the same release is not recorded twice.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(true),
        limit: { type: 'number', description: 'How many. Default 10.' },
      },
    },
  },
  {
    name: 'sbd_post_eod',
    description:
      'File the end of day report for one board. One EOD per board per day: if you worked on two ' +
      'boards, file one for each. Filing again for the same board and day replaces that report. ' +
      'This is the record Ignacio reconciles the board against, so what goes here is what is ' +
      'believed to have happened. Anything under needs_ignacio becomes a decision on his board.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(false),
        completed: {
          type: 'string',
          description: 'What was finished today, and for each one how it can be checked.',
        },
        qa: { type: 'string', description: 'What was verified today, and how.' },
        still_working: {
          type: 'array',
          description: 'Work in flight. Each entry carries what it is and when it is expected live.',
          items: {
            type: 'object',
            properties: {
              what: { type: 'string' },
              expected: { type: 'string', description: 'Expected live date, YYYY-MM-DD, or a range with its reason.' },
            },
            required: ['what'],
          },
        },
        needs_ignacio: {
          type: 'string',
          description: 'What is blocked on a decision from Ignacio. Leave empty if nothing is.',
        },
        date: { type: 'string', description: 'Report date as YYYY-MM-DD. Defaults to today (Central).' },
        author: { type: 'string', description: 'Who is filing it. Defaults to SBD_WHO.' },
      },
      required: ['completed'],
    },
  },
  {
    name: 'sbd_post_release',
    description:
      'Record a release on one board: what went out, how it was verified, and which items it covers.',
    inputSchema: {
      type: 'object',
      properties: {
        program: programSchema(false),
        summary: { type: 'string', description: 'One line on what shipped.' },
        detail: { type: 'string', description: 'What changed, in more depth.' },
        verification: { type: 'string', description: 'How it was checked against the running system.' },
        item_numbers: {
          type: 'array',
          items: { type: 'number' },
          description: 'Item numbers this release covers.',
        },
        outcome: {
          type: 'string',
          enum: ['live', 'rolled-back'],
          description: 'live (default) or rolled-back.',
        },
        date: { type: 'string', description: 'Release date as YYYY-MM-DD. Defaults to today (Central).' },
      },
      required: ['summary'],
    },
  },
  {
    name: 'sbd_tracker_synced',
    description:
      'Record that the sprint tracker spreadsheet has been brought up to date. The sheet is the WIP ' +
      'board\'s ledger only; the other boards have no sheet. Clears the "needs updating" line on the ' +
      'build page. Only call this after the sheet has actually been updated.',
    inputSchema: {
      type: 'object',
      properties: { who: whoSchema('Who updated it.') },
    },
  },
];

/* --------------------------------------------------------------- handlers */

const whoOr = (a) => (a && a.who) || WHO || 'Dev team';
const isoDate = (s, field) => {
  if (s == null || s === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) throw new Error(`${field} must be YYYY-MM-DD.`);
  return String(s);
};

/** One board's status, from rows already loaded for every board. */
function statusFor(p, { items, dec, eods, mark }) {
  const mine = items.filter((t) => t.program === p);
  const open = openItems(mine);
  const overdue = open.filter((t) => { const d = agreed(t); return d && days(d) < 0; });
  const pending = open.filter((t) => t.date_state === 'pending');
  const quiet = open.filter((t) => t.updated_at && days(String(t.updated_at).slice(0, 10)) <= -10);
  const unread = decidedOf(dec.filter((d) => d.program === p)).filter((d) => !d.seen_at);
  const eodDue = lastWeekday();
  const lastEod = eods.filter((e) => e.program === p).map((e) => e.report_date).sort().pop() || null;
  // A board is in active build once the team has filed on it or has a date agreed on it.
  // Only then is a missing EOD flagged, so a board nobody is working yet does not nag daily.
  const active = !!lastEod || open.some((t) => t.date_state === 'confirmed' || t.date_state === 'countered');

  const needs = [];
  let synced = null;
  if (p === 'belt') {
    synced = mark ? String(mark.at).slice(0, 10) : null;
    const movedSince = mark
      ? mine.filter((t) => t.updated_at && t.updated_at > mark.at).length
      : mine.length;
    if (!synced || synced < eodDue || movedSince)
      needs.push(`Sprint tracker spreadsheet needs updating. Last marked updated ${synced || 'never'}${movedSince ? `, ${movedSince} items changed since` : ''}.`);
  }
  if (overdue.length) needs.push(`${overdue.length} item(s) past their agreed date. Mark done or send a new date.`);
  if (pending.length) needs.push(`${pending.length} proposed date(s) waiting on you.`);
  if (active && (!lastEod || lastEod < eodDue))
    needs.push(`No end of day report on this board since ${lastEod || 'ever'}. The last one due was ${eodDue}.`);
  if (quiet.length) needs.push(`${quiet.length} item(s) have not moved in ten days.`);
  if (unread.length) needs.push(`${unread.length} of Ignacio's answers are unread.`);

  return {
    program: p,
    board: PROGRAMS[p].board,
    needs_updating: needs,
    all_current: needs.length === 0,
    counts: {
      open: open.length,
      overdue: overdue.length,
      dates_to_answer: pending.length,
      unread_answers: unread.length,
      untouched_ten_days: quiet.length,
    },
    overdue_items: overdue.map(shapeItem),
    dates_to_answer: pending.map(shapeItem),
    unread_answer_refs: unread.map((d) => d.ref),
    last_eod: lastEod,
    eod_due_for: active ? eodDue : null,
    ...(p === 'belt' ? { tracker_last_synced: synced } : {}),
  };
}

async function handle(name, a = {}) {
  switch (name) {
    case 'sbd_programs': {
      const rows = await query('tracker_items?select=number,status,program,proposed_on,counter_on,date_state');
      return ok({
        default_program: DEFAULT_PROGRAM,
        programs: KNOWN.map((p) => {
          const open = openItems(rows.filter((t) => t.program === p));
          return {
            program: p,
            board: PROGRAMS[p].board,
            numbers: PROGRAMS[p].series,
            open: open.length,
            overdue: open.filter((t) => { const d = agreed(t); return d && days(d) < 0; }).length,
            dates_to_answer: open.filter((t) => t.date_state === 'pending').length,
          };
        }),
      });
    }

    case 'sbd_status': {
      const p = progOf(a, { allowAll: true });
      const [items, dec, eods, mark, briefs] = await Promise.all([
        query(`tracker_items?select=${ITEM_COLS}&order=number.asc${pf(p)}`),
        query(`decisions?select=${DEC_COLS}&order=answered_on.desc.nullslast${pf(p)}`),
        query(`eod_reports?select=report_date,program&order=report_date.desc&limit=200${pf(p)}`),
        query('ops_marks?select=key,at,by&key=eq.tracker_synced'),
        query(`briefs?select=brief_date,program&order=brief_date.desc&limit=50${pf(p)}`),
      ]);
      const ctx = { items, dec, eods, mark: mark && mark[0] ? mark[0] : null };
      const latestBrief = (q) => (briefs.find((b) => b.program === q) || {}).brief_date || null;
      if (p !== 'all') return ok({ ...statusFor(p, ctx), latest_brief: latestBrief(p) });
      const boards = KNOWN.map((q) => ({ ...statusFor(q, ctx), latest_brief: latestBrief(q) }));
      return ok({
        all_current: boards.every((b) => b.all_current),
        boards_needing_attention: boards.filter((b) => !b.all_current).map((b) => b.board),
        boards,
      });
    }

    case 'sbd_queue': {
      const p = progOf(a, { allowAll: true });
      const rows = openItems(await query(`tracker_items?select=${ITEM_COLS}&order=number.asc${pf(p)}`));
      const shaped = boardOrder(rows).map(shapeItem);
      const out = a.overdue_only ? shaped.filter((t) => t.overdue) : shaped;
      return ok(out.slice(0, Number(a.limit) || 50));
    }

    case 'sbd_item': {
      const n = Number(a.number);
      if (!Number.isInteger(n)) throw new Error('Give the item number, e.g. 122 or 2001.');
      const [rows, thread, spec] = await Promise.all([
        query(`tracker_items?select=${ITEM_COLS}&number=eq.${n}`),
        query(`tracker_thread?select=kind,body,by_name,at,note&item_number=eq.${n}&order=at.asc&limit=50`)
          .catch(() => []),
        query(`build_specs?select=slug&item_number=eq.${n}&limit=1`).catch(() => []),
      ]);
      if (!rows.length) throw new Error(`No item numbered ${n} on any board.`);
      return ok({
        ...shapeItem(rows[0]),
        has_write_up: spec.length ? `sbd_spec ${n}` : null,
        history: thread,
      });
    }

    case 'sbd_dates_to_answer': {
      const p = progOf(a, { allowAll: true });
      const rows = openItems(await query(`tracker_items?select=${ITEM_COLS}&order=number.asc${pf(p)}`));
      return ok(rows.filter((t) => t.date_state === 'pending').map(shapeItem));
    }

    case 'sbd_confirm_date':
      return ok(await rpc('answer_date', {
        p_number: Number(a.number), p_action: 'confirm', p_who: whoOr(a),
      }));

    case 'sbd_counter_date':
      return ok(await rpc('answer_date', {
        p_number: Number(a.number), p_action: 'counter',
        p_new_date: isoDate(a.date, 'date'), p_reason: a.reason, p_who: whoOr(a),
      }));

    case 'sbd_mark_done':
      return ok(await rpc('mark_done', {
        p_number: Number(a.number), p_evidence: a.evidence, p_who: whoOr(a),
        p_date: isoDate(a.date, 'date') || today(),
      }));

    case 'sbd_ask_ignacio':
      return ok(await rpc('ask_answer', {
        p_number: Number(a.number), p_question: a.question, p_who: whoOr(a),
      }));

    case 'sbd_answers': {
      const p = progOf(a, { allowAll: true });
      const [dec, items] = await Promise.all([
        query(`decisions?select=${DEC_COLS}&order=answered_on.desc.nullslast,ref.desc${pf(p)}`),
        query('tracker_items?select=number,origin,status,proposed_on,counter_on,date_state,program'),
      ]);
      const decided = decidedOf(dec);
      const list = a.unread_only ? decided.filter((d) => !d.seen_at) : decided;
      return ok(list.map((d) => {
        const linked = items.find((t) => t.origin === d.ref);
        return {
          ref: d.ref,
          program: d.program,
          question: d.question,
          answer: d.answer,
          reasoning: d.reasoning || null,
          verdict: d.verdict || null,
          status: d.status,
          answered_on: d.answered_on,
          context: d.note || null,
          read: !!d.seen_at,
          read_by: d.seen_by === 'carryover' ? null : d.seen_by || null,
          predates_the_answers_tab: d.seen_by === 'carryover',
          scheduled_as: linked
            ? { number: linked.number, date: agreed(linked), date_state: linked.date_state }
            : null,
        };
      }));
    }

    case 'sbd_got_it':
      return ok(await rpc('ack_decision', { p_ref: a.ref, p_who: whoOr(a) }));

    case 'sbd_not_clear':
      return ok(await rpc('follow_up_decision', {
        p_ref: a.ref, p_question: a.question, p_who: whoOr(a),
      }));

    case 'sbd_propose_from_answer':
      return ok(await rpc('propose_from_decision', {
        p_ref: a.ref, p_what: a.title, p_date: isoDate(a.date, 'date'),
        p_who: whoOr(a), p_why: a.reason || null, p_priority: a.priority || 'medium',
      }));

    case 'sbd_specs': {
      const p = progOf(a, { allowAll: true });
      const rows = await query(
        'build_specs?select=slug,item_number,title,summary,updated_at,program' +
        `&order=item_number.asc.nullsfirst${pf(p)}`,
      );
      if (!rows.length) return text(`No write-ups have been published on the ${p === 'all' ? 'board' : PROGRAMS[p].board} yet.`);
      return ok(rows.map((r) => ({
        slug: r.slug,
        program: r.program,
        item: r.item_number,
        title: r.title,
        summary: r.summary,
        updated: r.updated_at,
        read_it_with: `sbd_spec ${r.item_number != null ? r.item_number : r.slug}`,
      })));
    }

    case 'sbd_spec': {
      if (a.number == null && !a.slug) {
        return text('Give it an item number or a slug. sbd_specs lists what is available.');
      }
      const where = a.slug
        ? `slug=eq.${encodeURIComponent(a.slug)}`
        : `item_number=eq.${Number(a.number)}`;
      const rows = await query(
        `build_specs?select=slug,item_number,program,title,summary,body,author,updated_at&${where}&limit=1`,
      );
      if (!rows.length) {
        return text('Nothing written up under that. Run sbd_specs to see what has a detail page.');
      }
      return ok(rows[0]);
    }

    case 'sbd_brief': {
      const p = progOf(a);
      const rows = await query(
        `briefs?select=brief_date,author,body,program&order=brief_date.desc&limit=${Number(a.limit) || 1}${pf(p)}`,
      );
      if (!rows.length) return text(`No brief has been sent on the ${PROGRAMS[p].board} yet.`);
      const since = rows[rows.length - 1].brief_date;
      const adds = await query(
        `eod_addenda?select=addendum_date,author,body,created_at&addendum_date=gte.${since}` +
        `&order=created_at.asc${pf(p)}`,
      ).catch(() => []);
      return ok({ briefs: rows, added_since: adds });
    }

    case 'sbd_feature_briefs': {
      const p = progOf(a, { allowAll: true });
      if (a.id) {
        const rows = await query(
          `feature_briefs?select=id,feature,feature_label,brief_date,title,body,author,program,updated_at` +
          `&id=eq.${encodeURIComponent(a.id)}&limit=1`,
        );
        if (!rows.length) return text('No feature brief with that id. Run sbd_feature_briefs to list them.');
        return ok(rows[0]);
      }
      const rows = await query(
        `feature_briefs?select=id,feature,feature_label,brief_date,title,author,program,updated_at` +
        `&order=brief_date.desc,updated_at.desc${pf(p)}`,
      );
      if (!rows.length) return text('No feature briefs on that board yet.');
      return ok(rows);
    }

    case 'sbd_releases': {
      const p = progOf(a, { allowAll: true });
      const rows = await query(
        `releases?select=released_on,outcome,summary,verification,item_numbers,program` +
        `&order=released_on.desc,created_at.desc&limit=${Number(a.limit) || 10}${pf(p)}`,
      );
      if (!rows.length) return text('No releases recorded on that board yet.');
      return ok(rows);
    }

    case 'sbd_post_eod': {
      const p = progOf(a);
      const out = await rpc('post_eod', {
        p_date: isoDate(a.date, 'date') || today(),
        p_author: a.author || WHO || 'Dev team',
        p_completed: a.completed,
        p_qa: a.qa || null,
        p_still_working: a.still_working || [],
        p_needs_ignacio: a.needs_ignacio || null,
        p_program: p,
      });
      return ok({ ...out, board: PROGRAMS[p].board });
    }

    case 'sbd_post_release': {
      const p = progOf(a);
      const out = await rpc('post_release', {
        p_date: isoDate(a.date, 'date') || today(),
        p_outcome: a.outcome || 'live',
        p_summary: a.summary,
        p_detail: a.detail || null,
        p_verification: a.verification || null,
        p_item_numbers: (a.item_numbers || []).map(Number),
        p_program: p,
      });
      return ok({ ...out, board: PROGRAMS[p].board });
    }

    case 'sbd_tracker_synced':
      return ok(await rpc('mark_tracker_synced', { p_who: whoOr(a) }));

    default:
      throw new Error(`Unknown tool ${name}.`);
  }
}

/* ----------------------------------------------------------------- server */

const server = new Server(
  { name: 'sbdops-build', version: VERSION },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    return await handle(req.params.name, req.params.arguments || {});
  } catch (e) {
    // Hand the model the actual message. The database writes these for people.
    return { content: [{ type: 'text', text: `Could not do that: ${e.message}` }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
