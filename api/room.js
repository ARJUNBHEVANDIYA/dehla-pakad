import { neon } from "@neondatabase/serverless";

const sql = neon(process.env.DATABASE_URL);
let ready;

// Hide other players' identity tokens and (for guests) their cards
function view(data, uid) {
  const seats = data.seats.map((s, i) => (s.isAI || s.uid === uid ? s : { ...s, uid: `p${i}` }));
  if (data.hostUid === uid) return { ...data, seats, hostUid: undefined };
  const me = data.seats.findIndex(s => s.uid === uid);
  const hands = JSON.parse(data.handsJson || "[[],[],[],[]]");
  return {
    ...data, seats, hostUid: undefined, move: undefined, remainingDeckJson: "[]",
    handsJson: JSON.stringify(hands.map((h, i) => (i === me ? h : h.map(() => ({})))))
  };
}

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  const code = String(req.query.code || "");
  const uid = String(req.headers["x-uid"] || "");
  if (!/^[A-Z0-9]{4,6}$/.test(code) || !/^[a-f0-9]{32}$/.test(uid)) return res.status(400).json({ error: "bad request" });
  ready ||= sql`create table if not exists rooms (code text primary key, data jsonb not null, v int not null default 1, updated timestamptz not null default now())`;
  await ready;

  if (req.method === "GET") {
    const [row] = await sql`select data, v from rooms where code = ${code}`;
    if (!row) return res.json({ data: null });
    if (String(row.v) === req.query.v) return res.json({ same: true });
    return res.json({ v: row.v, data: view(row.data, uid) });
  }

  const { op, data: patch } = req.body || {};
  if (!patch) return res.status(400).json({ error: "no data" });

  if (op === "create") {
    if (patch.seats?.[0]?.uid !== uid) return res.status(403).json({ error: "forbidden" });
    await sql`delete from rooms where updated < now() - interval '1 day'`;
    const made = await sql`insert into rooms (code, data) values (${code}, ${JSON.stringify({ ...patch, hostUid: uid })}) on conflict do nothing returning code`;
    return made.length ? res.json({ ok: true }) : res.status(409).json({ error: "code taken" });
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const [row] = await sql`select data, v from rooms where code = ${code}`;
    if (!row) return res.status(404).json({ error: "no room" });
    const old = row.data;
    let next;
    if (old.hostUid === uid) {
      next = { ...old, ...patch, hostUid: uid, seats: old.seats };
    } else {
      const me = old.seats.findIndex(s => s.uid === uid);
      if (me >= 0) {
        if (patch.move?.seat !== me) return res.status(403).json({ error: "forbidden" });
        next = { ...old, move: patch.move };
      } else {
        const i = patch.seats?.findIndex(s => s.uid === uid) ?? -1;
        if (old.phase !== "LOBBY" || !old.seats[i]?.isAI) return res.status(409).json({ error: "seat unavailable" });
        const seats = [...old.seats];
        seats[i] = { uid, name: String(patch.seats[i].name).slice(0, 16), isAI: false };
        next = { ...old, seats };
      }
    }
    const done = await sql`update rooms set data = ${JSON.stringify(next)}, v = v + 1, updated = now() where code = ${code} and v = ${row.v} returning v`;
    if (done.length) return res.json({ ok: true });
  }
  return res.status(409).json({ error: "busy" });
}
