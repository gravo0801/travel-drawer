"use client";

/**
 * 카드 혜택 장부 — 카드 → 회차 → 바우처
 * 카드마다 "회차 마감일(매년 MM-DD)"을 두고, 그 날짜를 기준으로 1년 단위 회차를 자동 계산합니다.
 * 바우처 항목은 한 번만 등록하면 매 회차 새로 생기고, 지난 회차에서 쓰지 않은 것은 '소멸'로 표시됩니다.
 * 어느 회차의 사용인지는 기록 날짜(예약·적용 또는 사용한 날)로 정합니다.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { doc, getFirestore, onSnapshot, serverTimestamp, setDoc } from "firebase/firestore";
import { firebaseApp } from "@/lib/firebase";
import Icon from "./Icon";
import "./voucher.css";

/* ───────────── 데이터 ───────────── */
type Kind = "reserved" | "used";
type Unit = "cycle" | "month";
export type Card = { id: string; issuer: string; name: string; renew: string; note: string };
export type Benefit = { id: string; cardId: string; title: string; quota: number; unit: Unit; since: string; note: string };
export type Rec = { id: string; benefitId: string; kind: Kind; date: string; count: number; note: string };
export type Ledger = { cards: Card[]; benefits: Benefit[]; records: Rec[] };
const EMPTY: Ledger = { cards: [], benefits: [], records: [] };

type SyncMode = "loading" | "local" | "cloud";

const nowKst = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const uid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const text = (v: unknown, n = 160) => (typeof v === "string" ? v : "").trim().slice(0, n);
const isYmd = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(text(v)) && !Number.isNaN(Date.parse(text(v)));
const ymdOr = (v: unknown, d: string) => (isYmd(v) ? text(v) : d);
const positive = (v: unknown, max = 100) => Math.max(1, Math.min(max, Math.trunc(Number(v) || 1)));
const isRenew = (v: unknown) => /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(text(v));
const localKey = (id: string) => `drawer.vouchers.v2.${id}`;
const oldKey = (id: string) => `drawer.vouchers.v1.${id}`;
const syncedKey = (id: string) => `drawer.vouchers.synced.v1.${id}`;
const dirtyKey = (id: string) => `drawer.vouchers.dirty.v1.${id}`;

/* ───────────── 날짜·회차 계산 ───────────── */
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const pad2 = (n: number) => String(n).padStart(2, "0");
const ymdOf = (y: number, m: number, d: number) => `${y}-${pad2(m + 1)}-${pad2(d)}`;
const utc = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8)));
const addDays = (d: string, n: number) => { const x = utc(d); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const lastDay = (y: number, m1: number) => new Date(Date.UTC(y, m1, 0)).getUTCDate();
export const fmtDay = (d: string) => d ? `${d.slice(0, 4)}년 ${+d.slice(5, 7)}월 ${+d.slice(8)}일 (${WD[utc(d).getUTCDay()]})` : "";
const dot = (d: string) => `${d.slice(0, 4)}.${d.slice(5, 7)}.${d.slice(8)}`;
const daysTo = (d: string) => Math.round((utc(d).getTime() - utc(nowKst()).getTime()) / 86400000);

type Cycle = { start: string; end: string };
/** 그 해의 마감일 (2월 29일 같은 날은 그 달 말일로 맞춤) */
const endIn = (y: number, renew: string) => { const m = +renew.slice(0, 2), d = Math.min(+renew.slice(3), lastDay(y, m)); return ymdOf(y, m - 1, d); };
/** 날짜 d가 속한 카드 회차 */
function cycleOf(renew: string, d: string): Cycle {
  const y = +d.slice(0, 4);
  const end = d <= endIn(y, renew) ? endIn(y, renew) : endIn(y + 1, renew);
  return { start: addDays(endIn(+end.slice(0, 4) - 1, renew), 1), end };
}
const prevCycle = (renew: string, c: Cycle) => cycleOf(renew, addDays(c.start, -1));
/** 혜택 단위가 '매월'이면 그 달, 아니면 카드 회차 */
function periodOf(card: Card, b: Benefit, d: string): Cycle {
  if (b.unit === "month") { const y = +d.slice(0, 4), m = +d.slice(5, 7); return { start: ymdOf(y, m - 1, 1), end: ymdOf(y, m - 1, lastDay(y, m)) }; }
  return cycleOf(card.renew, d);
}
const recsIn = (l: Ledger, b: Benefit, c: Cycle) => l.records.filter(r => r.benefitId === b.id && r.date >= c.start && r.date <= c.end);
function tally(l: Ledger, b: Benefit, c: Cycle) {
  const rs = recsIn(l, b, c);
  const used = rs.filter(r => r.kind === "used").reduce((n, r) => n + r.count, 0);
  const reserved = rs.filter(r => r.kind === "reserved").reduce((n, r) => n + r.count, 0);
  return { rs, used, reserved, remaining: Math.max(0, b.quota - used - reserved) };
}
type St = "available" | "reserved" | "used" | "lapsed";
const stText: Record<St, string> = { available: "사용 가능", reserved: "예약·적용", used: "사용 완료", lapsed: "소멸" };
function stateOf(t: ReturnType<typeof tally>, past: boolean): St {
  if (t.remaining === 0) return t.reserved > 0 && !past ? "reserved" : "used";
  if (past) return "lapsed";
  return t.reserved > 0 ? "reserved" : "available";
}

/* ───────────── 정리·이전 ───────────── */
function normalise(input: unknown): Ledger {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const cards: Card[] = [], benefits: Benefit[] = [], records: Rec[] = [];
  const seen = new Set<string>();
  for (const r of (Array.isArray(o.cards) ? o.cards : []).slice(0, 40)) {
    const c = (r ?? {}) as Record<string, unknown>; const issuer = text(c.issuer, 60);
    if (!issuer) continue; const id = text(c.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    cards.push({ id, issuer, name: text(c.name, 100), renew: isRenew(c.renew) ? text(c.renew) : "12-31", note: text(c.note, 700) });
  }
  const cardIds = new Set(cards.map(c => c.id));
  for (const r of (Array.isArray(o.benefits) ? o.benefits : []).slice(0, 200)) {
    const b = (r ?? {}) as Record<string, unknown>; const title = text(b.title, 120); const cardId = text(b.cardId, 80);
    if (!title || !cardIds.has(cardId)) continue; const id = text(b.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    benefits.push({ id, cardId, title, quota: positive(b.quota), unit: b.unit === "month" ? "month" : "cycle", since: ymdOr(b.since, nowKst()), note: text(b.note, 700) });
  }
  const bIds = new Set(benefits.map(b => b.id));
  for (const r of (Array.isArray(o.records) ? o.records : []).slice(0, 2000)) {
    const a = (r ?? {}) as Record<string, unknown>; const benefitId = text(a.benefitId, 80);
    if (!bIds.has(benefitId) || (a.kind !== "reserved" && a.kind !== "used")) continue;
    const id = text(a.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    records.push({ id, benefitId, kind: a.kind, date: ymdOr(a.date, nowKst()), count: positive(a.count), note: text(a.note, 300) });
  }
  return { cards, benefits, records };
}

/** 카드 이름으로 알려 주신 회차 마감일을 정합니다 (나중에 카드 설정에서 바꿀 수 있음) */
function guessRenew(issuer: string, name: string, expires: string) {
  const s = `${issuer} ${name}`.toLowerCase();
  if (s.includes("삼성") && (s.includes("platinum") || s.includes("플래티넘") || s.includes("플래티늄"))) return "03-31";
  if ((s.includes("kb") || s.includes("국민")) && (s.includes("rovl") || s.includes("로블"))) return "11-30";
  return isYmd(expires) ? expires.slice(5) : "12-31";
}
const isSamsungPlat = (c: Card) => guessRenew(c.issuer, c.name, "") === "03-31";
/** 삼성 The Platinum에 추가해 달라고 하신 항목 (횟수·조건은 카드사 안내 확인 후 수정) */
const SAMSUNG_EXTRA = ["항공권 1+1 바우처", "Be My Guest", "아티제 음료 1+1"];

/** 예전(바우처 한 장씩) 기록을 새 구조로 옮김 */
export function migrateV1(input: unknown): Ledger {
  const l: Ledger = { cards: [], benefits: [], records: [] };
  const list = Array.isArray(input) ? input : [];
  const today = nowKst();
  for (const raw of list.slice(0, 150)) {
    const v = (raw ?? {}) as Record<string, unknown>;
    const issuer = text(v.issuer, 60), name = text(v.card, 100), title = text(v.title, 120);
    if (!issuer || !title) continue;
    let card = l.cards.find(c => c.issuer === issuer && c.name === name);
    if (!card) { card = { id: uid(), issuer, name, renew: guessRenew(issuer, name, text(v.expiresAt)), note: "" }; l.cards.push(card); }
    const acts = (Array.isArray(v.activities) ? v.activities : []) as Record<string, unknown>[];
    const dates = acts.map(a => ymdOr(a.date, today)).sort();
    const b: Benefit = { id: text(v.id, 80) || uid(), cardId: card.id, title, quota: positive(v.quota), unit: "cycle", since: cycleOf(card.renew, dates[0] ?? today).start, note: text(v.note, 700) };
    l.benefits.push(b);
    for (const a of acts) if (a.kind === "reserved" || a.kind === "used")
      l.records.push({ id: text(a.id, 80) || uid(), benefitId: b.id, kind: a.kind, date: ymdOr(a.date, today), count: positive(a.count), note: text(a.note, 300) });
  }
  for (const c of l.cards.filter(isSamsungPlat)) {
    const since = cycleOf(c.renew, today).start;
    for (const t of SAMSUNG_EXTRA) if (!l.benefits.some(b => b.cardId === c.id && b.title.replace(/\s/g, "").toLowerCase().includes(t.replace(/\s|바우처/g, "").toLowerCase())))
      l.benefits.push({ id: uid(), cardId: c.id, title: t, quota: 1, unit: "cycle", since, note: "제공 횟수·이용 조건은 카드사 안내를 확인해 수정하세요." });
  }
  return normalise(l);
}
const fromAny = (d: unknown): Ledger => {
  const o = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
  if (o.ledger) return normalise(o.ledger);
  if (Array.isArray(o.cards)) return normalise(o);
  if (Array.isArray(o.items)) return migrateV1(o.items);
  if (Array.isArray(o.vouchers)) return migrateV1(o.vouchers);
  if (Array.isArray(d)) return migrateV1(d);
  return EMPTY;
};
const isEmpty = (l: Ledger) => !l.cards.length;
const same = (a: Ledger, b: Ledger) => JSON.stringify(a) === JSON.stringify(b);
const nk = (v: string) => v.replace(/\s/g, "").toLowerCase();
/** 두 기기에 서로 다른 기록이 있을 때: 지우지 않고 합칩니다 (같은 카드·바우처·기록은 하나로) */
function mergeLedgers(base: Ledger, extra: Ledger): Ledger {
  const out: Ledger = { cards: [...base.cards], benefits: [...base.benefits], records: [...base.records] };
  const cardMap = new Map<string, string>(), benMap = new Map<string, string>();
  for (const c of extra.cards) {
    const hit = out.cards.find(x => x.id === c.id || (nk(x.issuer) === nk(c.issuer) && nk(x.name) === nk(c.name)));
    if (hit) cardMap.set(c.id, hit.id); else { out.cards.push(c); cardMap.set(c.id, c.id); }
  }
  for (const b of extra.benefits) {
    const cardId = cardMap.get(b.cardId) ?? b.cardId;
    const hit = out.benefits.find(x => x.id === b.id || (x.cardId === cardId && nk(x.title) === nk(b.title)));
    if (hit) benMap.set(b.id, hit.id); else { out.benefits.push({ ...b, cardId }); benMap.set(b.id, b.id); }
  }
  for (const r of extra.records) {
    const benefitId = benMap.get(r.benefitId) ?? r.benefitId;
    if (out.records.some(x => x.id === r.id || (x.benefitId === benefitId && x.kind === r.kind && x.date === r.date && x.count === r.count))) continue;
    out.records.push({ ...r, benefitId });
  }
  return normalise(out);
}

/* ───────────── 저장소 (이 기기 + 클라우드 자동 동기화) ───────────── */
function useLedger(user: User | null) {
  const [data, setData] = useState<Ledger>(EMPTY);
  const [mode, setMode] = useState<SyncMode>("loading");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const pending = useRef(false);

  const readLocal = (id: string): Ledger => {
    try {
      const v2 = localStorage.getItem(localKey(id));
      if (v2) return normalise(JSON.parse(v2));
      const v1 = localStorage.getItem(oldKey(id));
      if (v1) { const m = migrateV1(JSON.parse(v1)); localStorage.setItem(localKey(id), JSON.stringify(m)); return m; }
    } catch {}
    return EMPTY;
  };
  const writeLocal = (id: string, l: Ledger) => { try { localStorage.setItem(localKey(id), JSON.stringify(l)); } catch {} };

  useEffect(() => {
    if (!user) return;
    const id = user.uid;
    setData(readLocal(id));
    const app = firebaseApp();
    if (!app) { setMode("local"); setMessage("Firebase 연결 설정을 확인해 주세요. 이 기기에만 저장 중입니다."); return; }
    let dead = false;
    setMode("loading");
    const ref = doc(getFirestore(app), "drawer_voucher_ledgers", id);
    const push = async (l: Ledger) => {
      pending.current = true;
      try {
        await setDoc(ref, { schema: 2, ledger: l, updatedAt: serverTimestamp() });
        try { localStorage.removeItem(dirtyKey(id)); localStorage.setItem(syncedKey(id), "1"); } catch {}
      } finally { pending.current = false; }
    };
    const unsub = onSnapshot(ref, (snap) => {
      if (dead || pending.current || snap.metadata.hasPendingWrites) return;
      void (async () => {
        try {
          const local = readLocal(id);
          const dirty = localStorage.getItem(dirtyKey(id)) === "1";
          const synced = localStorage.getItem(syncedKey(id)) === "1";
          const remote = snap.exists() ? fromAny(snap.data()) : EMPTY;
          let next = remote, upload = false, note = "";
          if (dirty && !isEmpty(local)) { next = local; upload = true; }            // 올리지 못했던 변경을 먼저 반영
          else if (!isEmpty(local) && isEmpty(remote) && !synced) { next = local; upload = true; note = "이 기기의 기록을 클라우드에 올렸습니다."; }
          else if (!isEmpty(local) && !isEmpty(remote) && !synced && !same(local, remote)) { next = mergeLedgers(remote, local); upload = true; note = "이 기기와 클라우드의 기록을 합쳤습니다."; }
          else if (snap.exists() && snap.data().schema !== 2 && !isEmpty(remote)) upload = true;
          if (dead) return;
          setData(next); writeLocal(id, next);
          if (upload) await push(next); else { try { localStorage.setItem(syncedKey(id), "1"); } catch {} }
          if (!dead) { setMode("cloud"); setMessage(note); }
        } catch (e) {
          if (!dead) { setMode("local"); setMessage(`클라우드 동기화 실패 (${(e as { code?: string }).code || "권한 또는 DB 설정"}). 이 기기에는 저장되어 있습니다.`); }
        }
      })();
    }, (err) => { if (!dead) { setMode("local"); setMessage(`클라우드 접근 실패 (${err.code || "권한 또는 DB 설정"}). Firestore 규칙을 확인해 주세요. 이 기기에만 저장 중입니다.`); } });
    return () => { dead = true; unsub(); };
  }, [user?.uid, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(input: Ledger) {
    if (!user) return;
    const next = normalise(input);
    setData(next); writeLocal(user.uid, next);
    const app = firebaseApp();
    if (!app) { setMode("local"); return; }
    pending.current = true; setBusy(true);
    try {
      await setDoc(doc(getFirestore(app), "drawer_voucher_ledgers", user.uid), { schema: 2, ledger: next, updatedAt: serverTimestamp() });
      try { localStorage.removeItem(dirtyKey(user.uid)); localStorage.setItem(syncedKey(user.uid), "1"); } catch {}
      setMode("cloud"); setMessage("");
    } catch (e) {
      try { localStorage.setItem(dirtyKey(user.uid), "1"); } catch {}
      setMode("local");
      setMessage(`클라우드 저장 실패: ${(e as Error).message}. 이 기기에는 저장되었습니다. 연결되면 자동으로 다시 올립니다.`);
    } finally { pending.current = false; setBusy(false); }
  }

  /** 수동 재시도: 구독을 다시 시작해 즉시 동기화를 시도합니다 */
  function connect() { setMode("loading"); setMessage(""); setTick(t => t + 1); }
  return { data, mode, message, busy, save, connect };
}

/* ───────────── 날짜 고르기 (요일이 보이는 달력) ───────────── */
type Preset = { label: string; value: () => string };
function DateField({ label, value, onChange, presets, hint }: { label: string; value: string; onChange: (v: string) => void; presets?: Preset[]; hint?: string }) {
  const [open, setOpen] = useState(false);
  const base = value || nowKst();
  const [view, setView] = useState({ y: +base.slice(0, 4), m: +base.slice(5, 7) - 1 });
  const cal = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (open) { const b = value || nowKst(); setView({ y: +b.slice(0, 4), m: +b.slice(5, 7) - 1 }); cal.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const today = nowKst();
  const first = new Date(Date.UTC(view.y, view.m, 1)).getUTCDay();
  const cells: (string | null)[] = [...Array(first).fill(null), ...Array.from({ length: lastDay(view.y, view.m + 1) }, (_, i) => ymdOf(view.y, view.m, i + 1))];
  const mv = (n: number) => { const d = new Date(Date.UTC(view.y, view.m + n, 1)); setView({ y: d.getUTCFullYear(), m: d.getUTCMonth() }); };
  const pick = (d: string) => { onChange(d); setOpen(false); };
  return (
    <div className="vch-date">
      <span className="vch-date-l">{label}</span>
      <button type="button" className={"vch-date-btn" + (open ? " on" : "")} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <Icon n="calendar" size={16} /><b>{value ? fmtDay(value) : "날짜 선택"}</b>
      </button>
      {hint && <small className="vch-date-hint">{hint}</small>}
      {open && <div ref={cal} className="tcal vch-cal" role="group" aria-label={`${label} 고르기`}>
        <div className="tcal-h">
          <button type="button" className="ibtn" onClick={() => mv(-12)} aria-label="이전 해"><Icon n="left" size={16} /><Icon n="left" size={16} className="l2" /></button>
          <button type="button" className="ibtn" onClick={() => mv(-1)} aria-label="이전 달"><Icon n="left" size={18} /></button>
          <b>{view.y}년 {view.m + 1}월</b>
          <button type="button" className="ibtn" onClick={() => mv(1)} aria-label="다음 달"><Icon n="right" size={18} /></button>
          <button type="button" className="ibtn" onClick={() => mv(12)} aria-label="다음 해"><Icon n="right" size={16} /><Icon n="right" size={16} className="l2" /></button>
        </div>
        <div className="tcal-g">
          {WD.map((w, i) => <span key={w} className={"tw" + (i === 0 ? " sun" : i === 6 ? " sat" : "")}>{w}</span>)}
          {cells.map((d, i) => d === null ? <span key={"e" + i} /> : (
            <button type="button" key={d} onClick={() => pick(d)} aria-label={fmtDay(d)} aria-pressed={d === value}
              className={"td" + (d === today ? " now" : "") + (i % 7 === 0 ? " sun" : i % 7 === 6 ? " sat" : "") + (d === value ? " s e" : "")}>{+d.slice(8)}</button>
          ))}
        </div>
        <div className="vch-presets"><button type="button" onClick={() => pick(today)}>오늘</button>{presets?.map(p => <button type="button" key={p.label} onClick={() => pick(p.value())}>{p.label}</button>)}</div>
      </div>}
    </div>
  );
}

/* ───────────── 오버뷰 위젯 ───────────── */
export function VoucherWidget({ user, onOpen }: { user: User | null; onOpen: () => void }) {
  const { data, mode } = useLedger(user);
  const today = nowKst();
  let avail = 0, res = 0, used = 0;
  const rows = data.cards.map(c => {
    const cyc = cycleOf(c.renew, today); let left = 0;
    for (const b of data.benefits.filter(b => b.cardId === c.id)) { const t = tally(data, b, periodOf(c, b, today)); avail += t.remaining; res += t.reserved; used += t.used; left += t.remaining; }
    return { c, cyc, left };
  }).sort((a, b) => a.cyc.end.localeCompare(b.cyc.end));
  return (
    <div className="vch-widget">
      <div className="vch-metrics">
        <div><b>{avail}</b><small>사용 가능</small></div>
        <div><b>{res}</b><small>예약·적용</small></div>
        <div><b>{used}</b><small>사용 완료</small></div>
      </div>
      {!rows.length ? <p className="vch-empty">카드와 바우처를 등록하면 이번 회차의 남은 혜택과 마감일이 이곳에 표시됩니다.</p>
        : <ul className="vch-next">{rows.map(({ c, cyc, left }) => { const d = daysTo(cyc.end); return (
          <li key={c.id}><span><b>{c.name || c.issuer}</b><small>{c.issuer} · {dot(cyc.end)} 마감 · 남은 혜택 {left}개</small></span>
            <em className={left > 0 && d <= 30 ? "vch-urgent" : ""}>D-{d}</em></li>); })}</ul>}
      <div className="vch-bottom"><span><Icon n="lock" size={13} />{mode === "cloud" ? "클라우드 동기화" : mode === "loading" ? "확인 중" : "이 기기에 저장"}</span>
        <button className="addl" onClick={onOpen}>카드 혜택 관리 <Icon n="arrow" size={14} /></button>
      </div>
    </div>
  );
}

/* ───────────── 관리 화면 ───────────── */
type CardForm = Card;
type BenefitForm = Benefit;
type RecForm = { benefitId: string; kind: Kind; date: string; count: number; note: string; editId?: string };
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

export function VoucherManager({ user }: { user: User | null }) {
  const store = useLedger(user);
  const L = store.data;
  const today = nowKst();
  const [cardF, setCardF] = useState<CardForm | null>(null);
  const [benF, setBenF] = useState<BenefitForm | null>(null);
  const [recF, setRecF] = useState<RecForm | null>(null);
  const [query, setQuery] = useState("");
  const [alert, setAlert] = useState("");
  const [pastOpen, setPastOpen] = useState<Record<string, boolean>>({});
  const file = useRef<HTMLInputElement | null>(null);
  useEffect(() => { if (!cardF && !benF) return; const k = (e: KeyboardEvent) => { if (e.key === "Escape") { setCardF(null); setBenF(null); } }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [cardF, benF]);

  const q = query.trim().toLowerCase();
  const cards = useMemo(() => L.cards.filter(c => !q || `${c.issuer} ${c.name} ${L.benefits.filter(b => b.cardId === c.id).map(b => b.title + " " + b.note).join(" ")}`.toLowerCase().includes(q))
    .sort((a, b) => cycleOf(a.renew, today).end.localeCompare(cycleOf(b.renew, today).end)), [L, q, today]);

  const closeAll = () => { setCardF(null); setBenF(null); setRecF(null); setAlert(""); };
  const cardOf = (b: Benefit) => L.cards.find(c => c.id === b.cardId)!;

  async function saveCard() {
    if (!cardF || !cardF.issuer.trim()) { setAlert("카드사를 입력해 주세요."); return; }
    const c: Card = { ...cardF, id: cardF.id || uid(), issuer: cardF.issuer.trim(), name: cardF.name.trim(), note: cardF.note.trim() };
    await store.save({ ...L, cards: [...L.cards.filter(x => x.id !== c.id), c] });
    closeAll();
  }
  async function removeCard(c: Card) {
    if (!window.confirm(`${c.issuer} ${c.name} 카드와 모든 바우처·기록을 삭제할까요?`)) return;
    const bIds = new Set(L.benefits.filter(b => b.cardId === c.id).map(b => b.id));
    await store.save({ cards: L.cards.filter(x => x.id !== c.id), benefits: L.benefits.filter(b => !bIds.has(b.id)), records: L.records.filter(r => !bIds.has(r.benefitId)) });
  }
  async function saveBenefit() {
    if (!benF || !benF.title.trim()) { setAlert("바우처 이름을 입력해 주세요."); return; }
    const card = L.cards.find(c => c.id === benF.cardId); if (!card) { setAlert("카드를 선택해 주세요."); return; }
    const b: Benefit = { ...benF, id: benF.id || uid(), title: benF.title.trim(), quota: positive(benF.quota), note: benF.note.trim() };
    const t = tally(L, b, periodOf(card, b, today));
    if (t.used + t.reserved > b.quota) { setAlert(`이번 회차에 이미 ${t.used + t.reserved}회가 기록되어 있어 제공 횟수를 그보다 줄일 수 없습니다.`); return; }
    await store.save({ ...L, benefits: [...L.benefits.filter(x => x.id !== b.id), b] });
    closeAll();
  }
  async function removeBenefit(b: Benefit) {
    if (!window.confirm(`'${b.title}'과 모든 회차의 기록을 삭제할까요?`)) return;
    await store.save({ ...L, benefits: L.benefits.filter(x => x.id !== b.id), records: L.records.filter(r => r.benefitId !== b.id) });
  }
  async function saveRec() {
    if (!recF) return;
    const b = L.benefits.find(x => x.id === recF.benefitId); if (!b) return;
    const card = cardOf(b);
    if (!isYmd(recF.date)) { setAlert("날짜를 선택해 주세요."); return; }
    const per = periodOf(card, b, recF.date);
    const prev = recF.editId ? L.records.find(r => r.id === recF.editId) : undefined;
    const t = tally({ ...L, records: L.records.filter(r => r.id !== recF.editId) }, b, per);
    const n = Math.trunc(Number(recF.count) || 0);
    if (n < 1) { setAlert("횟수는 1 이상이어야 합니다."); return; }
    if (n > t.remaining) { setAlert(`${dot(per.start)} ~ ${dot(per.end)} 회차에 남은 횟수는 ${t.remaining}회입니다. 날짜가 맞는지 확인하거나, 바우처 수정에서 제공 횟수를 늘려 주세요.`); return; }
    const rec: Rec = { id: prev?.id ?? uid(), benefitId: b.id, kind: recF.kind, date: recF.date, count: n, note: recF.note.trim().slice(0, 300) };
    const records = prev ? L.records.map(r => r.id === prev.id ? rec : r) : [...L.records, rec];
    const benefits = rec.date < b.since ? L.benefits.map(x => x.id === b.id ? { ...x, since: per.start } : x) : L.benefits;
    await store.save({ ...L, benefits, records });
    closeAll();
  }
  async function removeRec(r: Rec) {
    if (!window.confirm("이 기록을 삭제할까요?")) return;
    await store.save({ ...L, records: L.records.filter(x => x.id !== r.id) });
    setRecF(null);
  }
  async function markUsed(r: Rec) { await store.save({ ...L, records: L.records.map(x => x.id === r.id ? { ...x, kind: "used" as const } : x) }); }

  function exportJson() {
    const blob = new Blob([JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), ledger: L }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = `drawer-vouchers-${today}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function importJson(f: File | undefined) {
    if (!f) return;
    if (f.size > 1024 * 1024) { setAlert("JSON 파일은 1MB 이하만 가져올 수 있습니다."); return; }
    try {
      const fresh = fromAny(JSON.parse(await f.text()));
      if (isEmpty(fresh)) throw new Error("유효한 카드 혜택 기록이 없습니다.");
      if (!isEmpty(L) && !window.confirm("가져온 파일로 지금 기록을 바꿀까요? 먼저 JSON 백업을 권장합니다.")) return;
      await store.save(fresh); setAlert(`카드 ${fresh.cards.length}개, 바우처 ${fresh.benefits.length}개를 가져왔습니다.`);
    } catch (e) { setAlert("가져오기 실패: " + (e as Error).message); }
    if (file.current) file.current.value = "";
  }

  /* 기록 줄 + 수정 상자 */
  const recRow = (r: Rec) => recF?.editId === r.id ? null : (
    <li key={r.id}><span className={"vch-dot " + r.kind} />
      <button type="button" className="vch-rec" onClick={() => { closeAll(); setRecF({ benefitId: r.benefitId, kind: r.kind, date: r.date, count: r.count, note: r.note, editId: r.id }); }} title="눌러서 이 기록 수정">
        <b>{r.kind === "used" ? "사용 완료" : "예약·적용"} {r.count}회</b><small>{fmtDay(r.date)}{r.note ? " · " + r.note : ""}</small>
      </button>
      {r.kind === "reserved" && <button className="vch-smallbtn" onClick={() => void markUsed(r)}>이용 완료로 전환</button>}
    </li>
  );
  const recEditor = (b: Benefit) => {
    if (!recF || recF.benefitId !== b.id) return null;
    const card = cardOf(b); const per = isYmd(recF.date) ? periodOf(card, b, recF.date) : null;
    const room = per ? tally({ ...L, records: L.records.filter(r => r.id !== recF.editId) }, b, per).remaining : 0;
    const cur = cycleOf(card.renew, today);
    const which = per && per.end < (b.unit === "month" ? periodOf(card, b, today).start : cur.start) ? "지난 회차" : per && per.start > (b.unit === "month" ? periodOf(card, b, today).end : cur.end) ? "다음 회차" : "이번 회차";
    return (
      <div className="vch-subform">
        <strong>{recF.editId ? "기록 수정" : "새 기록"} · {b.title}</strong>
        {alert && <p className="vch-notice" role="alert" style={{ margin: "0 0 10px" }}>{alert}</p>}
        <div className="vch-kind" role="radiogroup" aria-label="구분">
          {(["reserved", "used"] as const).map(k => <button type="button" key={k} role="radio" aria-checked={recF.kind === k} onClick={() => setRecF({ ...recF, kind: k })}>{k === "reserved" ? "예약·적용" : "사용 완료"}</button>)}
        </div>
        <div className="vch-fields">
          <div className="wide"><DateField label="날짜 (예약·적용 또는 사용한 날)" value={recF.date} onChange={d => setRecF({ ...recF, date: d })}
            hint={per ? `→ ${which} (${dot(per.start)} ~ ${dot(per.end)}) 기록으로 들어갑니다` : undefined} /></div>
          <label><span>횟수 <small>(이 회차 최대 {room}회)</small></span><input type="number" inputMode="numeric" min="1" max={Math.max(1, room)} value={recF.count} onChange={e => setRecF({ ...recF, count: +e.target.value })} /></label>
          <label className="wide">설명<input maxLength={300} placeholder="예: 방콕 호텔 1박 예약에 적용" value={recF.note} onChange={e => setRecF({ ...recF, note: e.target.value })} /></label>
        </div>
        <div className="vch-formactions">
          {recF.editId && <button className="vch-smallbtn vch-del" onClick={() => { const r = L.records.find(x => x.id === recF.editId); if (r) void removeRec(r); }}>이 기록 삭제</button>}
          <button className="xbtn line xsm" onClick={closeAll}>취소</button>
          <button className="xbtn xpri xsm" disabled={store.busy} onClick={() => void saveRec()}>{recF.editId ? "수정 저장" : "기록 저장"}</button>
        </div>
      </div>
    );
  };

  return (
    <main className="pg vch-page">
      <div className="hello">
        <div><p className="xeye">Your benefits, in one place</p><h1>카드 혜택 <em>관리</em></h1><p className="lead">카드마다 회차 마감일을 정하면, 바우처가 회차별로 새로 생기고 지난 회차의 미사용분은 소멸로 표시됩니다.</p></div>
        <button className="xbtn xpri" onClick={() => { closeAll(); setCardF({ id: "", issuer: "", name: "", renew: "12-31", note: "" }); }}><Icon n="plus" size={17} />카드 추가</button>
      </div>

      <div className="vch-toolbar xcard">
        <div className="vch-sync"><span className={"vch-led " + (store.mode === "cloud" ? "ok" : "loc")} />
          <div><b>{store.mode === "cloud" ? "클라우드 동기화" : store.mode === "loading" ? "연결 확인 중" : "이 기기에만 저장 중"}</b>
            <small>{store.mode === "cloud" ? "기록이 자동으로 저장되고, 로그인한 모든 기기에서 같은 내용이 보입니다." : "클라우드에 연결되면 자동으로 올립니다. 그때까지 JSON 백업을 권장합니다."}</small></div></div>
        <div className="vch-actions">
          <button className="xbtn line xsm" onClick={exportJson}><Icon n="move" size={15} />JSON 백업</button>
          <button className="xbtn line xsm" onClick={() => file.current?.click()}>JSON 가져오기</button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={e => void importJson(e.target.files?.[0])} />
          {store.mode !== "cloud" && <button className="xbtn line xsm" disabled={store.busy} onClick={() => store.connect()}>{store.busy ? "연결 중…" : "다시 동기화"}</button>}
        </div>
      </div>
      {(store.message || (alert && !cardF && !benF && !recF)) && <p className="vch-notice" role="status">{(!cardF && !benF && !recF && alert) || store.message}</p>}
      {L.cards.length > 0 && <div className="vch-filters"><input aria-label="혜택 검색" placeholder="카드사 · 카드명 · 바우처 검색" value={query} onChange={e => setQuery(e.target.value)} /><span>카드 {cards.length}개</span></div>}

      {!L.cards.length && <div className="xcard vch-blank"><Icon n="note" size={26} /><b>아직 등록된 카드가 없습니다.</b>
        <p>카드와 회차 마감일(예: 매년 11월 30일)을 등록한 뒤, 그 카드의 바우처를 추가하세요.</p>
        <button className="xbtn xpri xsm" onClick={() => setCardF({ id: "", issuer: "", name: "", renew: "12-31", note: "" })}>첫 카드 등록</button></div>}

      <div className="vch-cards">
        {cards.map(c => {
          const cur = cycleOf(c.renew, today), dl = daysTo(cur.end);
          const bens = L.benefits.filter(b => b.cardId === c.id).sort((a, b) => a.title.localeCompare(b.title, "ko"));
          const curT = bens.map(b => ({ b, per: periodOf(c, b, today), t: tally(L, b, periodOf(c, b, today)) }));
          const left = curT.reduce((n, x) => n + x.t.remaining, 0);
          // 지난 회차: 가장 이른 시작 회차부터 직전 회차까지
          const earliest = bens.reduce((m, b) => (b.since < m ? b.since : m), cur.start);
          const pasts: Cycle[] = []; for (let p = prevCycle(c.renew, cur); p.end >= earliest && pasts.length < 6; p = prevCycle(c.renew, p)) pasts.push(p);
          return (
            <section key={c.id} className="xcard vch-cardbox">
              <header className="vch-cardtop">
                <div><small>{c.issuer}</small><h2>{c.name || c.issuer}</h2></div>
                <div className="vch-cardbtns">
                  <button className="vch-smallbtn" onClick={() => { closeAll(); setCardF({ ...c }); }}>카드 설정</button>
                  <button className="vch-smallbtn" onClick={() => void removeCard(c)}>삭제</button>
                </div>
              </header>
              <div className={"vch-cycle" + (left > 0 && dl <= 30 ? " soon" : "")}>
                <span><Icon n="calendar" size={15} />이번 회차 <b>{dot(cur.start)} ~ {dot(cur.end)}</b></span>
                <em>마감 D-{dl}</em>
                <span className="vch-cycle-left">남은 바우처 <b>{left}</b>개</span>
              </div>
              {c.note && <p className="vch-note">{c.note}</p>}

              <div className="vch-bens">
                {curT.map(({ b, per, t }) => { const st = stateOf(t, false); return (
                  <article key={b.id} className="vch-ben">
                    <div className="vch-cardhead">
                      <div><h3>{b.title}</h3><small>{b.unit === "month" ? `매월 ${b.quota}회 · ${+per.start.slice(5, 7)}월분` : `회차당 ${b.quota}회`}</small></div>
                      <span className={"vch-status " + st}>{stText[st]}</span>
                    </div>
                    <div className="vch-progress" aria-label={`사용 ${t.used}회, 예약 ${t.reserved}회, 잔여 ${t.remaining}회`}>
                      <span style={{ width: `${Math.min(100, t.used / b.quota * 100)}%` }} className="used" />
                      <span style={{ width: `${Math.min(100, t.reserved / b.quota * 100)}%` }} className="reserved" />
                    </div>
                    <div className="vch-stats"><span>사용 <b>{t.used}</b></span><span>예약 <b>{t.reserved}</b></span><span>잔여 <b>{t.remaining}</b> / {b.quota}</span></div>
                    {b.note && <button type="button" className="vch-note" onClick={() => { closeAll(); setBenF({ ...b }); }} title="눌러서 메모 수정">{b.note}</button>}
                    {t.rs.length > 0 && <ul className="vch-history">{[...t.rs].sort((x, y) => y.date.localeCompare(x.date)).map(recRow)}</ul>}
                    {recEditor(b)}
                    <div className="vch-cardactions">
                      <button className="xbtn line xsm" disabled={!t.remaining} onClick={() => { closeAll(); setRecF({ benefitId: b.id, kind: "reserved", date: today, count: 1, note: "" }); }}>예약·적용 기록</button>
                      <button className="xbtn line xsm" disabled={!t.remaining} onClick={() => { closeAll(); setRecF({ benefitId: b.id, kind: "used", date: today, count: 1, note: "" }); }}>사용 완료 기록</button>
                      <button className="vch-smallbtn" onClick={() => { closeAll(); setBenF({ ...b }); }}>수정</button>
                      <button className="vch-smallbtn" onClick={() => void removeBenefit(b)}>삭제</button>
                    </div>
                  </article>
                ); })}
                <button className="vch-addben" onClick={() => { closeAll(); setBenF({ id: "", cardId: c.id, title: "", quota: 1, unit: "cycle", since: cur.start, note: "" }); }}><Icon n="plus" size={16} />이 카드에 바우처 추가</button>
              </div>

              {pasts.length > 0 && <div className="vch-past">
                <button className="vch-pasthead" aria-expanded={!!pastOpen[c.id]} onClick={() => setPastOpen({ ...pastOpen, [c.id]: !pastOpen[c.id] })}>
                  <Icon n={pastOpen[c.id] ? "down" : "right"} size={15} />지난 회차 {pasts.length}개
                  <small>{(() => { const p = pasts[0]; const xs = bens.filter(b => b.unit === "cycle" && b.since <= p.end).map(b => stateOf(tally(L, b, p), true)); return `직전 회차: 사용 ${xs.filter(s => s === "used").length} · 소멸 ${xs.filter(s => s === "lapsed").length}`; })()}</small>
                </button>
                {pastOpen[c.id] && pasts.map(p => (
                  <div key={p.end} className="vch-pastcyc">
                    <b className="vch-pastrange">{dot(p.start)} ~ {dot(p.end)}</b>
                    <ul>{bens.filter(b => b.since <= p.end).map(b => {
                      const t = tally(L, b, p); const st: St = b.unit === "month" ? (t.used + t.reserved > 0 ? "used" : "lapsed") : stateOf(t, true);
                      return (
                        <li key={b.id}>
                          <div className="vch-pastrow"><span>{b.title}</span>
                            <span className={"vch-status " + st}>{b.unit === "month" ? `${t.used + t.reserved}회 사용` : st === "used" ? `사용 ${t.used + t.reserved}/${b.quota}` : t.used + t.reserved > 0 ? `${t.used + t.reserved}/${b.quota} · ${t.remaining}회 소멸` : "소멸"}</span></div>
                          {t.rs.length > 0 && <ul className="vch-history">{[...t.rs].sort((x, y) => y.date.localeCompare(x.date)).map(recRow)}</ul>}
                          {recEditor(b)}
                        </li>
                      ); })}</ul>
                  </div>
                ))}
              </div>}
            </section>
          );
        })}
      </div>

      {cardF && <div className="scrim2" onClick={closeAll}>
        <div className="dlg vch-dialog" role="dialog" aria-modal="true" aria-label="카드 설정" onClick={e => e.stopPropagation()}>
          <header><div><p className="xeye">Card</p><h2>{cardF.id ? "카드 설정" : "새 카드"}</h2></div><button className="ibtn" aria-label="닫기" onClick={closeAll}><Icon n="close" /></button></header>
          {alert && <p className="vch-notice" role="alert" style={{ margin: "12px 24px 0" }}>{alert}</p>}
          <div className="vch-fields">
            <label>카드사 *<input maxLength={60} placeholder="예: KB국민카드" value={cardF.issuer} onChange={e => setCardF({ ...cardF, issuer: e.target.value })} /></label>
            <label>카드명<input maxLength={100} placeholder="예: ROVL" value={cardF.name} onChange={e => setCardF({ ...cardF, name: e.target.value })} /></label>
            <div className="wide vch-renew">
              <span className="vch-date-l">회차 마감일 (매년)</span>
              <div className="vch-renew-row">
                <select aria-label="월" value={+cardF.renew.slice(0, 2)} onChange={e => { const m = +e.target.value; const d = Math.min(+cardF.renew.slice(3), lastDay(2025, m)); setCardF({ ...cardF, renew: `${pad2(m)}-${pad2(d)}` }); }}>
                  {MONTHS.map(m => <option key={m} value={m}>{m}월</option>)}
                </select>
                <select aria-label="일" value={+cardF.renew.slice(3)} onChange={e => setCardF({ ...cardF, renew: `${cardF.renew.slice(0, 2)}-${pad2(+e.target.value)}` })}>
                  {Array.from({ length: lastDay(2025, +cardF.renew.slice(0, 2)) }, (_, i) => i + 1).map(d => <option key={d} value={d}>{d}일</option>)}
                </select>
                <button type="button" className="vch-presets-1" onClick={() => setCardF({ ...cardF, renew: `${cardF.renew.slice(0, 2)}-${pad2(lastDay(2025, +cardF.renew.slice(0, 2)))}` })}>말일</button>
              </div>
              <small className="vch-date-hint">이번 회차: {dot(cycleOf(cardF.renew, today).start)} ~ {dot(cycleOf(cardF.renew, today).end)} · 다음 날부터 새 바우처가 생깁니다</small>
            </div>
            <label className="wide">메모<textarea rows={2} maxLength={700} placeholder="연회비 결제월, 실적 조건 등. 카드번호는 입력하지 마세요." value={cardF.note} onChange={e => setCardF({ ...cardF, note: e.target.value })} /></label>
          </div>
          <footer><p className="hint">카드사마다 회차 기준(연회비 결제일·발급월 등)이 다를 수 있어 카드사 안내를 확인해 맞춰 주세요.</p>
            <div className="xrow"><button className="xbtn line" onClick={closeAll}>취소</button><button className="xbtn xpri" disabled={store.busy} onClick={() => void saveCard()}><Icon n="check" size={16} />저장</button></div></footer>
        </div>
      </div>}

      {benF && <div className="scrim2" onClick={closeAll}>
        <div className="dlg vch-dialog" role="dialog" aria-modal="true" aria-label="바우처 편집" onClick={e => e.stopPropagation()}>
          <header><div><p className="xeye">Voucher</p><h2>{benF.id ? "바우처 수정" : "새 바우처"}</h2></div><button className="ibtn" aria-label="닫기" onClick={closeAll}><Icon n="close" /></button></header>
          {alert && <p className="vch-notice" role="alert" style={{ margin: "12px 24px 0" }}>{alert}</p>}
          <div className="vch-fields">
            <label className="wide">카드<select value={benF.cardId} onChange={e => setBenF({ ...benF, cardId: e.target.value })}>{L.cards.map(c => <option key={c.id} value={c.id}>{c.issuer} {c.name}</option>)}</select></label>
            <label className="wide">바우처 이름 *<input maxLength={120} placeholder="예: 항공권 1+1 바우처" value={benF.title} onChange={e => setBenF({ ...benF, title: e.target.value })} /></label>
            <label>제공 횟수<input type="number" inputMode="numeric" min="1" max="100" value={benF.quota} onChange={e => setBenF({ ...benF, quota: +e.target.value })} /></label>
            <label>주기<select value={benF.unit} onChange={e => setBenF({ ...benF, unit: e.target.value as Unit })}><option value="cycle">카드 회차마다</option><option value="month">매월</option></select></label>
            <div className="wide"><DateField label="기록 시작일" value={benF.since} onChange={d => setBenF({ ...benF, since: d })} hint="이 날짜 이전 회차는 '지난 회차'에 표시하지 않습니다" /></div>
            <label className="wide">메모<textarea rows={3} maxLength={700} placeholder="이용 조건·주의사항 등. 예약번호·인증정보는 입력하지 마세요." value={benF.note} onChange={e => setBenF({ ...benF, note: e.target.value })} /></label>
          </div>
          <footer><p className="hint">바우처는 한 번만 등록하면 매 회차 새로 생깁니다.</p>
            <div className="xrow"><button className="xbtn line" onClick={closeAll}>취소</button><button className="xbtn xpri" disabled={store.busy} onClick={() => void saveBenefit()}><Icon n="check" size={16} />저장</button></div></footer>
        </div>
      </div>}

      <p className="priv vch-footer"><Icon n="lock" size={13} />이 데이터는 공개 GitHub 저장소에 기록되지 않습니다. Firestore 보안 규칙 적용 전에는 로컬 보관을 이용하세요.</p>
    </main>
  );
}
