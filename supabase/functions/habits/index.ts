// Hubit の「習慣」ページ用の関数（習慣トラッカー）
// ほかのアプリの記録から「その日にやったか」を自動で拾い、手でつける習慣（プロテインなど）と合わせて返す。
//   運動   … Gritlog（wl_workouts.date）
//   読書   … Deepreader（dp_items の kind=session。1分以上）か、Kindle・Kobo など電子書籍アプリを5分以上開いた日
//            （iPhone・iPad のショートカットのオートメーションが、アプリを開いた・閉じたときに
//             GET ?k=合言葉&e=open / e=close を送る。表 ht_app_events、合言葉は ht_config の shortcut_key）
//   勉強   … Lerno（sd_sessions.day）
//   日記   … Pastalk（Notion の Diary データベースの Date）
//   早起き … Wakelap（wu_wakeups.woke_at が日本時間 6:00 までなら達成。時刻も返す）
//   英会話 … Lingrow（ek_sessions.created_at の日本の日付）
// 手でつける習慣は表 ht_habits / ht_checks（RLS有効・ポリシーなし＝この関数からだけ読み書き）
// 自動の習慣も、1日ずつ手で直せる（つける・外す）。表 ht_fixes（アプリの記録と違うときだけ残す）
// action: month（from〜to の記録）/ shortcut（ショートカット用のURL）/ toggle（手の習慣の1日をつける・外す）/ fix（自動の習慣の1日を直す・戻す）/ stats（1つの習慣の直近1年の分析用データ）/ add / rename / remove（手の習慣）
// 使うシークレット: ALLOWED_EMAIL / NOTION_API_KEY / NOTION_DATABASE_ID（どれもほかのアプリと共通）
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  return "";
}
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });

async function whoami(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "ログインしてください");
  const { data, error } = await createClient(SB_URL, Deno.env.get("SUPABASE_ANON_KEY") ?? "").auth.getUser(token);
  if (error || !data?.user) throw new HttpError(401, "ログインし直してください");
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes(String(data.user.email ?? "").toLowerCase())) throw new HttpError(403, "このアカウントでは使えません");
  return data.user.id as string;
}

// 日本時間の日付と時刻
const jst = (t: number | string) => new Date(new Date(t).getTime() + 9 * 3600e3);
const jstDay = (t: number | string) => jst(t).toISOString().slice(0, 10);
const jstTime = (t: number | string) => jst(t).toISOString().slice(11, 16);
const isDay = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
// 日本時間の日付 from〜to を UTC の時刻の範囲にする
const startUtc = (d: string) => new Date(Date.parse(d + "T00:00:00Z") - 9 * 3600e3).toISOString();
const endUtc = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 15 * 3600e3).toISOString();

export const AUTO = [
  { id: "workout", name: "運動", icon: "💪", color: "#0f7b6c", app: "Gritlog" },
  { id: "reading", name: "読書", icon: "📖", color: "#d9730d", app: "Deepreader・Kindle・Kobo" },
  { id: "study", name: "勉強", icon: "✏️", color: "#2383e2", app: "Lerno" },
  { id: "diary", name: "日記", icon: "📝", color: "#9065b0", app: "Pastalk" },
  { id: "wakeup", name: "早起き", icon: "☀️", color: "#cb912f", app: "Wakelap" },
  { id: "english", name: "英会話", icon: "💬", color: "#e03e3e", app: "Lingrow" },
];
const WAKE_LIMIT = "06:00"; // この時刻までに「起きた」を押せたら早起き達成

type Days = Record<string, string | true>; // 日付 → true（やった）か、補足（早起きの時刻など）
type Auto = { days: Days; error?: string };

async function safe(fn: () => Promise<Days>): Promise<Auto> {
  try { return { days: await fn() }; } catch (e) { console.error(e); return { days: {}, error: String((e as Error)?.message ?? e).slice(0, 120) }; }
}

async function workout(uid: string, from: string, to: string): Promise<Days> {
  const { data, error } = await db.from("wl_workouts").select("date").eq("user_id", uid).gte("date", from).lte("date", to).limit(5000);
  if (error) throw error;
  const d: Days = {};
  for (const r of data ?? []) d[r.date] = true;
  return d;
}
// 電子書籍アプリを開いていた分数（日本の日付ごと）。開いた→閉じたの組だけ数え、3時間を超える組は数えない
async function ebookMinutes(from: string, to: string): Promise<Record<string, number>> {
  const { data, error } = await db.from("ht_app_events").select("event,at").gte("at", startUtc(from)).lt("at", endUtc(to)).order("at").limit(10000);
  if (error) throw error;
  const min: Record<string, number> = {};
  const ev = data ?? [];
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].event !== "open") continue;
    const next = ev[i + 1];
    if (!next || next.event !== "close") continue;
    const ms = Date.parse(next.at) - Date.parse(ev[i].at);
    if (ms <= 0 || ms > 3 * 3600e3) continue;
    const day = jstDay(ev[i].at);
    min[day] = (min[day] ?? 0) + ms / 60000;
  }
  return min;
}
async function reading(uid: string, from: string, to: string): Promise<Days> {
  // 読み始めた時刻（ミリ秒）で絞る。前後1日を広めに取ってから日本の日付で数える
  const lo = Date.parse(startUtc(from)), hi = Date.parse(endUtc(to));
  const { data, error } = await db.from("dp_items").select("data").eq("user_id", uid).eq("kind", "session").gte("updated", lo - 86400e3).limit(5000);
  if (error) throw error;
  const sec: Record<string, number> = {};
  for (const r of data ?? []) {
    const s = r.data ?? {};
    if (s.deleted || typeof s.start !== "number" || s.start < lo || s.start >= hi) continue;
    const day = jstDay(s.start);
    sec[day] = (sec[day] ?? 0) + (Number(s.sec) || 0);
  }
  let eb: Record<string, number> = {};
  try { eb = await ebookMinutes(from, to); } catch (e) { console.error(e); }
  const d: Days = {};
  for (const day of new Set([...Object.keys(sec), ...Object.keys(eb)])) {
    const dr = (sec[day] ?? 0) >= 60 ? Math.round(sec[day] / 60) : 0, ek = (eb[day] ?? 0) >= 5 ? Math.round(eb[day]) : 0;
    if (!dr && !ek) continue;
    d[day] = [dr ? `${dr}分` : "", ek ? `電子書籍${ek}分` : ""].filter(Boolean).join("・");
  }
  return d;
}
async function study(uid: string, from: string, to: string): Promise<Days> {
  const { data, error } = await db.from("sd_sessions").select("day,minutes").eq("user_id", uid).gte("day", from).lte("day", to).limit(5000);
  if (error) throw error;
  const min: Record<string, number> = {};
  for (const r of data ?? []) min[r.day] = (min[r.day] ?? 0) + (Number(r.minutes) || 0);
  const d: Days = {};
  for (const [day, n] of Object.entries(min)) d[day] = n ? `${n}分` : true;
  return d;
}
async function english(uid: string, from: string, to: string): Promise<Days> {
  const { data, error } = await db.from("ek_sessions").select("created_at").eq("user_id", uid).gte("created_at", startUtc(from)).lt("created_at", endUtc(to)).limit(5000);
  if (error) throw error;
  const d: Days = {};
  for (const r of data ?? []) d[jstDay(r.created_at)] = true;
  return d;
}
async function wakeup(from: string, to: string): Promise<Days> {
  const { data, error } = await db.from("wu_wakeups").select("woke_at").gte("woke_at", startUtc(from)).lt("woke_at", endUtc(to)).order("woke_at").limit(5000);
  if (error) throw error;
  const first: Record<string, string> = {};
  for (const r of data ?? []) { const day = jstDay(r.woke_at); if (!first[day]) first[day] = jstTime(r.woke_at); }
  const d: Days = {};
  for (const [day, t] of Object.entries(first)) if (t <= WAKE_LIMIT) d[day] = t;
  return d;
}
async function diary(from: string, to: string): Promise<Days> {
  const key = env("NOTION_API_KEY", "NOTION_KEY", "NOTION_TOKEN"), dbId = env("NOTION_DATABASE_ID", "NOTION_DB_ID", "DATABASE_ID").replace(/-/g, "");
  if (!key || !dbId) throw new Error("Pastalk の Notion の設定が読めません");
  const d: Days = {};
  let cursor: string | undefined;
  do {
    const r = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
      body: JSON.stringify({ page_size: 100, start_cursor: cursor, filter: { and: [
        { property: "Date", date: { on_or_after: from } }, { property: "Date", date: { on_or_before: to } }] } }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Notion（${r.status}）${String(j?.message ?? "").slice(0, 80)}`);
    for (const p of j.results ?? []) { const s = p?.properties?.Date?.date?.start; if (s) d[String(s).slice(0, 10)] = true; }
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return d;
}

async function manual(uid: string, from: string, to: string) {
  let { data: habits, error } = await db.from("ht_habits").select("id,name,icon,color,sort").eq("user_id", uid).eq("archived", false).order("sort").order("created_at");
  if (error) throw new HttpError(500, error.message);
  if (!habits?.length) {
    // 初めて開いたとき：プロテインを入れておく
    const ins = await db.from("ht_habits").insert({ user_id: uid, name: "プロテイン", icon: "🥤", color: "#64473a", sort: 0 }).select("id,name,icon,color,sort");
    if (ins.error) throw new HttpError(500, ins.error.message);
    habits = ins.data;
  }
  const ids = habits.map((h) => h.id);
  const { data: checks, error: e2 } = await db.from("ht_checks").select("habit_id,day").eq("user_id", uid).in("habit_id", ids).gte("day", from).lte("day", to);
  if (e2) throw new HttpError(500, e2.message);
  return habits.map((h) => ({ ...h, days: Object.fromEntries((checks ?? []).filter((c) => c.habit_id === h.id).map((c) => [c.day, true])) }));
}

// ── 分析（stats）：1つの習慣の直近1年。val は日ごとの量（分・セット数など）、extra は習慣ごとの内訳 ──
type Stat = { days: Days; val: Record<string, number>; unit?: string; extra?: Record<string, unknown> };
const add = (o: Record<string, number>, k: string, n: number) => { o[k] = (o[k] ?? 0) + n; };
async function statWorkout(uid: string, from: string, to: string): Promise<Stat> {
  const { data, error } = await db.from("wl_workouts").select("date,type,part,exercise,sets,km,minutes,set_list").eq("user_id", uid).gte("date", from).lte("date", to).limit(10000);
  if (error) throw error;
  const days: Days = {}, val: Record<string, number> = {}, parts: Record<string, number> = {}, ex: Record<string, number> = {}, vol: Record<string, number> = {};
  let km = 0, runMin = 0;
  for (const r of data ?? []) {
    days[r.date] = true;
    const sl = Array.isArray(r.set_list) ? r.set_list : [];
    const sets = sl.length || Number(r.sets) || 0;
    add(val, r.date, sets);
    if (r.part) add(parts, r.part, sets);
    if (r.exercise) add(ex, r.exercise, sets);
    for (const x of sl) add(vol, r.date, (Number(x?.w) || 0) * (Number(x?.r) || 0));
    km += Number(r.km) || 0; runMin += Number(r.minutes) || 0;
  }
  const top = Object.entries(ex).sort((a, b) => b[1] - a[1]).slice(0, 8);
  return { days, val, unit: "セット", extra: { parts, top, volume: vol, km: Math.round(km * 10) / 10, runMin } };
}
async function statReading(uid: string, from: string, to: string): Promise<Stat> {
  const lo = Date.parse(startUtc(from)), hi = Date.parse(endUtc(to));
  const { data, error } = await db.from("dp_items").select("data").eq("user_id", uid).eq("kind", "session").gte("updated", lo - 86400e3).limit(20000);
  if (error) throw error;
  const sec: Record<string, number> = {};
  for (const r of data ?? []) {
    const x = r.data ?? {};
    if (x.deleted || typeof x.start !== "number" || x.start < lo || x.start >= hi) continue;
    add(sec, jstDay(x.start), Number(x.sec) || 0);
  }
  let eb: Record<string, number> = {};
  try { eb = await ebookMinutes(from, to); } catch (e) { console.error(e); }
  const days: Days = {}, val: Record<string, number> = {}, deep: Record<string, number> = {}, ebook: Record<string, number> = {};
  for (const day of new Set([...Object.keys(sec), ...Object.keys(eb)])) {
    const dr = (sec[day] ?? 0) >= 60 ? Math.round(sec[day] / 60) : 0, ek = (eb[day] ?? 0) >= 5 ? Math.round(eb[day]) : 0;
    if (!dr && !ek) continue;
    days[day] = true; val[day] = dr + ek; if (dr) deep[day] = dr; if (ek) ebook[day] = ek;
  }
  return { days, val, unit: "分", extra: { deep, ebook } };
}
async function statStudy(uid: string, from: string, to: string): Promise<Stat> {
  const { data, error } = await db.from("sd_sessions").select("day,minutes,book_id").eq("user_id", uid).gte("day", from).lte("day", to).limit(10000);
  if (error) throw error;
  const days: Days = {}, val: Record<string, number> = {}, byBook: Record<string, number> = {};
  for (const r of data ?? []) { days[r.day] = true; add(val, r.day, Number(r.minutes) || 0); if (r.book_id) add(byBook, r.book_id, Number(r.minutes) || 0); }
  const ids = Object.keys(byBook);
  let books: [string, number][] = [];
  if (ids.length) {
    const { data: bk } = await db.from("sd_books").select("id,title").in("id", ids);
    const name = new Map((bk ?? []).map((b: any) => [b.id, b.title]));
    books = Object.entries(byBook).map(([k, v]) => [String(name.get(k) ?? "（名前なし）"), v] as [string, number]).sort((a, b) => b[1] - a[1]).slice(0, 8);
  }
  return { days, val, unit: "分", extra: { books } };
}
async function statEnglish(uid: string, from: string, to: string): Promise<Stat> {
  const { data, error } = await db.from("ek_sessions").select("created_at,minutes,mode").eq("user_id", uid).gte("created_at", startUtc(from)).lt("created_at", endUtc(to)).limit(10000);
  if (error) throw error;
  const days: Days = {}, val: Record<string, number> = {}, modes: Record<string, number> = {};
  for (const r of data ?? []) { const d = jstDay(r.created_at); days[d] = true; add(val, d, Math.round(Number(r.minutes) || 0)); add(modes, String(r.mode || "その他"), 1); }
  return { days, val, unit: "分", extra: { modes } };
}
async function statWakeup(from: string, to: string): Promise<Stat> {
  const { data, error } = await db.from("wu_wakeups").select("woke_at").gte("woke_at", startUtc(from)).lt("woke_at", endUtc(to)).order("woke_at").limit(10000);
  if (error) throw error;
  const first: Record<string, string> = {};
  for (const r of data ?? []) { const d = jstDay(r.woke_at); if (!first[d]) first[d] = jstTime(r.woke_at); }
  const days: Days = {}, val: Record<string, number> = {};
  for (const [d, t] of Object.entries(first)) { const [h, m] = t.split(":").map(Number); val[d] = h * 60 + m; if (t <= WAKE_LIMIT) days[d] = t; }
  return { days, val, unit: "時刻", extra: { limit: WAKE_LIMIT } };
}
async function statOf(id: string, uid: string, from: string, to: string): Promise<Stat> {
  if (id === "workout") return statWorkout(uid, from, to);
  if (id === "reading") return statReading(uid, from, to);
  if (id === "study") return statStudy(uid, from, to);
  if (id === "english") return statEnglish(uid, from, to);
  if (id === "wakeup") return statWakeup(from, to);
  if (id === "diary") return { days: await diary(from, to), val: {} };
  // 手でつける習慣
  const { data: h } = await db.from("ht_habits").select("id").eq("id", id).eq("user_id", uid).maybeSingle();
  if (!h) throw new HttpError(404, "習慣が見つかりません");
  const { data, error } = await db.from("ht_checks").select("day").eq("habit_id", id).gte("day", from).lte("day", to);
  if (error) throw new HttpError(500, error.message);
  return { days: Object.fromEntries((data ?? []).map((c) => [c.day, true])), val: {} };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  // ショートカットから（電子書籍アプリを開いた・閉じた）。ログインの代わりに合言葉で確かめる
  if (req.method === "GET") {
    const u = new URL(req.url), k = u.searchParams.get("k") ?? "", e = u.searchParams.get("e") ?? "";
    const { data: c } = await db.from("ht_config").select("value").eq("key", "shortcut_key").maybeSingle();
    if (!c?.value || k !== c.value) return json({ error: "合言葉が違います" }, 403);
    if (e !== "open" && e !== "close") return json({ error: "e は open か close です" }, 400);
    const { error } = await db.from("ht_app_events").insert({ event: e, app: String(u.searchParams.get("a") ?? "ebook").slice(0, 20) });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  try {
    const uid = await whoami(req);
    const b = await req.json().catch(() => ({}));
    if (b.action === "shortcut") {
      const { data: c } = await db.from("ht_config").select("value").eq("key", "shortcut_key").maybeSingle();
      const base = `${SB_URL}/functions/v1/habits?k=${c?.value ?? ""}`;
      const { data: last } = await db.from("ht_app_events").select("event,at").order("at", { ascending: false }).limit(1);
      return json({ open: base + "&e=open", close: base + "&e=close", last: last?.[0] ?? null });
    }
    if (b.action === "month") {
      if (!isDay(b.from) || !isDay(b.to) || b.from > b.to) throw new HttpError(400, "日付の範囲が正しくありません");
      const [w, r, s, di, wu, en, man] = await Promise.all([
        safe(() => workout(uid, b.from, b.to)), safe(() => reading(uid, b.from, b.to)), safe(() => study(uid, b.from, b.to)),
        safe(() => diary(b.from, b.to)), safe(() => wakeup(b.from, b.to)), safe(() => english(uid, b.from, b.to)), manual(uid, b.from, b.to),
      ]);
      const got: Record<string, Auto> = { workout: w, reading: r, study: s, diary: di, wakeup: wu, english: en };
      // 手で直した日を重ねる。fix には「直した結果」と「アプリの記録ではどうだったか」を入れて返す
      const { data: fx, error: fe } = await db.from("ht_fixes").select("habit,day,done").eq("user_id", uid).gte("day", b.from).lte("day", b.to);
      if (fe) throw new HttpError(500, fe.message);
      const auto = AUTO.map((a) => {
        const g = got[a.id], days: Days = { ...g.days }, fix: Record<string, { done: boolean; raw: boolean }> = {};
        for (const f of (fx ?? []).filter((x) => x.habit === a.id)) {
          fix[f.day] = { done: f.done, raw: days[f.day] != null };
          if (f.done) days[f.day] = days[f.day] ?? "手で"; else delete days[f.day];
        }
        return { ...a, auto: true, ...g, days, fix };
      });
      return json({
        auto,
        manual: man,
        wakeLimit: WAKE_LIMIT,
      });
    }
    if (b.action === "toggle") {
      if (!isDay(b.day)) throw new HttpError(400, "日付が正しくありません");
      const { data: h } = await db.from("ht_habits").select("id").eq("id", String(b.id ?? "")).eq("user_id", uid).maybeSingle();
      if (!h) throw new HttpError(404, "習慣が見つかりません");
      if (b.on) {
        const { error } = await db.from("ht_checks").upsert({ user_id: uid, habit_id: h.id, day: b.day }, { onConflict: "habit_id,day" });
        if (error) throw new HttpError(500, error.message);
      } else {
        const { error } = await db.from("ht_checks").delete().eq("habit_id", h.id).eq("day", b.day);
        if (error) throw new HttpError(500, error.message);
      }
      return json({ ok: true });
    }
    if (b.action === "fix") {
      // done: true（つける）/ false（外す）/ null（アプリの記録どおりに戻す）
      if (!isDay(b.day)) throw new HttpError(400, "日付が正しくありません");
      if (!AUTO.some((a) => a.id === b.habit)) throw new HttpError(404, "習慣が見つかりません");
      if (b.day > jstDay(Date.now())) throw new HttpError(400, "先の日は直せません");
      if (b.done === true || b.done === false) {
        const { error } = await db.from("ht_fixes").upsert({ user_id: uid, habit: b.habit, day: b.day, done: b.done, updated_at: new Date().toISOString() }, { onConflict: "user_id,habit,day" });
        if (error) throw new HttpError(500, error.message);
      } else {
        const { error } = await db.from("ht_fixes").delete().eq("user_id", uid).eq("habit", b.habit).eq("day", b.day);
        if (error) throw new HttpError(500, error.message);
      }
      return json({ ok: true });
    }
    if (b.action === "stats") {
      const id = String(b.habit ?? ""), to = jstDay(Date.now()), from = jstDay(Date.now() - 364 * 86400e3);
      const st = await statOf(id, uid, from, to);
      if (AUTO.some((a) => a.id === id)) {
        const { data: fx } = await db.from("ht_fixes").select("day,done").eq("user_id", uid).eq("habit", id).gte("day", from).lte("day", to);
        for (const f of fx ?? []) { if (f.done) st.days[f.day] = st.days[f.day] ?? "手で"; else delete st.days[f.day]; }
      }
      return json({ from, to, ...st });
    }
    if (b.action === "add") {
      const name = String(b.name ?? "").trim().slice(0, 20);
      if (!name) throw new HttpError(400, "名前を入れてください");
      const icon = String(b.icon ?? "").trim().slice(0, 4) || "✓";
      const { data: last } = await db.from("ht_habits").select("sort").eq("user_id", uid).order("sort", { ascending: false }).limit(1);
      const { data, error } = await db.from("ht_habits").insert({ user_id: uid, name, icon, color: String(b.color ?? "#2383e2").slice(0, 9), sort: (last?.[0]?.sort ?? 0) + 1 }).select("id").single();
      if (error) throw new HttpError(500, error.message);
      return json({ id: data.id });
    }
    if (b.action === "rename") {
      const name = String(b.name ?? "").trim().slice(0, 20);
      if (!name) throw new HttpError(400, "名前を入れてください");
      const patch: Record<string, string> = { name };
      if (b.icon) patch.icon = String(b.icon).trim().slice(0, 4);
      const { error } = await db.from("ht_habits").update(patch).eq("id", String(b.id ?? "")).eq("user_id", uid);
      if (error) throw new HttpError(500, error.message);
      return json({ ok: true });
    }
    if (b.action === "remove") {
      // 記録は残したまま一覧から外す
      const { error } = await db.from("ht_habits").update({ archived: true }).eq("id", String(b.id ?? "")).eq("user_id", uid);
      if (error) throw new HttpError(500, error.message);
      return json({ ok: true });
    }
    throw new HttpError(400, "不明な処理です");
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: String((e as Error)?.message ?? e) }, status);
  }
});
