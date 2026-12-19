/**
 * Poppy 2.0 — backend for the family grocery app.
 *
 * Lives inside the "Poppy 2.0 (app data)" Google Sheet (Extensions → Apps Script).
 * Deployed as a web app; the GitHub Pages front end talks to it with POST requests.
 *
 * Setup (once):
 *   1. Project Settings → Script Properties → add FAMILY_PASSCODE = <your passcode>
 *   2. Run setup() once from the editor and approve the permissions prompt.
 *   3. Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone.
 *   4. Copy the /exec URL into config.js in the repo.
 */

const TABS = {
  items: 'Items',
  list: 'List',
  meals: 'Meals',
  plan: 'Plan',
  receipts: 'Receipts',
  review: 'Review',
  settings: 'Settings',
  stock: 'Stock',
  ideas: 'Meal Ideas',
  feedback: 'App Feedback',
  products: 'Products',
  jobs: 'Cart Jobs',
  points: 'Points',
  lunches: 'Lunches',
  schoolMenu: 'School Menu',
  teamWeeks: 'Team Weeks', // api 87
};

// School lunches, buy or pack (api 78; a parent's 💡, Dec 5: "pull whether the girls buy or pack for lunch", then the
// owner: "we want the pack/buy decision to be facilitated in Poppy; we can send to Hearth if needed"). One row per
// choice, append-only, created on first use; the newest row for a date + kid wins. choice: pack | buy | off (no
// school that day / home). A kid sets her own days; a parent sets anyone's.
const LUNCH_HEAD = ['date', 'who', 'choice', 'by', 'at'];
const LUNCH_CHOICES = ['pack', 'buy', 'off', ''];
const LUNCH_DAYS_BACK = 7;
const LUNCH_DAYS_AHEAD = 21;
// School Menu (api 79; the owner: "we need a way to get the school lunch option as a reference point as the girls select
// buy or pack … something we can automate"): what each school serves, written by the cart runner on the owner's computer
// from each school's own menu site (Settings school_menus), read-only for the app. Which kid goes where: Settings
// lunch_schools ("Kid=CODE; Kid2=CODE2"). School names and menu links live only in Settings (this repo is public).
const SCHOOL_MENU_HEAD = ['date', 'school', 'entree', 'sides', 'note', 'source', 'at'];
// api 80 (owner: "the No School button is too much … I can get you the school calendar for the year so that info can be
// hard coded in"): no-school days come from School Menu rows whose note says so (from the school calendar, source
// "school calendar", or from the menu), not from a button.
const NO_SCHOOL_RE = /no school|school closed|holiday break|winter break|spring break/i;

// Points (api 16): points earned outside the Inbox (adding to the List, asking for a meal, handling a kid's
// request). Append-only ledger, created on first use. Inbox points stay on their Review rows.
const POINTS_HEAD = ['at', 'to', 'pts', 'why', 'ref', 'by', 'note'];

// Cart Jobs (api 12): a parent taps "Build the cart" / "Check the cart" on a phone; the job waits here until
// Claude's cart runner (a scheduled task on the owner's computer, which has Chrome signed in to the stores)
// picks it up and writes back status + result. Created on first use.
const JOBS_HEAD = ['id', 'at', 'by', 'store', 'kind', 'status', 'started_at', 'finished_at', 'result', 'notes', 'subtotal', 'lines'];
const JOB_STORES = ['GE', 'WF', 'TGT', 'AMZ'];
// Deliveries (Nov 2): food that arrives on its own (Wildgrain box every 30 days, Bleu Box ready meals).
// Items with these as store are never put on the List, never probably due, never in a cart.
const DELIVERY_SOURCES = { WG: 'Wildgrain', BB: 'Bleu Box' };
const isDeliveryItem = (it) => !!(it && DELIVERY_SOURCES[String(it.store || '')]);
const STORE_NAMES = { GE: 'Giant Eagle', WF: 'Whole Foods', TGT: 'Target', AMZ: 'Amazon' };
const JOB_KINDS = ['build', 'check', 'signin', 'all', 'arrived']; // signin / all = store 'ALL' (api 42 / 50); arrived (api 77)
const JOB_OPEN = ['queued', 'running', 'waiting']; // waiting = runner tried, computer/Chrome/sign-in not ready; it retries
const JOB_SHOW_DAYS = 14;

// App Feedback: anything anyone says about the app from the 💡 button in the header (created on first use).
const FEEDBACK_HEAD = ['id', 'at', 'who', 'tab', 'text', 'status', 'notes'];
// Automatic Q&A cards (api 9), made once a day the first time anyone opens the app.
const RATE_OPTIONS = '😍; 🙂; 😐; 👎';
const RATE_BACK_DAYS = 3;      // catch up at most this many days if nobody opened the app
const RATE_NEW_TIMES = 2;      // a meal counts as "new" for its first 3 times (made before ≤ 2)
const RATE_EXPIRE_DAYS = 5;
const RATE_SLOTS = ['dinner', 'breakfast']; // "after breakfast or dinners, if we try something new" (family demo, Nov 1)
const RATE_PER_DAY = 2;    // unanswered "How was it?" cards close after this
const STILL_PER_PERSON = 1;    // "Still eating …?" cards per person per week (was 2; Dec 16 calm reset)
const STILL_EVERY_DAYS = 7;
const STILL_REASK_DAYS = 90;
// Head-to-head meal cards (api 39, owner Nov 4): "Which do you like more: A or B?" for two meals of the same kind.
const PICK_PER_DAY = 1;        // per person per day
const PICK_EXPIRE_DAYS = 3;    // unanswered ones close
const PICK_REASK_DAYS = 60;    // the same pair isn't asked of the same person again for this long
// Inbox points (api 13). Every answered card earns points for whoever answered it; a "Did <kid> help with
// dinner?" card (type helped) earns points for the kid it's about (Review points_to). Skips earn nothing.
const POINTS = { task: 5, task_late: 2, check: 3, settle: 3, rate: 2, still: 2, helped_cooked: 10, helped_helped: 5, other: 1 };
const POINTS_GOAL = 10; // daily goal; Settings points_goal overrides
// Quick cards (rule `other`: questions, dinner votes, decisions) count toward the leaderboard only up to this many
// a day per person (api 36, owner Nov 3: whoever gets the most cards shouldn't run away with it). Settings quick_cap
// overrides; 0 = no limit. Applied when points are counted, so Review keeps each card's face value.
const QUICK_CAP = 0; // api 58: off by default (owner: points that stop counting send the wrong message)
function quickCap() {
  const v = settingsMap().quick_cap;
  return v === '' || v === undefined || v === null || isNaN(Number(v)) ? QUICK_CAP : Math.max(0, Number(v));
}
// Missions (rule `check`) count toward the leaderboard only up to this many a day per person (api 57, owner Nov 5:
// ten missions in four minutes shouldn't decide the week). Settings mission_cap overrides; 0 = no limit. Counted
// like the quick-card limit: when points are added up, so Review keeps face values.
const MISSION_CAP = 0; // api 58: off by default, like QUICK_CAP
// Catch-up bonus (api 58, owner Nov 5): anyone not in first place this week when they score gets CATCHUP × the points
// (at least +1), worked out in time order when points are counted. Settings catchup overrides; 1 or 0 = off.
const CATCHUP = 1.5;
function catchup() {
  const v = Number(settingsMap().catchup);
  const m = settingsMap().catchup === undefined || settingsMap().catchup === '' || isNaN(v) ? CATCHUP : v;
  return m > 1 ? m : 0;
}
// Ranked catch-up (api 71, owner Nov 13: "if you're in last place … you should get extra super bonus points versus
// somebody in third and then second"): the further back you are, the bigger the bonus. Place = 1 + how many people
// have strictly more points this week at that moment (ties share the better place). 2nd pays CATCHUP (1.5×), each
// place further back adds CATCHUP_STEP (0.5): 3rd 2×, 4th 2.5×. Settings catchup_step overrides (0 = flat, the
// api 58 rule). Settings catchup_ranked_from (a time) keeps the flat rule for points scored before it, so a week
// already under way isn't recounted.
const CATCHUP_STEP = 0.5;
function catchupStep() {
  const v = settingsMap().catchup_step;
  return v === '' || v === undefined || v === null || isNaN(Number(v)) ? CATCHUP_STEP : Math.max(0, Number(v));
}
const normStamp = (x) => String(x || '').replace(/^'/, '').trim().replace(' ', 'T').replace(/T(\d):/, 'T0$1:');
function rankedFrom() { return normStamp(stampOf(settingsMap().catchup_ranked_from || '')); }
// The multiplier for a place (1 = first: none).
function catchupAt(place, m, step) { return !m || place <= 1 ? 0 : m + (place - 2) * step; }
// Away (api 71, owner Nov 13: out of town for the weekend): Settings away_until (a time, e.g. 2026-11-15T20:00) and
// away_from. Until away_until the kids get no 🔎 missions or "go look" cards (open ones close with outcome `away`, so
// they don't count as expired), no 🧾 Did we get it? cards are made, and the app tells the kids they're on the road.
// No How was it? / Kitchen help cards for days from away_from through away_until (we weren't home to eat the plan).
// Quick questions keep coming and score as usual. Clear away_until (or let it pass) to switch it off.
function awayWindow() {
  const st = settingsMap();
  const until = normStamp(stampOf(st.away_until || ''));
  return until ? { from: normStamp(stampOf(st.away_from || '')), until: until } : null;
}
function awayNow() { const w = awayWindow(); return !!w && normStamp(nowStamp()) < w.until; }
function awayDay(d) { const w = awayWindow(); return !!w && !!w.from && d >= w.from.slice(0, 10) && d <= w.until.slice(0, 10); }
// Weekly prize (api 59, owner Nov 5): last week's winner picks the family dessert for this week. Settings prize = the
// line the scoreboard shows ('off' = no prize line and no card). The card (type prize) goes to each winner on the first
// app open of the week; the answer goes on the List as needed (a kid's pick too: it's the prize, no approval).
const PRIZE_DEFAULT = 'Winner picks the family dessert for the next week 🍨';
const PRIZE_EXPIRE_DAYS = 6;
function prizeText() {
  const v = String(settingsMap().prize || '').trim();
  return /^off$/i.test(v) ? '' : v || PRIZE_DEFAULT;
}
// extra = the least it adds (api 71: 1 per place behind first, so last place gets +3 on a 1-point card).
function boosted(pts, m, extra) { return m && pts > 0 ? Math.max(pts + (extra || 1), Math.floor(pts * m)) : pts; }
function missionCap() {
  const v = settingsMap().mission_cap;
  return v === '' || v === undefined || v === null || isNaN(Number(v)) ? MISSION_CAP : Math.max(0, Number(v));
}
// POINT_RULES as the app shows them, with the live daily limits on `other` and `check`.
function pointRulesOut() {
  const caps = { other: quickCap(), check: missionCap() };
  const team = teamPointsOn();
  return POINT_RULES.filter((x) => team || x.group !== 'team').map((x) => (caps[x.key] ? Object.assign({}, x, { cap: caps[x.key] }) : x));
}
// The scoring rules as the family reads them (Inbox → How points work). One line per way to score, in the
// order shown; `key` is what Review points_why stores. Keep in step with POINTS and cardPoints().
const POINT_RULES = [
  { key: 'task', icon: '⏰', label: 'Due soon, answered on time', pts: POINTS.task, to: 'you' },
  { key: 'task_late', icon: '⏰', label: 'Due soon, answered after it was due', pts: POINTS.task_late, to: 'you' },
  { key: 'check', icon: '🔎', label: 'Mission (go check something)', pts: POINTS.check, to: 'you' },
  { key: 'settle', icon: '🧾', label: 'Did we get it? (settling the List)', pts: POINTS.settle, to: 'you' },
  { key: 'rate', icon: '🍽', label: 'How was it?', pts: POINTS.rate, to: 'you' },
  { key: 'still', icon: '🍽', label: 'Still eating it?', pts: POINTS.still, to: 'you' },
  { key: 'other', icon: '💬', label: 'Any other card: questions, dinner votes, decisions', pts: POINTS.other, to: 'you' },
  { key: 'list_add', icon: '🛒', label: 'Adding something to the List (kids: once a parent approves it)', pts: 1, to: 'you', group: 'family', cap: 5 },
  { key: 'meal_ask', icon: '🙋', label: 'Asking for a meal', pts: 2, to: 'you', group: 'family', cap: 2 },
  { key: 'approve', icon: '✅', label: 'Handling a kid’s request: Approve or Skip, Plan it or Not now', pts: 1, to: 'you', group: 'family' },
  { key: 'helped_cooked', icon: '🧑‍🍳', label: 'Kitchen help: Cooked it', pts: POINTS.helped_cooked, to: 'kid', group: 'kitchen' },
  { key: 'helped_helped', icon: '🧑‍🍳', label: 'Kitchen help: Helped', pts: POINTS.helped_helped, to: 'kid', group: 'kitchen' },
  // api 87: teamwork (Settings team_points = on; hidden and not awarded while off).
  { key: 'team_start', icon: '🤝', label: 'Starting “plan the week together”', pts: 2, to: 'you', group: 'team' },
  { key: 'team_ok', icon: '🤝', label: 'Looking over a shared week: Looks good or changing a night (once a week)', pts: 2, to: 'you', group: 'team' },
  { key: 'team_set', icon: '✅', label: 'The week is set: everyone who planned it together', pts: 3, to: 'you', group: 'team' },
  { key: 'vote', icon: '🗳', label: 'Voting in the family dinner vote', pts: 2, to: 'you', group: 'team' },
  { key: 'vote_win', icon: '🏅', label: 'Your pick won the dinner vote', pts: 2, to: 'you', group: 'team' },
];
POINT_RULES.forEach((x) => (x.group = x.group || 'inbox'));
const POINTS_LOG_DAYS = 120; // pointsLog sends answers from this many days back
const HELPED_OPTIONS = 'Cooked it; Helped; Not this time';
const HELPED_EXPIRE_DAYS = 3;
// Missions (Inbox step 3): "go check how much X we have" cards for the kids, every day.
const MISSIONS_PER_KID = 1;      // fallback when there's only one kid
// The girls' race (owner, Nov 2): kids get more scoring cards than parents, and whoever is behind this week
// (Mon–Sun points, counted when the day's cards are made) gets extra missions so the lead keeps changing.
// Parents never get catch-up help. Shown on Inbox → How points work (state.points.race).
// Dec 1 (owner: the girls' Inbox was mostly chores): at most 2 a day each. Whoever is behind still picks first and
// her catch-up bonus still pays extra, she just doesn't get more chores.
// Dec 16 (owner: usage down, everyone felt swamped): 1 a day each.
const KID_MISSIONS = { lead: 1, tied: 1, behind: 1 };
const MISSION_KID_COOLDOWN = 14;  // the same kid isn't sent to check the same item again for this many days
const MISSION_EXPIRE_DAYS = 2;     // a check goes stale fast; unanswered ones close
const MISSION_RECHECK_DAYS = 3;    // skip items someone already looked at this recently
const MISSION_PLAN_DAYS = 3;
// api 84 (owner, Dec 11: the girls got the same checks on repeat, e.g. oats 8 times in 6 weeks):
const SWEEP_RECHECK_DAYS = 7;      // a before-the-order sweep skips an item anyone looked at this recently (must-haves: MISSION_RECHECK_DAYS)
const CHECK_COLD_DAYS = 30;        // a kid who let a check retire (Later ×3) or close unanswered isn't sent that item again for this long
const LOW_HOLD_DAYS = 21;          // after A little / Out, no new check until it's bought again (or this many days pass)
const STAPLE_DAYS = 7;             // api 63: a staple gets a look at least weekly
const STAPLE_SLOW_DAYS = 21;       // … or every 3 weeks when we buy it slowly
const STAPLE_SLOW_AVG = 60;        // "slowly" = avg_days over this, or no buying history       // ingredients for meals planned today + the next 2 days
const MISSION_OPTIONS = 'Plenty; Some; A little; Out';
const MISSION_LEVEL = { plenty: 'plenty', some: 'some', 'a little': 'low', low: 'low', out: 'out', none: 'out' };
const NON_FOOD = ['Personal care', 'Household', 'Paper & cleaning', 'Other'];
// Settling the List without a receipt (api 17, owner Nov 1): daily "Did we get it?" cards.
// Kids go look (It's here / Not here); parents decide (Got it / Still need it / Don't need it).
// After a cart was built, one "Did the <store> order come?" card to the parents settles the whole cart.
const SETTLE_STALE_DAYS = 7;       // a needed row untouched this long gets asked about
const SETTLE_CART_DAYS = 2;        // carted rows this long after the cart was filled: did the order come?
const SETTLE_REASK_DAYS = 5;       // don't ask about the same row (or store order) again sooner
const SETTLE_EXPIRE_DAYS = 3;      // unanswered settle cards close
const SETTLE_PER_KID = 1;        // was 3 (Nov 2); 1 since the Dec 16 calm reset
const SETTLE_PARENTS = 4;          // per day, shared by both parents
const SETTLE_KID_OPTIONS = "It's here; Not here";
const SETTLE_PARENT_OPTIONS = "Got it; Still need it; Don't need it";
const SETTLE_ORDER_OPTIONS = 'Yes, all of it; Some of it; Not yet';
// Use soon (api 22, inventory-design step 3): perishables with Items shelf_days (from a parent's answers) show at the
// top of the List from the day before they go bad. Bought = the newest of the last receipt and a List row marked
// bought; a Stock sighting with `expires` (Still good, or a printed date) after that moves the date.
const USE_SOON_AHEAD = 1;   // show from this many days before the last good day
const USE_SOON_DROP = 3;    // stop showing this many days after it (assume it's gone)
const USE_SOON_SNOOZE = 3;  // "Still good" → look again in 2 days (expires = today + 3, shown from the day before)
const USE_SOON_ACTS = { used: 'out', tossed: 'waste', good: 'some' };
// Waste learning: an item tossed this many times in WASTE_DAYS gets one parents' card (type waste).
const WASTE_TIMES = 2;
const WASTE_DAYS = 60;
const WASTE_REASK_DAYS = 90;
const WASTE_OPTIONS = 'Buy fewer; Buy less often; It’s fine';
const SETTLE_MEAL_OPTIONS = 'Take them off; Keep them';
const SETTLE_MEAL_GRACE_DAYS = 2;  // a meal counts as planned if it's on the plan from 2 days ago through the next 14 days

// Stock is an append-only log of "we have it" sightings (created on first use).
const STOCK_HEAD = ['at', 'item_id', 'level', 'expires', 'who', 'source', 'list_id'];
const LEVELS = ['plenty', 'some', 'low', 'out'];
const HOLD_DAYS = 7;
// Meal Ideas: pasted recipes / links / ideas from the app. Claude turns them into Meals rows (created on first use).
const IDEAS_HEAD = ['id', 'at', 'who', 'text', 'status', 'meal_id', 'notes'];
const IDEA_MAX = 6000; // characters kept from a pasted idea
// Dinner-vote emoji → score (4 = love it).
const VOTE_SCORE = { '😍': 4, '🙂': 3, '😐': 2, '👎': 1 };
// Backend version. Bump when the app needs something new from the backend.
// 2 = reviewPass + Review audience; 3 = listHave/listHold; 4 = wanted_by; 5 = itemInfo + stockLog + state.stock;
// 6 = Plan by date (rolling planDays window, planSet {date}); 7 = mealIdea + state.ideas + state.mealStats;
// 8 = meal slots: Plan slot (breakfast/lunch/snack/dinner) + note (e.g. leftovers), Meals kind, planSet {slot, note}.
// 9 = Items store_only, mealRequest (kids ask for a meal; Review type meal_request + asked_by), feedback (App Feedback tab),
//     daily "How was it?" (type rate) and weekly "Still eating?" (type still) cards; kids can't planSet / mealSave.
// 10 = reviewLater: "Later" on a Q&A card is saved (Review later_count + later_at), so put-off cards
//      stay at the back of the deck across days and the morning check can recycle or retire them.
// 11 = products: state.products = the exact product we buy per item per store (Products tab, written by
//      Claude), with aisle when known, for the item screen and In-store aisle order. List rows can carry
//      `cart` (store code) + `cart_at` when Claude put them in a store's online cart (status carted).
// 13 = Inbox points: reviewAnswer stamps Review answered_at + points + points_to; state.points = today / this week
//      per person, streaks, daily goal, last week's winner; daily "Did <kid> help with dinner?" cards (type helped,
//      audience parents) whose answer gives that kid points.
// 14 = points rules + history: reviewAnswer also stamps Review points_why (which rule scored it);
//      state.points.rules = the scoring rules; pointsLog {} (read-only) = every scored answer + weekly totals.
// 12 = cart jobs: cartJob {store, kind: build|check} queues a job in the Cart Jobs tab for Claude's cart runner,
//      cartJobCancel {id} cancels a queued one; state.cartJobs = recent jobs with status + result.
// 15 = Inbox missions: daily "go check" cards (type check) for the kids from probably-due items and the next
//      3 days' meal ingredients; answering one logs a Stock sighting and, if low or out, puts it on the List
//      (a kid's answer as requested, a parent's as needed).
// 16 = points for helping plan and shop (Points tab ledger): adding to the List (1; kids when a parent approves;
//      up to 5 a day), asking for a meal (2, up to 2 a day), a parent handling a kid's List or meal request (1).
// 17 = settling the List: daily "Did we get it?" cards (type settle, a List id in the text) for stale needed rows,
//      rows someone saw at home, and carted rows; one "Did the <store> order come?" card (type settle_order) per
//      filled cart. Answers set the List row bought / have / skipped or keep it; 3 points.
// 18 = points_start (Settings, yyyy-mm-dd): nothing scored before that day counts anywhere (scoreboard, streaks,
//      leaderboard, 👑, History); state.points.start. Set to 2026-11-02 so everyone starts even.
// 19 = meals that left the plan: List rows still tied to a meal that isn't planned anymore get one parents' card
//      per meal ("<meal> isn't on the plan anymore… Take them off / Keep them", type settle_meal).
// 20 = reconciling the List scores (rule reconcile, 2 points, up to 5 a day): a parent's "We have plenty / some"
//      on a List row scores right away; a kid's becomes a parents' card (type have_check, "Take it off the List?")
//      and the row stays until a parent says yes, then the kid scores. "A little" / a count (stockLog with list_id)
//      and Next week with a level score too. Handling a have_check card scores the parent `approve`.
// 21 = reconciling is missions only (owner): no points for List taps (api 20's reconcile rule is gone). A kid's
//      Plenty / Some on the List, and a kid's "It's here" on a Did we get it? card, both go to the parents as a
//      have_check card ("Take it off the List?"); nothing a kid says takes a row off by itself. The mission or
//      Did we get it? card still pays its points when answered; the parent gets 1 for answering the have_check.
// 22 = use soon: Items shelf_days (parents can edit it in Details); state.useSoon = perishables near their last
//      good day; useSoon {item_id, what: used|tossed|good} logs Stock (out / waste / some + expires);
//      a daily parents' card (type waste) for anything tossed 2+ times in 60 days.
// 23 = prices: state.products rows also carry price, unit_price, unit, price_at (Products columns Claude fills from
//      store sites); each store can carry `sb` = the cheapest priced store-brand row (Products store_brand = Y).
//      The app compares unit prices across stores (item screen, List tag, before Build the cart). Each row also
//      carries `match`: only exact / likely rows are compared (alt = a different product, e.g. organic vs not).
// 24 = cartJobsOpen: light read of open cart jobs for the cart watcher on the owner's PC (polls every minute).
// 25 = carts by line (Nov 2): List cart_want / cart_by / cart_note. cartPush {rows: [{id, store}]} puts List
//      rows in a store's online cart (or moves them there from another cart); cartRemove {ids} takes them out (or
//      cancels a push that hasn't run). Each queues that store's build job; the cart runner does the line-level
//      adds and removes. A carted row taken off the List (Take off, We have it, Don't need it) comes out of the
//      cart too. Parents only; kids see carts read-only.
// 26 = cart totals: Cart Jobs subtotal + lines (the store's own cart subtotal and line count, written by the cart runner
//      when it finishes a job) ride along in state.cartJobs, so the Carts screen shows $ per cart and in total.
// 27 = state.settings.runner_seen: when the cart runner on the owner's computer last started a run (it writes Settings
//      runner_seen first thing, every run), so the app can say plainly whether the cart helper is alive.
// 28 = buying rhythm from every purchase (Nov 2): state.items carry last_bought / avg_days / orders worked out from
//      Receipts (emailed receipts + Giant Eagle's own order history, read weekly by the cart runner) AND List rows
//      someone marked bought (In store, Did we get it?, Bought it), so "Probably due", "Not lately" and Use soon
//      don't wait for receipts. The Items J:M formulas are untouched (receipts only). state.freshness = newest
//      Receipts date per store.
// 29 = ideas and alternatives (Nov 2, owner): a 💡 idea (feedback) emails the owner right away (MailApp, owner only;
//      Settings idea_alerts = off stops it, alert_email overrides the address); Items open_to_try (Y = "we'd try
//      something else": parents set it in Details) tells the cart runner's price pass to look up alternatives and
//      the morning check to offer them as parents' `try` cards.
// 30 = a Plan slot can hold a catalog item instead of a meal (snacks we just buy).
// 31 = deliveries (Nov 2, owner): Items store WG (Wildgrain) / BB (Bleu Box) = food that arrives on its own. addToList
//      skips them (a mission's out, meal ingredients); Probably due skips them; the app shows them as 🧊 on hand.
// 36 = quick-card limit (Nov 3, owner): rule `other` (questions, votes, decisions, 1 point) counts only the first
//      quick_cap (Settings; default 8, 0 = off) per person per day, applied when points are counted (scoredEvents),
//      so it covers this week too and Review keeps face values. state.points.quickCap / quickToday; pointsLog
//      entries past the cap come back with pts 0 and capped: true.
// 34 = cart qty (Nov 2, owner): a parent changing the qty of a carted List row sets cart_want = that same cart and
//      queues its build job; the cart runner changes that line's qty in the store cart (no new line).
// 37 = (withdrawn) kids' adds for planned meals skipped approval; replaced the same day by 38.
// 38 = only parents add a meal's ingredients (Nov 4, owner): addMeal from a kid is refused.
// 39 = meal head-to-heads (Nov 4, owner): daily `pick` cards ("Which do you like more: A or B? (mNN) (mNN)"), one
//      per person; mealStats gains wins / matchups from them (the rating stays the vote average).
// 40 = best price (Nov 4, owner): Items best_price = Y ("any store, best price"). When such an item is on the List
//      and another store sells the same product cheaper (fresh, like items, 10%+ and $0.50+), the parents get one
//      ⚖ `bestprice` card with every store's price; the answer puts the row in that store's cart (cartPush).
// 41 = voice adds (Nov 4, owner): voiceAdd {by, text} for the "Add to Poppy" Siri Shortcut. Splits a spoken phrase
//      ("milk, eggs and two avocados") into parts, matches each to the catalog (name, aliases, store product names;
//      what we buy now wins ties), adds it like the app's + (kids' adds are requests), and returns `say`, one
//      sentence Siri reads back. No match → added as a new item, noted "by Siri" so a parent can tidy the name.
// 42 = stores ready (Nov 4, owner): cartJob {store: 'ALL', kind: 'signin'} asks the cart runner to confirm every store is
//      signed in on the cart computer (it also does it on its first run each day from 6 am). The runner writes Settings
//      `stores_ok` ("GE=ok;WF=ok;TGT=out;AMZ=ok") + `stores_checked`; state.settings.stores_ok / stores_checked carry them.
// 43 = voice adds ask instead of guessing (Nov 4, owner: "don't turn sugar into brown sugar"): voiceAdd only adds an
//      exact name/alias match or the only item whose whole name was said; anything else is a `voice` card in the
//      speaker's Inbox (up to 3 likely items, New item, Something else, Never mind). The answer adds it and teaches
//      Poppy: the spoken words become an alias, so next time it's sure.
// 44 = hardening (Nov 4, owner): text written to the Sheet that starts with = + - @ is stored as plain text (no
//      formula injection); every write needs a `by` that is a parent, a kid or the cart runner.
// 45 = catalog quality (Nov 4, owner): Items `sold_by` (lb = by the pound: List qty in pounds, ½ lb steps; blank = each)
//      and `itemSave` fields.spoken = the words the family says for an item (lowercase aliases, used by Shop search
//      and Siri; ALL-CAPS receipt codes are kept).
// 46 = substitutions (Nov 4, owner): what the store may send when something is out. Items ok_swap is the rule
//      (Y = let the store pick / best available, N = don't substitute, blank = store default + ask after). Products
//      `backup` (1, 2, … at the end of the tab) marks our pick of substitute at that store, lowest first; the cart
//      runner sets each line's substitution choice from these. state.products[item][store].backup = {name, size}.
//      `subbed` cards (parents; the runner writes them when an order came with a substitution, plus an alt Products
//      row noted `sent as substitute rNNN`): That's fine → ok_swap Y; Don't substitute → ok_swap N; Make it the
//      backup → that Products row gets backup 1 (others move down).
// 47 = meal old names (Nov 4, owner: catchy emoji meal names): Meals `old_names` (`;` separated, at the end of the
//      tab) = names a meal had before. Old vote / rate cards matched by name (no (mNN)) still count after a rename;
//      mealSave keeps the previous name there when a parent renames a meal. The app's meal search reads it too.
// 48 = cart helper heartbeat (Nov 4, owner): the cart watcher's every-minute cartJobsOpen call (with chrome=1/0)
//      records Script Property watcher_seen / watcher_chrome; state.settings.watcher_seen / watcher_chrome let the
//      Carts screen say truthfully whether the home computer is on and ready (runner_seen only moves when Claude runs).
// 49 = Check all stores (Nov 4, owner: "when I hit the check button… all the as-of stamps would be the same"): a
//      parent's signin job also queues a cart `check` for each of the four stores (skipping any already open), so one
//      tap re-reads every cart and its total; a signed-out store's check fails and shows red with the reason.
// 50 = "Laptop's on: update everything" (Nov 4, owner: "the laptop's open… free to do it… keep it awake for the next
//      30 minutes"): cartJob {store: 'ALL', kind: 'all'} queues one `all` job plus a cart `check` per store. The runner
//      then does, within ~30 min: waiting cart changes, sign-ins, every cart re-read, order history for all stores and
//      the price pass, even if the daily passes already ran today.
// 51 = store options (Nov 4, owner: "a better way of understanding what options we have at these stores"): Products
//      match `option` = a real product the cart runner saw at that store for an item (size, count, price), not bought
//      yet; never "what we buy" until someone picks it. The runner looks up 3–4 options for new items (and List items
//      with no exact product) and sets Settings `options_new`; the next state call turns them into one `which` card
//      per item + store ("Which … at Target?", to the parent who added it, else the parents). The answer, or
//      productPick {item_id, store, product} from the item screen, makes that product `exact` (other exact / likely
//      rows there become `alt`). itemInfo returns `products`: every store product we know for the item.
// 52 = vote from the meal card (Nov 4, owner: "whoever the user is logged in… should be able to update my own or add
//      one… right there in that list"): mealVote {meal_id, vote: 😍/🙂/😐/👎} appends a closed Review `vote` row
//      answered "<emoji> <label> (<name>)" with the meal id, so mealStats' latest-answer-per-person picks it up. No
//      points (it isn't a card). Any open vote / rate card for that person and meal closes (outcome "voted on the meal card").
// 53 = mini fridge tag (Nov 4, owner: "all of these items get like a little mini fridge tag… when they're on our list or
//      we're shopping for them"): Items `mini_fridge` (Y / blank, added at the end on first use); itemSave accepts it
//      (parents only). The app shows 🥤 Mini fridge on List, request, In store, in-the-cart, Shop rows and the item screen.
// 54 = pantry staples (Nov 4, owner: Missing for meals flagged garlic, soy sauce, ketchup… after recipes linked them):
//      Items `pantry` (Y / blank, added at the end on first use); itemSave accepts it (parents only). The app's Missing
//      for meals assumes a pantry item is on hand unless its latest sighting in 14 days is low / out, today's meals
//      drop off once their slot has passed, and Have opens a sheet (have / need per item, 🫙 Always have). Missions
//      skip pantry items for meal checks.
// 55 = Missing for meals → the girls' missions (Nov 5, owner: "these are great mission items for the girls to check"):
//      missionsAsk {items: [{id, why}]} (parents only) makes one 🔎 mission card per item that isn't on the List and
//      isn't already on an open mission, split between the kids (in turn, whoever is behind this week first since api 57). Same card and answer
//      as the daily missions (Plenty / Some / A little / Out; low / out puts it on the List as a request).
// 56 = Cart Jobs stamps keep their time: readTab reads a date-time cell on Cart Jobs as yyyy-MM-ddTHH:mm:ss, not just the day
//      (Nov 5: the GE card said "today" instead of a time). The app shows every stamp as "Nov 5, 9:45 am".
// 57 = mission fairness (Nov 5, owner): missions (rule check) count only the first mission_cap (Settings; default 6,
//      0 = off) per person per day, like the quick-card limit; state.points.missionCap / missionToday; pointsLog
//      capped entries carry capWhy. missionsAsk deals cards out in turn, whoever is behind this week first.
// 58 = catch-up bonus (Nov 5, owner: "I don't like the fact that items stop counting"): the daily limits are off by
//      default (QUICK_CAP / MISSION_CAP 0; Settings quick_cap / mission_cap still work). Instead anyone below the
//      week's top score when they score gets 1.5× (at least +1; Settings catchup, 1 or 0 = off), worked out in time
//      order in scoredEvents. state.points.catchup / behind; pointsLog entries carry bonus.
// 59 = weekly prize (Nov 5, owner: "Winner picks a family dessert for the upcoming week"): Settings prize (default
//      "Winner picks the family dessert for the next week 🍨", off = none) → state.points.prize; on the first app open
//      of each week, last week's winner(s) get a type prize card ("pick the family dessert", text answer, closes after
//      6 days; Settings prize_week guards once a week). The answer goes on the List as needed with note
//      "🏆 <name>'s dessert pick" (no approval). Scores like any card (1, plus catch-up).
// 60 = who planned it and who's cooking (Nov 6, owner: "who's on the hook for cooking it… and who suggested it"):
//      Plan `planned_by`, `planned_at`, `asked_by`, `cook` (added at the end on first use). planSet stamps planned_by /
//      planned_at when the meal or item in a slot changes (a swap clears cook); asked_by = req.asked_by, else whoever
//      has an open meal_request for that meal. planCook {date, slot?, name, on} adds or takes one name off `cook`
//      (names joined "; "); anyone can sign themselves up, kids only themselves, parents anyone. Needs a planned meal.
// 61 = "Not what we had" (Nov 6, owner: "more often than not we're flexing and changing up meals on the fly"): on a
//      How was it? (rate), Kitchen help (helped) or after-the-meal vote card, the answer "Not what we had" marks that
//      night's Plan row `not_had` = "<name>, <yyyy-MM-dd>" (column added at the end on first use) and closes every
//      other open rate / helped / vote card about that meal that night, for everyone (outcome "not what we had (<name>)").
//      not_had rows don't count as made (meal stats, How was it?, Kitchen help). New rate cards carry the date "(d)".
// 62 = same-kind guardrail (Nov 6, owner: three cheddars on the List because each meal linked a different one).
//      Items `kind` (e.g. "cheddar"; added at the end on first use) groups items one of which covers the others for
//      a meal; set by a parent's Yes on a `kind` card ("(kind cheddar) (i188) (i072)…") or itemSave. add / addMeal /
//      a mission's Out / Siri: when another item of the same kind is already on the List, nothing new is added; that
//      row gets the asker and a note "also covers <item> for <meal>" (result.same_kind). The app asks first and sends
//      anyway: true for "Add anyway". Missions and missionsAsk skip an item whose kind is already on the List. Daily
//      `same_kind` parents' cards for 2+ active rows of one kind: "Keep both" / "Just <name>" (the others are
//      skipped and come out of their store cart). Not re-asked for 5 days.
// 63 = staples get checked (Nov 7, owner: "confirming we have staple items throughout the house, mainly the pantry";
//      chicken broth ran out unnoticed). Items `pantry` = Y is now a **staple**: still assumed on hand for Missing for
//      meals, but the kids' daily missions check each one on a rotation (every STAPLE_DAYS; every STAPLE_SLOW_DAYS when
//      we buy it less than every STAPLE_SLOW_AVG days or have no history), oldest first, after meal ingredients and
//      before overdue usuals; card "🧺 Staples check: go check the …". state.staples = [{id, last, level, due}] for
//      every staple (last sighting, its level, due = needs a look). missionsAsk {kind: 'staples'} = the parents'
//      before-the-order sweep ("🧺 Staples check before the order: …").
// 64 = calmer Inbox (Nov 7, owner: "everyone is overwhelmed by the inbox count"). state.answeredToday = {person: cards
//      answered today}; settings.inbox_daily (default INBOX_DAILY; 0 = no daily batch) and settings.item_parent (the
//      parent who gets the shared item-detail cards: which product, store brand, same kind, best price, try…). The app
//      shows each person a daily batch, most important first; the rest wait for tomorrow or "Keep going". Every
//      answer still scores the same (no rule makes an answer worth 0).
// 65 = pick-up / eat out (Nov 8, Joni's idea: "We need a takeout option for meals. Like next Thursday I'll pick up
//      Moonlit burgers."). planSet {date, slot, out: 'pickup' | 'eatout', place?} fills a slot with a night we don't
//      cook: Plan `out` + `place` (added at the end on first use); meal_id / item_id are cleared. Such rows add no
//      ingredients and get no How was it? / Kitchen help cards (they carry no meal). Planning a meal or item there
//      clears out / place. state.outPlaces = [{place, out, last, n}] from Plan + Plan Archive, most recent first.
// 66 = Inbox dashboard (Nov 8, owner: "a view on the scoreboard that shows what's open in the kids inbox and how many
//      cards they've done… less rules/text and more data"). state.cardStats = {weekStart, people: {name: {today, week,
//      lastWeek, days: [Mon..Sun counts], kinds: {mission, settle, rate, other} this week, missions: {given, done,
//      expired} for missions made this week}}}. Every answered card counts (time-sensitive ones too), credited to the
//      "(Name)" at the end of the answer, else the card's audience. Expired = closed with no answer and no outcome.
// 67 = just ordered counts as covered (Nov 8, owner: the Giant Eagle order for Monday's chicken was placed, then a
//      mission found no chicken in the house and Gianna's "Out" put chicken back on the List as a request: "this is a
//      double order… we need a way to make sure we're tracking … the purchase and ordering of food and its association
//      to the need for a meal"). An item with a List row set `bought` in the last ORDERED_DAYS (an order placed, an
//      In-store tap, a receipt) is on its way or in the house. Missions still go out and still score, the card says
//      "🚚 Coming in Sat's Giant Eagle order", and a Low / Out answer logs Stock but adds nothing to the List
//      (result.ordered). A parent can still add it on purpose. state.ordered = {item_id: {date, store, id}}.
// 68 = must-haves (Nov 8, owner: the weekend order went in with no eggs and no mozzarella: "certain things like eggs,
//      milk, cheese … no-brainers we have to have in one of the carts"). Items `must_have` (Y / blank, added at the
//      end on first use); itemSave accepts it (parents only). The app works out, for every must-have, whether it's
//      covered right now: on the List or in a cart, ordered in the last ORDERED_DAYS, or seen Plenty today. Anything not covered shows as a red card on the List and the Carts screen.
//      missionsAsk {kind: 'musthave'} = "🥚 Must-have check before the order: …".
// 69 = Bought takes it out of the online cart (Nov 9, owner: Reynolds foil bought in store at Target was marked bought
//      but stayed in the Target cart: "if there is something in the cart and we … said it was bought … take that out
//      of the cart"). update {status: 'bought'} on a carted row always sets cart_want = out and queues that store's
//      build (before, only the In-store tap sent cart_out). cart_keep: true opts out.
// 70 = send the girls to check one item (Nov 10, owner: "whenever you go into any item … you should be able to just
//      send the girls on a mission"). missionsAsk {kind: 'item'} = "🔎 Go check the …" (one item from its item screen
//      or a must-have / staple row). App: List tiles ⏳ · 🥚 (must-haves + staples) · 🍽 · 🛒 Needs a cart; the List
//      tab's badge counts those to-dos instead of the rows on the List.
// 71 = away mode + ranked catch-up (Nov 13, owner). Settings away_until / away_from: no kid missions or "go look"
//      cards while away (open ones close, outcome away), no Did we get it? cards, no How was it? / Kitchen help for
//      away days; state.away. Catch-up bonus by place: 2nd 1.5×, 3rd 2×, 4th 2.5× (Settings catchup_step, 0 = flat;
//      catchup_ranked_from keeps the flat rule before that time); state.points.place / mult / ladder.
// 72 = the girls suggest meals right in the week (Nov 17, Joni's idea f014: "Allow the girls put meal suggestions in
//      the actual week and then have a parent approve button on the side that locks it in"). mealRequest takes an
//      optional date: a dated meal_request "<who> suggests <meal> for <slot> on <Day M/D>. (mNN) (yyyy-mm-dd)
//      Options: Lock it in; Not now". Empty spots only (no meal, item, pick-up or note there); slots from Settings
//      kid_suggest_slots (blank = dinner; "all" or a list like "dinner, breakfast"); no limit on how many (points for
//      asking stay capped by meal_ask). Two picks for one spot both stay open. reviewAnswer "Lock it in" (parents)
//      plans it (asked_by = the kid) and setPlan closes every other open suggestion for that spot (outcome
//      "spot planned"). state.settings.kid_suggest_slots.
// 73 = Joni's two ideas (Nov 19). f017 "Ask girls to add a breakfast or dinner once a week": every Thursday each kid
//      gets a 💭 Pick a meal card (type suggest, due Sunday 8 pm) for next week's open breakfast / dinner spots (the
//      slots kid_suggest_slots allows; the card's (yyyy-mm-dd) is that Monday); on Monday a kid who hasn't picked gets
//      "Still time" for the same week (the Thursday card closes, outcome replaced). Making a dated suggestion in that
//      week answers the card ("Picked …") and scores it as Due soon; "Not this week" scores nothing; past the week it
//      closes. Nothing goes out while away, or when every spot is planned. f016 "poppy feedback like we never eat the
//      meals we plan or we always waste potatoes so stop buying them": 📊 Poppy's take, Thursdays, parents' ⚖ cards
//      (type take) from the last TAKE_DAYS: a slot where half or more of the planned meals were marked Not what we
//      had (Plan Fewer of them / Keep planning them / Good to know; nothing changes on its own), and anything tossed
//      TAKE_WASTE_TIMES+ times (Stop buying it → Items status Drop + needed / requested List rows skipped; Buy less →
//      Items notes). stockLog takes level "waste" (item screen 🗑 We tossed some, source tossed).
// 74 = (owner, Nov 21) the girls can suggest something else for a spot that's already planned (a meal or an item; not
//      pick-up / eat out): "<kid> suggests <meal> instead of <what's there> for <slot> on <Day M/D>. (mNN) (date)
//      Options: Swap it in; Keep the plan". A parent's Swap it in (or Lock it in) replaces the plan; closeSuggestions
//      now runs only when what's in a spot changes. And a daily parents' card (type unmapped) for List rows whose item
//      no store sells (no Products row anywhere, e.g. a dessert pick typed as "brownies and whipped cream"): typing
//      what to buy ("brownie mix, whipped cream") swaps the row for those items when every part matches one;
//      Take it off skips the row.
// 75 = Use soon's Still good no longer knocks down a Plenty logged the same day (state.stock); app: 🗓 Set the week.
// 76 = (owner, Dec 1: the girls' experience) 💭 Still love it? vote cards (2+ head-to-head losses since a 😍 / 🙂, or the
//      meal clashes with Settings mild_only / less_meat); repeat cards (a vote on a meal already voted on, a question
//      worded the same as one answered in 90 days) are hidden in state and closed by dailyCards; kids' missions capped at
//      2 a day, no same item to the same kid within 14 days, a meal's checks go to a kid it fits; head-to-heads skip
//      meals that don't fit you; state.mealFlags / eatStyle / made (⭐ You made this happen; Review `heard`).
// 77 = (a parent's 💡, Dec 5: "after I place a Whole Foods order … I'd love to know if something didn't get delivered so
//      I can add it to the other cart") cartJob {store, kind: 'arrived'}: a parent taps 🚚 What didn't come? on a
//      store's cart screen once an order has come. The cart runner reads that store's newest delivered order right away
//      (runbook §13 step 10–12, not waiting for the daily pass) and moves every List row that was in that order's cart
//      but didn't come back to `needed` at the other grocery store, note "🚫 Didn't come in the <store> order <Mon D>".
//      The daily order-history passes do the same for every order they read. No new columns.
// 78 = (a parent's 💡 Dec 5, then the owner: "the pack/buy decision … facilitated in Poppy; we can send to Hearth")
//      lunchSet {who, days: [{date, choice}]} (or {who, date, choice}): school-lunch buy / pack / off per kid per day
//      in a new Lunches tab (newest row wins; '' clears). Kids set only their own; parents anyone's. state.lunches =
//      {date: {kid: choice}} for the last 7 and next 21 days. The app's 🎒 School lunches sheet sets it; → Hearth
//      carries it on the Lunch row.
// 79 = (owner, Dec 5: the school's lunch beside buy / pack, pulled automatically) state.schoolMenu = {date: {CODE: {entree,
//      sides, note}}} for yesterday through 21 days ahead from a new School Menu tab (written by the cart runner from
//      Settings school_menus, newest row per date + school wins), and state.lunchSchools = {kid: {code, name}} from
//      Settings lunch_schools + school_menus. The app shows the day's entrée under each kid's buy / pack row.
// 80 = (owner, Dec 5) the No school button is gone: state.schoolMenu[date][CODE].off is true when any School Menu row
//      for that date + school says no school (the year's school calendar is loaded as rows, source "school calendar").
// 81 = (owner, Dec 5: "build logic into Set the week to account for the buy/pack info … the number of each, then help
//      confirm sufficient lists (more pack = more groceries)") Items `lunch_for` ("Gianna;Cecilia"): what goes in each
//      kid's packed lunch. lunchKit {who, item_id, on}: a kid edits only her own lunch, a parent anyone's. The app's
//      Set the week lunch step multiplies it by the week's packed days.
// 83 = (Joni's ideas, Dec 7) A little / Out on the item screen puts the item on the List (a kid's becomes a request;
//      Drop, delivery and items already on the List are left alone; stockLog returns `added`). 🔓 Opened today:
//      stockLog level `opened` with expires = today + Items `open_days` (new column; itemSave accepts it); Use soon
//      counts an opened item from that day, shows it even while more is on the List, and marks the row `opened`.
// 82 = (owner, Dec 5) Settings stores_ok can say `blocked` (WF=blocked;AMZ=blocked): Claude in Chrome refuses the
//      store's site ("not allowed due to safety restrictions", amazon.com since Dec 1). state.settings.stores_ok passes
//      it through; the app greys that store's buttons. The cart runner tests the site once a day and clears it.
// 84 = (owner, Dec 11: the girls get the same checks on repeat; cart jobs keep failing on blocked stores)
//      Missions: no check while a Low / Out sighting stands and the item hasn't been bought since (LOW_HOLD_DAYS);
//      a kid isn't sent an item she let retire or go unanswered in CHECK_COLD_DAYS. missionsAsk sweeps (staples,
//      must-have, meal plan) skip items seen in SWEEP_RECHECK_DAYS (must-haves MISSION_RECHECK_DAYS), held items,
//      and kids who had the item lately; it returns `lately` (skipped count). kind item always sends.
//      addCartJob: no job for a store stores_ok marks blocked ({blocked: true}); Check all stores skips it.
// 85 = (owner, Dec 16: usage down, everyone felt swamped by questions) calm reset: fewer daily cards.
//      KID_MISSIONS 1/1/1 and MISSIONS_PER_KID 1 (was 2), SETTLE_PER_KID 1 (was 3), STILL_PER_PERSON 1 a week (was 2),
//      WHICH_PER_RUN 1 (was 3), INBOX_DAILY default 3 (was 6; Settings inbox_daily set to 3). Runbook §11 refill targets lowered.
// 86 = (owner, Dec 16: picked the "Sunday digest" idea after the calm reset) 🗓 Sunday digest: with Settings
//      sunday_digest = on, the first app open on a Sunday gives each person one `digest` card (makeDigest) with the
//      week's dinners (Sun–Sat), school lunches and, for parents, the List; options Looks good / Plan dinners (parents),
//      Pick a dinner / Pick my lunches / Looks good (kids). That Sunday makes no missions, settle cards, head-to-heads,
//      Still love it? or Still eating? cards. Unanswered digests close after DIGEST_EXPIRE_DAYS. Scores as any card (1).
// 87 = (owner, Dec 16: "is there a way that I can do [Set the week] with [the other parent] through the app"; picked "plan the week
//      together" and "family dinner vote", and "participating in these should earn points") 🤝 Plan the week together
//      (Settings team_week = on): teamWeekStart / teamWeekOk, Team Weeks tab, week_plan cards, setPlan → teamChange;
//      state.teamWeek. 🗳 Family dinner vote (Settings dinner_vote = on): Thursday dinner_vote cards for one open night
//      next week, 3 meals, due Sunday 8 pm; most votes goes on the plan (resolveVote); replaces the 💭 Pick a meal nudge.
//      Teamwork points (Settings team_points = on, off by default): team_start 2, team_ok 2, team_set 3, vote 2,
//      vote_win 2 (group team). Off, both cards score as any card.
// 88 = (owner, Dec 19: "Look into Amazon", then picked the Whole Foods tap list) 🧺 Add on the site: while a store is
//      `blocked` in stores_ok, a parent adds Poppy's picks on the store's own site by hand. state.products[item][store]
//      carries `sku` (an ASIN for WF / AMZ) so the app can link each product. siteCart {ids, store, on} marks rows
//      carted at that store (on: true) or back to needed (on: false) with no cart job; blocked stores only.
//      A carted row at a blocked store that is taken off / bought / taken out just leaves the cart in Poppy
//      (no job: nobody can reach that cart but a person).
const API_VERSION = 88;
const DIGEST_EXPIRE_DAYS = 6;
const SUGGEST_DUE_HOUR = '20:00';
const TAKE_DAYS = 28;          // Poppy's take looks back this far
const TAKE_MIN_PLANNED = 4;    // a slot needs this many planned meals before Poppy says anything about it
const TAKE_WASTE_TIMES = 2;
const TAKE_MAX = 3;            // cards per Thursday
const TAKE_EXPIRE_DAYS = 7;    // an unanswered take closes before the next Thursday's
const TAKE_SLOT_REASK_DAYS = 13; // a slot finding comes back two weeks later at most
const TAKE_OPTIONS_SLOT = 'Plan fewer of them; Keep planning them; Good to know';
const TAKE_OPTIONS_WASTE = 'Stop buying it; Buy less; It’s fine';
const ORDERED_DAYS = 3; // a row bought (order placed) this recently covers its item
const OUT_KINDS = ['pickup', 'eatout'];
const INBOX_DAILY = 3; // was 6; Dec 16 calm reset (Settings inbox_daily wins)
// Cards answered today per person: the "(Name)" at the end of the answer, else the card's audience.
function answeredToday(review, today) {
  const out = {};
  review.forEach((r) => {
    if (!r.answered_at || String(stampOf(r.answered_at)).slice(0, 10) !== today) return;
    // Time-sensitive cards always show in the app, so they don't use up the daily batch either.
    if (['prize', 'task', 'settle_order', 'have_check'].indexOf(String(r.type)) >= 0 || r.due_at || /\btoday\b/i.test(String(r.detail || ''))) return;
    const who = (String(r.answer || '').match(/\(([^)]+)\)\s*$/) || [])[1] || String(r.audience || '');
    if (!who || who === 'parents' || who === 'all') return;
    out[who] = (out[who] || 0) + 1;
  });
  return out;
}
// api 66: cards done per person (this week by day, last week, by kind) and missions given / done / expired this week.
function cardStats(review, today, everyone) {
  const dow = new Date(today + 'T12:00:00').getDay();
  const mon = addDays(today, -((dow + 6) % 7)), lastMon = addDays(mon, -7), sun = addDays(mon, 6);
  const key = (n) => everyone.find((p) => p.toLowerCase() === String(n || '').trim().toLowerCase());
  const kindOf = (t) => t === 'check' ? 'mission' : /^settle/.test(t) ? 'settle' : (t === 'rate' || t === 'still') ? 'rate' : 'other';
  const out = { weekStart: mon, people: {} };
  everyone.forEach((p) => (out.people[p] = { today: 0, week: 0, lastWeek: 0, days: [0, 0, 0, 0, 0, 0, 0],
    kinds: { mission: 0, settle: 0, rate: 0, other: 0 }, missions: { given: 0, done: 0, expired: 0 } }));
  review.forEach((r) => {
    const t = String(r.type || '').toLowerCase();
    const ans = String(r.answer || '').trim();
    if (t === 'check') { // missions handed out this week, and what became of them
      const made = String(stampOf(r.created)).slice(0, 10);
      const k = key(r.audience);
      if (k && made >= mon && made <= sun) {
        const m = out.people[k].missions;
        m.given++;
        if (r.answered_at || ans) m.done++;
        else if (r.status === 'closed' && !String(r.outcome || '').trim()) m.expired++;
      }
    }
    if (!r.answered_at) return;
    const d = String(stampOf(r.answered_at)).slice(0, 10);
    if (d < lastMon || d > sun) return;
    const k = key((ans.match(/\(([^)]+)\)\s*$/) || [])[1]) || key(r.audience);
    if (!k) return;
    const P = out.people[k];
    if (d < mon) { P.lastWeek++; return; }
    P.week++;
    P.days[daysBetween(mon, d)]++;
    if (d === today) P.today++;
    P.kinds[kindOf(t)]++;
  });
  return out;
}
const WRITE_ACTIONS = ['add', 'update', 'addMeal', 'planSet', 'mealSave', 'itemSave', 'reviewAnswer', 'reviewPass', 'reviewLater',
  'listHave', 'listHold', 'requestOrder', 'cartJob', 'cartJobCancel', 'cartPush', 'cartRemove', 'stockLog', 'mealIdea',
  'mealRequest', 'useSoon', 'feedback', 'voiceAdd', 'productPick', 'mealVote', 'missionsAsk', 'planCook', 'teamWeekStart', 'teamWeekOk', 'siteCart'];
const BEST_MIN_PCT = 0.10, BEST_MIN_SAVE = 0.50, BEST_FRESH_DAYS = 30;
const MEAT_QTY_MAX = 3; // api 35: Meals meat_qty, 1-3 of each meat per meal
const RHYTHM_DAYS = 365; // buying rhythm (avg_days) uses purchases from the last year
const SAME_TRIP_DAYS = 2; // buys this close together are one purchase (a receipt and the List tap for the same order)
const SLOTS = ['breakfast', 'lunch', 'snack', 'dinner']; // blank slot / kind = dinner
const PLAN_DAYS = 14; // Meals tab shows a rolling window: today + the next 13 days.
const PLAN_KEEP_DAYS = 14; // nightly moves Plan rows older than this to Plan Archive.
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Statuses a List row moves through.
const ACTIVE = ['requested', 'needed', 'carted'];
const DONE = ['bought', 'skipped', 'have']; // have = we already had it, nothing bought

// Items stats columns (J:M) are formulas over Receipts; new item rows get them too.
const ITEM_FORMULAS_R1C1 = [
  '=COUNTUNIQUEIFS(Receipts!C3:C3,Receipts!C5:C5,RC1)',
  '=IF(RC10=0,"",MINIFS(Receipts!C1:C1,Receipts!C5:C5,RC1))',
  '=IF(RC10=0,"",MAXIFS(Receipts!C1:C1,Receipts!C5:C5,RC1))',
  '=IF(RC10<2,"",ROUND((RC12-RC11)/(RC10-1),0))',
];

/* ---------------------------------------------------------------- entry points */

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents || '{}');
  } catch (err) {
    return reply({ ok: false, error: 'bad_json' });
  }
  return handle(req);
}

// GET is handy for a quick check in the browser: /exec?pass=...&action=ping
function doGet(e) {
  return handle(e.parameter || {});
}

function handle(req) {
  // No passcode needed: only says which backend version is live (the deploy workflow checks it).
  if (req.action === 'version') return reply({ ok: true, api: API_VERSION });
  const pass = PropertiesService.getScriptProperties().getProperty('FAMILY_PASSCODE');
  if (!pass) return reply({ ok: false, error: 'passcode_not_set' });
  if (String(req.pass || '') !== pass) return reply({ ok: false, error: 'wrong_passcode' });

  const actions = {
    ping: () => ({ pong: true }),
    state: () => getState(),
    add: () => withLock(() => addToList(req)),
    update: () => withLock(() => updateListRow(req)),
    addMeal: () => withLock(() => addMealToList(req)),
    planSet: () => withLock(() => setPlan(req)),
    planCook: () => withLock(() => setPlanCook(req)),
    mealSave: () => withLock(() => saveMeal(req)),
    itemSave: () => withLock(() => saveItem(req)),
    reviewAnswer: () => withLock(() => answerReview(req)),
    reviewPass: () => withLock(() => passReview(req)),
    reviewLater: () => withLock(() => laterReview(req)),
    listHave: () => withLock(() => listHave(req)),
    listHold: () => withLock(() => listHold(req)),
    requestOrder: () => withLock(() => requestOrder(req)),
    cartJob: () => withLock(() => addCartJob(Object.assign({}, req, { _system: false }))),
    lunchSet: () => withLock(() => setLunches(req)),
    lunchKit: () => withLock(() => setLunchKit(req)),
    cartJobCancel: () => withLock(() => cancelCartJob(req)),
    cartJobsOpen: () => openCartJobs(req),
    cartPush: () => withLock(() => cartPush(req)),
    siteCart: () => withLock(() => siteCart(req)),
    cartRemove: () => withLock(() => cartRemove(req)),
    itemInfo: () => itemInfo(req),
    pointsLog: () => pointsLog(req),
    stockLog: () => withLock(() => stockLogAction(req)),
    mealIdea: () => withLock(() => addMealIdea(req)),
    mealRequest: () => withLock(() => addMealRequest(req)),
    useSoon: () => withLock(() => useSoonAction(req)),
    feedback: () => withLock(() => addFeedback(req)),
    voiceAdd: () => withLock(() => voiceAdd(req)),
    productPick: () => withLock(() => productPick(req)),
    mealVote: () => withLock(() => mealVote(req)),
    missionsAsk: () => withLock(() => missionsAsk(req)),
    teamWeekStart: () => withLock(() => teamWeekStart(req)), // api 87
    teamWeekOk: () => withLock(() => teamWeekOk(req)),
  };
  const fn = actions[req.action];
  if (!fn) return reply({ ok: false, error: 'unknown_action' });
  // Hardening (api 44): every write must come from someone in Settings parents/kids (or the cart runner), so a
  // typo'd or made-up name can't write rows, and the kid checks inside each action (isKid) can't be skipped by
  // leaving the name off. Reads stay open to anyone with the passcode.
  if (WRITE_ACTIONS.indexOf(req.action) >= 0) {
    const who = String(req.by || '').trim().toLowerCase();
    const known = people().map((p) => p.toLowerCase()).concat(['cart runner']);
    if (known.indexOf(who) < 0) return reply({ ok: false, error: 'Unknown person: pick who you are again (tap your name)' });
  }
  try {
    const out = fn();
    // Every write returns fresh state so the app never has to guess.
    // Reads that don't change anything skip the full state.
    const state = req.action === 'state' || req.action === 'ping' ? out : (req.action === 'itemInfo' || req.action === 'pointsLog' || req.action === 'cartJobsOpen' || req.action === 'voiceAdd') ? undefined : getState();
    return reply({ ok: true, result: req.action === 'state' ? undefined : out, state: state });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/* ---------------------------------------------------------------- sheet helpers */

// Speed (Nov 2, api 33): one Spreadsheet handle and one Sheet lookup per tab per request, and inside
// getState each tab is read from the Sheet only once (Review, Settings, Receipts and Plan used to be
// read 2-5 times per state). The read cache keeps raw values and builds fresh objects every time, so
// callers can still change the rows they get. Any write helper drops the cache.
let SS_ = null;
const TAB_ = {};
let READ_CACHE_ = null; // tab name -> raw values, only while getState is building state
function ss() { return SS_ || (SS_ = SpreadsheetApp.getActive()); }
// The tab, or null if it doesn't exist (only found tabs are remembered, so a tab made later is seen).
function tab(name) {
  if (TAB_[name]) return TAB_[name];
  const sh = ss().getSheetByName(name);
  if (sh) TAB_[name] = sh;
  return sh;
}
function sheet(name) {
  const sh = tab(name);
  if (!sh) throw new Error('Missing tab: ' + name);
  return sh;
}
function dropReadCache() { if (READ_CACHE_) READ_CACHE_ = {}; }

// Milliseconds per step of the last getState (returned as state.timing so slow spots are easy to find).
let TIMING_ = null;
function timed(label, fn) {
  const t = Date.now();
  const out = fn();
  if (TIMING_) TIMING_[label] = (TIMING_[label] || 0) + (Date.now() - t);
  return out;
}

// Reads a tab into objects keyed by its header row. Each object knows its row number.
function readTab(name) {
  let raw = READ_CACHE_ && READ_CACHE_[name];
  if (!raw) {
    raw = timed('read ' + name, () => sheet(name).getDataRange().getValues());
    if (READ_CACHE_) READ_CACHE_[name] = raw;
  }
  const values = raw.slice(1);
  const head = raw[0].map(String);
  const keepTime = name === TABS.jobs;
  return values
    .map((row, i) => {
      const o = { _row: i + 2 };
      // Cart Jobs stamps keep their time (Nov 5: a GE check typed as "2026-11-05 9:45:00" became a date cell and read back as just the day).
      head.forEach((h, j) => (o[h] = row[j] instanceof Date ? (keepTime ? isoStamp(row[j]) : isoDate(row[j])) : row[j]));
      return o;
    })
    .filter((o) => String(o[head[0]] || '') !== '');
}

function headers(name) {
  const sh = sheet(name);
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
}

// Hardening (api 44): text that starts with = + - @ would turn into a live Sheet formula (a typed note "=IMPORTXML(…)"
// could pull data out). Every value written through appendObj / setFields is stored as plain text instead.
// Values that already start with ' (dates written as text) and non-strings pass through. Real formulas are only
// ever written with setFormulasR1C1 (Items J:M), never through these helpers.
function safeCell(v) {
  return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v;
}

function appendObj(name, obj) {
  dropReadCache();
  const head = headers(name);
  sheet(name).appendRow(head.map((h) => (obj[h] === undefined ? '' : safeCell(obj[h]))));
}

function setFields(name, rowNum, fields) {
  dropReadCache();
  const head = headers(name);
  const sh = sheet(name);
  Object.keys(fields).forEach((k) => {
    const col = head.indexOf(k);
    if (col >= 0) sh.getRange(rowNum, col + 1).setValue(safeCell(fields[k]));
  });
}

// Adds a header at the end of a tab if it isn't there yet (new columns always go at the end).
function ensureColumn(name, col) {
  const head = headers(name);
  if (head.indexOf(col) >= 0) return;
  dropReadCache();
  sheet(name).getRange(1, head.length + 1).setValue(col);
}

function setSetting(key, value) {
  const s = readTab(TABS.settings).find((r) => r.key === key);
  if (s) setFields(TABS.settings, s._row, { value: value });
  else appendObj(TABS.settings, { key: key, value: value });
}

function people() {
  const st = settingsMap();
  return String(st.parents || '').split(',').concat(String(st.kids || '').split(',')).map((x) => x.trim()).filter(String);
}

function nextId(rows, key, prefix, width) {
  let max = 0;
  rows.forEach((r) => {
    const n = parseInt(String(r[key]).replace(prefix, ''), 10);
    if (!isNaN(n) && n > max) max = n;
  });
  return prefix + String(max + 1).padStart(width, '0');
}

// Sheets hand back thousands of date cells per state; the time zone lookup and formatting are
// service calls, so both are remembered for the request.
let TZ_ = null;
const ISO_ = {};
function scriptTz() { return TZ_ || (TZ_ = Session.getScriptTimeZone()); }
function isoDate(d) {
  const k = d.getTime();
  return ISO_[k] || (ISO_[k] = Utilities.formatDate(d, scriptTz(), 'yyyy-MM-dd'));
}

// A Sheet date-time cell as yyyy-MM-ddTHH:mm:ss (just yyyy-MM-dd when it has no time).
function isoStamp(d) {
  const t = Utilities.formatDate(d, scriptTz(), 'HH:mm:ss');
  return Utilities.formatDate(d, scriptTz(), 'yyyy-MM-dd') + (t === '00:00:00' ? '' : 'T' + t);
}

function nowStamp() {
  return Utilities.formatDate(new Date(), scriptTz(), "yyyy-MM-dd'T'HH:mm:ss");
}

function daysBetween(isoA, isoB) {
  const a = new Date(isoA + 'T12:00:00');
  const b = new Date(isoB + 'T12:00:00');
  return Math.round((b - a) / 86400000);
}

function settingsMap() {
  const m = {};
  readTab(TABS.settings).forEach((r) => (m[r.key] = r.value));
  return m;
}

function isKid(name) {
  const kids = String(settingsMap().kids || '').split(',').map((s) => s.trim().toLowerCase());
  return kids.indexOf(String(name || '').trim().toLowerCase()) >= 0;
}

/* ---------------------------------------------------------------- reads */

function getState() {
  const t0 = Date.now();
  TIMING_ = {};
  try {
    timed('dailyCards', dailyCards); // may write (first open of the day), so it runs before the read cache
    timed('whichCards', whichCards); // api 51: only does anything when the runner set Settings options_new
    READ_CACHE_ = {};
    const st = buildState();
    TIMING_.total = Date.now() - t0;
    st.timing = TIMING_;
    return st;
  } finally {
    READ_CACHE_ = null;
    TIMING_ = null;
  }
}

function buildState() {
  const items = readTab(TABS.items);
  const list = readTab(TABS.list);
  const today = isoDate(new Date());
  const open = list.filter((r) => ACTIVE.indexOf(r.status) >= 0);
  const onList = {};
  open.forEach((r) => r.item_id && (onList[r.item_id] = true));
  // "Next run" rows stay needed but are hidden until hold_until passes.
  const isHeld = (r) => r.hold_until && String(r.hold_until).slice(0, 10) > today;
  const active = open.filter((r) => !isHeld(r));
  const held = open.filter(isHeld);

  // A fresh "we have plenty/some/a count" sighting (last 7 days) holds back "probably due".
  const stocked = {};
  const stockLatest = {}; // item_id -> latest sighting { level, at, who }
  const stockRows = tab(TABS.stock) ? readTab(TABS.stock) : [];
  if (stockRows.length) {
    stockRows.forEach((s) => {
      const lvl = String(s.level).toLowerCase();
      // api 75 (Nov 28, Joni setting the week): Use soon's "Still good" (some + expires) right after a Plenty the same
      // day doesn't knock that Plenty down (bread was marked Plenty, Still good made it Some, the must-have came back).
      const prev = s.item_id && stockLatest[s.item_id], sd = String(s.at).slice(0, 10);
      const keepPlenty = prev && prev.level === 'plenty' && prev.at === sd && String(s.source) === 'usesoon' && lvl === 'some';
      if (lvl === 'opened') return; // api 83: opening one says nothing about how much is left
      if (s.item_id && !keepPlenty) stockLatest[s.item_id] = { level: String(s.level), at: sd, who: s.who || '' };
      const fresh = s.at && daysBetween(String(s.at).slice(0, 10), today) <= 7;
      if (s.item_id && fresh && (lvl === 'plenty' || lvl === 'some' || Number(lvl) > 0)) stocked[s.item_id] = true;
    });
  }

  // Buying rhythm from every purchase we know of (api 28): overrides the receipt-only Items formulas in state.
  const buys = buyHistory(items, list, today);
  items.forEach((it) => {
    const b = buys.byItem[it.id];
    if (!b) return;
    it.last_bought = b.last;
    it.orders = b.orders;
    if (b.avg) it.avg_days = b.avg;
  });

  // "Probably due": we have a buying rhythm for it, it's about that time, and it isn't listed.
  const due = items
    .filter((it) => it.status !== 'Drop' && !isDeliveryItem(it) && it.avg_days && it.last_bought && !onList[it.id] && !stocked[it.id])
    .map((it) => ({ id: it.id, since: daysBetween(it.last_bought, today), every: Number(it.avg_days) }))
    // Due from 2 days before the usual gap until twice the gap (at least a week past it); after that it's
    // something we've stopped buying, and Shop's "Not lately" filter is where it shows.
    .filter((d) => d.since >= d.every - 2 && d.since <= Math.max(2 * d.every, d.every + 7))
    .sort((a, b) => b.since / b.every - a.since / a.every)
    .slice(0, 12);

  const settings = settingsMap();
  // Recently finished rows so the app can show "cleared by receipt" and allow undo.
  const recent = list
    .filter((r) => DONE.indexOf(r.status) >= 0 && r.updated_at && daysBetween(String(r.updated_at).slice(0, 10), today) <= 7)
    .slice(-80); // a week back: In store's cart (bought today) and Shop's "why it left the List" line

  const meals = readTab(TABS.meals);
  const reviewAll = readTab(TABS.review);
  let planAll = readTab(TABS.plan);
  if (tab('Plan Archive')) planAll = planAll.concat(readTab('Plan Archive'));

  return {
    api: API_VERSION,
    today: today,
    items: items.map(stripRow),
    list: active.map(stripRow),
    held: held.map(stripRow),
    recent: recent.map(stripRow),
    meals: meals.map(stripRow),
    mealStats: mealStats(meals, today),
    ideas: recentIdeas(today),
    plan: readTab(TABS.plan)
      .map((p) => Object.assign(stripRow(p), { date: planDate(p), slot: planSlot(p) }))
      .filter((p) => p.date && daysBetween(today, p.date) >= 0 && daysBetween(today, p.date) < PLAN_DAYS),
    planDays: PLAN_DAYS,
    outPlaces: outPlaces(),
    ordered: recentlyOrdered(today, list), // api 67
    weekOf: weekOf(today),
    review: (function () { const reps = repeatCards(reviewAll, planAll, today); return reviewAll.filter((r) => r.status === 'open' && !reps[r.id]).map(stripRow); })(),
    mealFlags: mealFlags(meals, items), // Dec 1: {mNN: {spicy, meat}}
    eatStyle: eatStyle(settings),       // Dec 1: {name: {mild, lessMeat}} from Settings mild_only / less_meat
    made: madeHappen(meals, today),     // Dec 1: ⭐ You made this happen
    answeredToday: answeredToday(reviewAll, today),
    cardStats: cardStats(reviewAll, today, people()),
    away: awayNow() ? awayWindow().until : '',
    due: due,
    freshness: buys.freshness,
    useSoon: useSoonList(today, items, list, stockRows, onList),
    staples: staplesList(today, items, stockRows).map((x) => ({ id: x.id, last: x.last, level: x.level, due: x.due })),
    stock: stockLatest,
    products: productsMap(),
    cartJobs: recentCartJobs(today),
    lunches: lunchesState(today),
    schoolMenu: schoolMenuState(today),           // api 79
    lunchSchools: lunchSchools(settings),         // api 79
    points: pointsSummary(today),
    teamWeek: teamWeekOn(settings) ? teamOut(teamRound(today)) : null, // api 87
    settings: {
      parents: String(settings.parents || '').split(',').map((s) => s.trim()).filter(String),
      kids: String(settings.kids || '').split(',').map((s) => s.trim()).filter(String),
      ge_order_day: settings.ge_order_day || '',
      wf_order_day: settings.wf_order_day || '',
      order_requested: settings.order_requested || '',
      admins: String(settings.admins || '').split(',').map((s) => s.trim()).filter(String),
      runner_seen: settings.runner_seen instanceof Date ? Utilities.formatDate(settings.runner_seen, scriptTz(), "yyyy-MM-dd'T'HH:mm:ss") : String(settings.runner_seen || ''),
      stores_ok: storesOk(settings.stores_ok),
      watcher_seen: scriptProp('watcher_seen'),
      watcher_chrome: scriptProp('watcher_chrome'),
      inbox_daily: settings.inbox_daily === '' || settings.inbox_daily == null ? INBOX_DAILY : Number(settings.inbox_daily) || 0,
      item_parent: String(settings.item_parent || '').trim(),
      kid_suggest_slots: kidSuggestSlots(settings),
      team_week: teamWeekOn(settings), dinner_vote: dinnerVoteOn(settings), team_points: teamPointsOn(settings), // api 87
      stores_checked: settings.stores_checked instanceof Date ? Utilities.formatDate(settings.stores_checked, scriptTz(), "yyyy-MM-dd'T'HH:mm:ss") : String(settings.stores_checked || ''),
    },
  };
}

// Every purchase per item: Receipts rows (any store) plus List / List Archive rows set `bought`. Dates closer than
// SAME_TRIP_DAYS count as one purchase. Returns { byItem: {id: {last, orders, avg}}, freshness: {GE: 'yyyy-mm-dd', ...} }.
// avg = average gap between purchases in the last RHYTHM_DAYS (needs 2+ purchases in that window).
function buyHistory(items, list, today) {
  const dates = {};
  const add = (id, d) => { if (id && /^\d{4}-\d\d-\d\d$/.test(d) && d <= today) (dates[id] = dates[id] || {})[d] = true; };
  const freshness = {};
  const rs = tab(TABS.receipts) ? readTab(TABS.receipts) : [];
  rs.forEach((r) => {
    const d = String(r.date || '').slice(0, 10);
    add(r.item_id, d);
    const st = String(r.store || '');
    if (st && /^\d{4}-\d\d-\d\d$/.test(d) && (!freshness[st] || d > freshness[st])) freshness[st] = d;
  });
  const arch = tab('List Archive') ? readTab('List Archive') : [];
  list.concat(arch).forEach((r) => { if (r.status === 'bought' && r.updated_at) add(r.item_id, dayOf(r.updated_at)); });
  const byItem = {};
  Object.keys(dates).forEach((id) => {
    const ds = Object.keys(dates[id]).sort();
    const trips = [];
    ds.forEach((d) => { if (!trips.length || daysBetween(trips[trips.length - 1], d) > SAME_TRIP_DAYS) trips.push(d); else trips[trips.length - 1] = d; });
    const recent = trips.filter((d) => daysBetween(d, today) <= RHYTHM_DAYS);
    const avg = recent.length >= 2 ? Math.round(daysBetween(recent[0], recent[recent.length - 1]) / (recent.length - 1)) : '';
    byItem[id] = { last: trips[trips.length - 1], orders: trips.length, avg: avg };
  });
  return { byItem: byItem, freshness: freshness };
}

function stripRow(o) {
  const c = Object.assign({}, o);
  delete c._row;
  return c;
}

// Products tab (Claude writes it): the exact product per item per store. For each item + store, keep the
// best row: exact before likely before alt, then the newest last_bought. Store-brand rows (store_brand = Y)
// are options, never "what we buy" unless a parent made them exact; the cheapest priced one per store rides
// along as `sb`. Returns { item_id: { GE: { name, size, aisle, price, unit_price, unit, price_at, sb? } } }.
// Missing tab = {}.
function productsMap() {
  if (!tab(TABS.products)) return {};
  const rank = { exact: 0, likely: 1, alt: 2 };
  const best = {};
  const sb = {};
  const bk = {}; // api 46: our picked substitutes per item|store
  const num = (v) => (v === '' || v == null || isNaN(Number(v)) ? '' : Number(v));
  const day = (v) => (v instanceof Date ? isoDate(v) : String(v || '').slice(0, 10));
  const pick = (p) => ({
    name: String(p.product || ''), size: String(p.size || ''), aisle: String(p.aisle || ''),
    price: num(p.price), unit_price: num(p.unit_price), unit: String(p.unit || ''), price_at: day(p.price_at),
    match: String(p.match || ''), last_bought: day(p.last_bought), sale: /\bsale\b/i.test(String(p.notes || '')) ? 'Y' : '', // api 40 // Nov 4: item screen History when there are no receipts yet
    pack: String(p.pack || ''), // api 35: Products pack ("8 ct"), blank = read from the name
    sku: String(p.sku || '').replace(/^'/, ''), // api 88: the app links WF / AMZ products by ASIN
  });
  readTab(TABS.products).forEach((p) => {
    if (!p.item_id || !p.store) return;
    if (String(p.match) === 'option') return; // api 51: seen at the store, not picked yet
    const k = p.item_id + '|' + p.store;
    if (Number(p.backup) > 0) (bk[k] = bk[k] || []).push(p);
    const r = rank[String(p.match)] === undefined ? 3 : rank[String(p.match)];
    const storeBrand = /^y/i.test(String(p.store_brand || ''));
    if (storeBrand && r !== 0) {
      if (num(p.unit_price) !== '') (sb[k] = sb[k] || []).push(p);
      return;
    }
    const b = best[k];
    const newer = String(p.last_bought || '') > String((b && b.last_bought) || '');
    if (!b || r < b._r || (r === b._r && newer)) best[k] = Object.assign({ _r: r }, p);
  });
  const out = {};
  Object.keys(best).forEach((k) => {
    const p = best[k];
    out[p.item_id] = out[p.item_id] || {};
    const o = pick(p);
    // Cheapest store-brand option in the same unit as what we buy (other units can't be compared).
    const opts = (sb[k] || []).filter((x) => String(x.unit || '') === o.unit).sort((a, b) => Number(a.unit_price) - Number(b.unit_price));
    if (opts.length) o.sb = pick(opts[0]);
    out[p.item_id][p.store] = o;
  });
  Object.keys(bk).forEach((k) => {
    const b = bk[k].sort((x, y) => Number(x.backup) - Number(y.backup))[0];
    out[b.item_id] = out[b.item_id] || {};
    out[b.item_id][b.store] = out[b.item_id][b.store] || pick(b);
    out[b.item_id][b.store].backup = { name: String(b.product || ''), size: String(b.size || '') };
  });
  return out;
}

// Weeks start on Sunday.
function weekOf(iso) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() - d.getDay());
  return isoDate(d);
}

function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return isoDate(d);
}

// A Plan row's real date. Rows from before the date column fall back to week_of + day.
function planDate(p) {
  if (p.date) return String(p.date).slice(0, 10);
  const idx = DAY_NAMES.indexOf(String(p.day));
  return p.week_of && idx >= 0 ? addDays(String(p.week_of).slice(0, 10), idx) : '';
}

// A Plan row's meal slot. Rows from before the slot column are dinners.
function planSlot(p) {
  const s = String(p.slot || '').trim().toLowerCase();
  return SLOTS.indexOf(s) >= 0 ? s : 'dinner';
}

// Leftover rows (note starts with "Leftover") don't count as made and add no ingredients.
function isLeftover(p) {
  return /^leftover/i.test(String(p.note || ''));
}
// api 61: a planned meal the family didn't actually have ("Not what we had") counts as not made, like leftovers.
function notMade(p) {
  return isLeftover(p) || !!String(p.not_had || '').trim();
}

/* ---------------------------------------------------------------- writes */

/* ---------------------------------------------------------------- voice adds (api 41) */

const VOICE_NUMS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, couple: 2 };
const VOICE_FILLER = /^(please |ok |okay |hey )*(add |get |buy |grab |order |put |we need |we're out of |we are out of |were out of |out of |need |i need |i want |can we get |could we get |more |some |another |extra )+/;

// Store names say what a product lacks ("No Sugar Added", "Sugar Free", "50% Less Sugar"); those words don't count.
function voiceDescribe(s) {
  return String(s || '').toLowerCase()
    .replace(/\b(no|zero|less|lower|low in|reduced|without)\s+(added\s+)?[a-z]+(\s+added)?/g, ' ')
    .replace(/\b[a-z]+[- ]free\b/g, ' ');
}
function voiceWords(s) {
  return String(s || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(String);
}
// Plural-tolerant word match: "avocados" ~ "avocado", "berries" ~ "berry".
function voiceStem(w) {
  if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (w.length > 3 && /(ches|shes|oes|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
  return w;
}

// One spoken part → {qty, words}. "two dozen eggs" → 2 + "dozen eggs" is rare; we take the first number only.
function voicePart(raw) {
  let t = String(raw || '').toLowerCase().replace(/[’']/g, "'").trim();
  t = t.replace(/\b(to|on|onto|in|into) (the )?(poppy|list|grocery list|shopping list)( list)?\b.*$/, '').trim();
  let prev;
  do { prev = t; t = t.replace(VOICE_FILLER, '').trim(); } while (t !== prev);
  let qty = 1;
  const m = t.match(/^(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|couple)( of)?\s+(.+)$/);
  if (m) {
    qty = /^\d+$/.test(m[1]) ? Number(m[1]) : VOICE_NUMS[m[1]];
    t = m[3];
  }
  // "a dozen eggs" is one carton; packs, bags and boxes are the unit we already buy.
  t = t.replace(/^(of |the |some |more |dozen |dozens of |pack of |packs of |bag of |bags of |box of |boxes of |carton of |cartons of |bottle of |bottles of |jar of |jars of )+/, '').trim();
  return { qty: Math.max(1, Math.min(qty || 1, 24)), text: t, words: voiceWords(t).map(voiceStem) };
}

// Catalog candidates for a spoken part, best first: [{item, total, score, own}]. score 100 = exact name, 95 = exact
// alias, 75 = every spoken word is in the name, 70 = in an alias, 60 = in a store product name. own = every word
// of the item's own name was said ("salted butter" for Salted butter). Ties go to what we bought lately.
function voiceCandidates(items, productsByItem, part) {
  if (!part.words.length) return [];
  const want = part.words.join(' ');
  const today = Date.now();
  const out = [];
  items.forEach((it) => {
    if (!it.id || !String(it.name || '').trim()) return;
    const drop = /^drop/i.test(String(it.status || ''));
    // ALL-CAPS aliases are receipt codes ("BUSH CHILI BEANS MAC"), not words people say.
    const names = [String(it.name)].concat(String(it.aliases || '').split(/[;,]/).filter((a) => /[a-z]/.test(a))).map((s) => voiceWords(voiceDescribe(s)).map(voiceStem)).filter((w) => w.length);
    const prods = (productsByItem[it.id] || []).map((s) => voiceWords(voiceDescribe(s)).map(voiceStem));
    let score = 0, extra = 99;
    names.forEach((w, i) => { if (w.join(' ') === want) { score = Math.max(score, i === 0 ? 100 : 95); extra = 0; } });
    if (!score) {
      // Spoken words are whole words, so match whole (stemmed) words, not prefixes ("mac" isn't "machine").
      const covers = (w) => part.words.every((q) => w.indexOf(q) >= 0);
      names.forEach((w, i) => { if (covers(w)) { score = Math.max(score, i === 0 ? 75 : 70); extra = Math.min(extra, w.length - part.words.length); } });
      if (!score) prods.forEach((w) => { if (covers(w)) { score = Math.max(score, 60); extra = Math.min(extra, w.length - part.words.length); } });
    }
    if (!score) return;
    if (drop) { if (score < 95) return; score -= 10; }
    const own = names.length && names[0].every((x) => part.words.indexOf(x) >= 0);
    const lb = it.last_bought ? new Date(it.last_bought).getTime() : 0;
    const days = lb ? (today - lb) / 864e5 : 9999;
    const fresh = days <= 60 ? 4 : days <= 180 ? 2 : 0;
    out.push({ item: it, total: score + fresh - Math.min(extra, 6), score: score, own: own });
  });
  return out.sort((x, y) => y.total - x.total);
}
// Sure enough to add without asking (owner, Nov 4: "don't turn sugar into brown sugar"): an exact name or alias,
// or the only item whose whole name was said. Anything else is a question in the speaker's Inbox, and the answer
// teaches Poppy (the spoken words become an alias).
function voiceSure(cands) {
  if (!cands.length) return null;
  if (cands[0].score >= 95) return cands[0];
  const own = cands.filter((c) => c.own);
  return own.length === 1 ? own[0] : null;
}
function voiceMatch(items, productsByItem, part) {
  const c = voiceCandidates(items, productsByItem, part);
  return c.length ? c[0] : null;
}

function voiceJoin(list) {
  if (list.length <= 1) return list.join('');
  return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
}

function voiceAdd(req) {
  const by = String(req.by || '').trim();
  const st = settingsMap();
  const people = String(st.parents || '').split(',').concat(String(st.kids || '').split(',')).map((s) => s.trim()).filter(String);
  const who = people.find((p) => p.toLowerCase() === by.toLowerCase());
  if (!who) throw new Error('Unknown name "' + by + '". Set "by" in the shortcut to one of: ' + people.join(', '));
  const text = String(req.text || '').trim();
  if (!text) return { say: 'I didn’t catch anything to add.', added: [] };

  let items = readTab(TABS.items);
  const productsByItem = {};
  readTab(TABS.products).forEach((r) => { if (r.item_id) (productsByItem[r.item_id] = productsByItem[r.item_id] || []).push(r.product); });
  // Split on commas and the like first; split a chunk on "and" only when the whole chunk isn't one thing we buy
  // and every piece is ("mac and cheese", "salt and vinegar chips" stay one thing).
  const parts = [];
  text.split(/\s*(?:,|;|&|\bplus\b|\band then\b|\band also\b|\balso\b)\s*/i).forEach((chunk) => {
    const whole = voicePart(chunk);
    if (!whole.words.length) return;
    if (!/\band\b/i.test(chunk) || voiceSure(voiceCandidates(items, productsByItem, whole))) { parts.push(whole); return; }
    const pieces = chunk.split(/\s*\band\b\s*/i).map(voicePart).filter((x) => x.words.length);
    if (pieces.every((x) => voiceCandidates(items, productsByItem, x).length)) pieces.forEach((x) => parts.push(x));
    else parts.push(whole);
  });

  const added = [], already = [], asked = [], unknown = [];
  const review = readTab(TABS.review);
  let n = nextIdNum(review);
  parts.forEach((p) => {
    const cands = voiceCandidates(items, productsByItem, p);
    const sure = voiceSure(cands);
    if (sure) {
      const res = addToList({ by: who, item_id: sure.item.id, qty: p.qty, note: 'by Siri' });
      const label = (p.qty > 1 ? p.qty + ' ' : '') + String(sure.item.name) + (res.same_kind ? ' (' + res.same_kind.used + ' covers it)' : '');
      if (res.merged) already.push(label); else added.push(label);
      return;
    }
    // Not sure: one card to the speaker. Nothing goes on the List until they pick.
    const top = cands.slice(0, 3);
    const nice = p.text.charAt(0).toUpperCase() + p.text.slice(1);
    const opts = top.map((c) => String(c.item.name).replace(/;/g, ',')).concat(['New item: ' + nice, 'Something else (type it)', 'Never mind']);
    ensureColumn(TABS.review, 'asked_by');
    appendObj(TABS.review, {
      id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), type: 'voice', status: 'open', answer: '', audience: who, asked_by: who,
      detail: '🎙 Siri heard “' + p.text + '”' + (p.qty > 1 ? ' (×' + p.qty + ')' : '') + '. ' +
        (top.length ? 'Which is it?' : 'Poppy doesn’t know it yet. Add it as a new item?') + ' ' + top.map((c) => '(' + c.item.id + ')').join(' ') + ' Options: ' + opts.join('; '),
    });
    (top.length ? asked : unknown).push(p.text);
  });

  const kid = isKid(who);
  const bits = [];
  if (added.length) bits.push((kid ? 'Asked for ' : 'Added ') + voiceJoin(added) + (kid ? '. A parent will OK it.' : ' to the list.'));
  if (already.length) bits.push(voiceJoin(already) + (already.length > 1 ? ' were' : ' was') + ' already on the list.');
  if (asked.length) bits.push('Which ' + voiceJoin(asked) + '? I put a question in your Inbox.');
  if (unknown.length) bits.push(voiceJoin(unknown) + (unknown.length > 1 ? ' are' : ' is') + ' new to Poppy. Check your Inbox to add ' + (unknown.length > 1 ? 'them' : 'it') + '.');
  return { say: bits.join(' ') || 'Nothing to add.', added: added, already: already, asked: asked, unknown: unknown };
}

// A `voice` card's answer (api 43): a listed item → on the List and the spoken words become one of its aliases,
// so next time Siri adds it without asking; "New item: X" or a typed name → that item (new if Poppy doesn't know
// it); Never mind / Don't care → nothing.
function voiceAnswer(r, answer, who) {
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim();
  const al = a.toLowerCase();
  if (!a || al === 'skip' || /^never mind|^don.?t care/.test(al)) return null;
  const d = String(r.detail || '');
  const heard = (d.match(/“([^”]+)”/) || [])[1] || '';
  const qty = Number((d.match(/\(×(\d+)\)/) || [])[1]) || 1;
  const by = String(r.asked_by || who || '').trim() || who;
  const ids = (d.split(/Options:/)[0].match(/\((i\d{3,})\)/g) || []).map((x) => x.slice(1, -1));
  const items = readTab(TABS.items);
  let it = null, name = a;
  if (/^new item:/i.test(a)) name = a.replace(/^new item:\s*/i, '');
  else it = items.find((x) => ids.indexOf(x.id) >= 0 && String(x.name).replace(/;/g, ',').toLowerCase() === al) || findItemByName(items, a);
  if (!it && !/^new item:/i.test(a)) {
    const c = voiceSure(voiceCandidates(items, {}, voicePart(a)));
    if (c) it = c.item;
  }
  const res = it ? addToList({ by: by, item_id: it.id, qty: qty, note: 'by Siri' }) : addToList({ by: by, name: name, qty: qty, note: 'by Siri (new item)' });
  // Teach: what was said becomes an alias of the item picked (or of the new item, if its name differs).
  const itemId = it ? it.id : ((readTab(TABS.list).find((x) => x.id === res.id) || {}).item_id || '');
  if (heard && itemId) {
    const row = readTab(TABS.items).find((x) => x.id === itemId);
    if (row && String(row.name).toLowerCase() !== heard.toLowerCase()) {
      const al2 = String(row.aliases || '').split(';').map((x) => x.trim()).filter(String);
      if (al2.map((x) => x.toLowerCase()).indexOf(heard.toLowerCase()) < 0) setFields(TABS.items, row._row, { aliases: al2.concat([heard]).join(';') });
    }
  }
  return { list: res.id, item: itemId, alias: heard };
}

function findItemByName(items, name) {
  const n = String(name || '').trim().toLowerCase();
  return items.find((it) => String(it.name).toLowerCase() === n);
}

function createItem(fields) {
  const items = readTab(TABS.items);
  const id = nextId(items, 'id', 'i', 3);
  appendObj(TABS.items, {
    id: id,
    name: String(fields.name).trim(),
    store: fields.store || 'Either',
    group: fields.group || 'Other',
    brand_size: fields.brand_size || '',
    notes: fields.by ? 'Added in app by ' + fields.by : '',
  });
  const sh = sheet(TABS.items);
  const row = sh.getLastRow();
  sh.getRange(row, 10, 1, 4).setFormulasR1C1([ITEM_FORMULAS_R1C1]);
  sh.getRange(row, 11, 1, 2).setNumberFormat('yyyy-mm-dd');
  return id;
}

function addToList(req) {
  if (!req.by) throw new Error('Missing name');
  const items = readTab(TABS.items);
  let item = req.item_id ? items.find((it) => it.id === req.item_id) : findItemByName(items, req.name);
  let itemId = item ? item.id : '';
  if (!item) {
    if (!String(req.name || '').trim()) throw new Error('Missing item name');
    itemId = createItem({ name: req.name, store: req.store, group: req.group, by: req.by });
    item = { id: itemId, name: String(req.name).trim(), store: req.store || 'Either' };
  }
  // Delivery items (Wildgrain, Bleu Box) have nothing to buy: a mission's "out" or a meal's ingredients skip them.
  if (isDeliveryItem(item)) return { id: '', merged: false, delivery: DELIVERY_SOURCES[item.store] };

  const list = readTab(TABS.list);
  const qty = Number(req.qty) || 1;
  const existing = list.find((r) => r.item_id === itemId && ACTIVE.indexOf(r.status) >= 0);
  if (existing) {
    // Already on the list: bump the quantity instead of adding a duplicate row.
    const today = isoDate(new Date());
    if (existing.hold_until && String(existing.hold_until).slice(0, 10) > today) {
      // Someone needs it now after all: bring it back instead of bumping the quantity.
      setFields(TABS.list, existing._row, { hold_until: '', updated_at: nowStamp() });
      return { id: existing.id, merged: true, unheld: true };
    }
    // Someone else asking for the same thing is recorded by name, not as a silent qty bump,
    // so the family can see "owner + parent" and decide whether that means one or two.
    const wanted = wantedList(existing);
    const f = { updated_at: nowStamp() };
    const already = wanted.map((w) => w.toLowerCase()).indexOf(String(req.by).toLowerCase()) >= 0;
    if (!already) f.wanted_by = wanted.concat([req.by]).join(';');
    if (req.bump === true) f.qty = (Number(existing.qty) || 1) + qty;
    // api 35: a meal set to "make more" needs at least that many, even when the row was already on the List.
    else if (req.min_qty && (Number(existing.qty) || 1) < req.min_qty) {
      f.qty = req.min_qty;
      Object.assign(f, cartQtyFields(existing, f.qty, req.by));
    }
    setFields(TABS.list, existing._row, f);
    if (!already && !req._noPoints && !isKid(req.by)) awardPoints(req.by, 'list_add', existing.id, req.by, 'Added ' + existing.name + ' to the List');
    return { id: existing.id, merged: true, already: already };
  }

  // api 62: another item of the same kind (shredded cheddar vs a cheddar chunk) is already on the List → use that
  // row instead of adding a second one. The app asks first and sends anyway: true when a parent wants both.
  const peer = req.anyway ? null : sameKindRow(items, list, item);
  if (peer) {
    const meal = req.meal_id ? readTab(TABS.meals).find((m) => m.id === req.meal_id) : null;
    const bit = 'also covers ' + item.name + (meal ? ' for ' + meal.name : '');
    const f = { updated_at: nowStamp() };
    const wanted = wantedList(peer);
    if (wanted.map((w) => w.toLowerCase()).indexOf(String(req.by).toLowerCase()) < 0) f.wanted_by = wanted.concat([req.by]).join(';');
    if (String(peer.note || '').indexOf(bit) < 0) f.note = listNote(peer, bit);
    setFields(TABS.list, peer._row, f);
    return { id: peer.id, merged: true, same_kind: { asked: item.name, item_id: item.id, used: peer.name, used_id: peer.item_id, row: peer.id } };
  }

  const id = nextId(list, 'id', 'L', 5);
  appendObj(TABS.list, {
    id: id,
    item_id: itemId,
    name: item.name,
    store: req.store || item.store || 'Either',
    qty: qty,
    note: req.note || '',
    added_by: req.by,
    added_at: nowStamp(),
    status: isKid(req.by) ? 'requested' : 'needed',
    updated_at: nowStamp(),
    meal_id: req.meal_id || '',
    wanted_by: req.by,
  });
  // Parents score when they add; a kid's add is a request and scores when a parent approves it.
  if (!req._noPoints && !isKid(req.by)) awardPoints(req.by, 'list_add', id, req.by, 'Added ' + item.name + ' to the List');
  if (!isKid(req.by) && /^y/i.test(String(item.best_price || ''))) { try { addBestPriceCards(id); } catch (e) { /* a card can wait for tomorrow */ } }
  return { id: id, merged: false };
}

// Everyone who asked for a List row: wanted_by (owner;parent), falling back to added_by for older rows.
function wantedList(row) {
  const names = String(row.wanted_by || '').split(';').map((s) => s.trim()).filter(String);
  return names.length ? names : [String(row.added_by || '').trim()].filter(String);
}

function updateListRow(req) {
  const row = readTab(TABS.list).find((r) => r.id === req.id);
  if (!row) throw new Error('List row not found');
  const allowed = ['qty', 'note', 'status', 'store', 'hold_until'];
  const f = {};
  allowed.forEach((k) => req.fields && req.fields[k] !== undefined && (f[k] = req.fields[k]));
  if (f.status && ACTIVE.concat(DONE).indexOf(f.status) < 0) throw new Error('Bad status');
  if (f.status === 'needed' && row.status === 'requested' && isKid(req.by)) throw new Error('Only parents can approve');
  f.updated_at = nowStamp();
  // A carted row taken off the List, or marked Bought any way (In-store tap, the item screen's Bought), comes out of
  // the online cart too (api 69, Nov 9: foil bought at Target stayed in the Target cart). An order that was placed
  // empties the cart on its own; the runner just finds no line. cart_keep: true leaves the line in.
  if (row.status === 'carted' && (f.status === 'skipped' || f.status === 'have' || (f.status === 'bought' && !req.cart_keep))) Object.assign(f, cartOutFields(row, req.by));
  // api 34: a parent changing how many of a carted row → that cart line's qty gets changed too.
  else if (f.qty !== undefined) Object.assign(f, cartQtyFields(row, f.qty, req.by));
  setFields(TABS.list, row._row, f);
  // A parent handling a kid's request: the parent scores for deciding; the kid scores once it's approved.
  if (row.status === 'requested' && f.status && f.status !== 'requested' && !isKid(req.by)) {
    awardPoints(req.by, 'approve', row.id, req.by, (f.status === 'needed' ? 'Approved ' : 'Skipped ') + row.name);
    if (f.status === 'needed' && !/^Mission:/.test(String(row.note || ''))) wantedList(row).filter(isKid).forEach((k) => awardPoints(k, 'list_add', row.id, req.by, 'Added ' + row.name + ' to the List (approved)'));
  }
  return { id: row.id };
}

function addMealToList(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to add what a meal needs'); // api 38
  const meal = readTab(TABS.meals).find((m) => m.id === req.meal_id);
  if (!meal) throw new Error('Meal not found');
  const ids = req.item_ids && req.item_ids.length ? req.item_ids : String(meal.item_ids).split(';').filter(String);
  // api 35 (make more): Meals meat_qty (blank = 1) = how many of each Meat-group ingredient go on the List.
  const meatQty = mealMeatQty(meal);
  const meat = {};
  if (meatQty > 1) readTab(TABS.items).forEach((it) => { if (String(it.group) === 'Meat') meat[it.id] = true; });
  const sameKind = [];
  ids.forEach((itemId) => {
    const o = { item_id: itemId, by: req.by, meal_id: meal.id, bump: false, _noPoints: true };
    if (meat[itemId]) { o.qty = meatQty; o.min_qty = meatQty; }
    const res = addToList(o);
    if (res && res.same_kind) sameKind.push(res.same_kind);
  });
  return { added: ids.length, same_kind: sameKind };
}

/* ---------------------------------------------------------------- same kind (api 62) */

function kindKey(it) { return String((it && it.kind) || '').trim().toLowerCase(); }

// The active List row (held ones count) for a different item of the same kind, if any.
function sameKindRow(items, list, item) {
  const k = kindKey(item);
  if (!k) return null;
  const kindOf = {};
  items.forEach((i) => (kindOf[i.id] = kindKey(i)));
  return list.find((r) => r.item_id && r.item_id !== item.id && ACTIVE.indexOf(r.status) >= 0 && kindOf[r.item_id] === k) || null;
}

// item_id → true for every item whose kind is already on the List (the item itself or a same-kind one).
function kindOnList(items, list) {
  const kinds = {};
  const kindOf = {};
  items.forEach((i) => (kindOf[i.id] = kindKey(i)));
  list.forEach((r) => { if (r.item_id && ACTIVE.indexOf(r.status) >= 0 && kindOf[r.item_id]) kinds[kindOf[r.item_id]] = true; });
  const out = {};
  items.forEach((i) => { if (kindOf[i.id] && kinds[kindOf[i.id]]) out[i.id] = true; });
  return out;
}

const SAME_KIND_REASK_DAYS = 5;
const SAME_KIND_PER_DAY = 2;
// Daily: 2+ active rows of one kind → one parents' card. Keep both / Just <name>.
function makeSameKind(today, review) {
  const items = readTab(TABS.items);
  if (!items.some((i) => kindKey(i))) return [];
  const byId = {}; items.forEach((i) => (byId[i.id] = i));
  const groups = {};
  readTab(TABS.list).forEach((r) => {
    if (!r.item_id || ACTIVE.indexOf(r.status) < 0 || r.status === 'requested') return;
    const k = kindKey(byId[r.item_id]);
    if (!k) return;
    groups[k] = groups[k] || [];
    if (!groups[k].some((x) => x.item_id === r.item_id)) groups[k].push(r);
  });
  const recent = (ids) => review.some((r) => r.type === 'same_kind' && (r.status === 'open' || (r.created && daysBetween(String(r.created).slice(0, 10), today) < SAME_KIND_REASK_DAYS)) &&
    ids.every((id) => String(r.detail).indexOf('(' + id + ')') >= 0));
  return Object.keys(groups).map((k) => groups[k])
    .filter((rows) => rows.length >= 2 && !recent(rows.map((r) => r.id)))
    .slice(0, SAME_KIND_PER_DAY)
    .map((rows) => ({ type: 'same_kind', audience: 'parents', asked_by: 'Poppy', detail: sameKindText(rows) }));
}
function sameKindText(rows) {
  const what = (r) => r.name + (r.cart ? ' (in the ' + (r.cart === 'GE' ? 'Giant Eagle' : r.cart === 'WF' ? 'Whole Foods' : r.cart) + ' cart)' : '');
  return '⚠ ' + rows.length + ' of the same kind on the List: ' + rows.map(what).join(' and ') + '. Does one cover it? ' +
    rows.map((r) => '(' + r.id + ')').join(' ') + ' Options: Keep ' + (rows.length === 2 ? 'both' : 'all') + '; ' + rows.map((r) => 'Just ' + optionName(r.name)).join('; ');
}

// "Just <name>" → the other rows on the card are skipped (and come out of their store cart); the kept row notes
// what it now covers. "Keep both" → nothing changes.
function sameKindAnswer(r, answer, who) {
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim();
  const m = a.match(/^just (.+)$/i);
  if (!m) return null;
  const ids = (String(r.detail).match(/\(L\d{4,}\)/g) || []).map((x) => x.slice(1, -1));
  const list = readTab(TABS.list);
  const rows = ids.map((id) => list.find((x) => x.id === id)).filter((x) => x && ACTIVE.indexOf(x.status) >= 0);
  const keep = rows.find((x) => optionName(x.name).toLowerCase() === m[1].trim().toLowerCase());
  if (!keep) return null;
  const stamp = nowStamp();
  const dropped = [];
  rows.filter((x) => x !== keep).forEach((x) => {
    const f = { status: 'skipped', hold_until: '', updated_at: stamp, note: listNote(x, keep.name + ' covers it (' + who + ')') };
    if (x.status === 'carted') Object.assign(f, cartOutFields(x, who));
    setFields(TABS.list, x._row, f);
    dropped.push(x.id);
  });
  const bit = 'also covers ' + rows.filter((x) => x !== keep).map((x) => x.name).join(', ');
  if (dropped.length && String(keep.note || '').indexOf(bit) < 0) setFields(TABS.list, keep._row, { note: listNote(keep, bit), updated_at: stamp });
  return { kept: keep.id, dropped: dropped };
}

// A `kind` card ("Are these the same thing for our meals? … (kind cheddar) (i188) (i072) Options: Yes, one covers it;
// No, keep them apart"): Yes sets Items kind on every item named. No changes nothing.
function kindAnswer(r, answer, who) {
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!/^yes/.test(a)) return null;
  const k = (String(r.detail).match(/\(kind ([^()]+)\)/) || [])[1];
  const ids = (String(r.detail).match(/\(i\d{3,}\)/g) || []).map((x) => x.slice(1, -1));
  if (!k || ids.length < 2) return null;
  ensureColumn(TABS.items, 'kind');
  const items = readTab(TABS.items);
  ids.forEach((id) => { const it = items.find((i) => i.id === id); if (it) setFields(TABS.items, it._row, { kind: k.trim().toLowerCase() }); });
  return { kind: k.trim().toLowerCase(), items: ids };
}

// One meal per date and slot (slot defaults to dinner). Older apps send week_of + day instead of date.
// A row can carry a note ("Leftover wraps") with or without a meal.
function setPlan(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to plan it');
  const date = req.date
    ? String(req.date).slice(0, 10)
    : planDate({ week_of: req.week_of || weekOf(isoDate(new Date())), day: req.day });
  if (!date) throw new Error('Plan needs a date');
  const plan = readTab(TABS.plan);
  const slot = SLOTS.indexOf(String(req.slot || '').toLowerCase()) >= 0 ? String(req.slot).toLowerCase() : 'dinner';
  const existing = plan.find((p) => planDate(p) === date && planSlot(p) === slot);
  const mealOf = slot === 'dinner' ? mealIndex() : {};
  const before = slot === 'dinner' ? spotLabel(existing, mealOf) : ''; // api 87: for a shared week's change line
  const fields = { week_of: "'" + weekOf(date), day: DAY_NAMES[new Date(date + 'T12:00:00').getDay()], date: "'" + date };
  if (headers(TABS.plan).indexOf('slot') >= 0) fields.slot = slot;
  const note = req.note === undefined ? null : String(req.note || '');
  if (note !== null && headers(TABS.plan).indexOf('note') >= 0) fields.note = note;
  // api 30: a slot can hold a catalog item instead of a meal (a snack that's just something we buy,
  // like trail mix). Meals are things with 2+ ingredients and a recipe. One or the other, never both.
  const itemId = req.meal_id ? '' : String(req.item_id || '');
  if (itemId) {
    if (!readTab(TABS.items).some((it) => it.id === itemId)) throw new Error('Item not found');
    ensureColumn(TABS.plan, 'item_id');
  }
  // api 65: pick-up or eat out. The slot holds a place instead of a meal or an item.
  const out = req.meal_id || itemId ? '' : (OUT_KINDS.indexOf(String(req.out || '').toLowerCase()) >= 0 ? String(req.out).toLowerCase() : '');
  const place = out ? String(req.place || '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  if (out) { ensureColumn(TABS.plan, 'out'); ensureColumn(TABS.plan, 'place'); }
  const keep = req.meal_id || itemId || out || (note !== null ? note : existing && existing.note);
  const what = { meal_id: out ? '' : (req.meal_id || '') };
  if (itemId || headers(TABS.plan).indexOf('item_id') >= 0) what.item_id = itemId;
  if (headers(TABS.plan).indexOf('out') >= 0) { what.out = out; what.place = place; }
  // api 60: who planned it (and who asked for it) whenever what's in the slot changes. A swap clears the cook.
  const changed = !existing || String(existing.meal_id || '') !== what.meal_id || String(existing.item_id || '') !== itemId ||
    String(existing.out || '') !== out || String(existing.place || '') !== place;
  if (keep && changed && (what.meal_id || itemId || out)) {
    ['planned_by', 'planned_at', 'asked_by', 'cook'].forEach((c) => ensureColumn(TABS.plan, c));
    what.planned_by = String(req.by || '');
    what.planned_at = "'" + nowStamp();
    what.asked_by = what.meal_id ? planAskedBy(req, what.meal_id) : '';
    what.cook = '';
  }
  if (existing) {
    if (!keep) sheet(TABS.plan).deleteRow(existing._row);
    else setFields(TABS.plan, existing._row, Object.assign(fields, what));
  } else if (keep) {
    appendObj(TABS.plan, Object.assign(fields, what));
  }
  // api 72; api 74: only when what's in the spot changes, so a "something else" suggestion outlives a note edit.
  if (keep && changed && (what.meal_id || itemId || out)) closeSuggestions(date, slot, String(req.by || ''));
  // api 87: a planned night closes its dinner vote; a parent's change in a shared week goes to the other parent.
  if (keep && changed && (what.meal_id || itemId || out)) voteSpotPlanned(date, slot, String(req.by || ''));
  const after = slot === 'dinner' && keep ? spotLabel({ meal_id: what.meal_id, item_id: itemId, out: out }, mealOf) : '';
  const team = slot === 'dinner' ? teamChange(date, slot, String(req.by || ''), before, after) : null;
  return { date: date, day: fields.day, slot: slot, team: team };
}

// api 65: places we've picked up from or eaten out at, most recent first (for quick picks in the day sheet).
function outPlaces() {
  if (headers(TABS.plan).indexOf('out') < 0) return [];
  let plan = readTab(TABS.plan);
  if (tab('Plan Archive')) plan = plan.concat(readTab('Plan Archive'));
  const by = {};
  plan.forEach((p) => {
    const place = String(p.place || '').trim();
    if (!place || OUT_KINDS.indexOf(String(p.out || '')) < 0) return;
    const k = place.toLowerCase(), d = planDate(p) || '';
    const o = by[k] = by[k] || { place: place, out: String(p.out), last: '', n: 0 };
    o.n++;
    if (d >= o.last) { o.last = d; o.place = place; o.out = String(p.out); }
  });
  return Object.keys(by).map((k) => by[k]).sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : b.n - a.n)).slice(0, 12);
}

// Who asked for this meal: the app sends asked_by when a parent plans from a request; otherwise any open
// meal_request for the meal (a parent planned it from the day sheet instead).
function planAskedBy(req, mealId) {
  if (req.asked_by) return String(req.asked_by);
  const who = [];
  readTab(TABS.review).forEach((r) => {
    if (r.type !== 'meal_request' || r.status !== 'open' || String(r.detail).indexOf('(' + mealId + ')') < 0) return;
    const sp = suggestionSpot(r); // api 72: a dated suggestion only counts for its own spot
    if (sp && (sp.date !== String(req.date || '').slice(0, 10) || sp.slot !== (String(req.slot || '').toLowerCase() || 'dinner'))) return;
    const n = String(r.asked_by || (String(r.detail).match(/^(\S+) wants/) || [])[1] || '').trim();
    if (n && who.indexOf(n) < 0) who.push(n);
  });
  return who.join('; ');
}

// api 60: sign up to cook (or step off). One name per call so two phones tapping at once don't overwrite each other.
function setPlanCook(req) {
  const date = String(req.date || '').slice(0, 10);
  const slot = SLOTS.indexOf(String(req.slot || '').toLowerCase()) >= 0 ? String(req.slot).toLowerCase() : 'dinner';
  const fam = people();
  const name = fam.find((p) => p.toLowerCase() === String(req.name || '').trim().toLowerCase());
  if (!name) throw new Error('Pick someone in the family');
  const by = String(req.by || '').trim().toLowerCase();
  if (isKid(req.by) && name.toLowerCase() !== by) throw new Error('You can sign yourself up');
  const row = readTab(TABS.plan).find((p) => planDate(p) === date && planSlot(p) === slot);
  if (!row || !row.meal_id) throw new Error('Plan a meal there first');
  ensureColumn(TABS.plan, 'cook');
  const cooks = String(row.cook || '').split(';').map((x) => x.trim()).filter(String).filter((x) => x.toLowerCase() !== name.toLowerCase());
  if (req.on !== false && String(req.on) !== 'false') cooks.push(name);
  const order = fam.map((p) => p.toLowerCase());
  cooks.sort((a, b) => order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase()));
  setFields(TABS.plan, row._row, { cook: cooks.join('; ') });
  return { date: date, slot: slot, cook: cooks.join('; ') };
}

// Blank = 1 (the default), so the column stays empty for most meals.
function meatQtyField(v) {
  const n = parseInt(v, 10);
  return n >= 2 && n <= MEAT_QTY_MAX ? n : '';
}
function mealMeatQty(meal) {
  const n = parseInt(meal && meal.meat_qty, 10);
  return n >= 1 && n <= MEAT_QTY_MAX ? n : 1;
}

function saveMeal(req) {
  if (isKid(req.by)) throw new Error('Only parents can edit meals');
  const meals = readTab(TABS.meals);
  const ids = (req.item_ids || []).join(';');
  const existing = req.id ? meals.find((m) => m.id === req.id) : null;
  if (existing) {
    const f = { name: req.name || existing.name, item_ids: ids, notes: req.notes || existing.notes };
    if (req.kind && headers(TABS.meals).indexOf('kind') >= 0) f.kind = String(req.kind).toLowerCase();
    if (req.meat_qty !== undefined) { f.meat_qty = meatQtyField(req.meat_qty); ensureColumn(TABS.meals, 'meat_qty'); }
    // A rename keeps the old name (api 47), so name-only vote cards and searches still find the meal.
    const was = String(existing.name || '').trim();
    if (req.name && was && String(req.name).trim() !== was) {
      const olds = String(existing.old_names || '').split(';').map((x) => x.trim()).filter(String);
      if (olds.map((x) => x.toLowerCase()).indexOf(was.toLowerCase()) < 0) olds.push(was);
      ensureColumn(TABS.meals, 'old_names');
      f.old_names = olds.join('; ');
    }
    setFields(TABS.meals, existing._row, f);
    return { id: existing.id };
  }
  const id = nextId(meals, 'id', 'm', 2);
  const row = { id: id, name: req.name, item_ids: ids, notes: req.notes || '' };
  if (headers(TABS.meals).indexOf('kind') >= 0) row.kind = SLOTS.indexOf(String(req.kind || '').toLowerCase()) >= 0 ? String(req.kind).toLowerCase() : 'dinner';
  if (req.meat_qty !== undefined) { row.meat_qty = meatQtyField(req.meat_qty); ensureColumn(TABS.meals, 'meat_qty'); }
  appendObj(TABS.meals, row);
  return { id: id };
}

function saveItem(req) {
  if (isKid(req.by)) throw new Error('Only parents can edit items');
  if (!req.id && req.fields && req.fields.name) {
    return { id: createItem(Object.assign({ by: req.by }, req.fields)) };
  }
  const item = readTab(TABS.items).find((it) => it.id === req.id);
  if (!item) throw new Error('Item not found');
  const allowed = ['name', 'store', 'group', 'brand_size', 'ok_swap', 'status', 'notes', 'store_only', 'shelf_days', 'open_to_try', 'best_price', 'sold_by', 'mini_fridge', 'pantry', 'kind', 'must_have', 'open_days'];
  const f = {};
  allowed.forEach((k) => req.fields && req.fields[k] !== undefined && (f[k] = req.fields[k]));
  // api 45: sold by the pound (List qty in lb, ½ lb steps) or each (blank).
  if (f.sold_by !== undefined) { f.sold_by = /^lb/i.test(String(f.sold_by)) ? 'lb' : ''; ensureColumn(TABS.items, 'sold_by'); }
  // api 45: "words we say" (search + Siri). Receipt codes (ALL CAPS aliases) are kept as they are.
  if (req.fields && req.fields.spoken !== undefined) {
    const codes = String(item.aliases || '').split(';').map((x) => x.trim()).filter((x) => x && !/[a-z]/.test(x));
    const said = String(req.fields.spoken || '').split(/[;,]/).map((x) => x.trim().toLowerCase()).filter(String);
    f.aliases = codes.concat(said.filter((x, i) => said.indexOf(x) === i)).join(';');
  }
  if (f.best_price !== undefined) { f.best_price = /^y/i.test(String(f.best_price)) ? 'Y' : ''; ensureColumn(TABS.items, 'best_price'); }
  // api 53: goes in the mini fridges (Y / blank). The app shows a 🥤 Mini fridge tag on the item everywhere.
  if (f.mini_fridge !== undefined) { f.mini_fridge = /^y/i.test(String(f.mini_fridge)) ? 'Y' : ''; ensureColumn(TABS.items, 'mini_fridge'); }
  // api 54: pantry staple (Y / blank): assumed on hand for Missing for meals and meal missions.
  if (f.pantry !== undefined) { f.pantry = /^y/i.test(String(f.pantry)) ? 'Y' : ''; ensureColumn(TABS.items, 'pantry'); }
  // api 68: must-have (Y / blank): accounted for at every order (List, cart, just ordered, or seen at home lately).
  if (f.must_have !== undefined) { f.must_have = /^y/i.test(String(f.must_have)) ? 'Y' : ''; ensureColumn(TABS.items, 'must_have'); }
  // api 62: same kind (a short word like "cheddar"); blank takes the item out of its group.
  if (f.kind !== undefined) { f.kind = String(f.kind || '').trim().toLowerCase().replace(/[()]/g, '').slice(0, 30); ensureColumn(TABS.items, 'kind'); }
  if (f.store_only !== undefined) { f.store_only = /^y/i.test(String(f.store_only)) ? 'Y' : ''; ensureColumn(TABS.items, 'store_only'); }
  if (f.open_to_try !== undefined) { f.open_to_try = /^y/i.test(String(f.open_to_try)) ? 'Y' : ''; ensureColumn(TABS.items, 'open_to_try'); }
  if (f.shelf_days !== undefined) {
    const n = parseInt(f.shelf_days, 10);
    f.shelf_days = n > 0 && n <= 365 ? n : '';
    ensureColumn(TABS.items, 'shelf_days');
  }
  // api 83: about how many days it stays good once opened (Fairlife, cream cheese tubs).
  if (f.open_days !== undefined) {
    const n = parseInt(f.open_days, 10);
    f.open_days = n > 0 && n <= 365 ? n : '';
    ensureColumn(TABS.items, 'open_days');
  }
  setFields(TABS.items, item._row, f);
  return { id: item.id };
}

// Where the kids stand this week, and how many missions each gets today. All tied (e.g. Monday morning)
// → everyone gets the tied number; otherwise the leader(s) get the lead number and everyone behind gets more.
function kidRace(today, kids) {
  const week = (pointsSummary(today).week) || {};
  const pts = {}; kids.forEach((k) => (pts[k] = week[k] || 0));
  const top = kids.length ? Math.max.apply(null, kids.map((k) => pts[k])) : 0;
  const tied = kids.length < 2 || kids.every((k) => pts[k] === top);
  const out = { week: pts, leader: [], behind: [], tied: tied, missions: {} };
  kids.forEach((k) => {
    if (kids.length < 2) { out.missions[k] = MISSIONS_PER_KID; return; }
    if (tied) { out.missions[k] = KID_MISSIONS.tied; return; }
    if (pts[k] === top) { out.leader.push(k); out.missions[k] = KID_MISSIONS.lead; } else { out.behind.push(k); out.missions[k] = KID_MISSIONS.behind; }
  });
  return out;
}

// Today's missions: things worth a look right now, split between the kids so each gets different ones.
// Ingredients of meals planned in the next MISSION_PLAN_DAYS first, then the most overdue "probably due"
// items. Skips anything on the List, sighted in the last MISSION_RECHECK_DAYS, or already on an open check.
// api 63: every staple (Items pantry = Y, not Drop) with its latest Stock sighting and whether it's due a look.
const isStaple = (it) => !!it && it.status !== 'Drop' && /^y/i.test(String(it.pantry || ''));
function stapleEvery(it) {
  const avg = Number(it.avg_days || 0);
  return !avg || avg > STAPLE_SLOW_AVG ? STAPLE_SLOW_DAYS : STAPLE_DAYS;
}
function staplesList(today, items, stockRows) {
  const last = {};
  (stockRows || []).forEach((x) => {
    if (!x.item_id || !x.at) return;
    const d = stampOf(x.at).slice(0, 10) || String(x.at).slice(0, 10);
    if (!last[x.item_id] || d >= last[x.item_id].d) last[x.item_id] = { d: d, level: String(x.level || '') };
  });
  return items.filter(isStaple).map((it) => {
    const l = last[it.id];
    const age = l ? daysBetween(l.d, today) : 9999;
    return { id: it.id, last: l ? l.d : '', level: l ? l.level : '', age: age, due: age >= stapleEvery(it) };
  }).sort((a, b) => b.age - a.age);
}

// api 67: items with a List row (or archived row) bought in the last ORDERED_DAYS: {item_id: {date, store, id}}, newest wins.
function recentlyOrdered(today, listRows) {
  const out = {};
  (listRows || readTab(TABS.list)).forEach((r) => {
    if (!r.item_id || r.status !== 'bought') return;
    const d = stampOf(r.updated_at).slice(0, 10);
    if (!d || d > today || daysBetween(d, today) > ORDERED_DAYS) return;
    if (!out[r.item_id] || d > out[r.item_id].date) out[r.item_id] = { date: d, store: String(r.cart || r.store || ''), id: r.id };
  });
  return out;
}
function orderedText(o) {
  const d = new Date(o.date + 'T12:00:00');
  const day = isNaN(d) ? o.date : DAY_NAMES[d.getDay()];
  const st = STORE_NAMES[o.store];
  return st ? 'Coming in ' + day + '\'s ' + st + ' order' : 'Bought ' + day;
}

// api 84: newest Stock sighting per item: {item_id: {d, level}}.
function lastSightings(stockRows) {
  const last = {};
  (stockRows || []).forEach((x) => {
    if (!x.item_id || !x.at) return;
    const d = stampOf(x.at).slice(0, 10) || String(x.at).slice(0, 10);
    if (!last[x.item_id] || d >= last[x.item_id].d) last[x.item_id] = { d: d, level: String(x.level || '').toLowerCase() };
  });
  return last;
}
// api 84: a Low / Out sighting holds the item back from new checks until it's bought after that sighting
// (Items last_bought) or LOW_HOLD_DAYS pass. "Out" already put it on the List; if a parent skipped that line, the
// family decided, and asking the girls again doesn't change it (instant pudding: "Out" 3 times, asked 7 times).
function lowHeld(it, sight, today) {
  if (!it || !sight || !/^(low|out|0)$/.test(sight.level)) return false;
  if (daysBetween(sight.d, today) >= LOW_HOLD_DAYS) return false;
  const bought = it.last_bought ? (stampOf(it.last_bought).slice(0, 10) || String(it.last_bought).slice(0, 10)) : '';
  return !(bought && bought > sight.d);
}
// api 84: per kid + item, what her check history says. recent = sent in the last MISSION_KID_COOLDOWN days;
// cold = she let one retire (Later ×3) or close unanswered in the last CHECK_COLD_DAYS (not 'away' closes).
function kidCheckHistory(review, today) {
  const recent = {}, cold = {};
  (review || []).forEach((r) => {
    if (r.type !== 'check' || !r.created) return;
    const m = String(r.detail).match(/\((i\d{3,})\)/); if (!m) return;
    const key = String(r.audience) + '|' + m[1];
    const age = daysBetween(String(r.created).slice(0, 10), today);
    if (age < MISSION_KID_COOLDOWN) recent[key] = true;
    const ignored = r.status === 'closed' && String(r.outcome || '') !== 'away' && (/retired/i.test(String(r.outcome || '')) || !String(r.answer || '').trim());
    if (ignored && age < CHECK_COLD_DAYS) cold[key] = true;
  });
  return { recent: recent, cold: cold };
}

function makeMissions(today, kids, review, plan, mealOf) {
  if (!kids.length) return [];
  const items = readTab(TABS.items).filter((i) => i.status !== 'Drop');
  const byId = {}; items.forEach((i) => (byId[i.id] = i));
  const listRows = readTab(TABS.list);
  const onList = kindOnList(items, listRows); // api 62: a same-kind item on the List covers it too
  listRows.forEach((r) => { if (r.item_id && ACTIVE.indexOf(r.status) >= 0) onList[r.item_id] = true; });
  const seen = {};
  const stockRows = tab(TABS.stock) ? readTab(TABS.stock) : [];
  stockRows.forEach((x) => {
    if (x.item_id && x.at && daysBetween(String(x.at).slice(0, 10), today) < MISSION_RECHECK_DAYS) seen[x.item_id] = true;
  });
  const sight = lastSightings(stockRows); // api 84
  review.forEach((r) => {
    if (r.type === 'check' && r.status === 'open') { const m = String(r.detail).match(/\((i\d{3,})\)/); if (m) seen[m[1]] = true; }
  });
  const ordered = recentlyOrdered(today, listRows); // api 67
  const ok = (id) => byId[id] && !onList[id] && !seen[id] && !lowHeld(byId[id], sight[id], today);
  const picks = [];
  const take = (id, why, meal) => { if (ok(id) && picks.every((p) => p.id !== id)) picks.push({ id: id, why: why, meal: meal || '' }); };
  plan.filter((p) => { const d = planDate(p); return d && d >= today && daysBetween(today, d) < MISSION_PLAN_DAYS && !isLeftover(p) && (mealOf[p.meal_id] || (p.item_id && byId[p.item_id])); })
    .sort((a, b) => (planDate(a) < planDate(b) ? -1 : 1))
    .forEach((p) => {
      if (mealOf[p.meal_id]) String(mealOf[p.meal_id].item_ids || '').split(/[;,\s]+/).filter(String)
        .filter((id) => !(byId[id] && /^y/i.test(String(byId[id].pantry || '')))) // api 54: pantry staples aren't checked for meals
        .forEach((id) => take(id, mealOf[p.meal_id].name, p.meal_id));
      else take(p.item_id, byId[p.item_id].name); // a planned item (api 30)
    });
  const staple = {};
  staplesList(today, items, stockRows).filter((x) => x.due).forEach((x) => { staple[x.id] = true; take(x.id, ''); });
  items.filter((i) => i.avg_days && i.last_bought)
    .map((i) => ({ id: i.id, r: daysBetween(String(i.last_bought).slice(0, 10), today) / Number(i.avg_days), late: daysBetween(String(i.last_bought).slice(0, 10), today) >= Number(i.avg_days) - 2 }))
    .filter((x) => x.late).sort((a, b) => b.r - a.r).forEach((x) => take(x.id, ''));
  // Each kid's share comes from the race (leader 3, tied 4, behind 5); whoever is behind picks first,
  // so the meal-ingredient checks go to her. Her extra ones are marked as catch-up missions.
  const race = kidRace(today, kids);
  const order = kids.slice().sort((a, b) => (race.week[a] || 0) - (race.week[b] || 0));
  const left = {}; order.forEach((k) => (left[k] = race.missions[k]));
  // Dec 1: no kid is sent to check the same item twice in MISSION_KID_COOLDOWN days, and a meal's ingredient checks
  // go to a kid that meal fits (buffalo-dinner checks went to the kid who likes mild food).
  // api 84: nor one she let retire or go unanswered in the last CHECK_COLD_DAYS.
  const hist = kidCheckHistory(review, today);
  const style = eatStyle();
  const flags = mealFlags(Object.keys(mealOf).map((k) => mealOf[k]), items);
  const out = [];
  const given = {};
  const used = {};
  const fits = (kid, p) => !hist.recent[kid + '|' + p.id] && !hist.cold[kid + '|' + p.id];
  const nice = (kid, p) => !p.meal || !clashWhy(flags, style, p.meal, kid);
  let more = true;
  while (more) {
    more = false;
    order.forEach((kid) => {
      if (left[kid] <= 0) return;
      const free = picks.filter((p) => !used[p.id] && fits(kid, p));
      const p = free.find((x) => nice(kid, x) || !order.some((k) => k !== kid && left[k] > 0 && fits(k, x) && nice(k, x))) || null;
      if (!p) return;
      used[p.id] = true; more = true;
      left[kid]--;
      given[kid] = (given[kid] || 0) + 1;
      const extra = race.behind.indexOf(kid) >= 0 && given[kid] > KID_MISSIONS.lead;
      out.push({ type: 'check', audience: kid,
        detail: (extra ? '⚡ Catch-up mission! ' : '') + (staple[p.id] && !p.why ? '🧺 Staples check: go check the ' : 'Go check the ') + byId[p.id].name + ': how much do we have?' + (p.why ? ' It\'s for ' + p.why + '.' : '') + (ordered[p.id] ? ' 🚚 ' + orderedText(ordered[p.id]) + ', so just tell us what\'s here now.' : '') + ' (' + p.id + ') Options: ' + MISSION_OPTIONS });
    });
  }
  return out;
}

// A mission answer ("Some", "A little", "6", …) becomes a Stock sighting; low or out also puts the item
// on the List (a kid's answer as a request a parent approves, a parent's as needed).
function missionAnswer(r, answer, who) {
  const id = (String(r.detail).match(/\((i\d{3,})\)/) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!id || !a || a === 'skip') return null;
  const level = /^\d{1,3}$/.test(a) ? a : MISSION_LEVEL[a];
  if (!level) return null;
  logStock({ item_id: id, level: level, who: who, source: 'mission' });
  // api 67: just ordered or bought → it's on its way; the sighting counts, a second order doesn't happen.
  const ordered = recentlyOrdered(isoDate(new Date()))[id];
  if (ordered && (level === 'low' || level === 'out' || level === '0')) return { level: level, ordered: ordered };
  if (level === 'low' || level === 'out' || level === '0') {
    const res = addToList({ item_id: id, by: who, _noPoints: true, note: 'Mission: ' + (level === 'low' ? 'a little left' : 'out') });
    return { level: level, list: res.id };
  }
  return { level: level };
}

// A parent answers a kid's "we have it" (have_check): Yes takes the row off (status have).
function haveCheckAnswer(r, answer, who) {
  const listId = (String(r.detail).match(/\((L\d{4,})\)/) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!listId || !/^yes/.test(a)) return null;
  const row = readTab(TABS.list).find((x) => x.id === listId);
  const level = (String(r.detail).match(/we have (plenty|some|a little|\d{1,3}) of/) || [])[1] || 'some';
  const lv = level === 'a little' ? 'low' : level;
  if (row && ACTIVE.indexOf(row.status) >= 0) listHave({ id: listId, level: lv, by: String(r.asked_by || who), _approved: true });
  return { list: listId };
}

/* ---------------------------------------------------------------- settling the List (api 17) */

const LIST_ID_RE = /\((L\d{4,})\)/;
const rowStamp = (r, k) => stampOf(r[k]).slice(0, 10);
// When a List row was last touched: updated_at, else added_at.
const rowTouched = (r) => rowStamp(r, 'updated_at') || rowStamp(r, 'added_at');

// Which List rows need a human to say what happened, picked once a day:
//  1. a filled cart a couple of days old → one "Did the <store> order come?" card to the parents (3+ rows), else per row;
//  2. rows someone saw at home (a Plenty / Some / count sighting after the row was added): it was probably bought;
//  3. needed rows nobody has touched in SETTLE_STALE_DAYS.
// Kids get the go-look ones (food and household they can see at home); parents get the rest.
// Never a held row, a kid's unapproved request, or a row (or store order) asked about in SETTLE_REASK_DAYS.
function makeSettle(today, kids, review) {
  const list = readTab(TABS.list).filter((r) => (r.status === 'needed' || r.status === 'carted') && !(String(r.hold_until || '') > today));
  if (!list.length) return [];
  const asked = {};
  review.forEach((r) => {
    if ((r.type !== 'settle' && r.type !== 'settle_order') || !r.created) return;
    if (r.status !== 'open' && daysBetween(String(r.created).slice(0, 10), today) >= SETTLE_REASK_DAYS) return;
    const m = String(r.detail).match(LIST_ID_RE); if (m) asked[m[1]] = true;
    const o = String(r.detail).match(/\(order (\w+)\)/); if (o) asked['order ' + o[1]] = true;
  });
  const seen = {};
  if (tab(TABS.stock)) {
    readTab(TABS.stock).forEach((x) => {
      const lv = String(x.level || '').toLowerCase();
      if (x.item_id && x.at && (lv === 'plenty' || lv === 'some' || (/^\d+$/.test(lv) && Number(lv) > 0))) {
        const d = stampOf(x.at).slice(0, 10) || String(x.at).slice(0, 10);
        if (!seen[x.item_id] || d > seen[x.item_id]) seen[x.item_id] = d;
      }
    });
  }
  const out = [];
  const used = {};
  const since = (iso) => { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? '' : DAY_NAMES[d.getDay()] + ' ' + (d.getMonth() + 1) + '/' + d.getDate(); };

  // 1. Filled carts.
  const carted = list.filter((r) => r.status === 'carted' && rowStamp(r, 'cart_at') && daysBetween(rowStamp(r, 'cart_at'), today) >= SETTLE_CART_DAYS);
  const byStore = {};
  carted.forEach((r) => { const st = String(r.cart || r.store || ''); (byStore[st] = byStore[st] || []).push(r); });
  const parentRows = [];
  Object.keys(byStore).forEach((st) => {
    const rows = byStore[st];
    if (rows.length >= 3) {
      rows.forEach((r) => (used[r.id] = true));
      if (asked['order ' + st]) return;
      const name = STORE_NAMES[st] || st;
      const when = rows.map((r) => rowStamp(r, 'cart_at')).sort()[0];
      out.push({ type: 'settle_order', audience: 'parents',
        detail: 'Did the ' + name + ' order come? ' + rows.length + ' things went in the cart ' + since(when) + ': ' +
          rows.slice(0, 6).map((r) => r.name).join(', ') + (rows.length > 6 ? ', …' : '') + '. (order ' + st + ') Options: ' + SETTLE_ORDER_OPTIONS });
    } else rows.forEach((r) => { if (!asked[r.id]) { used[r.id] = true; parentRows.push({ r: r, why: 'cart' }); } });
  });

  // 2 + 3. Seen at home, then stale.
  const kidRows = [];
  list.forEach((r) => {
    if (used[r.id] || asked[r.id]) return;
    const added = rowStamp(r, 'added_at') || rowTouched(r);
    const sawIt = r.item_id && seen[r.item_id] && added && seen[r.item_id] >= added && r.status === 'needed';
    const stale = r.status === 'needed' && rowTouched(r) && daysBetween(rowTouched(r), today) >= SETTLE_STALE_DAYS;
    if (!sawIt && !stale) return;
    const x = { r: r, why: sawIt ? 'seen' : 'stale', added: added };
    if (kids.length) kidRows.push(x); else parentRows.push(x);
  });
  // Seen-at-home first, oldest first.
  const order = (a, b) => (a.why !== b.why ? (a.why === 'seen' ? -1 : 1) : (a.added < b.added ? -1 : 1));
  kidRows.sort(order);
  const raceWeek = kids.length ? pointsSummary(today).week || {} : {};
  // Kids take up to SETTLE_PER_KID each, the rest go to the parents.
  const kidOrder = kids.slice().sort((a, b) => (raceWeek[a] || 0) - (raceWeek[b] || 0)); // whoever is behind goes first
  kidRows.forEach((x, i) => {
    const kid = kidOrder[i % kidOrder.length];
    if (i < SETTLE_PER_KID * kids.length) {
      out.push({ type: 'settle', audience: kid,
        detail: 'Did we get the ' + x.r.name + '? It\'s been on the List since ' + since(x.added) + '. Go look and tell us. (' + x.r.id + ')' + (x.r.item_id ? ' (' + x.r.item_id + ')' : '') + ' Options: ' + SETTLE_KID_OPTIONS });
    } else parentRows.push(x);
  });
  parentRows.sort(order).slice(0, SETTLE_PARENTS).forEach((x) => {
    const why = x.why === 'cart' ? 'It went in the ' + (STORE_NAMES[String(x.r.cart || x.r.store)] || 'store') + ' cart ' + since(rowStamp(x.r, 'cart_at')) + '.'
      : x.why === 'seen' ? 'Someone saw some at home since it was added.' : 'It\'s been on the List since ' + since(x.added) + '.';
    out.push({ type: 'settle', audience: 'parents',
      detail: 'Did we get the ' + x.r.name + '? ' + why + ' (' + x.r.id + ')' + (x.r.item_id ? ' (' + x.r.item_id + ')' : '') + ' Options: ' + SETTLE_PARENT_OPTIONS });
  });
  return out;
}

// Meals that left the plan (Hearth week replaced them, a parent changed the day): List rows still tied to a
// meal that isn't planned from SETTLE_MEAL_GRACE_DAYS ago through the next PLAN_DAYS get one parents' card per
// meal. Rows added in the last couple of days are left alone (someone may be about to plan it).
function mealPlannedSet(today, plan) {
  const from = addDays(today, -SETTLE_MEAL_GRACE_DAYS), to = addDays(today, PLAN_DAYS);
  const planned = {};
  plan.forEach((p) => { const d = planDate(p); if (d && d >= from && d <= to && p.meal_id) planned[p.meal_id] = true; });
  return planned;
}
function makeMealSettle(today, review, plan, mealOf) {
  const planned = mealPlannedSet(today, plan);
  const asked = {};
  review.forEach((r) => {
    if (r.type !== 'settle_meal') return;
    if (r.status !== 'open' && r.created && daysBetween(String(r.created).slice(0, 10), today) >= SETTLE_REASK_DAYS) return;
    const m = String(r.detail).match(/\(meal (m\d+)\)/); if (m) asked[m[1]] = true;
  });
  const by = {};
  readTab(TABS.list).forEach((r) => {
    if (r.status !== 'needed' || !r.meal_id || planned[r.meal_id] || asked[r.meal_id]) return;
    const added = rowStamp(r, 'added_at');
    if (added && daysBetween(added, today) < SETTLE_MEAL_GRACE_DAYS) return;
    (by[r.meal_id] = by[r.meal_id] || []).push(r);
  });
  return Object.keys(by).map((id) => {
    const rows = by[id], name = mealOf[id] ? mealOf[id].name : 'A meal';
    return { type: 'settle_meal', audience: 'parents',
      detail: rows.length === 1
        ? name + ' isn\'t on the plan anymore, but the List still has ' + rows[0].name + ' for it. Take it off, or keep it as a regular item? (meal ' + id + ') Options: Take it off; Keep it'
        : name + ' isn\'t on the plan anymore, but ' + rows.length + ' things for it are still on the List: ' + rows.slice(0, 8).map((r) => r.name).join(', ') + (rows.length > 8 ? ', …' : '') +
          '. Take them off, or keep them as regular items? (meal ' + id + ') Options: ' + SETTLE_MEAL_OPTIONS };
  });
}

// "<meal> isn't on the plan anymore" → Take them off: those needed rows → skipped. Keep them: the rows stay
// as regular items (meal_id cleared). Rows in a store cart only lose the meal link.
function settleMealAnswer(r, answer, who) {
  const id = (String(r.detail).match(/\(meal (m\d+)\)/) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!id || !a || a === 'skip') return null;
  const off = /^take/.test(a), keep = /^keep/.test(a);
  if (!off && !keep) return null;
  const stamp = nowStamp();
  let n = 0;
  readTab(TABS.list).filter((x) => x.meal_id === id && ACTIVE.indexOf(x.status) >= 0 && x.status !== 'requested').forEach((x) => {
    if (off && x.status === 'needed') setFields(TABS.list, x._row, { status: 'skipped', hold_until: '', meal_id: '', updated_at: stamp, note: listNote(x, 'meal came off the plan (' + who + ')') });
    else setFields(TABS.list, x._row, { meal_id: '', updated_at: stamp });
    n++;
  });
  return { meal: id, rows: n, off: off };
}

// One "Did we get it?" answer → the List row.
//  It's here / Got it → done (bought if it was in a cart or a parent says got it, else have) + a Stock sighting;
//  Not here / Still need it → stays on the List (touched, so it isn't asked again for a week); Not here logs "out";
//  Don't need it → skipped. A row that's already done (receipt, In store) is left alone.
function settleAnswer(r, answer, who) {
  const id = (String(r.detail).match(LIST_ID_RE) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!id || !a || a === 'skip') return null;
  const row = readTab(TABS.list).find((x) => x.id === id);
  if (!row || ACTIVE.indexOf(row.status) < 0) return { list: id, status: row ? row.status : '', already: true };
  const stamp = nowStamp();
  const note = (t) => listNote(row, t + ' (' + who + ')');
  let f;
  if (/^it'?s here/.test(a) && isKid(who) && row.status !== 'carted') {
    // A kid saw it at home: a parent confirms before it comes off the List (api 21).
    const res = listHave({ id: row.id, level: 'some', by: who, _source: 'settle' });
    setFields(TABS.list, row._row, { updated_at: stamp });
    return { list: id, status: row.status, pending: res.pending };
  }
  if (/^(it'?s here|got it|yes)/.test(a)) {
    const status = row.status === 'carted' || /^got it/.test(a) ? 'bought' : 'have';
    f = { status: status, hold_until: '', updated_at: stamp, note: note(status === 'bought' ? 'got it' : 'it\'s here') };
    if (row.item_id) logStock({ item_id: row.item_id, level: 'some', who: who, source: 'settle', list_id: row.id });
  } else if (/^don'?t need/.test(a)) {
    f = { status: 'skipped', hold_until: '', updated_at: stamp, note: note('didn\'t need it') };
    if (row.status === 'carted') Object.assign(f, cartOutFields(row, who));
  } else if (/^(not here|still need|no)/.test(a)) {
    f = { updated_at: stamp };
    if (/^not here/.test(a) && row.item_id) logStock({ item_id: row.item_id, level: 'out', who: who, source: 'settle', list_id: row.id });
  } else return null; // typed text: the morning check reads it
  setFields(TABS.list, row._row, f);
  return { list: id, status: f.status || row.status };
}

// "Did the <store> order come?" → Yes: every carted row for that store (filled before the card) is bought.
// Some of it: one "Did we get the …?" card per row to the parents. Not yet: nothing (asked again in a few days).
function settleOrderAnswer(r, answer, who) {
  const st = (String(r.detail).match(/\(order (\w+)\)/) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!st || !a || a === 'skip') return null;
  const created = stampOf(r.created).slice(0, 10) || String(r.created).slice(0, 10);
  const rows = readTab(TABS.list).filter((x) => x.status === 'carted' && String(x.cart || x.store) === st && (!created || rowStamp(x, 'cart_at') <= created));
  if (/^yes/.test(a)) {
    const stamp = nowStamp();
    rows.forEach((x) => setFields(TABS.list, x._row, { status: 'bought', hold_until: '', updated_at: stamp, note: listNote(x, 'order came (' + who + ')') }));
    return { store: st, bought: rows.length };
  }
  if (/^some/.test(a)) {
    const review = readTab(TABS.review);
    let n = nextIdNum(review);
    rows.forEach((x) => {
      appendObj(TABS.review, { id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), status: 'open', answer: '', type: 'settle', audience: 'parents',
        detail: 'Did we get the ' + x.name + ' in the ' + (STORE_NAMES[st] || st) + ' order? (' + x.id + ')' + (x.item_id ? ' (' + x.item_id + ')' : '') + ' Options: ' + SETTLE_PARENT_OPTIONS });
    });
    return { store: st, asked: rows.length };
  }
  return { store: st };
}

// The winner's dessert pick goes on the List as needed (no approval: it's the prize), noted as the pick.
function prizeAnswer(r, answer, who) {
  const pick = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim();
  if (!pick || /^skip$/i.test(pick)) return null;
  const res = addToList({ name: pick.slice(0, 80), by: who, note: '🏆 ' + who + '’s dessert pick', group: 'Snacks', _noPoints: true });
  if (res && res.id) {
    const row = readTab(TABS.list).find((x) => x.id === res.id);
    if (row && row.status === 'requested') setFields(TABS.list, row._row, { status: 'needed', updated_at: nowStamp() });
    if (row && res.merged && !/dessert pick/.test(String(row.note || ''))) setFields(TABS.list, row._row, { note: (row.note ? row.note + ' · ' : '') + '🏆 ' + who + '’s dessert pick' });
  }
  return res;
}

function answerReview(req) {
  const r = readTab(TABS.review).find((x) => x.id === req.id);
  if (!r) throw new Error('Review item not found');
  const answer = String(req.answer || '');
  const who = (answer.match(/\(([^()]+)\)\s*$/) || [])[1] || String(req.by || '');
  const lock = r.type === 'meal_request' && /^(lock|swap)/i.test(answer) ? lockSuggestion(r, isKid(req.by) ? req.by : who) : null;
  const notHad = /^not what we had\b/i.test(answer) && ['rate', 'helped', 'vote'].indexOf(String(r.type)) >= 0 ? notHadAnswer(r, who) : null;
  const why = pointsWhy(r, answer); // a "Not what we had" still scores like any answer (helped: nothing)
  const pts = why ? ruleByKey(why).pts : 0;
  ['answered_at', 'points', 'points_to', 'points_why'].forEach((c) => ensureColumn(TABS.review, c));
  setFields(TABS.review, r._row, {
    answer: answer, status: 'answered', answered_at: "'" + nowStamp(),
    points: pts, points_to: r.type === 'helped' ? String(r.points_to || '') : who, points_why: why,
  });
  const mission = r.type === 'check' ? missionAnswer(r, answer, who) : null;
  if (r.type === 'prize') prizeAnswer(r, answer, who);
  const take = r.type === 'take' ? takeAnswer(r, answer, who) : null;
  if (r.type === 'have_check') haveCheckAnswer(r, answer, who);
  const settled = r.type === 'settle' ? settleAnswer(r, answer, who) : r.type === 'settle_order' ? settleOrderAnswer(r, answer, who) : r.type === 'settle_meal' ? settleMealAnswer(r, answer, who) : null;
  const best = r.type === 'bestprice' ? bestPriceAnswer(r, answer, who) : null;
  const voice = r.type === 'voice' ? voiceAnswer(r, answer, who) : null;
  const subbed = r.type === 'subbed' ? subbedAnswer(r, answer, who) : null;
  const which = r.type === 'which' ? whichAnswer(r, answer, who) : null;
  const unmapped = r.type === 'unmapped' ? unmappedAnswer(r, answer, who) : null;
  const sameKind = r.type === 'same_kind' ? sameKindAnswer(r, answer, who) : r.type === 'kind' ? kindAnswer(r, answer, who) : null;
  if (lock) setPlan({ date: lock.date, slot: lock.slot, meal_id: lock.meal_id, note: '', by: who, asked_by: String(r.asked_by || '') });
  // api 87: 🤝 a shared week's Looks good; 🗳 a dinner vote (decided once every kid has voted).
  const tm = String(r.detail).match(/\((T\d{3,})\)/);
  const team = r.type === 'week_plan' && tm && /^looks good/i.test(answer) ? teamOk(teamRows().find((x) => x.id === tm[1]), who) : null;
  const voted = r.type === 'dinner_vote' ? voteAnswered(r) : null;
  return { id: r.id, team: team, voted: voted, points: pts, why: why, locked: lock, notHad: notHad, mission: mission, settled: settled, best: best, voice: voice, subbed: subbed, which: which, sameKind: sameKind, take: take, unmapped: unmapped };
}

// api 61: "Not what we had" on a card about a meal we just had. Finds that night's Plan row (the card's date if it
// carries one; otherwise the latest non-leftover row for that meal in the few days before the card was made, or
// before today for a vote), marks it not_had, and closes the other open rate / helped / vote cards about that night.
// The tapped card itself is saved as answered "Not what we had (<name>)"; meal stats ignore it (not an emoji).
function notHadAnswer(r, who) {
  const detail = String(r.detail || '');
  const mealId = (detail.match(/\((m\d{2,})\)/) || [])[1];
  if (!mealId) return null;
  const cardDate = (detail.match(/\((\d{4}-\d\d-\d\d)\)/) || [])[1];
  const today = isoDate(new Date());
  const made = r.created ? String(r.created).slice(0, 10) : today;
  const before = r.type === 'vote' ? today : (made > today ? today : made);
  const earliest = addDays(before, -(RATE_BACK_DAYS + 2));
  const plan = readTab(TABS.plan);
  const rows = plan.filter((p) => p.meal_id === mealId && !isLeftover(p) && planDate(p) && (cardDate ? planDate(p) === cardDate : planDate(p) < before && planDate(p) >= earliest))
    .sort((a, b) => (planDate(a) < planDate(b) ? 1 : -1));
  const p = rows[0];
  const d = p ? planDate(p) : cardDate;
  if (p && !String(p.not_had || '').trim()) {
    ensureColumn(TABS.plan, 'not_had');
    setFields(TABS.plan, p._row, { not_had: who + ', ' + today });
  }
  // Close the rest of that night's cards for everyone.
  ensureColumn(TABS.review, 'outcome');
  const closed = [];
  readTab(TABS.review).forEach((x) => {
    if (x.id === r.id || x.status !== 'open' || ['rate', 'helped', 'vote'].indexOf(String(x.type)) < 0) return;
    const xd = String(x.detail || '');
    if (xd.indexOf('(' + mealId + ')') < 0) return;
    const xDate = (xd.match(/\((\d{4}-\d\d-\d\d)\)/) || [])[1];
    const xMade = x.created ? String(x.created).slice(0, 10) : '';
    let same;
    if (xDate) same = xDate === d;
    else if (x.type === 'vote') same = !!d && d >= addDays(today, -2); // the after-the-meal vote (app: last made in 2 days)
    else same = !!d && xMade > d && xMade <= addDays(d, RATE_BACK_DAYS + 1);
    if (!same) return;
    setFields(TABS.review, x._row, { status: 'closed', outcome: 'not what we had (' + who + ')' });
    closed.push(x.id);
  });
  return { meal: mealId, date: d || '', plan: !!p, closed: closed };
}

// api 51: store options. Every Products row we know for one item, for the item screen's "Options at the store":
// [{store, name, size, price, unit_price, unit, pack, match, price_at, current}], current = what we buy there now.
function itemProducts(id) {
  if (!tab(TABS.products)) return [];
  const cur = productsMap()[id] || {};
  const num = (v) => (v === '' || v == null || isNaN(Number(v)) ? '' : Number(v));
  const day = (v) => (v instanceof Date ? isoDate(v) : String(v || '').slice(0, 10));
  const seen = {};
  return readTab(TABS.products).filter((p) => p.item_id === id && p.store && p.product).map((p) => ({
    store: String(p.store), name: String(p.product), size: String(p.size || ''), price: num(p.price), unit_price: num(p.unit_price),
    unit: String(p.unit || ''), pack: String(p.pack || ''), match: String(p.match || ''), price_at: day(p.price_at),
    current: !!(cur[p.store] && cur[p.store].name === String(p.product)),
  })).filter((p) => { const k = p.store + '|' + p.name; if (seen[k]) return false; seen[k] = true; return true; });
}

// A product name as a card choice: no ";" (it splits options), no trailing "(…)" (answers end with "(Name)").
function optionName(s) { return String(s || '').replace(/;/g, ',').replace(/[()]/g, '').replace(/\s+/g, ' ').trim(); }
function optionLabel(p, isCurrent) {
  const name = optionName(p.product);
  const size = String(p.size || '').trim();
  const price = Number(p.price) > 0 ? '$' + Number(p.price).toFixed(2) : '';
  const up = Number(p.unit_price) > 0 && p.unit ? (p.unit === 'ct' ? '$' + Number(p.unit_price).toFixed(2) + ' each' : '$' + Number(p.unit_price).toFixed(2) + '/' + p.unit) : '';
  const bits = [name];
  if (size && name.toLowerCase().indexOf(size.toLowerCase().replace(/\s+/g, '')) < 0 && name.toLowerCase().indexOf(size.toLowerCase()) < 0) bits.push(optionName(size));
  const pack = String(p.pack || '').trim();
  if (pack && (name + ' ' + size).toLowerCase().replace(/\s+/g, '').indexOf(pack.toLowerCase().replace(/\s+/g, '')) < 0) bits.push(optionName(pack));
  if (price) bits.push(price + (up ? ', ' + up : ''));
  if (isCurrent) bits.push('what we buy now');
  return bits.join(' · ');
}

// Make a store product what we buy for an item at that store: it becomes `exact`, other exact / likely rows
// there become `alt` (noted), and any open `which` card for that item + store closes.
function pickProduct(id, store, prow, who, why) {
  const prods = readTab(TABS.products);
  prods.filter((p) => p.item_id === id && p.store === store && p._row !== prow._row && (p.match === 'exact' || p.match === 'likely'))
    .forEach((p) => setFields(TABS.products, p._row, { match: 'alt', notes: (String(p.notes || '') + '; was ' + p.match + ' until ' + isoDate(new Date())).replace(/^; /, '') }));
  setFields(TABS.products, prow._row, { match: 'exact', notes: (String(prow.notes || '') + '; picked (' + who + ', ' + isoDate(new Date()) + ')').replace(/^; /, '') });
  if (why !== 'card') {
    readTab(TABS.review).filter((r) => r.type === 'which' && r.status === 'open' && String(r.detail).indexOf('(' + id + ')') >= 0 && String(r.detail).indexOf(' at ' + STORE_NAMES[store] + '?') >= 0)
      .forEach((r) => { ensureColumn(TABS.review, 'outcome'); setFields(TABS.review, r._row, { status: 'closed', outcome: 'picked on the item screen (' + who + ')' }); });
  }
  return { item: id, store: store, product: String(prow.product) };
}

// productPick {item_id, store, product}: a parent taps "Use this" under Options at the store.
function productPick(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to pick');
  const id = String(req.item_id || ''), store = String(req.store || ''), name = String(req.product || '');
  if (!id || JOB_STORES.indexOf(store) < 0 || !name) throw new Error('Missing item, store or product');
  if (!tab(TABS.products)) throw new Error('No store products yet');
  const prow = readTab(TABS.products).find((p) => p.item_id === id && p.store === store && String(p.product) === name);
  if (!prow) throw new Error('That product isn’t saved for this item any more');
  return pickProduct(id, store, prow, String(req.by), 'screen');
}

// The person to ask "Which one?": the parent who put it on the List (or added the item), else both parents.
function whichAudience(item, list) {
  const parents = people().filter((p) => !isKid(p));
  // api 64: the parent named in Settings item_parent takes the item-detail cards (owner, Nov 7: split the parent load).
  const ip = String(settingsMap().item_parent || '').trim();
  const ipFound = ip && parents.find((p) => p.toLowerCase() === ip.toLowerCase());
  if (ipFound) return ipFound;
  const isParent = (n) => parents.map((x) => x.toLowerCase()).indexOf(String(n || '').toLowerCase()) >= 0;
  const rows = list.filter((r) => r.item_id === item.id && r.added_by).sort((a, b) => (String(a.added_at) < String(b.added_at) ? 1 : -1));
  const adder = (rows[0] && rows[0].added_by) || (String(item.notes || '').match(/Added in app by (\w+)/) || [])[1];
  const found = adder && parents.find((p) => p.toLowerCase() === String(adder).toLowerCase());
  return isParent(adder) && found ? found : 'parents';
}

// api 51: one "Which … at <store>?" card per item + store that has `option` rows and hasn't been asked. Runs on any
// state call, but only after the cart runner set Settings options_new (so polling costs one small read).
const WHICH_PER_RUN = 1, WHICH_MAX_CHOICES = 5; // was 3; Dec 16 calm reset (fewer "which product" questions)
function whichCards() {
  const st = settingsMap();
  if (!String(st.options_new || '').trim()) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    if (!String(settingsMap().options_new || '').trim() || !tab(TABS.products)) return;
    const review = readTab(TABS.review);
    const items = readTab(TABS.items);
    const list = readTab(TABS.list);
    const prods = readTab(TABS.products);
    const cur = productsMap();
    const asked = (id, store) => review.some((r) => r.type === 'which' && String(r.detail).indexOf('(' + id + ')') >= 0 && String(r.detail).indexOf(' at ' + STORE_NAMES[store] + '?') >= 0);
    const groups = {};
    prods.forEach((p) => { if (String(p.match) === 'option' && p.item_id && JOB_STORES.indexOf(p.store) >= 0) (groups[p.item_id + '|' + p.store] = groups[p.item_id + '|' + p.store] || []).push(p); });
    let n = nextIdNum(review), made = 0, left = 0;
    Object.keys(groups).forEach((k) => {
      const id = k.split('|')[0], store = k.split('|')[1];
      const it = items.find((x) => x.id === id);
      if (!it || it.status === 'Drop' || asked(id, store)) return;
      if (made >= WHICH_PER_RUN) { left++; return; }
      const now = cur[id] && cur[id][store] && prods.find((p) => p.item_id === id && p.store === store && String(p.product) === cur[id][store].name);
      const seen = {};
      const choices = (now ? [now] : []).concat(groups[k]).filter((p) => { const x = optionName(p.product).toLowerCase(); if (seen[x]) return false; seen[x] = true; return true; }).slice(0, WHICH_MAX_CHOICES);
      if (choices.length < 2) return;
      ensureColumn(TABS.review, 'audience');
      appendObj(TABS.review, { id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), status: 'open', answer: '', type: 'which', audience: whichAudience(it, list),
        detail: '🔎 Which ' + it.name + ' at ' + STORE_NAMES[store] + '? (' + id + ') Options: ' + choices.map((p) => optionLabel(p, p === now)).join('; ') + '; None of these' });
      review.push({ type: 'which', detail: '(' + id + ') at ' + STORE_NAMES[store] + '?' });
      made++;
    });
    if (!left) setSetting('options_new', '');
  } finally {
    lock.releaseLock();
  }
}

// "Which … at <store>?" answered: that product becomes what we buy there. "None of these" → nothing changes; the
// morning check reads the card and asks what to look for instead.
function whichAnswer(r, answer, who) {
  if (isKid(who)) return null;
  const id = (String(r.detail).match(/\((i\d{3,})\)/) || [])[1];
  const store = JOB_STORES.find((k) => String(r.detail).indexOf(' at ' + STORE_NAMES[k] + '?') >= 0);
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim();
  if (!id || !store || !a || /^skip$/i.test(a)) return null;
  if (/^none of these/i.test(a)) return { item: id, store: store, none: true };
  if (!tab(TABS.products)) return null;
  const rows = readTab(TABS.products).filter((p) => p.item_id === id && p.store === store && optionName(p.product))
    .filter((p) => a.toLowerCase().indexOf(optionName(p.product).toLowerCase()) === 0)
    .sort((x, y) => optionName(y.product).length - optionName(x.product).length);
  if (!rows.length) return { item: id, store: store, found: false };
  return pickProduct(id, store, rows[0], who, 'card');
}

// api 46: "The store sent X instead of Y. Next time?" → the item's substitution rule. A parent's answer only.
function subbedAnswer(r, answer, who) {
  if (isKid(who)) return null;
  const id = (String(r.detail).match(/\((i\d{3,})\)/) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!id || !a || a === 'skip') return null;
  const it = readTab(TABS.items).find((x) => x.id === id);
  if (!it) return null;
  if (/^that'?s fine|^fine|^ok/.test(a)) { setFields(TABS.items, it._row, { ok_swap: 'Y' }); return { item: id, ok_swap: 'Y' }; }
  if (/^don'?t sub|^no sub|^never/.test(a)) { setFields(TABS.items, it._row, { ok_swap: 'N' }); return { item: id, ok_swap: 'N' }; }
  if (/backup/.test(a)) {
    if (!tab(TABS.products)) return null;
    ensureColumn(TABS.products, 'backup');
    const prods = readTab(TABS.products);
    const sent = prods.find((p) => p.item_id === id && new RegExp('sent as substitute ' + r.id + '\\b').test(String(p.notes || '')));
    if (!sent) return { item: id, backup: false };
    prods.filter((p) => p.item_id === id && p.store === sent.store && Number(p.backup) > 0 && p._row !== sent._row)
      .forEach((p) => setFields(TABS.products, p._row, { backup: Number(p.backup) + 1 }));
    setFields(TABS.products, sent._row, { backup: 1, notes: String(sent.notes || '') + '; backup (' + who + ')' });
    return { item: id, store: sent.store, backup: true };
  }
  return null;
}

// Which rule (POINT_RULES key) a card scores under when answered, or '' for no points: "skip" (Don't care),
// meal requests, and Kitchen help "Not this time". Due soon matches the app's section rule (type task, a due_at,
// "due <day>" in the text, or the school-lunch card).
function pointsWhy(r, answer) {
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  const t = String(r.type || '').toLowerCase();
  const d = String(r.detail || '');
  if (!a || a === 'skip') return '';
  if (t === 'week_plan') return teamPointsOn() ? '' : 'other'; // api 87: with team points on, the ledger pays (team_ok)
  if (t === 'dinner_vote') return teamPointsOn() ? 'vote' : 'other';
  if (t === 'meal_request') return /^cancel/.test(a) ? '' : 'approve';
  if (t === 'suggest' && !/^picked/.test(a)) return ''; // api 73: only a real pick scores
  if (t === 'have_check') return 'approve'; // a parent's Plan it / Not now; a kid cancelling scores nothing
  if (t === 'helped') return /^cooked/.test(a) ? 'helped_cooked' : /^helped/.test(a) ? 'helped_helped' : '';
  if (t === 'task' || r.due_at || /^school lunches for next week/i.test(d) || /\bdue (by )?(mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(d)) {
    const due = stampOf(r.due_at);
    return due && nowStamp() > due ? 'task_late' : 'task';
  }
  if (t === 'check' || t === 'mission') return 'check';
  if (t === 'settle' || t === 'settle_order' || t === 'settle_meal') return 'settle';
  if (t === 'rate') return 'rate';
  if (t === 'still') return 'still';
  return 'other';
}
function cardPoints(r, answer) { const k = pointsWhy(r, answer); return k ? ruleByKey(k).pts : 0; }
function ruleByKey(k) { return POINT_RULES.find((x) => x.key === k) || { key: k, label: k, pts: 0 }; }
// A Sheet cell that may hold a Date or text, as "yyyy-MM-ddTHH:mm:ss" text.
function stampOf(v) {
  if (!v) return '';
  if (v instanceof Date) return Utilities.formatDate(v, scriptTz(), "yyyy-MM-dd'T'HH:mm:ss");
  return String(v);
}

// Ledger: award `why` points to `to` (a family member), once per ref, within the rule's daily cap.
function awardPoints(to, why, ref, by, note) {
  const rule = ruleByKey(why);
  const name = people().find((p) => p.toLowerCase() === String(to || '').trim().toLowerCase());
  if (!name || !rule.pts) return 0;
  let sh = tab(TABS.points);
  if (!sh) { sh = SpreadsheetApp.getActive().insertSheet(TABS.points); sh.appendRow(POINTS_HEAD); sh.setFrozenRows(1); }
  const rows = readTab(TABS.points);
  if (ref && rows.some((r) => String(r.to) === name && String(r.why) === why && String(r.ref) === String(ref))) return 0;
  const today = isoDate(new Date());
  if (rule.cap && rows.filter((r) => String(r.to) === name && String(r.why) === why && stampOf(r.at).slice(0, 10) === today).length >= rule.cap) return 0;
  appendObj(TABS.points, { at: "'" + nowStamp(), to: name, pts: rule.pts, why: why, ref: ref || '', by: by || '', note: String(note || '').slice(0, 120) });
  return rule.pts;
}
function ledgerRows() {
  return tab(TABS.points) ? readTab(TABS.points) : [];
}
// Every scored event: answered Inbox cards (Review) plus the Points ledger.
// The first day that counts (Settings points_start, yyyy-mm-dd); blank = everything counts.
function pointsStart() {
  const v = settingsMap().points_start;
  return v ? stampOf(v).slice(0, 10) : '';
}
function scoredEvents() {
  const out = [];
  const start = pointsStart();
  readTab(TABS.review).forEach((r) => {
    const pts = Number(r.points) || 0, at = stampOf(r.answered_at);
    if (pts && r.points_to && at) out.push({ src: 'review', r: r, at: at, to: String(r.points_to), pts: pts });
  });
  ledgerRows().forEach((r) => {
    const pts = Number(r.pts) || 0, at = stampOf(r.at);
    if (pts && r.to && at) out.push({ src: 'ledger', r: r, at: at, to: String(r.to), pts: pts });
  });
  const kept = start ? out.filter((e) => e.at.slice(0, 10) >= start) : out;
  // Daily limits (quick cards api 36, missions api 57): in time order, each person's cards of that rule past the
  // cap that day count 0 (capped).
  const caps = { other: quickCap(), check: missionCap() };
  const seen = {};
  kept.slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).forEach((e) => {
    if (e.src !== 'review') return;
    const why = quickWhy(e.r), cap = caps[why];
    if (!cap) return;
    const k = why + '|' + e.to.trim().toLowerCase() + '|' + e.at.slice(0, 10);
    seen[k] = (seen[k] || 0) + 1;
    if (seen[k] > cap) { e.pts = 0; e.capped = true; e.capWhy = why; }
  });
  // Catch-up bonus (api 58): in time order, per Mon–Sun week, whoever is below the week's top score at that moment
  // gets the boosted points (e.bonus = the extra). Ties at the top (e.g. Monday morning) get no bonus.
  // Ranked (api 71): the further back, the bigger the multiplier (catchupAt); before catchup_ranked_from, flat.
  const m = catchup();
  if (m) {
    const weeks = {};
    const step = catchupStep(), from = rankedFrom();
    const all = people().map((p) => p.trim().toLowerCase());
    kept.slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).forEach((e) => {
      if (!(e.pts > 0)) return;
      const day = e.at.slice(0, 10), dow = new Date(day + 'T12:00:00').getDay();
      const wk = addDays(day, -((dow + 6) % 7));
      const tot = (weeks[wk] = weeks[wk] || {});
      const who = e.to.trim().toLowerCase();
      const mine = tot[who] || 0;
      const names = all.indexOf(who) >= 0 ? all : all.concat([who]);
      const place = 1 + names.filter((k) => (tot[k] || 0) > mine).length;
      const st = from && normStamp(e.at) < from ? 0 : step;
      const mult = catchupAt(place, m, st);
      if (mult) { const b = boosted(e.pts, mult, st ? place - 1 : 1); e.bonus = b - e.pts; e.pts = b; e.place = place; }
      tot[who] = mine + e.pts;
    });
  }
  return kept;
}
// The rule a scored Review row came under (rows from before api 14 have no points_why: worked out from the card).
function quickWhy(r) {
  return String(r.points_why || '') || pointsWhy(Object.assign({}, r, { due_at: '' }), r.answer) || 'other';
}
// How many quick cards each person has had counted today, for the phone's "+1 / +0" preview.
function quickToday(today, why) {
  const n = {};
  scoredEvents().forEach((e) => {
    if (e.src !== 'review' || e.at.slice(0, 10) !== today || quickWhy(e.r) !== (why || 'other')) return;
    n[e.to] = (n[e.to] || 0) + 1;
  });
  return n;
}

// Points history (Inbox → Points history): every scored answer from the last POINTS_LOG_DAYS days, newest first,
// with who got the points, who answered, how many, why, and the card; plus each week's totals and winner.
// Rows answered before api 14 have no points_why, so the reason is worked out from the card (marked guessed).
function pointsLog(req) {
  const everyone = people();
  const nameOf = (x) => everyone.find((p) => p.toLowerCase() === String(x || '').trim().toLowerCase()) || '';
  const since = addDays(isoDate(new Date()), -POINTS_LOG_DAYS);
  const entries = [];
  const weeks = {}; // monday -> { name: pts }
  const goalDays = {}; // name -> { day: pts }
  scoredEvents().forEach((e) => {
    const r = e.r, pts = e.pts, at = e.at;
    const to = nameOf(e.to);
    if (!to) return;
    const day = at.slice(0, 10);
    const dow = new Date(day + 'T12:00:00').getDay();
    const mon = addDays(day, -((dow + 6) % 7));
    weeks[mon] = weeks[mon] || {};
    weeks[mon][to] = (weeks[mon][to] || 0) + pts;
    goalDays[to] = goalDays[to] || {};
    goalDays[to][day] = (goalDays[to][day] || 0) + pts;
    if (day < since) return;
    if (e.src === 'ledger') {
      entries.push({ id: String(r.ref || ''), at: at, to: to, by: String(r.by || ''), pts: pts, why: String(r.why), label: ruleByKey(String(r.why)).label, guessed: false, bonus: e.bonus || 0, q: String(r.note || ''), answer: '' });
      return;
    }
    let why = String(r.points_why || '');
    const guessed = !why;
    if (guessed) {
      why = pointsWhy(Object.assign({}, r, { due_at: '' }), r.answer) || 'other';
      if (why === 'task' && pts === POINTS.task_late) why = 'task_late';
    }
    const answer = String(r.answer || '');
    entries.push({
      id: r.id, at: at, to: to, by: (answer.match(/\(([^()]+)\)\s*$/) || [])[1] || '', pts: pts,
      why: why, label: ruleByKey(why).label, guessed: guessed, capped: !!e.capped, capWhy: e.capWhy || '', bonus: e.bonus || 0,
      q: String(r.detail || '').replace(/\s*Options:[\s\S]*$/, '').replace(/\s*\((i|m|x|r|f|c)\d{2,}\)|\s*\(\d{4}-\d\d-\d\d\)/g, '').trim(),
      answer: answer.replace(/\s*\([^()]*\)\s*$/, '').trim(),
    });
  });
  entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const goal = Number(settingsMap().points_goal) || POINTS_GOAL;
  const weekList = Object.keys(weeks).sort().reverse().map((mon) => {
    const totals = weeks[mon];
    const best = Math.max.apply(null, Object.keys(totals).map((p) => totals[p]).concat([0]));
    const end = addDays(mon, 6);
    const goals = {};
    Object.keys(goalDays).forEach((p) => {
      goals[p] = Object.keys(goalDays[p]).filter((d) => d >= mon && d <= end && goalDays[p][d] >= goal).length;
    });
    return { weekStart: mon, totals: totals, goalDays: goals, winners: best ? Object.keys(totals).filter((p) => totals[p] === best) : [] };
  });
  return { goal: goal, rules: pointRulesOut(), quickCap: quickCap(), missionCap: missionCap(), days: POINTS_LOG_DAYS, entries: entries.slice(0, 400), weeks: weekList };
}

// The Inbox scoreboard: points today and this week (Mon–Sun) per person, streaks (days in a row at the
// daily goal; today counts once reached, and an unfinished today doesn't break it), last week's winner.
function pointsSummary(today) {
  const goal = Number(settingsMap().points_goal) || POINTS_GOAL;
  const everyone = people();
  const byDay = {}; // name -> { day: pts }
  everyone.forEach((p) => (byDay[p] = {}));
  scoredEvents().forEach((e) => {
    const pts = e.pts;
    const key = everyone.find((p) => p.toLowerCase() === e.to.trim().toLowerCase());
    if (!key) return;
    const d = e.at.slice(0, 10);
    byDay[key][d] = (byDay[key][d] || 0) + pts;
  });
  const dow = new Date(today + 'T12:00:00').getDay();
  const monday = addDays(today, -((dow + 6) % 7));
  const lastMonday = addDays(monday, -7);
  const sum = (m, a, b) => Object.keys(m).reduce((t, d) => t + (d >= a && d <= b ? m[d] : 0), 0);
  const out = { goal: goal, today: {}, week: {}, streak: {}, weekStart: monday, lastWeekWinner: '', rules: pointRulesOut(), start: pointsStart(), quickCap: quickCap(), quickToday: {}, missionCap: missionCap(), missionToday: {}, catchup: catchup(), behind: {}, prize: prizeText() };
  let best = 0;
  everyone.forEach((p) => {
    const m = byDay[p];
    out.today[p] = m[today] || 0;
    out.week[p] = sum(m, monday, today);
    let streak = 0;
    let d = (m[today] || 0) >= goal ? today : addDays(today, -1);
    while ((m[d] || 0) >= goal) { streak++; d = addDays(d, -1); }
    out.streak[p] = streak;
    const lw = sum(m, lastMonday, addDays(monday, -1));
    if (lw > best) { best = lw; out.lastWeekWinner = p; } else if (lw && lw === best) out.lastWeekWinner += ' + ' + p;
  });
  if (out.quickCap) {
    const q = quickToday(today);
    everyone.forEach((p) => { const k = Object.keys(q).find((x) => x.trim().toLowerCase() === p.toLowerCase()); out.quickToday[p] = k ? q[k] : 0; });
  }
  if (out.catchup) {
    const top = Math.max.apply(null, everyone.map((p) => out.week[p] || 0).concat([0]));
    everyone.forEach((p) => (out.behind[p] = (out.week[p] || 0) < top));
    // api 71: each person's place now and what their next card pays (×), and the ladder for the rules screen.
    const step = catchupStep();
    out.place = {}; out.mult = {};
    everyone.forEach((p) => {
      const place = 1 + everyone.filter((q) => (out.week[q] || 0) > (out.week[p] || 0)).length;
      out.place[p] = place; out.mult[p] = catchupAt(place, out.catchup, step);
    });
    out.ladder = []; for (let k = 2; k <= Math.max(2, everyone.length); k++) out.ladder.push(catchupAt(k, out.catchup, step));
  }
  if (out.missionCap) {
    const q = quickToday(today, 'check');
    everyone.forEach((p) => { const k = Object.keys(q).find((x) => x.trim().toLowerCase() === p.toLowerCase()); out.missionToday[p] = k ? q[k] : 0; });
  }
  out.extra = { missions: KID_MISSIONS, settle: SETTLE_PER_KID, qa: '3–5' };
  return out;
}

// "Later" on a Q&A card: count it and stamp when, so the card stays at the back of the deck
// (app sorts by later_at) and the morning check can retire cards put off 3+ times.
function laterReview(req) {
  const r = readTab(TABS.review).find((x) => x.id === req.id);
  if (!r) throw new Error('Review item not found');
  ensureColumn(TABS.review, 'later_count');
  ensureColumn(TABS.review, 'later_at');
  setFields(TABS.review, r._row, { later_count: (Number(r.later_count) || 0) + 1, later_at: "'" + nowStamp() });
  return { id: r.id };
}

// Hand a question to someone else: sets who sees it (a person's name, or 'parents' / 'all').
function passReview(req) {
  const r = readTab(TABS.review).find((x) => x.id === req.id);
  if (!r) throw new Error('Review item not found');
  const head = headers(TABS.review);
  if (head.indexOf('audience') < 0) throw new Error('Review tab needs an audience column');
  const to = String(req.to || '').trim();
  const settings = settingsMap();
  const people = String(settings.parents || '').split(',').concat(String(settings.kids || '').split(','))
    .map((s) => s.trim().toLowerCase()).filter(String);
  if (['parents', 'all'].indexOf(to.toLowerCase()) < 0 && people.indexOf(to.toLowerCase()) < 0) throw new Error('Unknown person: ' + to);
  setFields(TABS.review, r._row, { audience: to, passed_by: req.by || '' });
  return { id: r.id, to: to };
}

/* ---------------------------------------------------------------- meal ideas + meal stats */

function ideasSheet() {
  let sh = tab(TABS.ideas);
  if (!sh) {
    sh = SpreadsheetApp.getActive().insertSheet(TABS.ideas);
    sh.appendRow(IDEAS_HEAD);
    sh.setFrozenRows(1);
  }
  return sh;
}

// Anyone pastes a recipe, link or idea; Claude reads new rows each morning and makes the meal.
function addMealIdea(req) {
  const text = String(req.text || '').trim().slice(0, IDEA_MAX);
  if (!text) throw new Error('Paste the idea first');
  ideasSheet();
  const id = nextId(readTab(TABS.ideas), 'id', 'x', 3);
  appendObj(TABS.ideas, { id: id, at: nowStamp(), who: req.by || '', text: text, status: 'new', meal_id: '', notes: '' });
  return { id: id };
}

// Vote from the meal card (api 52): anyone, kids too, for themselves only.
const VOTE_WORDS = { '😍': 'Love it', '🙂': 'Like it', '😐': "It's OK", '👎': 'Not for me' };
function mealVote(req) {
  const who = people().find((p) => p.toLowerCase() === String(req.by || '').trim().toLowerCase());
  if (!who) throw new Error('Pick who you are first');
  const vote = String(req.vote || '').trim();
  if (!VOTE_SCORE[vote]) throw new Error('Pick 😍, 🙂, 😐 or 👎');
  const meal = readTab(TABS.meals).find((m) => String(m.id) === String(req.meal_id));
  if (!meal) throw new Error('That meal is gone');
  ['answered_at', 'points', 'points_to', 'outcome'].forEach((c) => ensureColumn(TABS.review, c));
  const review = readTab(TABS.review);
  review.filter((r) => (r.type === 'vote' || r.type === 'rate') && r.status === 'open' && String(r.audience).toLowerCase() === who.toLowerCase() &&
    String(r.detail).indexOf('(' + meal.id + ')') >= 0).forEach((r) => setFields(TABS.review, r._row, { status: 'closed', outcome: 'voted on the meal card' }));
  const id = 'r' + String(nextIdNum(review)).padStart(3, '0');
  appendObj(TABS.review, {
    id: id, created: nowStamp(), type: 'vote', status: 'closed', audience: who, asked_by: who, outcome: 'meal card vote',
    detail: 'Meal card vote: how do you feel about ' + meal.name + '? (' + meal.id + ')',
    answer: vote + ' ' + VOTE_WORDS[vote] + ' (' + who + ')', answered_at: nowStamp(), points: 0,
  });
  return { id: id };
}

// api 55: a parent sends Missing for meals to the girls. One mission card per item, same wording and answers as the
// daily missions, so missionAnswer handles them. Skips items on the List or already on an open mission.
const MISSIONS_ASK_MAX = 40;
function missionsAsk(req) {
  const who = people().find((p) => p.toLowerCase() === String(req.by || '').trim().toLowerCase());
  if (!who) throw new Error('Pick who you are first');
  if (isKid(who)) throw new Error('Ask a parent to send missions');
  const kids = String(settingsMap().kids || '').split(',').map((x) => x.trim()).filter(String);
  if (!kids.length) throw new Error('No kids set up in Settings');
  const allItems = readTab(TABS.items);
  const byId = {}; allItems.forEach((i) => (byId[i.id] = i));
  const listRows = readTab(TABS.list);
  const onList = kindOnList(allItems, listRows); // api 62: a same-kind item on the List covers it too
  listRows.forEach((r) => { if (r.item_id && ACTIVE.indexOf(r.status) >= 0) onList[r.item_id] = true; });
  const review = readTab(TABS.review);
  const open = {};
  review.forEach((r) => {
    if (r.type !== 'check' || r.status !== 'open') return;
    const m = String(r.detail).match(/\((i\d{3,})\)/); if (m) open[m[1]] = true;
  });
  // api 57: deal the cards out in turn, whoever is behind this week first (so they get the odd one). Before, the kid
  // with fewer open missions got more, so the kid who answered fastest kept getting the most (Nov 5: 24 vs 13).
  const today = isoDate(new Date());
  const week = kidRace(today, kids).week;
  const order = kids.slice().sort((a, b) => (week[a] || 0) - (week[b] || 0));
  // api 84 (owner, Dec 11): sweeps before an order skip what someone looked at lately (a week; must-haves 3 days)
  // and what's held after A little / Out, and go to a kid who hasn't had that item lately. A parent's single
  // "Go check" (kind item) always goes out; a must-have falls back to whoever's turn it is.
  const sweep = req.kind !== 'item';
  const sight = lastSightings(tab(TABS.stock) ? readTab(TABS.stock) : []);
  const fresh = req.kind === 'musthave' ? MISSION_RECHECK_DAYS : SWEEP_RECHECK_DAYS;
  const hist = kidCheckHistory(review, today);
  const kidOk = (kid, id) => !hist.recent[kid + '|' + id] && !hist.cold[kid + '|' + id];
  let turn = 0;
  let n = nextIdNum(review);
  const sent = [];
  let lately = 0;
  (req.items || []).slice(0, MISSIONS_ASK_MAX).forEach((x) => {
    const id = String((x && x.id) || x || '');
    const it = byId[id];
    if (!it || it.status === 'Drop' || onList[id] || open[id] || sent.some((s) => s.id === id)) return;
    if (sweep && sight[id] && (daysBetween(sight[id].d, today) < fresh || (req.kind !== 'musthave' && lowHeld(it, sight[id], today)))) { lately++; return; }
    let kid = '';
    for (let k = 0; k < order.length && !kid; k++) { const c = order[(turn + k) % order.length]; if (!sweep || kidOk(c, id)) { kid = c; turn += k; } }
    if (!kid && (req.kind === 'musthave' || !sweep)) kid = order[turn % order.length];
    if (!kid) { lately++; return; }
    turn++;
    const why = String((x && x.why) || '').replace(/[()]/g, '').slice(0, 80);
    appendObj(TABS.review, { id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), type: 'check', status: 'open', answer: '', audience: kid, asked_by: who,
      detail: (req.kind === 'staples' ? '🧺 Staples check before the order: go check the ' : req.kind === 'musthave' ? '🥚 Must-have check before the order: go check the ' : req.kind === 'item' ? '🔎 Go check the ' : '🍽 For the meal plan: go check the ') + it.name + ': how much do we have?' + (why ? ' It\'s for ' + why + '.' : '') + ' (' + id + ') Options: ' + MISSION_OPTIONS });
    sent.push({ id: id, to: kid });
  });
  return { sent: sent.length, lately: lately, to: kids.map((k) => ({ kid: k, n: sent.filter((s) => s.to === k).length })) };
}

// Ideas still being worked on, plus ones finished in the last 14 days (so people see what happened).
function recentIdeas(today) {
  if (!tab(TABS.ideas)) return [];
  return readTab(TABS.ideas)
    .filter((x) => x.status === 'new' || x.status === 'asked' || daysBetween(String(x.at).slice(0, 10), today) <= 14)
    .slice(-10)
    .map((x) => ({ id: x.id, at: String(x.at).slice(0, 10), who: x.who, text: String(x.text).slice(0, 160), status: x.status, meal_id: x.meal_id, notes: x.notes }));
}

// Per meal: family votes, how often it's been on the plan, next planned date, rough cost.
// Everything is computed from Review, Plan (+ Plan Archive) and Receipts; nothing is typed.
function mealStats(meals, today) {
  const out = {};
  meals.forEach((m) => (out[m.id] = { votes: {}, voters: {}, score: 0, made: 0, last: '', next: '', cost: 0, priced: 0, linked: 0, wins: 0, matchups: 0 }));

  // Votes: "Dinner vote: how do you feel about <name>? (mNN)". Latest answer per person wins.
  const byName = {};
  meals.forEach((m) => (byName[String(m.name).toLowerCase()] = m.id));
  meals.forEach((m) => String(m.old_names || '').split(';').map((x) => x.trim().toLowerCase()).filter(String).forEach((n) => { if (!byName[n]) byName[n] = m.id; }));
  readTab(TABS.review).forEach((r) => {
    if ((String(r.type) !== 'vote' && String(r.type) !== 'rate') || !r.answer) return;
    const d = String(r.detail);
    let id = (d.match(/\((m\d{2,})\)/) || [])[1];
    if (!id) { const n = (d.match(/about (.+?)\?/) || [])[1]; id = n && byName[n.toLowerCase()]; }
    if (!id || !out[id]) return;
    const a = String(r.answer).trim();
    const emoji = Object.keys(VOTE_SCORE).find((e) => a.indexOf(e) === 0);
    if (!emoji) return;
    const who = (a.match(/\(([^)]+)\)\s*$/) || [])[1] || r.audience || '?';
    out[id].voters[who] = emoji;
  });

  // Head-to-heads (api 39): latest answer per person per pair; "Same" counts as a matchup for both, a win for neither.
  const picks = {};
  const mealById = {}; meals.forEach((m) => (mealById[m.id] = m));
  readTab(TABS.review).forEach((r) => {
    if (String(r.type) !== 'pick' || !r.answer) return;
    const p = parsePick(r, mealById);
    if (!p) return;
    picks[p.who + '|' + p.pair.slice().sort().join('|')] = p;
  });
  Object.keys(picks).forEach((k) => {
    const p = picks[k];
    p.pair.forEach((id) => out[id].matchups++);
    if (p.winner) out[p.winner].wins++;
  });

  // Plan history: dates before today count as made; the first date from today on is "next".
  let plan = readTab(TABS.plan);
  if (tab('Plan Archive')) plan = plan.concat(readTab('Plan Archive'));
  plan.forEach((p) => {
    const st = out[p.meal_id]; const d = planDate(p);
    if (!st || !d || notMade(p)) return;
    if (d < today) { st.made++; if (d > st.last) st.last = d; }
    else if (!st.next || d < st.next) st.next = d;
  });

  // Cost: latest unit price of each linked ingredient (one of each).
  const price = {};
  readTab(TABS.receipts).forEach((r) => {
    const v = Number(r.price);
    if (!r.item_id || !(v > 0)) return;
    const d = String(r.date).slice(0, 10);
    if (!price[r.item_id] || d >= price[r.item_id].d) price[r.item_id] = { d: d, v: v };
  });
  meals.forEach((m) => {
    const st = out[m.id];
    const ids = String(m.item_ids || '').split(';').filter(String);
    st.linked = ids.length;
    ids.forEach((id) => { if (price[id]) { st.cost += price[id].v; st.priced++; } });
    st.cost = Math.round(st.cost * 100) / 100;
    const vs = Object.keys(st.voters).map((w) => st.voters[w]);
    vs.forEach((e) => (st.votes[e] = (st.votes[e] || 0) + 1));
    st.score = vs.length ? Math.round((vs.reduce((t, e) => t + VOTE_SCORE[e], 0) / vs.length) * 10) / 10 : 0;
  });
  return out;
}

// A pick card's answer: { pair: [mA, mB], winner: mA / mB / '', who }, or null if it isn't one we can read.
function parsePick(r, mealsById) {
  const d = String(r.detail || '');
  const ids = (d.match(/\((m\d{2,})\)/g) || []).map((x) => x.slice(1, -1));
  if (ids.length < 2 || !mealsById[ids[0]] || !mealsById[ids[1]]) return null;
  const pair = ids.slice(0, 2);
  const a = String(r.answer).trim();
  const who = (a.match(/\(([^)]+)\)\s*$/) || [])[1] || r.audience || '?';
  const said = a.replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!said || said === 'skip') return null;
  // Option text is the meal name as the card showed it (between "more: " and " or " / "?").
  const names = (d.match(/more: (.+?) or (.+?)\? \(m/) || []).slice(1).map((x) => x.toLowerCase());
  let winner = '';
  pair.forEach((id, i) => { if (said === names[i] || said === String(mealsById[id].name || '').toLowerCase()) winner = id; });
  if (!winner && !/^same|^both|^tie|^can't|^no idea/.test(said)) return null;
  return { pair: pair, winner: winner, who: who };
}

// One head-to-head card per person a day: two meals of the same kind (breakfast, lunch, snack or dinner) that this
// person has an opinion on. Ties in their own votes first (that's where a pick tells us most), then meals the family
// rates close together, then meals we've made. Never a pair asked of them in the last PICK_REASK_DAYS, never while
// they still have one open.
function makePicks(today, everyone, review, meals) {
  const out = [];
  const stats = mealStats(meals, today);
  const kindOf = (m) => (SLOTS.indexOf(String(m.kind || '').toLowerCase()) >= 0 ? String(m.kind).toLowerCase() : 'dinner');
  const known = meals.filter((m) => stats[m.id] && (stats[m.id].made > 0 || Object.keys(stats[m.id].voters).length));
  const style = eatStyle(), flags = mealFlags(meals, readTab(TABS.items)); // Dec 1: no head-to-heads with a meal that doesn't fit you
  const dayNum = Math.floor(new Date(today + 'T12:00:00').getTime() / 86400000);
  everyone.forEach((who, k) => {
    const mine = review.filter((r) => r.type === 'pick' && String(r.audience) === who);
    if (mine.some((r) => r.status === 'open')) return;
    const asked = {};
    mine.forEach((r) => {
      if (r.created && daysBetween(String(r.created).slice(0, 10), today) > PICK_REASK_DAYS) return;
      const ids = (String(r.detail).match(/\((m\d{2,})\)/g) || []).map((x) => x.slice(1, -1)).slice(0, 2).sort();
      if (ids.length === 2) asked[ids.join('|')] = true;
    });
    const pairs = [];
    for (let i = 0; i < known.length; i++) {
      for (let j = i + 1; j < known.length; j++) {
        const a = known[i], b = known[j];
        if (kindOf(a) !== kindOf(b) || asked[[a.id, b.id].sort().join('|')]) continue;
        if (clashWhy(flags, style, a.id, who) || clashWhy(flags, style, b.id, who)) continue;
        const va = stats[a.id].voters[who], vb = stats[b.id].voters[who];
        const sa = stats[a.id].score, sb = stats[b.id].score;
        let rank = 3;
        if (va && vb && va === vb && VOTE_SCORE[va] >= 3) rank = 0;       // both loved / both liked: which more?
        else if (va && vb && va === vb) rank = 1;
        else if (sa && sb && Math.abs(sa - sb) <= 0.5) rank = 2;
        if (rank === 3 && !(stats[a.id].made && stats[b.id].made)) continue;
        pairs.push({ a: a, b: b, rank: rank, spin: (i * 31 + j * 17 + dayNum * 7 + k * 13) % 97 });
      }
    }
    pairs.sort((x, y) => x.rank - y.rank || x.spin - y.spin);
    pairs.slice(0, PICK_PER_DAY).forEach((p) => {
      const label = { breakfast: 'breakfast', lunch: 'lunch', snack: 'snack', dinner: 'dinner' }[kindOf(p.a)];
      const clean = (n) => String(n).replace(/[;?]/g, '').trim();
      out.push({ type: 'pick', audience: who, detail: '🥊 Head-to-head! Which ' + label + ' do you like more: ' + clean(p.a.name) + ' or ' + clean(p.b.name) + '? (' + p.a.id + ') (' + p.b.id + ') Options: ' + clean(p.a.name) + '; ' + clean(p.b.name) + '; Same' });
    });
  });
  return out;
}

/* ---------------------------------------------------------------- the girls' experience (api 76, Dec 1) */
// Owner, Dec 1 (a kid: "we keep asking the same questions", "nothing is being accounted for"; a 😍 from her first
// day still showed on Buffalo Chicken Wraps after she'd picked other dinners over it three times).

// Eating style from Settings (names, comma separated): mild_only = likes mild food, less_meat = eats less meat.
function eatStyle(st) {
  st = st || settingsMap();
  const out = {};
  const names = (k) => String(st[k] || '').split(',').map((x) => x.trim()).filter(String);
  names('mild_only').forEach((n) => { out[n] = out[n] || {}; out[n].mild = true; });
  names('less_meat').forEach((n) => { out[n] = out[n] || {}; out[n].lessMeat = true; });
  return out;
}
// Per meal: spicy (buffalo / hot sauce) and meat (meat, deli meat; fish and shrimp don't count). Worked out from the
// meal's name and its ingredients, nothing typed.
const SPICY_RE = /buffalo|spicy|jalape|hot sauce|redhot|cholula|sriracha|hot honey|chili flakes|pepper jack|chipotle/i;
const MEAT_RE = /pepperoni|salami|prosciutto|deli ham|turkey|bacon|sausage|hot dog|ground beef|ground chicken|chicken|beef|steak|pork|meatball|carnitas|cheeseburger|cheesesteak/i;
const FISH_RE = /shrimp|fish|salmon|tuna|cod|tilapia|crab|lobster|scallop/i;
function mealFlags(meals, items) {
  const byId = {}; (items || []).forEach((i) => (byId[i.id] = i));
  const out = {};
  meals.forEach((m) => {
    const ings = String(m.item_ids || '').split(/[;,\s]+/).filter(String).map((id) => byId[id]).filter(Boolean);
    const name = String(m.name || '');
    const spicy = SPICY_RE.test(name) || ings.some((i) => SPICY_RE.test(String(i.name)));
    const meatItem = (i) => !FISH_RE.test(String(i.name)) && (String(i.group) === 'Meat' || MEAT_RE.test(String(i.name)));
    const meat = (MEAT_RE.test(name) && !FISH_RE.test(name)) || ings.some(meatItem);
    if (spicy || meat) out[m.id] = { spicy: spicy, meat: meat };
  });
  return out;
}
// Why a meal doesn't fit someone: '' when it fits.
function clashWhy(flags, style, mealId, who) {
  const f = flags[mealId], s = style[who];
  if (!f || !s) return '';
  if (f.spicy && s.mild) return 'spicy';
  if (f.meat && s.lessMeat) return 'meat';
  return '';
}

// 💭 Still love it? Someone's latest vote on a meal is 😍 / 🙂, but since then they've picked the other meal in
// STILL_LOVE_LOSSES+ head-to-heads with it, or the meal clashes with their eating style. One card per person a day,
// not again for STILL_LOVE_REASK_DAYS. The answer is an ordinary vote (its emoji replaces the old one).
const STILL_LOVE_LOSSES = 2;
const STILL_LOVE_REASK_DAYS = 60;
const STILL_LOVE_PREFIX = '💭 ';
function makeStillLove(today, everyone, review, meals, flags, style) {
  const out = [];
  const byId = {}; meals.forEach((m) => (byId[m.id] = m));
  const when = (r) => String(stampOf(r.answered_at) || stampOf(r.created) || '');
  const vote = {}; // who|meal → {emoji, at}
  review.forEach((r) => {
    if ((r.type !== 'vote' && r.type !== 'rate') || !r.answer) return;
    const id = (String(r.detail).match(/\((m\d{2,})\)/) || [])[1];
    if (!id || !byId[id]) return;
    const a = String(r.answer).trim();
    const e = Object.keys(VOTE_SCORE).find((x) => a.indexOf(x) === 0);
    if (!e) return;
    const who = (a.match(/\(([^)]+)\)\s*$/) || [])[1] || r.audience;
    const k = who + '|' + id, t = when(r);
    if (!vote[k] || t >= vote[k].at) vote[k] = { e: e, at: t };
  });
  const picks = {}; // latest per who + pair
  review.forEach((r) => {
    if (r.type !== 'pick' || !r.answer) return;
    const p = parsePick(r, byId);
    if (!p) return;
    const k = p.who + '|' + p.pair.slice().sort().join('|'), t = when(r);
    if (!picks[k] || t >= picks[k].at) picks[k] = Object.assign({ at: t }, p);
  });
  everyone.forEach((who) => {
    const asked = (id) => review.some((r) => r.type === 'vote' && String(r.audience) === who && String(r.detail).indexOf('(' + id + ')') >= 0 &&
      (r.status === 'open' || (String(r.detail).indexOf(STILL_LOVE_PREFIX) === 0 && r.created && daysBetween(String(r.created).slice(0, 10), today) <= STILL_LOVE_REASK_DAYS)));
    const cands = [];
    meals.forEach((m) => {
      const v = vote[who + '|' + m.id];
      if (!v || VOTE_SCORE[v.e] < 3) return;
      const losses = Object.keys(picks).map((k) => picks[k]).filter((p) => p.who === who && p.pair.indexOf(m.id) >= 0 && p.winner && p.winner !== m.id && p.at > v.at).length;
      const why = clashWhy(flags, style, m.id, who);
      if (losses < STILL_LOVE_LOSSES && !why) return;
      if (asked(m.id)) return;
      cands.push({ m: m, e: v.e, losses: losses, why: why });
    });
    cands.sort((a, b) => b.losses - a.losses);
    cands.slice(0, 1).forEach((c) => {
      const kind = String(c.m.kind || 'dinner').toLowerCase();
      const plural = { breakfast: 'breakfasts', lunch: 'lunches', snack: 'snacks' }[kind] || 'dinners';
      const verb = c.e === '😍' ? 'love' : 'like';
      const lead = c.losses >= STILL_LOVE_LOSSES ? 'You picked other ' + plural + ' over ' + c.m.name + ' in ' + c.losses + ' head-to-heads.'
        : c.why === 'spicy' ? c.m.name + ' is on the spicy side, and you like mild food.'
          : c.m.name + ' is a meat ' + (kind === 'dinner' ? 'dinner' : 'meal') + ', and you eat less meat now.';
      out.push({ type: 'vote', audience: who, asked_by: 'Poppy',
        detail: STILL_LOVE_PREFIX + lead + ' Still ' + verb + ' it? (' + c.m.id + ') Options: 😍; 🙂; 😐; 👎' });
    });
  });
  return out;
}

// No repeats (Dec 1): open cards that ask something this person already answered. Returns {id: why}.
// - a vote on a meal they've already voted on (they change it on the meal card instead); after a "Not what we had" /
//   "didn't have it" (or a vote card on it that closed unanswered), only once we've actually made the meal since;
// - a question (profile, preference, which, still) about the same items and mostly the same words (75%+, small words
//   left out) as one they answered in REPEAT_DAYS. "Don't care" (skip) counts as an answer.
// 💭 Still love it? cards are meant as a second ask, so they're never repeats.
const REPEAT_DAYS = 90;
const normQ = (d) => String(d || '').split(/\bOptions:/)[0].replace(/\((?:[rimx]\d+|\d{4}-\d\d-\d\d)\)/g, ' ')
  .replace(/[^a-z0-9 ]+/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const Q_STOP = ['a', 'an', 'the', 'do', 'does', 'you', 'your', 'yours', 'is', 'are', 'what', 'which', 'how', 'in', 'on', 'of', 'for', 'to', 'it', 'we', 'us', 'our',
  'and', 'or', 'with', 'at', 'this', 'that', 'these', 'those', 'be', 'would', 'should', 'there', 'any', 'one', 'like', 'type', 'them', 'they', 'quick', 'now', 'still'];
const qWords = (d) => normQ(d).split(' ').filter((w) => w.length > 1 && Q_STOP.indexOf(w) < 0);
const qItems = (d) => (String(d || '').match(/\(i\d{3,}\)/g) || []).sort().join('');
function sameQuestion(a, b) {
  if (qItems(a) !== qItems(b)) return false;
  const x = qWords(a), y = qWords(b);
  if (!x.length || !y.length) return normQ(a) === normQ(b);
  const inY = x.filter((w) => y.indexOf(w) >= 0).length;
  const union = x.length + y.filter((w) => x.indexOf(w) < 0).length;
  return inY / union >= 0.75;
}
function repeatCards(review, plan, today) {
  const out = {};
  const made = {}; // meal → dates made
  (plan || []).forEach((p) => { const d = planDate(p); if (p.meal_id && d && d < today && !notMade(p)) (made[p.meal_id] = made[p.meal_id] || []).push(d); });
  const answered = review.filter((r) => r.answer && String(r.answer).trim() && r.status !== 'open');
  const whoOf = (r) => (String(r.answer).match(/\(([^)]+)\)\s*$/) || [])[1] || String(r.audience || '');
  const dayOf = (r) => String(stampOf(r.answered_at) || stampOf(r.created) || '').slice(0, 10);
  review.forEach((r) => {
    if (r.status !== 'open') return;
    const aud = String(r.audience || '');
    if (!aud || aud === 'parents' || aud === 'all') return;
    if (r.type === 'vote' && String(r.detail).indexOf(STILL_LOVE_PREFIX) !== 0) {
      const id = (String(r.detail).match(/\((m\d{2,})\)/) || [])[1];
      if (!id) return;
      const prior = answered.filter((x) => (x.type === 'vote' || x.type === 'rate') && whoOf(x) === aud && String(x.detail).indexOf('(' + id + ')') >= 0);
      // A vote card she was shown before and let close unanswered counts as asked too (a kid saw the same breakfast vote twice).
      const missed = review.filter((x) => x.id !== r.id && x.type === 'vote' && x.status === 'closed' && !String(x.answer || '').trim() &&
        String(x.audience) === aud && String(x.detail).indexOf('(' + id + ')') >= 0 && !/^(already voted|not had since|asked before)/.test(String(x.outcome || '')));
      if (!prior.length && !missed.length) return;
      if (prior.some((x) => Object.keys(VOTE_SCORE).some((e) => String(x.answer).trim().indexOf(e) === 0))) { out[r.id] = 'already voted'; return; }
      const last = prior.map(dayOf).concat(missed.map((x) => String(stampOf(x.created) || '').slice(0, 10))).sort().pop();
      if (!(made[id] || []).some((d) => d > last)) out[r.id] = 'not had since';
      return;
    }
    if (['profile', 'preference', 'which', 'still'].indexOf(String(r.type)) >= 0) {
      const q = normQ(r.detail);
      if (!q || /\(r\d+\)/.test(String(r.detail))) return; // a follow-up "(rNNN)" builds on an answer on purpose
      const hit = answered.find((x) => x.id !== r.id && whoOf(x) === aud && sameQuestion(x.detail, r.detail) &&
        dayOf(x) && daysBetween(dayOf(x), today) <= REPEAT_DAYS);
      if (hit) out[r.id] = 'asked before (' + hit.id + ')';
    }
  });
  return out;
}

// ⭐ You made this happen (Dec 1): per person, the meals that came from their ideas, their picks that made the plan,
// and "Poppy heard you" lines (Review `heard`, written by the Q&A loop when an answer changed something).
function madeHappen(meals, today) {
  const everyone = people();
  const out = {};
  everyone.forEach((p) => (out[p] = { meals: [], picks: [], heard: [] }));
  const find = (n) => everyone.find((p) => p.toLowerCase() === String(n || '').trim().toLowerCase());
  const add = (who, id) => { const p = find(who); if (p && out[p].meals.indexOf(id) < 0) out[p].meals.push(id); };
  if (tab(TABS.ideas)) readTab(TABS.ideas).forEach((x) => { if (x.meal_id && /^m\d+$/.test(String(x.meal_id))) add(x.who, String(x.meal_id)); });
  meals.forEach((m) => {
    // "From <Name>'s idea …" or "From the idea x003, 2026-11-04 (<Name>, sent from …)".
    const mm = String(m.notes || '').match(/^From (?:the idea x\d+, [\d-]+ \((\w+)|(\w+)'s )/);
    if (mm) add(mm[1] || mm[2], m.id);
  });
  let plan = readTab(TABS.plan);
  if (tab('Plan Archive')) plan = plan.concat(readTab('Plan Archive'));
  plan.forEach((p) => {
    const who = find(p.asked_by); const d = planDate(p);
    if (!who || !d || !p.meal_id || !(daysBetween(d, today) <= 60)) return;
    out[who].picks.push({ date: d, slot: planSlot(p), meal_id: p.meal_id, had: d < today ? !notMade(p) : null });
  });
  readTab(TABS.review).forEach((r) => {
    if (!String(r.heard || '').trim()) return;
    const who = find((String(r.answer || '').match(/\(([^)]+)\)\s*$/) || [])[1] || r.audience);
    if (who) out[who].heard.push({ at: String(stampOf(r.answered_at) || stampOf(r.created) || '').slice(0, 10), text: String(r.heard).slice(0, 200) });
  });
  everyone.forEach((p) => {
    out[p].picks.sort((a, b) => (a.date < b.date ? 1 : -1));
    out[p].heard.sort((a, b) => (a.at < b.at ? 1 : -1));
    out[p].heard = out[p].heard.slice(0, 40);
  });
  return out;
}

/* ---------------------------------------------------------------- kids' meal requests, app feedback */

// A kid asks for a meal; a parent picks the day (Meals tab → Plan it / Not now).
function addMealRequest(req) {
  const meal = readTab(TABS.meals).find((m) => m.id === req.meal_id);
  if (!meal) throw new Error('Meal not found');
  const slot = SLOTS.indexOf(String(req.slot || '').toLowerCase()) >= 0 ? String(req.slot).toLowerCase() : 'dinner';
  const when = ['this week', 'next week', 'anytime'].indexOf(String(req.when || '').toLowerCase()) >= 0 ? String(req.when).toLowerCase() : 'anytime';
  ensureColumn(TABS.review, 'asked_by');
  if (req.date) return addMealSuggestion(req, meal, slot);
  const review = readTab(TABS.review);
  const dup = review.find((r) => r.type === 'meal_request' && r.status === 'open' && String(r.asked_by) === String(req.by) && String(r.detail).indexOf('(' + meal.id + ')') >= 0 && !suggestionSpot(r));
  if (dup) return { id: dup.id, already: true };
  const id = nextId(review, 'id', 'r', 3);
  appendObj(TABS.review, {
    id: id, created: nowStamp(), type: 'meal_request', status: 'open', audience: 'parents', asked_by: req.by || '',
    detail: (req.by || 'Someone') + ' wants ' + meal.name + ' for ' + slot + ', ' + when + '. (' + meal.id + ') Options: Plan it; Not now',
  });
  awardPoints(req.by, 'meal_ask', id, req.by, 'Asked for ' + meal.name);
  return { id: id };
}

// api 72: which slots the girls can suggest into (Settings kid_suggest_slots; blank = dinner, "all" = all four).
function kidSuggestSlots(st) {
  const v = String((st || settingsMap()).kid_suggest_slots || '').trim().toLowerCase();
  if (!v) return ['dinner'];
  if (/\ball\b/.test(v)) return SLOTS.slice();
  const got = SLOTS.filter((x) => v.indexOf(x) >= 0);
  return got.length ? got : ['dinner'];
}
// A dated suggestion's spot, {date, slot}, or null for an ordinary "Want this?" request.
function suggestionSpot(r) {
  if (r.type !== 'meal_request') return null;
  const d = String(r.detail || '');
  const date = (d.match(/\((\d{4}-\d\d-\d\d)\)/) || [])[1];
  if (!date) return null;
  const slot = (d.match(/ for (breakfast|lunch|snack|dinner) on /i) || [])[1];
  return { date: date, slot: slot ? slot.toLowerCase() : 'dinner' };
}
// What's planned in a spot (meal, item, pick-up or a note), or null when it's empty.
function planInSpot(date, slot) {
  return readTab(TABS.plan).find((p) => planDate(p) === date && planSlot(p) === slot &&
    (p.meal_id || p.item_id || String(p.out || '').trim() || String(p.note || '').trim())) || null;
}
function addMealSuggestion(req, meal, slot) {
  const date = String(req.date).slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error('Pick a day');
  if (date < isoDate(new Date())) throw new Error('Pick today or a day ahead');
  const ok = kidSuggestSlots();
  if (ok.indexOf(slot) < 0) throw new Error('Suggestions are for ' + ok.join(', ') + ' for now');
  const there = planInSpot(date, slot);
  let instead = '';
  if (there) {
    // api 74: a planned spot takes a "something else" suggestion (meals and items; not pick-up / eat out).
    if (String(there.out || '').trim()) throw new Error('We’re eating out then');
    if (there.meal_id === meal.id) throw new Error('That’s already the plan');
    instead = planSpotName(there);
  }
  const review = readTab(TABS.review);
  const dup = review.find((r) => r.type === 'meal_request' && r.status === 'open' && String(r.asked_by) === String(req.by) &&
    String(r.detail).indexOf('(' + meal.id + ')') >= 0 && (suggestionSpot(r) || {}).date === date && suggestionSpot(r).slot === slot);
  if (dup) return { id: dup.id, already: true };
  const id = nextId(review, 'id', 'r', 3);
  const when = DAY_NAMES[new Date(date + 'T12:00:00').getDay()].slice(0, 3) + ' ' + Number(date.slice(5, 7)) + '/' + Number(date.slice(8, 10));
  appendObj(TABS.review, {
    id: id, created: nowStamp(), type: 'meal_request', status: 'open', audience: 'parents', asked_by: req.by || '',
    detail: (req.by || 'Someone') + ' suggests ' + String(meal.name).replace(/[;?]/g, '') + (instead ? ' instead of ' + instead : '') + ' for ' + slot + ' on ' + when + '. (' + meal.id + ') (' + date + ') Options: ' + (instead ? 'Swap it in; Keep the plan' : 'Lock it in; Not now'),
  });
  awardPoints(req.by, 'meal_ask', id, req.by, 'Suggested ' + meal.name);
  const card = suggestCardDone(req.by, date, slot, meal.name, when);
  return { id: id, date: date, slot: slot, card: card, instead: instead };
}
// What a planned spot holds, as words for a card ("🍕 Pizza Party", an item's name, or the note). No ids or ;?().
function planSpotName(p) {
  let t = '';
  if (p.meal_id) { const m = readTab(TABS.meals).find((x) => x.id === p.meal_id); t = m ? m.name : ''; }
  if (!t && p.item_id) { const it = readTab(TABS.items).find((x) => x.id === p.item_id); t = it ? it.name : ''; }
  if (!t) t = String(p.note || '').trim() || 'what’s planned';
  return String(t).replace(/[;?()]/g, '').slice(0, 60);
}
const isSwapSuggestion = (r) => / instead of .+ for (breakfast|lunch|snack|dinner) on /i.test(String(r.detail || ''));
// "Lock it in" on a dated suggestion: a parent plans it. Checked before the answer is saved.
function lockSuggestion(r, who) {
  const spot = suggestionSpot(r);
  const mealId = (String(r.detail).match(/\((m\d{2,})\)/) || [])[1];
  if (!spot || !mealId) return null;
  if (r.status !== 'open') throw new Error('That suggestion is already settled');
  if (isKid(who)) throw new Error('A parent locks it in');
  const there = planInSpot(spot.date, spot.slot);
  if (there && there.meal_id === mealId) throw new Error('That’s already the plan');
  if (there && (!isSwapSuggestion(r) || String(there.out || '').trim())) throw new Error('That spot is already planned');
  return { date: spot.date, slot: spot.slot, meal_id: mealId, swap: !!there };
}
// When a spot gets planned (a locked-in suggestion or a parent picking it), the other suggestions for it close.
function closeSuggestions(date, slot, who) {
  readTab(TABS.review).forEach((x) => {
    if (x.status !== 'open') return;
    const sp = suggestionSpot(x);
    if (!sp || sp.date !== date || sp.slot !== slot) return;
    ensureColumn(TABS.review, 'outcome');
    setFields(TABS.review, x._row, { status: 'closed', outcome: 'spot planned' + (who ? ' (' + who + ')' : '') });
  });
}

function addFeedback(req) {
  const text = String(req.text || '').trim().slice(0, IDEA_MAX);
  if (!text) throw new Error('Type something first');
  let sh = tab(TABS.feedback);
  if (!sh) { sh = SpreadsheetApp.getActive().insertSheet(TABS.feedback); sh.appendRow(FEEDBACK_HEAD); sh.setFrozenRows(1); }
  const id = nextId(readTab(TABS.feedback), 'id', 'f', 3);
  appendObj(TABS.feedback, { id: id, at: nowStamp(), who: req.by || '', tab: req.tab || '', text: text, status: 'new', notes: '' });
  const sent = ideaAlert(id, req.by, req.tab, text);
  if (sent !== true) {
    const row = readTab(TABS.feedback).find((r) => r.id === id);
    if (row && sent) setFields(TABS.feedback, row._row, { notes: 'alert not sent: ' + sent });
  }
  return { id: id };
}

// api 29: a new 💡 idea reaches the owner (owner) in minutes, not at the next morning check. Email to the owner only,
// never to anyone else in the family. Returns true when sent, '' when turned off, or the error text.
// Nov 3 (api 35): the parameter used to be called `tab`, which hid the tab() helper, so every alert since api 29
// failed with "tab is not a function". Keep it as tabName.
function ideaAlert(id, who, tabName, text) {
  try {
    const st = settingsMap();
    if (/^(off|no|n)$/i.test(String(st.idea_alerts || '').trim())) return '';
    const to = String(st.alert_email || '').trim() || Session.getEffectiveUser().getEmail();
    if (!to) return 'no address';
    const where = tabName ? ' (' + tabName + ' tab)' : '';
    MailApp.sendEmail({
      to: to,
      subject: '💡 Poppy idea from ' + (who || 'someone') + where,
      body: text + '\n\n— ' + (who || 'Someone') + where + ', ' + nowStamp().replace('T', ' ') + ' · ' + id +
        '\n\nOpen a Poppy chat with Claude to react to it. Sheet: ' + SpreadsheetApp.getActive().getUrl() + '#gid=' + tab(TABS.feedback).getSheetId(),
      name: 'Poppy 2.0',
    });
    return true;
  } catch (err) {
    return String(err && err.message ? err.message : err).slice(0, 120);
  }
}

// Run once from the Apps Script editor (function dropdown → authorizeAlerts → Run) to approve email sending and get
// a test email. Until that's approved, ideas are still saved; the App Feedback row notes say the alert wasn't sent.
function authorizeAlerts() {
  Logger.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
  Logger.log(ideaAlert('test', 'Poppy', '', 'Test: idea alerts are on. New 💡 ideas from the app will land here.'));
}

/* ---------------------------------------------------------------- automatic Q&A cards */

// Once a day, the first time anyone opens the app (no trigger needed):
//  - "How was <meal>?" for each person, the day after a meal that's still new to us (first 3 times),
//  - unanswered ones older than RATE_EXPIRE_DAYS are closed,
//  - once a week, a couple of "Still eating <item>?" cards per person.
function dailyCards() {
  const today = isoDate(new Date());
  const st = settingsMap();
  if (String(st.cards_through || '') >= today) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    if (String(settingsMap().cards_through || '') >= today) return;
    ensureColumn(TABS.review, 'asked_by');
    const everyone = people();
    let review = readTab(TABS.review);
    let n = nextIdNum(review);
    const add = (o) => { appendObj(TABS.review, Object.assign({ id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), status: 'open', answer: '' }, o)); };

    ensureColumn(TABS.review, 'points_to');
    const kids = String(st.kids || '').split(',').map((x) => x.trim()).filter(String);
    // Close stale, unanswered "How was it?" and "Did <kid> help?" cards.
    review.forEach((r) => {
      const age = r.created ? daysBetween(String(r.created).slice(0, 10), today) : 0;
      if (r.status === 'open' && ((r.type === 'rate' && age > RATE_EXPIRE_DAYS) || (r.type === 'helped' && age > HELPED_EXPIRE_DAYS) ||
        (r.type === 'check' && age > MISSION_EXPIRE_DAYS) || (r.type === 'pick' && age > PICK_EXPIRE_DAYS) || (r.type === 'suggest' && suggestWeek(r) && today > addDays(suggestWeek(r), 6)) || (r.type === 'take' && age > TAKE_EXPIRE_DAYS) || (r.type === 'prize' && age > PRIZE_EXPIRE_DAYS) || (r.type === 'digest' && age > DIGEST_EXPIRE_DAYS) || ((r.type === 'settle' || r.type === 'settle_order' || r.type === 'settle_meal') && age > SETTLE_EXPIRE_DAYS))) {
        setFields(TABS.review, r._row, { status: 'closed' });
      }
    });

    // api 87: shared weeks that are over end; dinner votes past their due time are counted.
    if (tab(TABS.teamWeeks)) teamTidy(today);
    votesDue();

    // Away (api 71): close the kids' open "go look" cards; they come back after the trip.
    const away = awayNow();
    if (away) review.forEach((r) => {
      if (r.status === 'open' && (r.type === 'check' || r.type === 'settle') && kids.indexOf(String(r.audience)) >= 0) {
        setFields(TABS.review, r._row, { status: 'closed', outcome: 'away' });
        r.status = 'closed';
      }
    });

    // 🏆 Weekly prize (api 59): last week's winner(s) pick this week's family dessert, once per week.
    if (prizeText()) {
      const ps = pointsSummary(today);
      if (ps.lastWeekWinner && String(st.prize_week || '').slice(0, 10) !== ps.weekStart) {
        ensureColumn(TABS.review, 'due_at');
        String(ps.lastWeekWinner).split(' + ').map((x) => x.trim()).filter(String).forEach((w) => add({
          type: 'prize', audience: w, asked_by: 'Poppy',
          detail: '🏆 You won last week! Your prize: pick the family dessert for this week. What should it be? (Type it: it goes straight on the List.)',
        }));
        setSetting('prize_week', "'" + ps.weekStart);
      }
    }

    // api 86: 🗓 Sunday digest. On a digest Sunday it is the day's card: no missions, settle cards, head-to-heads,
    // Still love it? or Still eating? that day (makeDigest).
    const calm = digestDay(today, st);

    // How was it?
    const meals = readTab(TABS.meals);
    const mealOf = {}; meals.forEach((m) => (mealOf[m.id] = m));
    let plan = readTab(TABS.plan);
    if (tab('Plan Archive')) plan = plan.concat(readTab('Plan Archive'));
    const madeBefore = (id, d) => plan.filter((p) => p.meal_id === id && !notMade(p) && planDate(p) && planDate(p) < d).length;
    const from = st.cards_through ? addDays(String(st.cards_through).slice(0, 10), 1) : addDays(today, -1);
    const start = from < addDays(today, -RATE_BACK_DAYS) ? addDays(today, -RATE_BACK_DAYS) : from;
    // Dinners first, then breakfast; at most RATE_PER_DAY cards per person per day so the deck stays fun.
    for (let d = start; d < today; d = addDays(d, 1)) {
      if (awayDay(d)) continue; // api 71: we were away, so no How was it? / Kitchen help for that day
      const when = d === addDays(today, -1) ? 'yesterday' : 'on ' + DAY_NAMES[new Date(d + 'T12:00:00').getDay()];
      const rows = plan.filter((p) => planDate(p) === d && p.meal_id && mealOf[p.meal_id] && !notMade(p) && RATE_SLOTS.indexOf(planSlot(p)) >= 0)
        .filter((p) => madeBefore(p.meal_id, d) <= RATE_NEW_TIMES) // only meals still new to us
        .sort((a, b) => RATE_SLOTS.indexOf(planSlot(a)) - RATE_SLOTS.indexOf(planSlot(b)));
      // Did <kid> help with dinner? One card per kid for each planned (non-leftover) dinner, to the parents.
      // The answer records what they did and gives the kid points (cooked 10, helped 5).
      plan.filter((p) => planDate(p) === d && planSlot(p) === 'dinner' && p.meal_id && mealOf[p.meal_id] && !notMade(p)).slice(0, 1).forEach((p) => {
        kids.forEach((kid) => {
          const asked = review.some((r) => r.type === 'helped' && String(r.points_to) === kid && String(r.detail).indexOf('(' + d + ')') >= 0);
          if (asked) return;
          add({ type: 'helped', audience: 'parents', points_to: kid, detail: 'Did ' + kid + ' help cook ' + mealOf[p.meal_id].name + ' ' + when + '? (' + p.meal_id + ') (' + d + ') Options: ' + HELPED_OPTIONS });
          review.push({ type: 'helped', status: 'open', points_to: kid, detail: '(' + d + ')' });
        });
      });
      everyone.forEach((who) => {
        let given = 0;
        rows.forEach((p) => {
          if (given >= RATE_PER_DAY) return;
          // api 35: a person with an open vote card on this meal gets that card after the meal instead (the app holds
          // votes until the morning after), so no How was it? on top of it.
          const open = review.some((r) => (r.type === 'rate' || r.type === 'vote') && r.status === 'open' && String(r.audience) === who && String(r.detail).indexOf('(' + p.meal_id + ')') >= 0);
          if (open) return;
          const slot = planSlot(p);
          add({ type: 'rate', audience: who, detail: 'How was ' + mealOf[p.meal_id].name + ' ' + when + (slot === 'dinner' ? '' : ' (' + slot + ')') + '? (' + p.meal_id + ') (' + d + ') Options: ' + RATE_OPTIONS });
          review.push({ type: 'rate', status: 'open', audience: who, detail: '(' + p.meal_id + ')' });
          given++;
        });
      });
    }

    // Missions: a few "go check" cards per kid, every day (see makeMissions).
    if (!away && !calm) makeMissions(today, kids, review, plan, mealOf).forEach((m) => add(m));

    // Did we get it? Settle List rows that no receipt will close (see makeSettle).
    if (!away && !calm) makeSettle(today, kids, review).forEach((m) => add(m)); // not while away (api 71) or on a digest Sunday
    makeMealSettle(today, review, plan, mealOf).forEach((m) => add(m));

    // Same kind (api 62): two cheddars on the List → ask the parents whether one covers it.
    makeSameKind(today, review).forEach((m) => add(m));

    // Best price: best_price items on the List that another store sells cheaper (prices arrive from the price pass).
    makeBestPrice(review).forEach((m) => add(m));

    // Head-to-heads: which of two meals of the same kind do you like more (see makePicks).
    if (!calm) makePicks(today, everyone, review, meals).forEach((m) => add(m));

    // Dec 1: 💭 Still love it? when someone keeps picking other meals over one they voted 😍 / 🙂, or it doesn't fit how
    // they eat; and close open cards that ask something they already answered (repeatCards).
    if (!calm) makeStillLove(today, everyone, review, meals, mealFlags(meals, readTab(TABS.items)), eatStyle(st)).forEach((m) => add(m));
    const reps = repeatCards(review, plan, today);
    review.forEach((r) => { if (reps[r.id] && r._row) setFields(TABS.review, r._row, { status: 'closed', outcome: reps[r.id] }); });

    // api 86: 🗓 Sunday digest, one card each (Settings sunday_digest = on).
    makeDigest(today, everyone, kids, review, plan, mealOf, st).forEach((m) => add(m));

    // api 73: 💭 Pick a meal for the girls (Thu + Mon) and 📊 Poppy's take for the parents (Thu), before Waste learning so a
    // Thursday's toss finding comes with Stop buying it.
    // api 87: with the 🗳 family dinner vote on, the vote is the girls' weekly dinner pick (no 💭 Pick a meal card).
    if (!away && !dinnerVoteOn(st)) makeSuggestNudge(today, kids, review, plan).forEach((m) => add(m));
    if (!away) makeDinnerVote(today, kids, review, plan, meals, st).forEach((m) => add(m));
    makeTake(today, review, plan, mealOf).forEach((m) => add(m));

    // Waste learning: tossed the same thing twice lately → ask the parents to buy less (see makeWaste).
    makeWaste(today, review).forEach((m) => add(m));

    // api 74: List rows no store sells (no Products row anywhere) can't go in a cart → ask what to buy.
    makeUnmapped(today, review).forEach((m) => add(m));


    // Still eating? Weekly, a couple per person, from things we buy regularly.
    if (!calm && (!st.still_through || daysBetween(String(st.still_through).slice(0, 10), today) >= STILL_EVERY_DAYS)) {
      const items = readTab(TABS.items).filter((i) => i.status !== 'Drop' && Number(i.orders) >= 2 && NON_FOOD.indexOf(String(i.group)) < 0);
      everyone.forEach((who, k) => {
        const recent = {};
        review.forEach((r) => {
          if (r.type === 'still' && String(r.audience) === who && r.created && daysBetween(String(r.created).slice(0, 10), today) <= STILL_REASK_DAYS) {
            const m = String(r.detail).match(/\((i\d{3,})\)/); if (m) recent[m[1]] = true;
          }
        });
        const pool = items.filter((i) => !recent[i.id]);
        // Rotate through the pool by week and person, so each person gets different ones.
        const wk = Math.floor(new Date(today + 'T12:00:00').getTime() / (7 * 86400000));
        for (let j = 0; j < Math.min(STILL_PER_PERSON, pool.length); j++) {
          const it = pool[(wk * 7 + k * 3 + j * 11) % pool.length];
          if (recent[it.id]) continue;
          recent[it.id] = true;
          add({ type: 'still', audience: who, detail: 'Still eating ' + it.name + '? (' + it.id + ') Options: Yes; No' });
        }
      });
      setSetting('still_through', "'" + today);
    }
    setSetting('cards_through', "'" + today);
  } finally {
    lock.releaseLock();
  }
}

function nextIdNum(rows) {
  let max = 0;
  rows.forEach((r) => { const v = parseInt(String(r.id).replace(/^r/, ''), 10); if (!isNaN(v) && v > max) max = v; });
  return max + 1;
}

/* ---------------------------------------------------------------- stock ("we have it") */

function stockSheet() {
  let sh = tab(TABS.stock);
  if (!sh) {
    sh = SpreadsheetApp.getActive().insertSheet(TABS.stock);
    sh.appendRow(STOCK_HEAD);
    sh.setFrozenRows(1);
  }
  return sh;
}

// level: plenty / some / low / out, or a count like "6".
function cleanLevel(level) {
  const v = String(level || '').trim().toLowerCase();
  if (!v) return '';
  if (LEVELS.indexOf(v) >= 0) return v;
  if (/^\d{1,3}$/.test(v)) return v;
  throw new Error('Bad amount: ' + level);
}

function logStock(o) {
  stockSheet();
  appendObj(TABS.stock, {
    at: nowStamp(),
    item_id: o.item_id || '',
    level: o.level,
    expires: o.expires ? "'" + o.expires : '',
    who: o.who || '',
    source: o.source || 'list',
    list_id: o.list_id || '',
  });
}

function listNote(row, text) {
  return row.note ? row.note + '; ' + text : text;
}

// "We have it": nothing bought. The row is done (status have) and the sighting is logged.
const HAVE_TEXT = { plenty: 'plenty', some: 'some', low: 'a little' };
function listHave(req) {
  const row = readTab(TABS.list).find((r) => r.id === req.id);
  if (!row) throw new Error('List row not found');
  const level = cleanLevel(req.level) || 'some';
  // A kid's "we have it" asks a parent first: the sighting is logged, the row stays until a parent agrees.
  if (isKid(req.by) && !req._approved) {
    logStock({ item_id: row.item_id, level: level, expires: req.expires, who: req.by, source: req._source || 'list', list_id: row.id });
    const review = readTab(TABS.review);
    const open = review.find((r) => r.type === 'have_check' && r.status === 'open' && String(r.detail).indexOf('(' + row.id + ')') >= 0);
    if (open) return { id: row.id, level: level, pending: open.id, already: true };
    ensureColumn(TABS.review, 'asked_by');
    const id = nextId(review, 'id', 'r', 3);
    appendObj(TABS.review, {
      id: id, created: nowStamp(), type: 'have_check', status: 'open', audience: 'parents', asked_by: req.by,
      detail: req.by + ' says we have ' + (HAVE_TEXT[level] || level) + ' of ' + row.name + ' at home. Take it off the List? (' + row.id + ') Options: Yes, take it off; No, keep it',
    });
    return { id: row.id, level: level, pending: id };
  }
  setFields(TABS.list, row._row, Object.assign({ status: 'have', hold_until: '', note: listNote(row, 'had ' + level + ' (' + (req.by || '?') + ')'), updated_at: nowStamp() },
    row.status === 'carted' ? cartOutFields(row, req.by) : {}));
  if (!req._approved) logStock({ item_id: row.item_id, level: level, expires: req.expires, who: req.by, source: 'list', list_id: row.id }); // a kid's was logged when they said it
  return { id: row.id, level: level };
}

// "Next run": keep it on the list but hide it until hold_until (default a week out).
function listHold(req) {
  const row = readTab(TABS.list).find((r) => r.id === req.id);
  if (!row) throw new Error('List row not found');
  const d = new Date();
  d.setDate(d.getDate() + (Number(req.days) || HOLD_DAYS));
  const until = req.until || isoDate(d);
  const level = cleanLevel(req.level);
  const f = { hold_until: "'" + until, updated_at: nowStamp() };
  if (level) f.note = listNote(row, 'had ' + level + ' (' + (req.by || '?') + ')');
  setFields(TABS.list, row._row, f);
  if (level) logStock({ item_id: row.item_id, level: level, who: req.by, source: 'list', list_id: row.id });
  return { id: row.id, hold_until: until };
}

// History for one item (the app's item screen): purchases, "at home" sightings, answered questions.
function itemInfo(req) {
  const id = String(req.item_id || '');
  if (!id) throw new Error('Missing item');
  const purchases = readTab(TABS.receipts)
    .filter((r) => r.item_id === id)
    .map((r) => ({ date: String(r.date).slice(0, 10), store: r.store, price: r.price, qty: r.qty }))
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 6);
  const stock = tab(TABS.stock)
    ? readTab(TABS.stock).filter((s) => s.item_id === id).slice(-4).reverse()
      .map((s) => ({ at: String(s.at).slice(0, 10), level: String(s.level), who: s.who || '' }))
    : [];
  const tag = '(' + id + ')';
  const answers = readTab(TABS.review)
    .filter((r) => String(r.detail).indexOf(tag) >= 0 && String(r.answer || '').trim() && String(r.answer).indexOf('skip') !== 0)
    .slice(-5).reverse()
    .map((r) => ({ q: String(r.detail).replace(/\s*Options:[\s\S]*$/, '').replace(/\s*\(i\d{3,}\)/g, ''), answer: String(r.answer) }));
  return { item_id: id, purchases: purchases, stock: stock, answers: answers, products: itemProducts(id) };
}

// "We have some" from the item screen when it isn't on the List: just log the sighting.
function stockLogAction(req) {
  // api 73: "🗑 We tossed some" from the item screen.
  if (String(req.level || '').toLowerCase() === 'waste') {
    if (!req.item_id) throw new Error('Missing item');
    logStock({ item_id: req.item_id, level: 'waste', who: req.by, source: 'tossed' });
    return { item_id: req.item_id, level: 'waste' };
  }
  // api 83 (Joni, Dec 6): "🔓 Opened today". Logged as level opened; with Items open_days the Stock row carries
  // expires = today + open_days, so Use soon counts from the day it was opened.
  if (String(req.level || '').toLowerCase() === 'opened') {
    const it = readTab(TABS.items).find((i) => i.id === req.item_id);
    if (!it) throw new Error('Missing item');
    const days = parseInt(it.open_days, 10);
    const expires = days > 0 ? addDays(isoDate(new Date()), days) : '';
    logStock({ item_id: it.id, level: 'opened', expires: expires, who: req.by, source: 'opened' });
    return { item_id: it.id, level: 'opened', expires: expires };
  }
  const level = cleanLevel(req.level);
  if (!req.item_id || !level) throw new Error('Missing item or amount');
  logStock({ item_id: req.item_id, level: level, who: req.by, source: req.list_id ? 'list' : 'shop', list_id: req.list_id || '' });
  const out = { item_id: req.item_id, level: level };
  // api 83 (Joni, Dec 7: paper plates ran out though she'd marked them low on Nov 19): A little or Out from the item
  // screen puts the item on the List (a kid's becomes a request). Missions already did this; the item screen didn't.
  if ((level === 'low' || level === 'out') && !req.list_id) {
    const it = readTab(TABS.items).find((i) => i.id === req.item_id);
    const active = readTab(TABS.list).some((r) => r.item_id === req.item_id && ACTIVE.indexOf(r.status) >= 0);
    if (it && it.status !== 'Drop' && !active && !isDeliveryItem(it)) {
      const res = addToList({ item_id: it.id, by: req.by, _noPoints: true, note: (level === 'low' ? 'A little left' : 'Out') + ' at home (' + (req.by || '?') + ')' });
      if (res && res.id) out.added = res.id;
    }
  }
  return out;
}

function requestOrder(req) {
  const s = readTab(TABS.settings).find((r) => r.key === 'order_requested');
  const value = req.store ? req.store + ' requested by ' + req.by + ' at ' + nowStamp() : '';
  if (s) setFields(TABS.settings, s._row, { value: value });
  else appendObj(TABS.settings, { key: 'order_requested', value: value });
  return { order_requested: value };
}

/* ---------------------------------------------------------------- use soon (api 22) */

const dayOf = (v) => stampOf(v).slice(0, 10);

// Perishables near their last good day, for the strip at the top of the List.
// [{ item_id, name, group, bought, use_by, left }] sorted soonest first; `left` < 0 = past it.
function useSoonList(today, items, list, stockRows, onList) {
  const boughtOn = {}; // item_id -> newest List "bought" day
  list.forEach((r) => {
    if (r.status === 'bought' && r.item_id && r.updated_at) {
      const d = dayOf(r.updated_at);
      if (!boughtOn[r.item_id] || d > boughtOn[r.item_id]) boughtOn[r.item_id] = d;
    }
  });
  const byItem = {};
  stockRows.forEach((s) => { if (s.item_id) (byItem[s.item_id] = byItem[s.item_id] || []).push(s); });
  const out = [];
  items.forEach((it) => {
    const shelf = parseInt(it.shelf_days, 10);
    if (it.status === 'Drop') return;
    const rows = byItem[it.id] || [];
    // api 83: an "Opened" sighting (with open_days) counts from the day it was opened, even with no shelf_days,
    // and even while more of it is on the List (the open one is still in the fridge).
    let bought = it.last_bought ? dayOf(it.last_bought) : '';
    if (boughtOn[it.id] && boughtOn[it.id] > bought) bought = boughtOn[it.id];
    let opened = '';
    rows.forEach((s) => { if (String(s.level).toLowerCase() === 'opened' && s.expires) { const d = dayOf(s.at); if (d > opened && (!bought || d >= bought)) opened = d; } });
    if (!(shelf > 0) && !opened) return;
    if (onList[it.id] && !opened) return;
    if (opened) bought = opened; // what's open now is what matters
    if (!bought) return;
    let useBy = shelf > 0 ? addDays(bought, shelf) : '';
    let gone = false;
    rows.forEach((s) => {
      const at = dayOf(s.at), lvl = String(s.level).toLowerCase(), mine = String(s.source) === 'usesoon';
      // Used up / tossed after we bought it (a use-soon tap on the buying day counts too).
      if ((lvl === 'out' || lvl === 'waste') && (at > bought || (mine && at >= bought))) gone = true;
      const exp = s.expires ? dayOf(s.expires) : '';
      if (exp && at >= bought && /^\d{4}-\d\d-\d\d$/.test(exp)) useBy = exp; // Opened / Still good / a printed date: the newest wins
    });
    if (gone || !useBy) return;
    const left = daysBetween(today, useBy);
    if (left > USE_SOON_AHEAD || left < -USE_SOON_DROP) return;
    const row = { item_id: it.id, name: it.name, group: it.group || '', bought: bought, use_by: useBy, left: left };
    if (opened && opened === bought) row.opened = opened;
    out.push(row);
  });
  return out.sort((a, b) => a.left - b.left || (a.name < b.name ? -1 : 1));
}

// Used it / Tossed it / Still good on the Use soon strip.
function useSoonAction(req) {
  const level = USE_SOON_ACTS[String(req.what || '')];
  const it = readTab(TABS.items).find((i) => i.id === req.item_id);
  if (!level || !it) throw new Error('Missing item or answer');
  const today = isoDate(new Date());
  const expires = req.what === 'good' ? addDays(today, Number(req.days) > 0 ? Number(req.days) : USE_SOON_SNOOZE) : '';
  logStock({ item_id: it.id, level: level, expires: expires, who: req.by, source: 'usesoon' });
  return { item_id: it.id, what: req.what, expires: expires };
}

// Parents' card for anything tossed WASTE_TIMES+ times in WASTE_DAYS, once per WASTE_REASK_DAYS per item.
function makeWaste(today, review) {
  if (!tab(TABS.stock)) return [];
  const count = {};
  readTab(TABS.stock).forEach((s) => {
    if (String(s.level).toLowerCase() === 'waste' && s.item_id && daysBetween(dayOf(s.at), today) <= WASTE_DAYS) count[s.item_id] = (count[s.item_id] || 0) + 1;
  });
  const asked = {};
  review.forEach((r) => {
    if ((r.type !== 'waste' && r.type !== 'take') || !r.created || daysBetween(dayOf(r.created), today) > WASTE_REASK_DAYS) return;
    const m = String(r.detail).match(/\((i\d{3,})\)/); if (m) asked[m[1]] = true;
  });
  const items = {};
  readTab(TABS.items).forEach((i) => (items[i.id] = i));
  return Object.keys(count).filter((id) => count[id] >= WASTE_TIMES && !asked[id] && items[id]).slice(0, 2).map((id) => {
    review.push({ type: 'waste', status: 'open', created: today, detail: '(' + id + ')' });
    return { type: 'waste', audience: 'parents', detail: 'We’ve tossed ' + items[id].name + ' ' + count[id] + ' times lately. Buy less? (' + id + ') Options: ' + WASTE_OPTIONS };
  });
}

/* ---------------------------------------------------------------- can't go in a cart (api 74) */

// Owner, Nov 21: "anything ... that we can't map to a shopping cart should be assessed". A needed List row whose item
// has no Products row at any store (typed as something new, like a dessert pick "brownies and whipped cream") has
// nothing a cart build can add. One parents' card per row, up to UNMAPPED_PER_DAY a day, not re-asked for
// UNMAPPED_REASK_DAYS. Delivery items (Wildgrain) and Drop items are left alone.
const UNMAPPED_PER_DAY = 3;
const UNMAPPED_REASK_DAYS = 14;
const UNMAPPED_OPTIONS = 'Take it off; Leave it';
function makeUnmapped(today, review) {
  if (!tab(TABS.products)) return [];
  const sold = {};
  readTab(TABS.products).forEach((p) => { if (p.item_id) sold[p.item_id] = true; });
  const items = {};
  readTab(TABS.items).forEach((i) => (items[i.id] = i));
  const asked = {};
  review.forEach((r) => {
    if (r.type !== 'unmapped') return;
    if (r.status === 'open' || (r.created && daysBetween(dayOf(r.created), today) <= UNMAPPED_REASK_DAYS)) {
      const m = String(r.detail).match(LIST_ID_RE); if (m) asked[m[1]] = true;
    }
  });
  return readTab(TABS.list).filter((x) => x.status === 'needed' && x.item_id && !sold[x.item_id] && !asked[x.id] &&
    items[x.item_id] && items[x.item_id].status !== 'Drop' && !isDeliveryItem(items[x.item_id]))
    .slice(0, UNMAPPED_PER_DAY).map((x) => {
      review.push({ type: 'unmapped', status: 'open', created: today, detail: '(' + x.id + ')' });
      return { type: 'unmapped', audience: 'parents', asked_by: 'Poppy',
        detail: '🛒 No store sells “' + String(x.name).replace(/[;?()]/g, '') + '” as one thing, so it can’t go in a cart. Type what to buy (commas for 2+ things, like: brownie mix, whipped cream), or take it off. (' + x.item_id + ') (' + x.id + ') Options: ' + UNMAPPED_OPTIONS };
    });
}
// One typed part ("whipped cream") → a catalog item: exact name, then an alias, then the only item whose name has
// every word (plural s ignored). Never the unmapped item itself. null when unsure.
function matchItemText(items, text, skipId) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return null;
  const pool = items.filter((i) => i.id !== skipId && i.status !== 'Drop');
  const exact = pool.find((i) => String(i.name).toLowerCase() === t);
  if (exact) return exact;
  const alias = pool.find((i) => String(i.aliases || '').toLowerCase().split(';').map((a) => a.trim()).indexOf(t) >= 0);
  if (alias) return alias;
  const stem = (w) => w.replace(/(es|s)$/, '');
  const words = t.split(/[^a-z0-9']+/).filter(String).map(stem);
  const hits = pool.filter((i) => { const n = String(i.name).toLowerCase().split(/[^a-z0-9']+/).filter(String).map(stem); return words.every((w) => n.indexOf(w) >= 0); });
  return hits.length === 1 ? hits[0] : null;
}
function unmappedAnswer(r, answer, who) {
  const id = (String(r.detail).match(LIST_ID_RE) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim();
  if (!id || !a || /^(skip|leave it|later)$/i.test(a)) return null;
  const row = readTab(TABS.list).find((x) => x.id === id);
  if (!row || ACTIVE.indexOf(row.status) < 0) return { list: id, already: true };
  const stamp = nowStamp();
  if (/^take it off$/i.test(a)) {
    setFields(TABS.list, row._row, { status: 'skipped', updated_at: stamp, note: listNote(row, 'taken off: no store sells it as one thing (' + who + ')') });
    return { list: id, status: 'skipped' };
  }
  const items = readTab(TABS.items);
  const parts = a.split(/\s*(?:,|;|\+|&|\band\b)\s*/i).map((x) => x.trim()).filter(String);
  const found = parts.map((x) => matchItemText(items, x, row.item_id));
  if (!parts.length || found.some((x) => !x)) return { list: id, unmatched: parts.filter((x, k) => !found[k]) }; // Claude reads it
  const names = found.map((i) => i.name);
  setFields(TABS.list, row._row, { status: 'skipped', updated_at: stamp, note: listNote(row, 'split into ' + names.join(' + ') + ' (' + who + ')') });
  // Added as the parent who answered (so a kid's dessert pick doesn't turn back into a request), asked for by the same people.
  const added = found.map((i) => addToList({ item_id: i.id, by: who, qty: row.qty, note: row.note, meal_id: row.meal_id, anyway: true, _noPoints: true }));
  const fresh = readTab(TABS.list);
  added.forEach((x) => {
    const nr = x && x.id && !x.merged ? fresh.find((y) => y.id === x.id) : null;
    if (nr && row.wanted_by) setFields(TABS.list, nr._row, { wanted_by: row.wanted_by });
  });
  const old = items.find((i) => i.id === row.item_id);
  if (old && old.status !== 'Drop') setFields(TABS.items, old._row, { status: 'Drop', notes: (old.notes ? old.notes + '. ' : '') + 'Two or more things: ' + found.map((i) => i.name + ' (' + i.id + ')').join(' + ') + ' (' + who + ', ' + isoDate(new Date()) + ')' });
  return { list: id, split: found.map((i) => i.id), rows: added.map((x) => x && x.id) };
}

/* ---------------------------------------------------------------- school lunches (api 78) */

function lunchSheet() {
  let sh = tab(TABS.lunches);
  if (!sh) { sh = SpreadsheetApp.getActive().insertSheet(TABS.lunches); sh.appendRow(LUNCH_HEAD); sh.setFrozenRows(1); }
  return sh;
}

function kidNames() {
  return String(settingsMap().kids || '').split(',').map((x) => x.trim()).filter(String);
}

// {date: {kid: choice}}, newest row per date + kid, blanks dropped.
function lunchesState(today) {
  if (!tab(TABS.lunches)) return {};
  const out = {};
  readTab(TABS.lunches).forEach((r) => {
    const d = String(r.date || '').replace(/^'/, '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    const gap = daysBetween(today, d);
    if (gap < -LUNCH_DAYS_BACK || gap > LUNCH_DAYS_AHEAD) return;
    (out[d] = out[d] || {})[String(r.who)] = String(r.choice || '');
  });
  Object.keys(out).forEach((d) => {
    Object.keys(out[d]).forEach((k) => { if (!out[d][k]) delete out[d][k]; });
    if (!Object.keys(out[d]).length) delete out[d];
  });
  return out;
}

// Settings school_menus: "CODE|School name|menu link; CODE2|…" → {CODE: {name, url}}.
function schoolMenus(settings) {
  const out = {};
  String((settings || {}).school_menus || '').split(';').forEach((part) => {
    const bits = part.split('|').map((x) => x.trim());
    if (bits[0]) out[bits[0].toUpperCase()] = { name: bits[1] || bits[0], url: bits[2] || '' };
  });
  return out;
}

// Settings lunch_schools: "Kid=CODE; Kid2=CODE2" → {Kid: {code, name}} for kids only.
function lunchSchools(settings) {
  const kids = String((settings || {}).kids || '').split(',').map((x) => x.trim()).filter(String);
  const menus = schoolMenus(settings);
  const out = {};
  String((settings || {}).lunch_schools || '').split(/[;,]/).forEach((part) => {
    const m = part.split('=').map((x) => x.trim());
    const kid = kids.find((k) => k.toLowerCase() === String(m[0] || '').toLowerCase());
    const code = String(m[1] || '').toUpperCase();
    if (kid && code) out[kid] = { code: code, name: (menus[code] || {}).name || code };
  });
  return out;
}

// {date: {CODE: {entree, sides, note}}} from the School Menu tab, yesterday through LUNCH_DAYS_AHEAD; newest row wins.
function schoolMenuState(today) {
  if (!tab(TABS.schoolMenu)) return {};
  const out = {};
  readTab(TABS.schoolMenu).forEach((r) => {
    const d = String(r.date || '').replace(/^'/, '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    const gap = daysBetween(today, d);
    if (gap < -1 || gap > LUNCH_DAYS_AHEAD) return;
    const code = String(r.school || '').trim().toUpperCase();
    if (!code) return;
    const prev = (out[d] = out[d] || {})[code];
    // api 80: a day is off if ANY row for it says no school (the school calendar's rows win over a later menu row).
    const off = (prev && prev.off) || NO_SCHOOL_RE.test(String(r.note || ''));
    out[d][code] = { entree: String(r.entree || ''), sides: String(r.sides || ''), note: String(r.note || '') || (prev && prev.off ? prev.note : ''), off: off };
  });
  return out;
}

// api 81: add or remove an item from a kid's packed lunch (Items lunch_for, names separated by ";").
function setLunchKit(req) {
  const kids = kidNames();
  const who = kids.find((k) => k.toLowerCase() === String(req.who || '').trim().toLowerCase());
  if (!who) throw new Error('Packed lunches are for ' + (kids.join(' and ') || 'the kids'));
  if (isKid(req.by) && String(req.by).trim().toLowerCase() !== who.toLowerCase()) throw new Error('You can only change your own lunch');
  ensureColumn(TABS.items, 'lunch_for');
  const item = readTab(TABS.items).find((it) => it.id === req.item_id);
  if (!item) throw new Error('Item not found');
  const names = String(item.lunch_for || '').split(';').map((x) => x.trim()).filter(String).filter((x) => x.toLowerCase() !== who.toLowerCase());
  if (req.on !== false && req.on !== 'false' && req.on !== 0) names.push(who);
  const v = kids.filter((k) => names.some((n) => n.toLowerCase() === k.toLowerCase())).join(';');
  setFields(TABS.items, item._row, { lunch_for: v });
  return { item_id: item.id, lunch_for: v };
}

function setLunches(req) {
  const kids = kidNames();
  const who = kids.find((k) => k.toLowerCase() === String(req.who || '').trim().toLowerCase());
  if (!who) throw new Error('Lunches are for ' + (kids.join(' and ') || 'the kids'));
  if (isKid(req.by) && String(req.by).trim().toLowerCase() !== who.toLowerCase()) throw new Error('You can only choose your own lunches');
  const days = Array.isArray(req.days) ? req.days : [{ date: req.date, choice: req.choice }];
  if (!days.length || days.length > 14) throw new Error('Pick up to two weeks at a time');
  lunchSheet();
  const now = lunchesState(isoDate(new Date()));
  const changed = [];
  days.forEach((x) => {
    const date = String((x && x.date) || '').slice(0, 10);
    const choice = String((x && x.choice) || '').toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Lunch needs a date');
    if (LUNCH_CHOICES.indexOf(choice) < 0) throw new Error('Pack, buy or no school');
    if (((now[date] || {})[who] || '') === choice) return; // no change, no row
    appendObj(TABS.lunches, { date: "'" + date, who: who, choice: choice, by: req.by || '', at: nowStamp() });
    changed.push(date);
  });
  return { who: who, changed: changed };
}

/* ---------------------------------------------------------------- cart jobs (api 12) */

function jobsSheet() {
  let sh = tab(TABS.jobs);
  if (!sh) { sh = SpreadsheetApp.getActive().insertSheet(TABS.jobs); sh.appendRow(JOBS_HEAD); sh.setFrozenRows(1); }
  return sh;
}

// Parents only. One open job per store + kind: asking again returns the one already waiting.
function addCartJob(req) {
  if (!req._system && isKid(req.by)) throw new Error('Ask a parent to do this');
  const store = String(req.store || '').toUpperCase();
  const kind = String(req.kind || 'build').toLowerCase();
  const allStores = kind === 'signin' || kind === 'all';
  if (allStores ? store !== 'ALL' : JOB_STORES.indexOf(store) < 0) throw new Error('Unknown store');
  if (JOB_KINDS.indexOf(kind) < 0) throw new Error('Unknown job');
  // api 84 (owner, Dec 11: 32 of 62 cart jobs since Dec 1 failed, most on Amazon / Whole Foods): no job for a store
  // Settings stores_ok marks blocked. The runner's daily sign-in check still tests the site and clears it (and queues
  // a WF check) when it opens again.
  const blocked = storesOk(settingsMap().stores_ok);
  if (!allStores && blocked[store] === 'blocked') return { blocked: true, store: store };
  jobsSheet();
  const rows = readTab(TABS.jobs);
  // A line-level change (_system) made while that store's job is already running may come after the runner read the
  // List, so it gets a fresh queued job instead of riding on the running one (api 34).
  const open = rows.find((r) => r.store === store && r.kind === kind && JOB_OPEN.indexOf(String(r.status)) >= 0 &&
    !(req._system && String(r.status) === 'running'));
  if (open) return { id: open.id, already: true };
  const id = nextId(rows, 'id', 'c', 3);
  appendObj(TABS.jobs, { id: id, at: nowStamp(), by: req.by || '', store: store, kind: kind, status: 'queued' });
  // api 49: Check all stores = the sign-in check plus a fresh read of every cart.
  const checks = [];
  if (allStores && !req._system) {
    JOB_STORES.filter((st) => blocked[st] !== 'blocked').forEach((st) => {
      const r = addCartJob({ by: req.by, store: st, kind: 'check', _system: true });
      if (r && r.id) checks.push(r.id);
    });
  }
  return checks.length ? { id: id, checks: checks } : { id: id };
}

function cancelCartJob(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to do this');
  if (!tab(TABS.jobs)) throw new Error('No such job');
  const row = readTab(TABS.jobs).find((r) => r.id === req.id);
  if (!row) throw new Error('No such job');
  if (String(row.status) === 'running') throw new Error('Claude is already working on it');
  if (JOB_OPEN.indexOf(String(row.status)) < 0) return { id: row.id, status: row.status };
  setFields(TABS.jobs, row._row, { status: 'cancelled', finished_at: nowStamp(), notes: 'Cancelled by ' + (req.by || 'someone') });
  return { id: row.id, status: 'cancelled' };
}

/* ---------------------------------------------------------------- carts by line (api 25) */
// List rows carry the cart they should be in: cart_want = a store code (put it there, or move it there from
// another cart) or 'out' (take it out of the cart it's in). The cart runner does it, then clears cart_want and
// sets status / cart / cart_at, or leaves a reason in cart_note when it couldn't. cart_by = who asked.
const CART_COLS = ['cart', 'cart_at', 'cart_want', 'cart_by', 'cart_note'];
function ensureCartCols() { CART_COLS.forEach((c) => ensureColumn(TABS.list, c)); }

// api 88: a store Claude can't open right now (Settings stores_ok says blocked).
function storeBlocked(st) { return storesOk(settingsMap().stores_ok)[st] === 'blocked'; }

// Fields that send a carted row's line out of its store cart, and queue that store's job.
function cartOutFields(row, by) {
  const st = String(row.cart || '');
  if (JOB_STORES.indexOf(st) < 0) return {};
  ensureCartCols();
  // api 88: nobody but a person can reach a blocked store's cart, so the row just leaves the cart in Poppy.
  if (storeBlocked(st)) return { cart: '', cart_at: '', cart_want: '', cart_note: '' };
  addCartJob({ store: st, kind: 'build', by: by || 'Poppy', _system: true });
  return { cart_want: 'out', cart_by: by || '', cart_note: '' };
}

// api 34: a carted row's qty changed (by a parent). cart_want = the cart it's already in means "set that line's
// qty to the row's qty"; queue that store's build. Skips rows on their way out or moving (that job handles them).
function cartQtyFields(row, qty, by) {
  const st = String(row.cart || '');
  if (row.status !== 'carted' || isKid(by) || JOB_STORES.indexOf(st) < 0) return {};
  if (!(Number(qty) >= 1) || Number(qty) === (Number(row.qty) || 1)) return {};
  if (row.cart_want && String(row.cart_want) !== st) return {};
  ensureCartCols();
  addCartJob({ store: st, kind: 'build', by: by || 'Poppy', _system: true });
  return { cart_want: st, cart_by: by || '', cart_note: '' };
}

// ---------- Best price (api 40, Nov 4, owner) ----------
// "Any store, best price" items (Items best_price = Y): owner decides case by case, once he can see every store's
// price side by side. Compared only like items (not `alt`), priced in the last BEST_FRESH_DAYS, in the same unit
// as the usual store's product. One parents' ⚖ card per List row, never re-asked for that row.
function bestPriceFor(row, item, prods) {
  const base = row.store && row.store !== 'Either' ? row.store : item.store;
  const today = isoDate(new Date());
  const ok = (p) => p && p.match !== 'alt' && Number(p.unit_price) > 0 && p.unit && p.price_at && daysBetween(p.price_at, today) <= BEST_FRESH_DAYS;
  const b = ok(prods[base]) ? Object.assign({ store: base }, prods[base]) : null;
  if (!b) return null;
  const all = JOB_STORES.filter((k) => ok(prods[k]) && prods[k].unit === b.unit).map((k) => Object.assign({ store: k }, prods[k]))
    .sort((x, y) => Number(x.unit_price) - Number(y.unit_price));
  const c = all[0];
  if (!c || c.store === base) return null;
  const amount = Number(b.price) > 0 ? Number(b.price) / Number(b.unit_price) : 1;
  const qty = Number(row.qty) || 1;
  const save = (Number(b.unit_price) - Number(c.unit_price)) * amount * qty;
  const pct = (Number(b.unit_price) - Number(c.unit_price)) / Number(b.unit_price);
  if (pct < BEST_MIN_PCT || save < BEST_MIN_SAVE) return null;
  return { base: base, all: all, save: save, qty: qty };
}
function bestPriceCard(row, item, prods) {
  const x = bestPriceFor(row, item, prods);
  if (!x) return null;
  const sizeDiffers = x.all.some((p) => String(p.size) !== String(x.all[0].size));
  const line = x.all.map((p) => STORE_NAMES[p.store] + ' $' + Number(p.price).toFixed(2) + (sizeDiffers && p.size ? ' (' + p.size + ')' : '') +
    (p.store === x.base ? ' (usual)' : '') + (p.sale ? ' on sale' : '')).join(' · ');
  return { type: 'bestprice', audience: 'parents',
    detail: '💲 ' + row.name + (x.qty > 1 ? ' ×' + x.qty : '') + ' is cheaper at ' + STORE_NAMES[x.all[0].store] + ': ' + line +
      '. About $' + x.save.toFixed(2) + ' less' + (x.qty > 1 ? ' for ' + x.qty : '') + '. Which cart? (' + row.id + ') (' + item.id + ') Options: ' +
      x.all.map((p) => STORE_NAMES[p.store] + ' cart').join('; ') };
}
// Rows already asked about (any status): one card per List row.
function bestAsked(review) {
  const asked = {};
  review.forEach((r) => { if (r.type === 'bestprice') { const m = String(r.detail).match(LIST_ID_RE); if (m) asked[m[1]] = true; } });
  return asked;
}
function makeBestPrice(review, onlyId) {
  const items = readTab(TABS.items);
  if (!items.length || !('best_price' in items[0])) return [];
  const best = {};
  items.forEach((i) => { if (/^y/i.test(String(i.best_price || ''))) best[i.id] = i; });
  if (!Object.keys(best).length) return [];
  const asked = bestAsked(review);
  const prods = productsMap();
  const today = isoDate(new Date());
  return readTab(TABS.list).filter((r) => (onlyId ? r.id === onlyId : true) && r.status === 'needed' && best[r.item_id] && !asked[r.id] &&
    !(r.hold_until && String(r.hold_until).slice(0, 10) > today) && !r.cart_want)
    .map((r) => bestPriceCard(r, best[r.item_id], prods[r.item_id] || {})).filter(Boolean);
}
function addBestPriceCards(rowId) {
  const review = readTab(TABS.review);
  const cards = makeBestPrice(review, rowId);
  let n = nextIdNum(review);
  cards.forEach((o) => appendObj(TABS.review, Object.assign({ id: 'r' + String(n++).padStart(3, '0'), created: nowStamp(), status: 'open', answer: '' }, o)));
}
// "<Store> cart" → the row moves to that store and goes into its cart (cart job queued). The usual store's cart
// when the row isn't carted yet puts it there too. A row no longer on the List is left alone.
function bestPriceAnswer(r, answer, who) {
  const id = (String(r.detail).match(LIST_ID_RE) || [])[1];
  const a = String(answer).replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase();
  if (!id || !a || a === 'skip') return null;
  const st = JOB_STORES.find((k) => a.indexOf(STORE_NAMES[k].toLowerCase()) === 0);
  if (!st) return null;
  const row = readTab(TABS.list).find((x) => x.id === id);
  if (!row || (row.status !== 'needed' && row.status !== 'carted')) return { list: id, already: true };
  if (String(row.store) !== st) setFields(TABS.list, row._row, { store: st, updated_at: nowStamp() });
  let pushed = 0;
  try { pushed = cartPush({ rows: [{ id: id, store: st }], by: who }).done; } catch (e) { /* the row still moved stores */ }
  return { list: id, store: st, pushed: pushed };
}

// {rows: [{id, store}]}: put each row in that store's cart. Returns { done: n, stores: {GE: n}, skipped: [ids] }.
function cartPush(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to do this');
  const want = (req.rows || []).filter((x) => x && x.id);
  if (!want.length) throw new Error('Nothing to put in a cart');
  ensureCartCols();
  const list = readTab(TABS.list);
  const today = isoDate(new Date());
  const stores = {};
  const skipped = [];
  const stamp = nowStamp();
  want.forEach((x) => {
    const st = String(x.store || '').toUpperCase();
    const row = list.find((r) => r.id === x.id);
    if (!row || JOB_STORES.indexOf(st) < 0 || (row.status !== 'needed' && row.status !== 'carted') || String(row.hold_until || '').slice(0, 10) > today) { skipped.push(x.id); return; }
    if (row.status === 'carted' && String(row.cart) === st) {
      // Already in that cart: this cancels a pending removal or move, if any (a pending qty change stays).
      if (row.cart_want && String(row.cart_want) !== st) setFields(TABS.list, row._row, { cart_want: '', cart_note: '', updated_at: stamp });
      return;
    }
    setFields(TABS.list, row._row, { cart_want: st, cart_by: req.by || '', cart_note: '', updated_at: stamp });
    stores[st] = (stores[st] || 0) + 1;
  });
  Object.keys(stores).forEach((st) => addCartJob({ store: st, kind: 'build', by: req.by, _system: true }));
  return { done: Object.keys(stores).reduce((t, k) => t + stores[k], 0), stores: stores, skipped: skipped };
}

// {ids}: take rows out of their cart (they stay on the List as needed), or cancel a push that hasn't run yet.
function cartRemove(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to do this');
  ensureCartCols();
  const ids = (req.ids || (req.id ? [req.id] : [])).map(String);
  const list = readTab(TABS.list);
  const stamp = nowStamp();
  let out = 0, cancelled = 0;
  ids.forEach((id) => {
    const row = list.find((r) => r.id === id);
    if (!row) return;
    if (row.status === 'carted' && storeBlocked(String(row.cart || ''))) {
      // api 88: added on the site by hand; taking it out of the cart in Poppy puts it back on the List.
      setFields(TABS.list, row._row, { status: 'needed', cart: '', cart_at: '', cart_want: '', cart_note: '', updated_at: stamp });
      out++;
    } else if (row.status === 'carted') {
      const f = cartOutFields(row, req.by);
      if (f.cart_want) { setFields(TABS.list, row._row, Object.assign(f, { updated_at: stamp })); out++; }
    } else if (row.cart_want || row.cart_note) {
      setFields(TABS.list, row._row, { cart_want: '', cart_note: '', updated_at: stamp });
      cancelled++;
    }
  });
  return { out: out, cancelled: cancelled };
}

// api 88 (owner, Dec 19): 🧺 Add on the site. While Claude can't open a store (stores_ok blocked), a parent adds
// Poppy's picks on the store's site by hand and ticks them here. on: true → carted at that store, no job (the
// "Did the order come?" card settles it like any cart); on: false → back to needed.
function siteCart(req) {
  if (isKid(req.by)) throw new Error('Ask a parent to do this');
  const st = String(req.store || '');
  if (JOB_STORES.indexOf(st) < 0) throw new Error('Unknown store');
  if (!storeBlocked(st)) throw new Error('Claude can reach this store, so use Put in carts');
  ensureCartCols();
  const ids = (req.ids || (req.id ? [req.id] : [])).map(String);
  const list = readTab(TABS.list);
  const stamp = nowStamp();
  let n = 0;
  ids.forEach((id) => {
    const row = list.find((r) => r.id === id);
    if (!row) return;
    if (req.on === false || req.on === 'false') {
      if (row.status !== 'carted' || String(row.cart) !== st) return;
      setFields(TABS.list, row._row, { status: 'needed', cart: '', cart_at: '', cart_want: '', cart_note: '', updated_at: stamp });
      n++;
      return;
    }
    if (row.status !== 'needed' && row.status !== 'carted') return;
    setFields(TABS.list, row._row, { status: 'carted', cart: st, cart_at: stamp, cart_want: '', cart_by: req.by || '', cart_note: '', updated_at: stamp });
    n++;
  });
  return { changed: n };
}

// api 24: what the cart watcher asks every minute. Read-only and small; no full state.
function scriptProp(k) { try { return String(PropertiesService.getScriptProperties().getProperty(k) || ''); } catch (e) { return ''; } }

// Settings stores_ok "GE=ok;WF=out;AMZ=blocked" → {GE: 'ok', WF: 'out', AMZ: 'blocked'} (api 42; blocked api 82).
function storesOk(v) {
  const out = {};
  String(v || '').split(/[;,]/).forEach((p) => {
    const m = p.trim().match(/^([A-Za-z]+)\s*=\s*([a-z]+)/);
    if (m && JOB_STORES.indexOf(m[1].toUpperCase()) >= 0) out[m[1].toUpperCase()] = m[2] === 'ok' ? 'ok' : m[2] === 'blocked' ? 'blocked' : 'out';
  });
  return out;
}

function openCartJobs(req) {
  // Heartbeat: the watcher calls this every minute while the home computer is on (no Sheet write; a Script Property).
  try {
    PropertiesService.getScriptProperties().setProperties({ watcher_seen: nowStamp(), watcher_chrome: req && String(req.chrome) === '0' ? '0' : '1' });
  } catch (e) { /* a heartbeat can be skipped */ }
  if (!tab(TABS.jobs)) return { jobs: [] };
  const jobs = readTab(TABS.jobs)
    .filter((r) => JOB_OPEN.indexOf(String(r.status)) >= 0)
    .map((r) => ({ id: r.id, at: String(r.at), store: r.store, kind: r.kind, status: String(r.status), started_at: String(r.started_at || '') }));
  return { jobs: jobs };
}

function recentCartJobs(today) {
  if (!tab(TABS.jobs)) return [];
  return readTab(TABS.jobs)
    .filter((r) => JOB_OPEN.indexOf(String(r.status)) >= 0 || daysBetween(String(r.at).slice(0, 10), today) <= JOB_SHOW_DAYS)
    .map((r) => ({ id: r.id, at: String(r.at), by: r.by, store: r.store, kind: r.kind, status: String(r.status),
      started_at: String(r.started_at || ''), finished_at: String(r.finished_at || ''), result: String(r.result || ''),
      subtotal: r.subtotal === '' || r.subtotal == null || isNaN(Number(r.subtotal)) ? '' : Number(r.subtotal), lines: r.lines === '' || r.lines == null ? '' : Number(r.lines) }))
    .reverse()
    .slice(0, 24);
}

/* ---------------------------------------------------------------- nightly + setup */

// Runs nightly: moves bought/skipped List rows older than 14 days to List Archive,
// and past Plan rows older than PLAN_KEEP_DAYS to Plan Archive.
function nightly() {
  withLock(() => {
    archivePlan();
    const sh = sheet(TABS.list);
    const list = readTab(TABS.list);
    const today = isoDate(new Date());
    let archive = tab('List Archive');
    if (!archive) {
      archive = SpreadsheetApp.getActive().insertSheet('List Archive');
      archive.appendRow(headers(TABS.list));
    }
    const head = headers(TABS.list);
    const old = list.filter(
      (r) => DONE.indexOf(r.status) >= 0 && r.updated_at && daysBetween(String(r.updated_at).slice(0, 10), today) > 14
    );
    old
      .sort((a, b) => b._row - a._row)
      .forEach((r) => {
        archive.appendRow(head.map((h) => r[h]));
        sh.deleteRow(r._row);
      });
  });
}

function archivePlan() {
  const sh = sheet(TABS.plan);
  const head = headers(TABS.plan);
  const today = isoDate(new Date());
  let archive = tab('Plan Archive');
  if (!archive) {
    archive = SpreadsheetApp.getActive().insertSheet('Plan Archive');
    archive.appendRow(head);
  } else if (archive.getLastColumn() < head.length) {
    archive.getRange(1, 1, 1, head.length).setValues([head]); // new Plan columns (slot, note) reach the archive too
  }
  readTab(TABS.plan)
    .filter((p) => planDate(p) && daysBetween(planDate(p), today) > PLAN_KEEP_DAYS)
    .sort((a, b) => b._row - a._row)
    .forEach((p) => {
      archive.appendRow(head.map((h) => (h === 'date' ? "'" + planDate(p) : h === 'week_of' ? "'" + String(p.week_of) : p[h])));
      sh.deleteRow(p._row);
    });
}

function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'nightly')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('nightly').timeBased().everyDays(1).atHour(3).create();
  const pass = PropertiesService.getScriptProperties().getProperty('FAMILY_PASSCODE');
  Logger.log(pass ? 'Setup done. Passcode is set.' : 'Setup done. Now add FAMILY_PASSCODE in Project Settings → Script Properties.');
}

/* ---------------------------------------------------------------- 💭 pick a meal + 📊 Poppy's take (api 73) */

// The week (its Monday, yyyy-mm-dd) a suggest card is about.
function suggestWeek(r) { return (String(r.detail || '').match(/\((\d{4}-\d\d-\d\d)\)/) || [])[1] || ''; }
function shortMD(iso) { return DAY_NAMES[new Date(iso + 'T12:00:00').getDay()] + ' ' + Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8, 10)); }
// Breakfast and dinner, as far as kid_suggest_slots allows (Joni, f017); else whatever it allows.
function nudgeSlots() {
  const ok = kidSuggestSlots();
  const bd = ok.filter((x) => x === 'breakfast' || x === 'dinner');
  return bd.length ? bd : ok;
}

// Thursday: each kid gets "pick a breakfast or dinner for next week". Monday: a kid who hasn't picked for this week
// (and didn't say Not this week) gets "Still time"; her Thursday card closes. Only when open spots exist.
/* ---------------------------------------------------------------- 🗓 Sunday digest (api 86) */
// Owner, Dec 16: the family felt swamped by daily questions and stopped opening Poppy. Picked "Sunday digest": one short
// card each Sunday morning that shows the week ahead (Sun–Sat, like the Meals tab's This week) and takes a quick tap,
// in place of that day's questions. Settings `sunday_digest` = on (anything else = off). On a digest Sunday dailyCards
// makes no missions, "Did we get it?" cards, head-to-heads, 💭 Still love it? or Still eating? cards. Each card is
// worked out once, when the first app open of the Sunday makes the day's cards.
//   Parents: dinners planned / open, each girl's school lunches, the List. Options: Looks good; Plan dinners.
//   Kids: dinners, their own lunches, and one fun pick. Options: Pick a dinner / Pick my lunches (when there's one to
//   do); Looks good. The app opens the week or the lunch sheet; nothing changes on its own.
function digestOn(st) { return /^(on|yes|1|true)$/i.test(String((st || settingsMap()).sunday_digest || '').trim()); }
function digestDay(today, st) { return digestOn(st) && new Date(today + 'T12:00:00').getDay() === 0; }

// One dinner per night: {date: label} for planned nights ('' = open, 'away' while away).
function digestDinners(sun, plan, mealOf) {
  const out = {};
  for (let k = 0; k < 7; k++) {
    const d = addDays(sun, k);
    const p = plan.find((x) => planDate(x) === d && planSlot(x) === 'dinner' && !isLeftover(x) &&
      (x.meal_id || x.item_id || String(x.out || '').trim()));
    let label = '';
    if (p) {
      const out2 = String(p.out || '').trim().toLowerCase();
      label = p.meal_id && mealOf[p.meal_id] ? mealOf[p.meal_id].name : out2 === 'eatout' ? 'Eat out' : out2 === 'pickup' ? 'Pick-up' : p.item_id ? readItemName(p.item_id) : '';
      label = optionName(label);
    }
    if (!label && awayDay(d)) label = 'away';
    out[d] = label;
  }
  return out;
}

// A kid's school week (Mon–Fri after sun): [{date, kind: buy|pack|off|note|pick|unknown, text}].
function digestLunchDays(kid, sun, lunches, menu, schools) {
  const code = (schools[kid] || {}).code;
  const days = [];
  for (let k = 1; k <= 5; k++) {
    const d = addDays(sun, k);
    const m = code ? (menu[d] || {})[code] : null;
    const choice = ((lunches[d] || {})[kid] || '').toLowerCase();
    if (choice === 'off' || (m && m.off)) days.push({ date: d, kind: 'off' });
    else if (choice === 'buy' || choice === 'pack') days.push({ date: d, kind: choice, text: m && m.entree ? optionName(m.entree) : '' });
    else if (m && !m.entree && m.note) days.push({ date: d, kind: 'note', text: optionName(m.note) });
    else if (m && m.entree) days.push({ date: d, kind: 'pick', text: optionName(m.entree) });
    else days.push({ date: d, kind: 'unknown' });
  }
  return days;
}
const DG_DAY = (d) => DAY_NAMES[new Date(d + 'T12:00:00').getDay()];
function digestLunchLine(days, own) {
  const school = days.filter((x) => x.kind !== 'off' && x.kind !== 'unknown');
  if (!school.length) return days.every((x) => x.kind === 'off') ? 'no school this week' : own ? '' : 'no school menu posted yet';
  const pick = days.filter((x) => x.kind === 'pick').length;
  if (!own) {
    const buy = days.filter((x) => x.kind === 'buy').length, pack = days.filter((x) => x.kind === 'pack').length;
    const set = [buy ? buy + ' buy' : '', pack ? pack + ' pack' : ''].filter(String).join(', ');
    return pick ? pick + (pick === 1 ? ' day' : ' days') + ' to pick buy or pack' + (set ? ' (' + set + ' set)' : '') : 'all set' + (set ? ' (' + set + ')' : '');
  }
  const bits = school.map((x) => DG_DAY(x.date) + ' ' + (x.kind === 'pick' ? 'not picked yet' : x.kind === 'note' ? x.text.toLowerCase() : (x.kind === 'buy' ? 'buying' : 'packing') + (x.kind === 'buy' && x.text ? ' (' + x.text + ')' : '')));
  const off = days.filter((x) => x.kind === 'off').map((x) => DG_DAY(x.date));
  return bits.join(', ') + (off.length ? '. No school ' + (off.length > 2 ? off[0] + '–' + off[off.length - 1] : off.join(' and ')) + ' 🎉' : '');
}

function makeDigest(today, everyone, kids, review, plan, mealOf, st) {
  if (!digestDay(today, st)) return [];
  const sun = today, sat = addDays(today, 6);
  const head = '🗓 Your week: ' + shortMD(sun) + ' – ' + shortMD(sat);
  const dinners = digestDinners(sun, plan, mealOf);
  const dates = Object.keys(dinners).sort();
  const planned = dates.filter((d) => dinners[d] && dinners[d] !== 'away');
  const open = dates.filter((d) => !dinners[d]);
  const away = dates.filter((d) => dinners[d] === 'away');
  const plannedText = planned.map((d) => DG_DAY(d) + ' ' + dinners[d]).join(', ');
  const openText = open.map(DG_DAY).join(', ');
  const lunches = lunchesState(today), menu = schoolMenuState(today), schools = lunchSchools(st);
  const lunchKids = kids.filter((k) => schools[k]);
  const list = tab(TABS.list) ? readTab(TABS.list) : [];
  const held = (r) => r.hold_until && String(r.hold_until).slice(0, 10) > today;
  const needed = list.filter((r) => (r.status === 'needed' || r.status === 'carted') && !held(r)).length;
  const asked = list.filter((r) => r.status === 'requested').length;
  const carted = list.filter((r) => r.status === 'carted' && !held(r)).length;
  const out = [];
  everyone.forEach((who) => {
    if (review.some((r) => r.type === 'digest' && String(r.audience) === who && r.created && dayOf(r.created) === today)) return;
    const kid = kids.indexOf(who) >= 0;
    const lines = [head];
    const dn = '🍽 Dinners: ';
    if (!planned.length) lines.push(dn + (open.length ? 'none planned yet' + (kid ? '' : ' (open: ' + openText + ')') : 'away all week'));
    else lines.push(dn + plannedText + '.' + (open.length ? ' ' + open.length + (open.length === 1 ? ' night' : ' nights') + ' open' + (kid ? '' : ': ' + openText) + '.' : ' Every night is set.'));
    if (away.length) lines.push('🧳 Away: ' + away.map(DG_DAY).join(', '));
    const opts = [];
    if (kid) {
      if (schools[who]) {
        const days = digestLunchDays(who, sun, lunches, menu, schools);
        const ln = digestLunchLine(days, true);
        if (ln) lines.push('🎒 Your lunches: ' + ln);
        if (days.some((x) => x.kind === 'pick')) opts.push('Pick my lunches');
      }
      if (open.length) { lines.push('💭 Want to pick a dinner for an open night?'); opts.push('Pick a dinner'); }
      opts.push('Looks good');
    } else {
      if (lunchKids.length) lines.push('🎒 Lunches: ' + lunchKids.map((k) => k + ': ' + digestLunchLine(digestLunchDays(k, sun, lunches, menu, schools), false)).join('. '));
      if (needed || asked) lines.push('🛒 List: ' + (needed ? needed + (needed === 1 ? ' thing' : ' things') : 'nothing') + ' to buy' + (carted ? ' (' + carted + ' already in carts)' : '') + (asked ? ', ' + asked + (asked === 1 ? ' request' : ' requests') + ' from the kids to OK' : ''));
      opts.push('Looks good', open.length ? 'Plan dinners' : 'Change a dinner');
    }
    out.push({ type: 'digest', audience: who, asked_by: 'Poppy', detail: lines.join('\n') + '\nOptions: ' + opts.join('; ') });
  });
  return out;
}

/* ---------------------------------------------------------------- 🤝 plan the week together + 🗳 dinner vote (api 87) */
// Owner, Dec 16: "is there a way that I can do [Set the week] with [the other parent] through the app and not having to just sit down
// with her in person?" and "Go with 1 and 2. Also participating in these should earn points somehow."
//   🤝 Plan the week together (Settings team_week = on): a parent taps "Plan this week with …" on Poppy's game plan.
//   A Team Weeks row holds the round: the 7 days from that day, every parent as a member, who has said Looks good.
//   The other parent gets a week_plan card (the week's dinners; Looks good / Change a night). A member changing a
//   dinner in that week counts as their Looks good and sends everyone else a card with the change. Once every member
//   has said Looks good the week is set; the round ends after its 7 days.
//   🗳 Family dinner vote (Settings dinner_vote = on; it is "kid dinner night" too): Thursdays each kid gets a
//   dinner_vote card for one open dinner next week with 3 meals to pick from, due Sunday 8 pm. When every kid has voted,
//   or at the first app open after it's due, the most votes wins and goes on the plan (planned_by Poppy, asked_by the
//   kids who picked it). Ties go to the meal the kids rate higher, then the one we've had least lately. A parent
//   planning that night first closes the vote. While it's on, the Thursday / Monday 💭 Pick a meal card doesn't go out.
//   Points (Settings team_points = on; off until the owner says go): the 🤝 / 🗳 rules in POINT_RULES (group team).
//   Off, these cards score like any card (1) and nothing goes in the ledger.
const TEAM_HEAD = ['id', 'start', 'by', 'members', 'oks', 'changes', 'status', 'created', 'set_at'];
const TEAM_DAYS = 7;
const VOTE_CHOICES = 3;
const VOTE_FRESH_DAYS = 14; // a meal we had this recently isn't offered
const VOTE_REOFFER_DAYS = 13; // a meal offered in a vote this recently isn't offered again
const flagOn = (st, k) => /^(on|yes|1|true)$/i.test(String((st || settingsMap())[k] || '').trim());
const teamWeekOn = (st) => flagOn(st, 'team_week');
const dinnerVoteOn = (st) => flagOn(st, 'dinner_vote');
const teamPointsOn = (st) => flagOn(st, 'team_points');
const jsonOr = (v, d) => { try { return v ? JSON.parse(String(v)) : d; } catch (e) { return d; } };
function teamAward(to, why, ref, by, note) { return teamPointsOn() ? awardPoints(to, why, ref, by, note) : 0; }
function parentNames() { return String(settingsMap().parents || '').split(',').map((x) => x.trim()).filter(String); }
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

function teamRows() {
  return tab(TABS.teamWeeks) ? readTab(TABS.teamWeeks).map((r) => Object.assign(r, {
    start: String(stampOf(r.start)).slice(0, 10), members: String(r.members || '').split(';').map((x) => x.trim()).filter(String),
    oks: jsonOr(r.oks, {}), changes: jsonOr(r.changes, []),
  })) : [];
}
// The round for this week: the newest open or set round whose 7 days include today.
function teamRound(today) {
  const t = today || isoDate(new Date());
  return teamRows().filter((r) => (r.status === 'open' || r.status === 'set') && r.start <= t && addDays(r.start, TEAM_DAYS - 1) >= t)
    .sort((a, b) => (String(a.id) < String(b.id) ? 1 : -1))[0] || null;
}
function teamSave(r, fields) {
  const f = Object.assign({}, fields);
  if (f.oks) f.oks = JSON.stringify(f.oks);
  if (f.changes) f.changes = JSON.stringify(f.changes);
  setFields(TABS.teamWeeks, r._row, f);
}
function teamOut(r) {
  if (!r) return null;
  const ok = {}; r.members.forEach((m) => (ok[m] = !!r.oks[m]));
  return { id: r.id, start: r.start, end: addDays(r.start, TEAM_DAYS - 1), by: String(r.by || ''), members: r.members, ok: ok,
    changes: r.changes.slice(-5), status: String(r.status), set_at: String(stampOf(r.set_at) || '') };
}
// What's in a dinner spot, as words ('' = open).
function spotLabel(p, mealOf) {
  if (!p) return '';
  const out = String(p.out || '').trim().toLowerCase();
  const label = p.meal_id && mealOf[p.meal_id] ? mealOf[p.meal_id].name : out === 'eatout' ? 'Eat out' : out === 'pickup' ? 'Pick-up' : p.item_id ? readItemName(p.item_id) : '';
  return optionName(label);
}
function mealIndex() { const m = {}; readTab(TABS.meals).forEach((x) => (m[x.id] = x)); return m; }

// A week_plan card's text: what happened, the week's dinners, the last few changes.
function teamCardDetail(r, intro) {
  const dinners = digestDinners(r.start, readTab(TABS.plan), mealIndex());
  const dates = Object.keys(dinners).sort();
  const planned = dates.filter((d) => dinners[d] && dinners[d] !== 'away'), open = dates.filter((d) => !dinners[d]);
  const lines = [intro + ' (' + r.id + ')'];
  lines.push('🍽 ' + (planned.length ? planned.map((d) => DG_DAY(d) + ' ' + dinners[d]).join(', ') + '.' : 'No dinners planned yet.') +
    (open.length ? ' Open: ' + open.map(DG_DAY).join(', ') + '.' : ' Every night is set.'));
  r.changes.slice(-3).forEach((c) => lines.push('🔁 ' + c));
  return lines.join('\n') + '\nOptions: Looks good; Change a night';
}
function teamCards(r, open) {
  return readTab(TABS.review).filter((x) => x.type === 'week_plan' && String(x.detail).indexOf('(' + r.id + ')') >= 0 && (!open || x.status === 'open'));
}
function addCard(o) {
  const review = readTab(TABS.review);
  ensureColumn(TABS.review, 'asked_by');
  const id = 'r' + String(nextIdNum(review)).padStart(3, '0');
  appendObj(TABS.review, Object.assign({ id: id, created: nowStamp(), status: 'open', answer: '' }, o));
  return id;
}
// Give `who` a card about the round (update their open one instead of adding a second).
function teamCardFor(r, who, intro, by) {
  const detail = teamCardDetail(r, intro);
  const mine = teamCards(r, true).find((x) => sameName(x.audience, who));
  if (mine) { setFields(TABS.review, mine._row, { detail: detail, asked_by: by }); return mine.id; }
  return addCard({ type: 'week_plan', audience: who, asked_by: by, detail: detail });
}

// teamWeekStart: a parent starts planning the 7 days from today with the other parent(s).
function teamWeekStart(req) {
  if (!teamWeekOn()) throw new Error('Planning together isn’t turned on');
  if (isKid(req.by)) throw new Error('A parent starts the week');
  const members = parentNames();
  const by = members.find((m) => sameName(m, req.by));
  if (!by || members.length < 2) throw new Error('Planning together needs two parents');
  const today = isoDate(new Date());
  const cur = teamRound(today);
  if (cur && cur.status === 'open' && cur.start === today) return teamOut(cur);
  if (cur) { // a new round replaces this week's
    teamSave(cur, { status: 'replaced' });
    ensureColumn(TABS.review, 'outcome');
    teamCards(cur, true).forEach((x) => setFields(TABS.review, x._row, { status: 'closed', outcome: 'replaced' }));
  }
  let sh = tab(TABS.teamWeeks);
  if (!sh) { sh = SpreadsheetApp.getActive().insertSheet(TABS.teamWeeks); sh.appendRow(TEAM_HEAD); sh.setFrozenRows(1); }
  const id = nextId(readTab(TABS.teamWeeks), 'id', 'T', 3);
  const oks = {}; oks[by] = nowStamp();
  appendObj(TABS.teamWeeks, { id: id, start: "'" + today, by: by, members: members.join(';'), oks: JSON.stringify(oks), changes: '[]', status: 'open', created: "'" + nowStamp(), set_at: '' });
  const r = teamRows().find((x) => x.id === id);
  members.filter((m) => m !== by).forEach((m) => teamCardFor(r, m, '🤝 ' + by + ' set up the week (' + shortMD(today) + ' – ' + shortMD(addDays(today, TEAM_DAYS - 1)) + '). Look it over? Swap any night you like.', by));
  teamAward(by, 'team_start', id, by, 'started the week ' + id);
  return teamOut(r);
}

// Someone says the week looks good (their card, or the game plan's button).
function teamOk(r, who) {
  if (!r || r.status !== 'open') return r ? teamOut(r) : null;
  const name = r.members.find((m) => sameName(m, who));
  if (!name) return teamOut(r);
  if (!r.oks[name]) r.oks[name] = nowStamp();
  teamSave(r, { oks: r.oks });
  teamAward(name, 'team_ok', r.id, name, 'looked over the week ' + r.id);
  if (r.members.every((m) => r.oks[m])) teamSet(r);
  return teamOut(r);
}
function teamSet(r) {
  r.status = 'set';
  teamSave(r, { status: 'set', set_at: "'" + nowStamp() });
  ensureColumn(TABS.review, 'outcome');
  teamCards(r, true).forEach((x) => setFields(TABS.review, x._row, { status: 'closed', outcome: 'week set' }));
  r.members.forEach((m) => teamAward(m, 'team_set', r.id, m, 'set the week together ' + r.id));
}
function teamWeekOk(req) {
  const r = teamRound();
  if (!r || r.status !== 'open') throw new Error('No week waiting for a look');
  const who = r.members.find((m) => sameName(m, req.by));
  if (!who) throw new Error('Only the parents plan the week');
  ensureColumn(TABS.review, 'outcome');
  teamCards(r, true).filter((x) => sameName(x.audience, who)).forEach((x) => setFields(TABS.review, x._row, { status: 'closed', outcome: 'looked over in the game plan (' + who + ')' }));
  return teamOk(r, who);
}
// setPlan hook: a member changing a dinner in the round's week. Their change is their Looks good; everyone else
// gets a card with it and has to look again.
function teamChange(date, slot, by, before, after) {
  if (slot !== 'dinner' || before === after || !teamWeekOn()) return null;
  const r = teamRound();
  if (!r || date < r.start || date > addDays(r.start, TEAM_DAYS - 1)) return null;
  const who = r.members.find((m) => sameName(m, by));
  if (!who) return null;
  r.changes.push(who + ': ' + DG_DAY(date) + ' ' + (before || 'open') + ' → ' + (after || 'open'));
  if (r.status === 'set') r.status = 'open';
  r.members.forEach((m) => (r.oks[m] = m === who ? nowStamp() : ''));
  teamSave(r, { oks: r.oks, changes: r.changes, status: r.status, set_at: '' });
  teamAward(who, 'team_ok', r.id, who, 'changed the week ' + r.id);
  ensureColumn(TABS.review, 'outcome');
  teamCards(r, true).filter((x) => sameName(x.audience, who)).forEach((x) => setFields(TABS.review, x._row, { status: 'closed', outcome: 'changed a night (' + who + ')' }));
  r.members.filter((m) => m !== who).forEach((m) => teamCardFor(r, m, '🤝 ' + who + ' changed the week. Still look good?', who));
  return teamOut(r);
}
// dailyCards: rounds whose 7 days are over end; their open cards close.
function teamTidy(today) {
  ensureColumn(TABS.review, 'outcome');
  teamRows().forEach((r) => {
    if (r.status !== 'open' || addDays(r.start, TEAM_DAYS - 1) >= today) return;
    teamSave(r, { status: 'ended' });
    teamCards(r, true).forEach((x) => setFields(TABS.review, x._row, { status: 'closed', outcome: 'week over' }));
  });
}

// 🗳 The night a vote card is about, and its meals in option order.
const voteNight = (r) => (String(r.detail || '').match(/\((\d{4}-\d\d-\d\d)\)/) || [])[1] || '';
const voteMeals = (r) => (String(r.detail || '').match(/\((m\d{2,})\)/g) || []).map((x) => x.slice(1, -1));
function kidScore(stats, id, kids) {
  const v = kids.map((k) => VOTE_SCORE[(stats[id] || { voters: {} }).voters[k]]).filter(Boolean);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 2.5;
}
// Three dinners for the vote: ones we know, that fit every kid, not had or planned lately, not just offered.
function voteChoices(meals, kids, review, night, today) {
  const stats = mealStats(meals, today);
  const style = eatStyle(), flags = mealFlags(meals, readTab(TABS.items));
  const lately = {};
  review.forEach((r) => {
    if (r.type !== 'dinner_vote' || !r.created || daysBetween(String(stampOf(r.created)).slice(0, 10), today) > VOTE_REOFFER_DAYS) return;
    voteMeals(r).forEach((id) => (lately[id] = true));
  });
  const kindOf = (m) => (SLOTS.indexOf(String(m.kind || '').toLowerCase()) >= 0 ? String(m.kind).toLowerCase() : 'dinner');
  const wk = Math.floor(new Date(today + 'T12:00:00').getTime() / (7 * 86400000));
  return meals.filter((m) => {
    const s = stats[m.id];
    if (kindOf(m) !== 'dinner' || !s || lately[m.id] || !(s.made > 0 || Object.keys(s.voters).length)) return false;
    if (kids.some((k) => clashWhy(flags, style, m.id, k))) return false;
    if (s.last && daysBetween(s.last, night) < VOTE_FRESH_DAYS) return false;
    if (s.next && s.next <= addDays(night, 7)) return false;
    return kidScore(stats, m.id, kids) >= 2.5;
  }).map((m, i) => ({ m: m, score: kidScore(stats, m.id, kids), last: stats[m.id].last || '', spin: (i * 37 + wk * 11) % 23 }))
    .sort((a, b) => b.score - a.score || (a.last < b.last ? -1 : a.last > b.last ? 1 : 0) || a.spin - b.spin)
    .slice(0, 8).sort((a, b) => a.spin - b.spin).slice(0, VOTE_CHOICES).map((x) => x.m);
}
function makeDinnerVote(today, kids, review, plan, meals, st) {
  if (!dinnerVoteOn(st) || !kids.length || new Date(today + 'T12:00:00').getDay() !== 4) return [];
  const monday = addDays(today, 4), sunday = addDays(monday, 6);
  if (review.some((r) => r.type === 'dinner_vote' && voteNight(r) >= monday && voteNight(r) <= sunday)) return [];
  const taken = {};
  plan.forEach((p) => { if (planSlot(p) === 'dinner' && (p.meal_id || p.item_id || String(p.out || '').trim() || String(p.note || '').trim())) taken[planDate(p)] = true; });
  let night = '';
  for (let k = 1; k <= 7 && !night; k++) { const d = addDays(monday, k % 7); if (!taken[d] && !awayDay(d)) night = d; } // Tue first, Mon last
  if (!night) return [];
  const pick = voteChoices(meals, kids, review, night, today);
  if (pick.length < 2) return [];
  const due = addDays(monday, -1) + 'T' + SUGGEST_DUE_HOUR + ':00';
  ensureColumn(TABS.review, 'due_at');
  const names = pick.map((m) => optionName(m.name));
  return kids.map((kid) => ({
    type: 'dinner_vote', audience: kid, asked_by: 'Poppy', due_at: "'" + due,
    detail: '🗳 Family dinner vote! What should we have for dinner on ' + shortMD(night) + '? Most votes wins and goes on the plan. ' +
      pick.map((m) => '(' + m.id + ')').join(' ') + ' (' + night + ') Options: ' + names.join('; '),
  }));
}
// Count the votes for a night and plan the winner (unless that night is planned already).
function resolveVote(night, why) {
  const meals = mealIndex();
  const cards = readTab(TABS.review).filter((r) => r.type === 'dinner_vote' && voteNight(r) === night);
  if (!cards.length) return null;
  const ids = voteMeals(cards[0]);
  const idOf = (a) => { const t = String(a || '').replace(/\s*\([^()]*\)\s*$/, '').trim().toLowerCase(); return ids.find((id) => meals[id] && optionName(meals[id].name).toLowerCase() === t) || ''; };
  const votes = {};
  cards.forEach((c) => { if (c.status !== 'answered') return; const id = idOf(c.answer); if (id) (votes[id] = votes[id] || []).push(String(c.audience)); });
  ensureColumn(TABS.review, 'outcome');
  cards.filter((c) => c.status === 'open').forEach((c) => setFields(TABS.review, c._row, { status: 'closed', outcome: 'vote closed' + (why ? ' (' + why + ')' : '') }));
  const tally = Object.keys(votes);
  if (!tally.length) return { night: night, winner: '', votes: 0 };
  const today = isoDate(new Date());
  const stats = mealStats(Object.keys(meals).map((k) => meals[k]), today);
  const kids = String(settingsMap().kids || '').split(',').map((x) => x.trim()).filter(String);
  tally.sort((a, b) => votes[b].length - votes[a].length || kidScore(stats, b, kids) - kidScore(stats, a, kids) ||
    ((stats[a] || {}).last || '').localeCompare((stats[b] || {}).last || '') || ids.indexOf(a) - ids.indexOf(b));
  const win = tally[0];
  const name = optionName(meals[win].name);
  cards.filter((c) => c.status === 'answered').forEach((c) => setFields(TABS.review, c._row, { outcome: 'won: ' + name }));
  if (planInSpot(night, 'dinner')) return { night: night, winner: win, planned: false, votes: votes[win].length };
  setPlan({ date: night, slot: 'dinner', meal_id: win, note: '', by: 'Poppy', asked_by: votes[win].join('; ') });
  votes[win].forEach((k) => teamAward(k, 'vote_win', 'vote:' + night, 'Poppy', name + ' won the dinner vote'));
  return { night: night, winner: win, planned: true, votes: votes[win].length };
}
// After a vote: once every kid has voted, it's decided.
function voteAnswered(r) {
  const night = voteNight(r);
  if (!night) return null;
  const cards = readTab(TABS.review).filter((x) => x.type === 'dinner_vote' && voteNight(x) === night);
  return cards.every((x) => x.status !== 'open') ? resolveVote(night, 'everyone voted') : null;
}
// dailyCards: votes past their due time are counted.
function votesDue() {
  const now = normStamp(nowStamp()), done = {};
  readTab(TABS.review).forEach((r) => {
    if (r.type !== 'dinner_vote' || r.status !== 'open' || !r.due_at || done[voteNight(r)]) return;
    if (normStamp(stampOf(r.due_at)) > now) return;
    done[voteNight(r)] = true;
    resolveVote(voteNight(r), 'due');
  });
}
// setPlan hook: someone planned that night before the vote finished, so the vote closes.
function voteSpotPlanned(date, slot, by) {
  if (slot !== 'dinner' || by === 'Poppy') return;
  ensureColumn(TABS.review, 'outcome');
  readTab(TABS.review).forEach((r) => {
    if (r.type === 'dinner_vote' && r.status === 'open' && voteNight(r) === date) setFields(TABS.review, r._row, { status: 'closed', outcome: 'spot planned (' + by + ')' });
  });
}

function makeSuggestNudge(today, kids, review, plan) {
  const dow = new Date(today + 'T12:00:00').getDay();
  if (dow !== 4 && dow !== 1) return [];
  const monday = dow === 4 ? addDays(today, 4) : today;
  const sunday = addDays(monday, 6);
  const slots = nudgeSlots();
  const taken = {};
  plan.forEach((p) => { if (p.meal_id || p.item_id || String(p.out || '').trim() || String(p.note || '').trim()) taken[planDate(p) + '|' + planSlot(p)] = true; });
  let open = 0;
  for (let d = monday; d <= sunday; d = addDays(d, 1)) slots.forEach((sl) => { if (d >= today && !taken[d + '|' + sl]) open++; });
  if (!open) return [];
  const what = slots.map((x) => x).join(' or ');
  const range = shortMD(monday) + ' – ' + shortMD(sunday);
  const out = [];
  kids.forEach((kid) => {
    const mine = review.filter((r) => r.type === 'suggest' && String(r.audience) === kid && suggestWeek(r) === monday);
    if (mine.some((r) => r.created && dayOf(r.created) === today)) return; // already made today
    if (dow === 1) {
      if (mine.some((r) => r.status !== 'open')) return; // picked, or said Not this week
      const picked = review.some((r) => r.type === 'meal_request' && String(r.asked_by) === kid && suggestionSpot(r) &&
        suggestionSpot(r).date >= monday && suggestionSpot(r).date <= sunday);
      if (picked) return;
      mine.filter((r) => r.status === 'open' && r._row).forEach((r) => setFields(TABS.review, r._row, { status: 'closed', outcome: 'replaced' }));
    }
    const due = (dow === 4 ? addDays(monday, -1) : addDays(today, 2)) + 'T' + SUGGEST_DUE_HOUR + ':00';
    ensureColumn(TABS.review, 'due_at');
    review.push({ type: 'suggest', status: 'open', audience: kid, created: today, detail: '(' + monday + ')' });
    out.push({
      type: 'suggest', audience: kid, asked_by: 'Poppy', due_at: "'" + due,
      detail: '💭 ' + (dow === 4 ? 'Your turn: pick a ' + what + ' for next week' : 'Still time to pick a ' + what + ' for this week') +
        ' (' + range + '). Tap Pick one, choose an open spot, and a parent locks it in. (' + monday + ') Options: Pick one; Not this week',
    });
  });
  return out;
}

// A dated suggestion answers that kid's open Pick a meal card for the week it falls in.
function suggestCardDone(kid, date, slot, mealName, when) {
  const card = readTab(TABS.review).find((r) => r.type === 'suggest' && r.status === 'open' && String(r.audience) === String(kid) &&
    suggestWeek(r) && date >= suggestWeek(r) && date <= addDays(suggestWeek(r), 6));
  if (!card) return null;
  const res = answerReview({ id: card.id, by: kid, answer: 'Picked ' + String(mealName).replace(/[()]/g, '') + ' for ' + slot + ' on ' + when + ' (' + kid + ')' });
  return { id: card.id, points: res.points };
}

// 📊 Poppy's take (Thursdays, parents): plain findings from the plan and the toss log, each with a one-tap answer.
function makeTake(today, review, plan, mealOf) {
  if (new Date(today + 'T12:00:00').getDay() !== 4) return [];
  if (review.some((r) => r.type === 'take' && r.created && dayOf(r.created) === today)) return [];
  const since = addDays(today, -TAKE_DAYS);
  const out = [];
  // 1. Slots where planned meals mostly didn't happen.
  const bySlot = {};
  plan.forEach((p) => {
    const d = planDate(p);
    if (!d || d < since || d >= today || awayDay(d) || isLeftover(p) || !(p.meal_id || p.item_id)) return;
    const sl = planSlot(p);
    const b = bySlot[sl] = bySlot[sl] || { planned: 0, missed: 0, names: {} };
    b.planned++;
    if (String(p.not_had || '').trim()) {
      b.missed++;
      const nm = p.meal_id ? (mealOf[p.meal_id] || {}).name : (readItemName(p.item_id));
      if (nm) b.names[nm] = (b.names[nm] || 0) + 1;
    }
  });
  const plural = { breakfast: 'breakfasts', lunch: 'lunches', snack: 'snacks', dinner: 'dinners' };
  const asked = (pred) => review.some((r) => r.type === 'take' && r.created && daysBetween(dayOf(r.created), today) <= TAKE_SLOT_REASK_DAYS && pred(String(r.detail)));
  SLOTS.forEach((sl) => {
    const b = bySlot[sl];
    if (!b || b.planned < TAKE_MIN_PLANNED || b.missed * 2 < b.planned) return;
    if (asked((d) => d.indexOf('planned ' + plural[sl]) >= 0)) return;
    const dn = bySlot.dinner;
    const top = Object.keys(b.names).sort((x, y) => b.names[y] - b.names[x]).slice(0, 2);
    const contrast = sl !== 'dinner' && dn && dn.planned >= TAKE_MIN_PLANNED && dn.missed * 2 < dn.planned
      ? ' Dinners mostly happen: ' + (dn.planned - dn.missed) + ' of ' + dn.planned + '.' : '';
    out.push({
      type: 'take', audience: 'parents', asked_by: 'Poppy',
      detail: '📊 Poppy’s take: ' + b.missed + ' of the last ' + b.planned + ' planned ' + plural[sl] + ' were marked Not what we had (4 weeks).' +
        (top.length ? ' Most skipped: ' + top.map((n) => n.replace(/[;?()]/g, '') + (b.names[n] > 1 ? ' (' + b.names[n] + '×)' : '')).join(', ') + '.' : '') + contrast +
        ' Plan fewer ' + plural[sl] + '? Options: ' + TAKE_OPTIONS_SLOT,
    });
  });
  // 2. Things we keep tossing.
  if (tab(TABS.stock)) {
    const count = {};
    readTab(TABS.stock).forEach((s) => {
      if (String(s.level).toLowerCase() === 'waste' && s.item_id && dayOf(s.at) >= since) count[s.item_id] = (count[s.item_id] || 0) + 1;
    });
    const raised = {};
    review.forEach((r) => {
      if ((r.type !== 'waste' && r.type !== 'take') || !r.created || daysBetween(dayOf(r.created), today) > WASTE_REASK_DAYS) return;
      const m = String(r.detail).match(/\((i\d{3,})\)/); if (m) raised[m[1]] = true;
    });
    const items = {};
    readTab(TABS.items).forEach((i) => (items[i.id] = i));
    Object.keys(count).filter((id) => count[id] >= TAKE_WASTE_TIMES && !raised[id] && items[id] && items[id].status !== 'Drop')
      .sort((a, b) => count[b] - count[a]).forEach((id) => {
        out.push({
          type: 'take', audience: 'parents', asked_by: 'Poppy',
          detail: '📊 Poppy’s take: we tossed ' + String(items[id].name).replace(/[;?]/g, '') + ' ' + count[id] + ' times in the last 4 weeks. Keep buying it? (' + id + ') Options: ' + TAKE_OPTIONS_WASTE,
        });
      });
  }
  const keep = out.slice(0, TAKE_MAX);
  keep.forEach((c) => review.push({ type: 'take', status: 'open', created: today, detail: c.detail })); // so makeWaste skips them today
  return keep;
}
function readItemName(id) { const it = readTab(TABS.items).find((i) => i.id === id); return it ? it.name : ''; }

// Answers: Stop buying it → Items Drop + needed / requested List rows skipped; Buy less → Items notes. Slot answers
// are kept as the answer (the morning check reports them to the owner); nothing changes on its own.
function takeAnswer(r, answer, who) {
  const id = (String(r.detail).match(/\((i\d{3,})\)/) || [])[1];
  const a = String(answer).toLowerCase();
  if (!id) return null;
  const it = readTab(TABS.items).find((i) => i.id === id);
  if (!it) return null;
  const today = isoDate(new Date());
  if (/^stop buying/.test(a)) {
    setFields(TABS.items, it._row, { status: 'Drop', notes: (it.notes ? it.notes + '; ' : '') + 'Stopped buying: tossed often (' + who + ', ' + today + ')' });
    const skipped = [];
    readTab(TABS.list).forEach((x) => {
      if (x.item_id === id && (x.status === 'needed' || x.status === 'requested')) {
        setFields(TABS.list, x._row, { status: 'skipped', note: listNote(x, 'stopped buying (' + who + ')'), updated_at: nowStamp() });
        skipped.push(x.id);
      }
    });
    return { item: id, drop: true, skipped: skipped };
  }
  if (/^buy less/.test(a)) {
    setFields(TABS.items, it._row, { notes: (it.notes ? it.notes + '; ' : '') + 'Tossed often: buy less (' + who + ', ' + today + ')' });
    return { item: id, less: true };
  }
  return { item: id };
}
