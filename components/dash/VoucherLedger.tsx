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

import {
  EMPTY, WD, nowKst, uid, isYmd, positive, pad2, ymdOf, utc, addDays, lastDay, fmtDay, dot,
  daysTo, cycleOf, prevCycle, periodOf, tally, stateOf, stText, normalise,
  migrateV1, fromAny, isEmpty, same, mergeLedgers, knownRenew, renewLabel, cycleLabel, historyPeriods,
} from "@/lib/voucher-ledger";
import type { Kind, Unit, Card, Benefit, Rec, Ledger, Cycle, St } from "@/lib/voucher-ledger";
export { fmtDay, migrateV1 } from "@/lib/voucher-ledger";
export type { Card, Benefit, Rec, Ledger } from "@/lib/voucher-ledger";

type SyncMode = "loading" | "local" | "cloud";
const localKey = (id: string) => `drawer.vouchers.v2.${id}`;
const oldKey = (id: string) => `drawer.vouchers.v1.${id}`;
const syncedKey = (id: string) => `drawer.vouchers.synced.v1.${id}`;
const dirtyKey = (id: string) => `drawer.vouchers.dirty.v1.${id}`;

/** 자정 경계와 잠든 탭 복귀 시 한국 날짜로 회차를 갱신합니다. */
function useKstToday() {
  const [today, setToday] = useState(nowKst);
  useEffect(() => {
    const refresh = () => setToday(nowKst());
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return today;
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
          else if (snap.exists() && !isEmpty(remote) && (snap.data().schema !== 2 || !Array.isArray(snap.data().ledger?.benefits) || snap.data().ledger.benefits.some((b: { legacyNoteReviewed?: boolean } | null) => b?.legacyNoteReviewed !== true))) upload = true;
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
  const today = useKstToday();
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
  const today = useKstToday();
  let avail = 0, res = 0, used = 0;
  const rows = data.cards.map(c => {
    const cyc = cycleOf(c.renew, today); let left = 0;
    for (const b of data.benefits.filter(b => b.cardId === c.id)) { const t = tally(data, b, periodOf(c, b, today)); avail += t.remaining; res += t.reserved; used += t.used; left += t.remaining; }
    return { c, cyc, left };
  }).sort((a, b) => a.cyc.end.localeCompare(b.cyc.end));
  return (
    <div className="vch-widget">
      <small className="vch-period-caption">각 카드의 현재 이용기간 기준 · 매월 혜택은 이번 달 기준</small>
      <div className="vch-metrics">
        <div><b>{avail}</b><small>사용 가능</small></div>
        <div><b>{res}</b><small>예약·적용</small></div>
        <div><b>{used}</b><small>사용 완료</small></div>
      </div>
      {!rows.length ? <p className="vch-empty">카드와 바우처를 등록하면 이번 회차의 남은 혜택과 마감일이 이곳에 표시됩니다.</p>
        : <ul className="vch-next">{rows.map(({ c, cyc, left }) => { const d = daysTo(cyc.end, today); return (
          <li key={c.id}><span><b>{c.name || c.issuer}</b><small>{dot(cyc.start)} ~ {dot(cyc.end)} · 잔여 {left}회</small><small>다음 발급 {dot(addDays(cyc.end, 1))}</small></span>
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
type RecForm = { benefitId: string; kind: Kind; date: string; count: number; note: string; cycleEnd?: string; editId?: string };
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

export function VoucherManager({ user }: { user: User | null }) {
  const store = useLedger(user);
  const L = store.data;
  const today = useKstToday();
  const [cardF, setCardF] = useState<CardForm | null>(null);
  const [benF, setBenF] = useState<BenefitForm | null>(null);
  const [recF, setRecF] = useState<RecForm | null>(null);
  const [query, setQuery] = useState("");
  const [alert, setAlert] = useState("");
  const [historyEnd, setHistoryEnd] = useState<Record<string, string>>({});
  const file = useRef<HTMLInputElement | null>(null);
  useEffect(() => { if (!cardF && !benF) return; const k = (e: KeyboardEvent) => { if (e.key === "Escape") { setCardF(null); setBenF(null); } }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [cardF, benF]);

  const q = query.trim().toLowerCase();
  const cards = useMemo(() => L.cards.filter(c => !q || `${c.issuer} ${c.name} ${L.benefits.filter(b => b.cardId === c.id).map(b => b.title + " " + b.note).join(" ")}`.toLowerCase().includes(q))
    .sort((a, b) => cycleOf(a.renew, today).end.localeCompare(cycleOf(b.renew, today).end)), [L, q, today]);

  const closeAll = () => { setCardF(null); setBenF(null); setRecF(null); setAlert(""); };
  const cardOf = (b: Benefit) => L.cards.find(c => c.id === b.cardId)!;

  async function saveCard() {
    if (!cardF || !cardF.issuer.trim()) { setAlert("카드사를 입력해 주세요."); return; }
    const c: Card = { ...cardF, id: cardF.id || uid(), issuer: cardF.issuer.trim(), name: cardF.name.trim(), renew: knownRenew(cardF.issuer, cardF.name) ?? cardF.renew, note: cardF.note.trim() };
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
    const b: Benefit = { ...benF, id: benF.id || uid(), title: benF.title.trim(), quota: positive(benF.quota), legacyNoteReviewed: true, note: benF.note.trim() };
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
    const per = periodOf(card, b, b.unit === "cycle" && recF.cycleEnd ? recF.cycleEnd : recF.date);
    const prev = recF.editId ? L.records.find(r => r.id === recF.editId) : undefined;
    const t = tally({ ...L, records: L.records.filter(r => r.id !== recF.editId) }, b, per);
    const n = Math.trunc(Number(recF.count) || 0);
    if (n < 1) { setAlert("횟수는 1 이상이어야 합니다."); return; }
    if (n > t.remaining) { setAlert(`${dot(per.start)} ~ ${dot(per.end)} 회차에 남은 횟수는 ${t.remaining}회입니다. 날짜가 맞는지 확인하거나, 바우처 수정에서 제공 횟수를 늘려 주세요.`); return; }
    const rec: Rec = { id: prev?.id ?? uid(), benefitId: b.id, kind: recF.kind, date: recF.date, count: n, note: recF.note.trim().slice(0, 300), ...(b.unit === "cycle" && recF.cycleEnd ? { cycleEnd: recF.cycleEnd } : {}) };
    const records = prev ? L.records.map(r => r.id === prev.id ? rec : r) : [...L.records, rec];
    const benefits = per.start < b.since ? L.benefits.map(x => x.id === b.id ? { ...x, since: per.start } : x) : L.benefits;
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
      <button type="button" className="vch-rec" onClick={() => { closeAll(); setRecF({ benefitId: r.benefitId, kind: r.kind, date: r.date, count: r.count, note: r.note, cycleEnd: r.cycleEnd, editId: r.id }); }} title="눌러서 이 기록 수정">
        <b>{r.kind === "used" ? "사용 완료" : "예약·적용"} {r.count}회</b><small>{fmtDay(r.date)}{r.note ? " · " + r.note : ""}</small>
      </button>
      {r.kind === "reserved" && <button className="vch-smallbtn" onClick={() => void markUsed(r)}>이용 완료로 전환</button>}
    </li>
  );
  const recEditor = (b: Benefit, shown?: Cycle) => {
    if (!recF || recF.benefitId !== b.id) return null;
    const card = cardOf(b); const per = isYmd(recF.date) ? periodOf(card, b, b.unit === "cycle" && recF.cycleEnd ? recF.cycleEnd : recF.date) : null;
    if (shown && per && (per.end < shown.start || per.start > shown.end)) return null;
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
            hint={per ? `→ ${which} (${dot(per.start)} ~ ${dot(per.end)})에서 차감합니다. 예약 바우처는 숙박·탑승일 대신 예약·적용일을 유지하세요.` : undefined} /></div>
          {b.unit === "cycle" && <label className="wide">차감할 바우처 회차<select value={recF.cycleEnd || ""} onChange={e => setRecF({ ...recF, cycleEnd: e.target.value || undefined })}>
            <option value="">날짜에 맞춰 자동 선택</option>
            {historyPeriods(L, card, recF.date > today ? recF.date : today).map(p => <option key={p.end} value={p.end}>{cycleLabel(p)}</option>)}
          </select><small>예약·이용 날짜와 바우처 회차가 다르면 해당 회차를 직접 선택하세요.</small></label>}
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
        <div><p className="xeye">Your benefits, in one place</p><h1>카드 혜택 <em>관리</em></h1><p className="lead">매년 새 발급일에 사용·예약 횟수를 새로 계산합니다. 이전 이용기간의 기록은 보관하고 미사용분은 소멸로 표시합니다.</p></div>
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
          const cur = cycleOf(c.renew, today), dl = daysTo(cur.end, today);
          const bens = L.benefits.filter(b => b.cardId === c.id).sort((a, b) => a.title.localeCompare(b.title, "ko"));
          const curT = bens.map(b => ({ b, per: periodOf(c, b, today), t: tally(L, b, periodOf(c, b, today)) }));
          const left = curT.reduce((n, x) => n + x.t.remaining, 0);
          const periods = historyPeriods(L, c, today);
          const selected = periods.find(p => p.end === historyEnd[c.id]) ?? periods[1] ?? cur;
          const historyBens = bens.filter(b => b.since <= selected.end || !!b.notesByCycle?.[selected.end] || tally(L, b, selected).rs.length > 0);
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
                <span><Icon n="calendar" size={15} />현재 바우처 이용기간 <b>{dot(cur.start)} ~ {dot(cur.end)}</b></span>
                <em>마감 D-{dl}</em>
                <span className="vch-cycle-left">이번 기간 잔여 <b>{left}</b>회</span>
              </div>
              <div className="vch-renewal-info">
                <strong>{renewLabel(c.renew)}</strong>
                <span>다음 발급일 <b>{dot(addDays(cur.end, 1))}</b> · 연간 혜택은 새 이용기간에 다시 계산하며, 매월 혜택은 매월 1일 갱신</span>
                <small>이전 기간의 미사용분은 이월되지 않습니다. 예약·적용 기록은 예약일 기준으로 차감하며, 이용 완료로 바꿔도 같은 기간에 남습니다.</small>
              </div>
              {c.note && <p className="vch-note">{c.note}</p>}

              <div className="vch-bens">
                {curT.map(({ b, per, t }) => { const st = stateOf(t, false); return (
                  <article key={b.id} className="vch-ben">
                    <div className="vch-cardhead">
                      <div><h3>{b.title}</h3><small>{b.unit === "month" ? `매월 ${b.quota}회 · ${+per.start.slice(5, 7)}월분` : `현재 이용기간 ${b.quota}회`}</small></div>
                      <span className={"vch-status " + st}>{stText[st]}</span>
                    </div>
                    <div className="vch-progress" aria-label={`사용 ${t.used}회, 예약 ${t.reserved}회, 잔여 ${t.remaining}회`}>
                      <span style={{ width: `${Math.min(100, t.used / b.quota * 100)}%` }} className="used" />
                      <span style={{ width: `${Math.min(100, t.reserved / b.quota * 100)}%` }} className="reserved" />
                    </div>
                    <div className="vch-stats"><span>사용 <b>{t.used}</b></span><span>예약 <b>{t.reserved}</b></span><span>잔여 <b>{t.remaining}</b> / {b.quota}</span></div>
                    {b.note && <button type="button" className="vch-note" onClick={() => { closeAll(); setBenF({ ...b }); }} title="눌러서 메모 수정">{b.note}</button>}
                    {t.rs.length > 0 && <ul className="vch-history">{[...t.rs].sort((x, y) => y.date.localeCompare(x.date)).map(recRow)}</ul>}
                    {b.notesByCycle?.[cur.end] && <p className="vch-note"><b>이번 회차 사용 메모</b><br />{b.notesByCycle[cur.end]}</p>}
                    {recEditor(b, per)}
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

              <details className="vch-past vch-year-history">
                <summary>회차별 사용처 조회 · {selected.end.slice(0, 4)}년 회차</summary>
                <label className="vch-history-select">조회할 바우처 회차
                  <select aria-label={`${c.name || c.issuer} 조회 회차`} value={selected.end} onChange={e => { closeAll(); setHistoryEnd({ ...historyEnd, [c.id]: e.target.value }); }}>
                    {periods.map(p => <option key={p.end} value={p.end}>{cycleLabel(p)}{p.end === cur.end ? " · 현재" : ""}</option>)}
                  </select>
                </label>
                <div className="vch-pastcyc">
                  <b className="vch-pastrange">{cycleLabel(selected)}</b>
                  <p className="vch-period-caption">회차는 만료되는 연도를 기준으로 표시합니다. 사용처·예약 내용은 아래 기록 또는 사용 메모에서 확인하세요.</p>
                  {!historyBens.length && <p className="vch-empty">이 회차에 등록된 바우처 내역이 없습니다.</p>}
                  <ul>{historyBens.map(b => {
                    const t = tally(L, b, selected), past = selected.end < cur.start;
                    const st: St = b.unit === "month" ? (t.reserved > 0 ? "reserved" : t.used > 0 ? "used" : past ? "lapsed" : "available") : stateOf(t, past);
                    return <li key={b.id}>
                      <div className="vch-pastrow"><span>{b.title}</span>
                        <span className={"vch-status " + st}>{b.notesByCycle?.[selected.end] && !t.rs.length ? "사용 메모 보관 · 횟수 미등록" : <>사용 {t.used}회 · 예약 {t.reserved}회{b.unit === "cycle" ? ` · ${past ? "미사용 " : "잔여 "}${t.remaining}회${past ? " 소멸" : ""}` : ""}</>}</span>
                      </div>
                      {b.notesByCycle?.[selected.end] && <p className="vch-note"><b>{selected.end.slice(0, 4)}년 회차 사용 메모</b><br />{b.notesByCycle[selected.end]}</p>}
                      {t.rs.length > 0 ? <ul className="vch-history">{[...t.rs].sort((x, y) => y.date.localeCompare(x.date)).map(recRow)}</ul> : <p className="vch-period-caption">{b.notesByCycle?.[selected.end] ? "사용 메모만 보관되어 있습니다. 횟수 기록은 별도 등록하지 않았습니다." : "등록된 사용·예약 기록이 없습니다."}</p>}
                      {selected.end !== cur.end && recEditor(b, selected)}
                    </li>;
                  })}</ul>
                </div>
              </details>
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
              {knownRenew(cardF.issuer, cardF.name) ? <p className="vch-date-hint">{renewLabel(knownRenew(cardF.issuer, cardF.name)!)}</p> : <div className="vch-renew-row">
                <select aria-label="월" value={+cardF.renew.slice(0, 2)} onChange={e => { const m = +e.target.value; const d = Math.min(+cardF.renew.slice(3), lastDay(2025, m)); setCardF({ ...cardF, renew: `${pad2(m)}-${pad2(d)}` }); }}>
                  {MONTHS.map(m => <option key={m} value={m}>{m}월</option>)}
                </select>
                <select aria-label="일" value={+cardF.renew.slice(3)} onChange={e => setCardF({ ...cardF, renew: `${cardF.renew.slice(0, 2)}-${pad2(+e.target.value)}` })}>
                  {Array.from({ length: lastDay(2025, +cardF.renew.slice(0, 2)) }, (_, i) => i + 1).map(d => <option key={d} value={d}>{d}일</option>)}
                </select>
                <button type="button" className="vch-presets-1" onClick={() => setCardF({ ...cardF, renew: `${cardF.renew.slice(0, 2)}-${pad2(lastDay(2025, +cardF.renew.slice(0, 2)))}` })}>말일</button>
              </div>}
              <small className="vch-date-hint">이번 회차: {dot(cycleOf(knownRenew(cardF.issuer, cardF.name) ?? cardF.renew, today).start)} ~ {dot(cycleOf(knownRenew(cardF.issuer, cardF.name) ?? cardF.renew, today).end)} · 다음 날부터 새 바우처가 생깁니다</small>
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
            <label className="wide">공통 메모 (매 회차 유지되는 이용 조건)<textarea rows={3} maxLength={700} placeholder="이용 조건·주의사항을 적으세요. 실제 사용처는 예약·사용 기록에 입력하면 해당 회차에만 표시됩니다." value={benF.note} onChange={e => setBenF({ ...benF, note: e.target.value })} /></label>
          </div>
          <footer><p className="hint">바우처는 한 번만 등록하면 매 회차 새로 생깁니다.</p>
            <div className="xrow"><button className="xbtn line" onClick={closeAll}>취소</button><button className="xbtn xpri" disabled={store.busy} onClick={() => void saveBenefit()}><Icon n="check" size={16} />저장</button></div></footer>
        </div>
      </div>}

      <p className="priv vch-footer"><Icon n="lock" size={13} />이 데이터는 공개 GitHub 저장소에 기록되지 않습니다. Firestore 보안 규칙 적용 전에는 로컬 보관을 이용하세요.</p>
    </main>
  );
}
