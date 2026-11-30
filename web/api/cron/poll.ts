// GET /api/cron/poll: Vercel runs this every minute (with Authorization: Bearer CRON_SECRET).
//
// It only touches cars whose next_poll_at has come (or comes within 15 s), takes a lease on each so overlapping runs
// never poll the same car twice, and runs each car's logger restored from its checkpoint (see
// _lib/poller.ts). A car that's driving or charging is polled again within the same run when its
// next request comes due before the run's deadline.

import { safeEqual } from "../_lib/crypto.js";
import { fillAddresses } from "../_lib/geocode.js";
import { lease, PollRun, type DueVehicle } from "../_lib/poller.js";
import { adminClient, guarded, json } from "../_lib/supabase.js";

const RUN_MS = 50_000; // Vercel stops the function at 60 s
const LEASE_MS = 58_000;
const BATCH = 25;
/** Cars due within this much of the run's start are taken too, and the run waits for them: a car
 *  due a second after a run starts would otherwise wait for the run after (a minute late). */
const LOOKAHEAD_MS = 15_000;

export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim(); // a pasted or piped value may end in a newline
  if (!secret || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return json({ error: "Not allowed." }, 401);
  return guarded(() => run());
}

async function run(): Promise<Response> {
  const db = adminClient();
  const runId = crypto.randomUUID();
  const started = Date.now();
  const nowISO = new Date(started).toISOString();

  const { data: due, error } = await db.from("vehicles").select("id,user_id,vin,account_id,latest_place,next_poll_at")
    .eq("polling_enabled", true).not("account_id", "is", null).lte("next_poll_at", new Date(started + LOOKAHEAD_MS).toISOString())
    .or(`lease_until.is.null,lease_until.lt.${nowISO}`).order("next_poll_at").limit(BATCH);
  if (error) throw new Error(error.message);

  // Lease each car; another run that got there first keeps it.
  const leased: DueVehicle[] = [];
  for (const v of (due ?? []) as DueVehicle[]) {
    if (await lease(db, v.id, runId, started, LEASE_MS)) leased.push(v);
  }
  if (leased.length === 0) return json({ polled: 0 });

  const poller = await PollRun.load(db, runId, leased);
  const results = await Promise.all(leased.map((v) => poller.poll(v, { deadline: started + RUN_MS })));
  // With time left, put street addresses on a few drives and charges that have none yet.
  const addresses = await fillAddresses(db, poller.geocoder, [...new Set(leased.map((v) => v.user_id))], 4, started + RUN_MS)
    .catch((e) => { console.error("addresses:", e); return 0; });
  return json({ polled: leased.length, results, addresses });
}
