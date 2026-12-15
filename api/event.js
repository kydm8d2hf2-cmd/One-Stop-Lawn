// api/event.js — anonymous analytics collector for One Stop Lawn
//
// Receives a single event name from the client and writes one row to the Supabase
// `events` table. Deliberately minimal: no batching, no queue, no retry, no reads.
//
// Why this file exists at all: the Supabase service role key must never ship inside
// index.html, because anyone can unpack the app bundle and read it. That key can
// delete the whole table. So the client posts here, and this endpoint -- running on
// Vercel where the key lives in an env var -- does the insert server-side.
//
// Privacy: no accounts, no device identifiers, no IP address, no contact details.
// Rows cannot be tied to a person.
// Since v1.9 they carry a session id -- random per app launch, memory-only, discarded
// on close -- so events within ONE session can be grouped, but nothing links two
// sessions or identifies a device. Still "not linked to the user / not used for
// tracking" on both stores.
//
// Matches api/ask.js and api/rachio.js: ESM, same CORS setup, same checkSecret gate.
import { checkSecret } from "./_lib/checkSecret.js";

// Whitelist. An event name not on this list is dropped without an insert.
// This is the main defence against junk rows -- the endpoint is public, and at 40
// installs a single script pointed at it could bury the real numbers. Adding a new
// event later means adding it here first, on purpose.
const ALLOWED_EVENTS = new Set([
  "onboarding_started",
  "onboarding_completed",
  "explore_started",
  "paywall_shown",
  "explore_expired",
  "trial_started",
  // v1.7 -- AI usage. Photo requests route to Sonnet and text to Haiku, so the split
  // maps directly onto spend. Milestones are per calendar month, matching the tier
  // caps: 15 (Plus), 100 (Premium), 150 (Pro). 25 is the explore-window cap.
  "ai_query_text",
  "ai_query_photo",
  "ai_milestone_1",
  "ai_milestone_5",
  "ai_milestone_15",
  "ai_milestone_25",
  "ai_milestone_50",
  "ai_milestone_75",
  "ai_milestone_100",
  "ai_milestone_150",
  // v1.8 -- paywall clarity. paywall_shown could not tell the post-onboarding upsell
  // apart from the blocking wall at expiry; those are very different signals.
  // paywall_shown is kept one more version so the new data stays comparable.
  "paywall_upsell",
  "paywall_blocking",
  "paywall_dismissed",
  // v1.8 -- ai_query_* only fires on a COMPLETED request, so someone who opens the AI
  // and backs out looked identical to someone who never found it.
  "ai_screen_opened",
  // v2.0 -- fired when someone exhausts their AI allowance. The most engaged users in
  // the funnel are the only ones who can reach it, and until now they were invisible.
  "ai_limit_reached",
  // v1.11 -- fired once per app launch. Every other event needs a specific action, so a
  // user who opens the app and browses leaves no trace. Without this, "nobody reached
  // day 7" and "they reached it and never came back" are the same empty result.
  "app_opened",
  // v1.14 -- a starter question tapped. The point of the starters is to get a first
  // question asked, so the number worth watching is not taps but whether ai_query_*
  // follows them.
  "ai_starter_tapped",
  // v1.18 core-action events. Everything above this line is acquisition, paywall or AI;
  // nothing recorded whether anyone actually USED the app after setup, so a productive
  // session and an abandoned one looked identical in the data.
  "journal_entry_added",
  "shed_item_added",
  "lawn_measured",
  "wof_photo_added",
  "journal_photo_added",
  "shed_attachment_added",
  // v1.21 -- fired when the app is opened by tapping a scheduled notification. The only
  // way to tell whether the day-1/day-3 return nudges actually bring anyone back.
  "opened_from_notification",
  // v1.21 instrumentation --------------------------------------------------------
  // js_error: window.onerror / unhandledrejection, once per launch.
  // app_restarted_unexpectedly: relaunch within 60s of the last interaction, i.e. a
  //   crash, an ANR, or the OS reclaiming the WebView. Play reports "data unavailable"
  //   for crashes below a minimum user count, so this is the only route to that number.
  // ai_answer_ok / ai_answer_failed: ai_query_* fires BEFORE the call is attempted, so
  //   it only means "allowed past the paywall". These say whether an answer came back.
  // affiliate_click: one delegated listener over all 362 shop links. No href is sent.
  // onboarding_step_N: where in the 8-step wizard people stop. Completion is 70% on
  //   1.20 against 90.9% on 1.15 and nothing so far says which screen loses them.
  "js_error",
  "app_restarted_unexpectedly",
  "ai_answer_ok",
  "ai_answer_failed",
  "affiliate_click",
  "onboarding_step_1",
  "onboarding_step_2",
  "onboarding_step_3",
  "onboarding_step_4",
  "onboarding_step_5",
  "onboarding_step_6",
  "onboarding_step_7",
  "onboarding_step_8",
  // v1.22: a launch that finds a photo-picker stamp under ten minutes old, i.e. the app
  // was killed while the camera or gallery was open. Diagnostic only.
  "app_restarted_after_photo",
  // v1.23: Android browser-component age bracket, once per install. Buckets, not models.
  "webview_lt87",
  "webview_87_91",
  "webview_92plus",
  // v1.24: no readable browser version; and which locked feature a free user reached for.
  "webview_unknown",
  "locked_tap_ai",
  "locked_tap_photo_id",
  "locked_tap_tasks",
  "locked_tap_reports",
  "locked_tap_journal_photo",
  "locked_tap_wall",
  "locked_tap_shed",
  "locked_tap_baseline",
  "paywall_free_offer",
  "locked_tap_soil_scan"
]);

// Defensive cap on the free-text fields. Nothing legitimate approaches these.
function clean(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 32);
  return s.length ? s : null;
}

// v1.9: session id. Random, generated fresh at every app start, held in memory only
// and discarded when the app closes -- NOT a device id and not persisted anywhere.
// Two launches on the same phone produce two unrelated ids, so it cannot follow a
// person over time. Restricted to the charset the client generates so a caller cannot
// smuggle anything else into the column.
function cleanSession(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 40);
  return /^[A-Za-z0-9_-]{8,40}$/.test(s) ? s : null;
}

// v1.14: install id. Random, generated once on the device, kept in local storage and
// reset by a reinstall. Same validation as the session id -- restricted to the charset
// the client generates so nothing else can reach the column.
function cleanInstall(v) {
  return cleanSession(v);
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-App-Secret");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).end();

  // Same gate as /api/ask and /api/rachio. checkSecret writes its own 403 and returns
  // false; it fails open while APP_SHARED_SECRET is unset on Vercel.
  if (!checkSecret(req, res)) return;

  // ?debug=1 returns what actually happened instead of a bare 204. For your curl test
  // during setup only -- the app never sends it. Leaking nothing sensitive either way,
  // but without it a failed insert is invisible and you would be debugging an empty
  // table with no signal.
  const debug = req.query && (req.query.debug === "1" || req.query.debug === "true");
  const done = (status, payload) =>
    debug ? res.status(200).json({ ok: status === "inserted", status, ...payload })
          : res.status(204).end();

  try {
    const body = req.body || {};
    const event = clean(body.event);

    if (!event || !ALLOWED_EVENTS.has(event)) {
      // Unknown or missing event name. Silently dropped, no insert, no error to the
      // client -- analytics must never surface a problem to the user.
      return done("rejected_event_name", { received: event });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SERVICE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!SUPABASE_URL || !SERVICE_KEY) {
      // Env vars not set yet. Deploy-before-configure stays safe, matching the
      // fail-open spirit of checkSecret.js.
      console.error("[event] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set");
      return done("not_configured", {});
    }

    // Insert via Supabase's PostgREST endpoint. Plain fetch on purpose: no supabase-js,
    // so there is no dependency to install and no package.json needed in the web repo.
    // created_at and day are left to the column defaults -- the client is never trusted
    // with time, which also means a device with a wrong clock cannot skew the data.
    const url = SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/events";
    const r = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SERVICE_KEY,
        "Authorization": "Bearer " + SERVICE_KEY,
        "Prefer": "return=minimal"
      },
      body: JSON.stringify({
        event: event,
        platform: clean(body.platform),
        app_version: clean(body.app_version),
        session_id: cleanSession(body.session_id),
        install_id: cleanInstall(body.install_id)
      })
    });

    if (!r.ok) {
      const detail = await r.text().catch(() => "");
      console.error("[event] supabase insert failed", r.status, detail);
      return done("insert_failed", { supabase_status: r.status, detail: detail.slice(0, 300) });
    }

    return done("inserted", { event });
  } catch (err) {
    // Never throw, never 500. A broken analytics pipe must not produce anything the
    // client could interpret as a real failure.
    console.error("[event] unexpected error", err && err.message);
    return done("error", { message: err && err.message });
  }
}
