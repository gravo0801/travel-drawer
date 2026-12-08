/* ───────────── 데이터 ───────────── */
export type Kind = "reserved" | "used";
export type Unit = "cycle" | "month";
export type Card = { id: string; issuer: string; name: string; renew: string; note: string };
export type Benefit = { id: string; cardId: string; title: string; quota: number; unit: Unit; since: string; note: string; notesByCycle?: Record<string, string>; legacyNoteReviewed?: boolean };
export type Rec = { id: string; benefitId: string; kind: Kind; date: string; count: number; note: string; cycleEnd?: string };
export type Ledger = { cards: Card[]; benefits: Benefit[]; records: Rec[] };
export const EMPTY: Ledger = { cards: [], benefits: [], records: [] };


export const nowKst = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
export const uid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
export const text = (v: unknown, n = 160) => (typeof v === "string" ? v : "").trim().slice(0, n);
export const isYmd = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(text(v)) && !Number.isNaN(Date.parse(text(v)));
export const ymdOr = (v: unknown, d: string) => (isYmd(v) ? text(v) : d);
export const positive = (v: unknown, max = 100) => Math.max(1, Math.min(max, Math.trunc(Number(v) || 1)));
export const isRenew = (v: unknown) => /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(text(v));

/* ───────────── 날짜·회차 계산 ───────────── */
export const WD = ["일", "월", "화", "수", "목", "금", "토"];
export const pad2 = (n: number) => String(n).padStart(2, "0");
export const ymdOf = (y: number, m: number, d: number) => `${y}-${pad2(m + 1)}-${pad2(d)}`;
export const utc = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8)));
export const addDays = (d: string, n: number) => { const x = utc(d); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const lastDay = (y: number, m1: number) => new Date(Date.UTC(y, m1, 0)).getUTCDate();
export const fmtDay = (d: string) => d ? `${d.slice(0, 4)}년 ${+d.slice(5, 7)}월 ${+d.slice(8)}일 (${WD[utc(d).getUTCDay()]})` : "";
export const dot = (d: string) => `${d.slice(0, 4)}.${d.slice(5, 7)}.${d.slice(8)}`;
export const daysTo = (d: string, today = nowKst()) => Math.round((utc(d).getTime() - utc(today).getTime()) / 86400000);

export type Cycle = { start: string; end: string };
/** 그 해의 마감일 (2월 29일 같은 날은 그 달 말일로 맞춤) */
export const endIn = (y: number, renew: string) => { const m = +renew.slice(0, 2), d = Math.min(+renew.slice(3), lastDay(y, m)); return ymdOf(y, m - 1, d); };
/** 날짜 d가 속한 카드 회차 */
export function cycleOf(renew: string, d: string): Cycle {
  const y = +d.slice(0, 4);
  const end = d <= endIn(y, renew) ? endIn(y, renew) : endIn(y + 1, renew);
  return { start: addDays(endIn(+end.slice(0, 4) - 1, renew), 1), end };
}
export const prevCycle = (renew: string, c: Cycle) => cycleOf(renew, addDays(c.start, -1));
/** 혜택 단위가 '매월'이면 그 달, 아니면 카드 회차 */
export function periodOf(card: Card, b: Benefit, d: string): Cycle {
  if (b.unit === "month") { const y = +d.slice(0, 4), m = +d.slice(5, 7); return { start: ymdOf(y, m - 1, 1), end: ymdOf(y, m - 1, lastDay(y, m)) }; }
  return cycleOf(card.renew, d);
}
export const recsIn = (l: Ledger, b: Benefit, c: Cycle) => l.records.filter(r => r.benefitId === b.id && (b.unit === "cycle" && r.cycleEnd ? r.cycleEnd >= c.start && r.cycleEnd <= c.end : r.date >= c.start && r.date <= c.end));
export function tally(l: Ledger, b: Benefit, c: Cycle) {
  const rs = recsIn(l, b, c);
  const used = rs.filter(r => r.kind === "used").reduce((n, r) => n + r.count, 0);
  const reserved = rs.filter(r => r.kind === "reserved").reduce((n, r) => n + r.count, 0);
  return { rs, used, reserved, remaining: Math.max(0, b.quota - used - reserved) };
}
export type St = "available" | "reserved" | "used" | "lapsed";
export const stText: Record<St, string> = { available: "사용 가능", reserved: "예약·적용", used: "사용 완료", lapsed: "소멸" };
export function stateOf(t: ReturnType<typeof tally>, past: boolean): St {
  if (t.remaining === 0) return t.reserved > 0 ? "reserved" : "used";
  if (past) return "lapsed";
  return t.reserved > 0 ? "reserved" : "available";
}

/* ───────────── 정리·이전 ───────────── */
export function normalise(input: unknown): Ledger {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const cards: Card[] = [], benefits: Benefit[] = [], records: Rec[] = [];
  const seen = new Set<string>();
  for (const r of (Array.isArray(o.cards) ? o.cards : []).slice(0, 40)) {
    const c = (r ?? {}) as Record<string, unknown>; const issuer = text(c.issuer, 60);
    if (!issuer) continue; const id = text(c.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    cards.push({ id, issuer, name: text(c.name, 100), renew: knownRenew(issuer, text(c.name, 100)) ?? (isRenew(c.renew) ? text(c.renew) : "12-31"), note: text(c.note, 700) });
  }
  const cardIds = new Set(cards.map(c => c.id));
  for (const r of (Array.isArray(o.benefits) ? o.benefits : []).slice(0, 200)) {
    const b = (r ?? {}) as Record<string, unknown>; const title = text(b.title, 120); const cardId = text(b.cardId, 80);
    if (!title || !cardIds.has(cardId)) continue; const id = text(b.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    const notesByCycle: Record<string, string> = {};
    if (b.notesByCycle && typeof b.notesByCycle === "object") for (const [end, note] of Object.entries(b.notesByCycle).slice(0, 100)) {
      if (isYmd(end) && text(note, 2000)) notesByCycle[end] = text(note, 2000);
    }
    benefits.push({ id, cardId, title, ...(Object.keys(notesByCycle).length ? { notesByCycle } : {}), ...(b.legacyNoteReviewed === true ? { legacyNoteReviewed: true } : {}), quota: positive(b.quota), unit: b.unit === "month" ? "month" : "cycle", since: ymdOr(b.since, nowKst()), note: text(b.note, 700) });
  }
  const bIds = new Set(benefits.map(b => b.id));
  for (const r of (Array.isArray(o.records) ? o.records : []).slice(0, 2000)) {
    const a = (r ?? {}) as Record<string, unknown>; const benefitId = text(a.benefitId, 80);
    if (!bIds.has(benefitId) || (a.kind !== "reserved" && a.kind !== "used")) continue;
    const id = text(a.id, 80) || uid(); if (seen.has(id)) continue; seen.add(id);
    records.push({ id, benefitId, kind: a.kind, date: ymdOr(a.date, nowKst()), count: positive(a.count), note: text(a.note, 300), ...(isYmd(a.cycleEnd) ? { cycleEnd: text(a.cycleEnd) } : {}) });
  }
  return correctLegacyUsage({ cards, benefits, records });
}

/** 기존 사용 메모를 한 번만 보정합니다. 이후 새로 입력한 기록은 이동하지 않습니다. */
export function correctLegacyUsage(l: Ledger): Ledger {
  for (const b of l.benefits) {
    if (b.legacyNoteReviewed) continue;
    const c = l.cards.find(c => c.id === b.cardId);
    const isRovl = c && /rovl|로블/i.test(`${c.issuer} ${c.name}`);
    // 항공권 공통 메모에 잘못 들어간 숙박 내역만 제거하고 항공권 조건은 유지합니다.
    if (c && knownRenew(c.issuer, c.name) && /항공권/.test(b.title)) {
      b.note = b.note.split(/\n+/).filter(line => !(/숙박|투숙|호텔/.test(line) && /예약|20\d{2}|\d+월/.test(line) && !/항공|탑승|발권/.test(line))).join("\n").trim();
    }
    if (isRovl && b.unit === "cycle" && /호텔|숙박/.test(b.title) && /20\s*만|200[,.]?000/.test(b.title)) {
      const end = "2026-11-30";
      if (b.note) {
        const prior = b.notesByCycle?.[end];
        b.notesByCycle = { ...b.notesByCycle, [end]: prior ? `${prior}\n${b.note}` : b.note };
        b.note = "";
      }
      for (const r of l.records) if (r.benefitId === b.id && !r.cycleEnd && r.date > end && r.date <= "2027-11-30") r.cycleEnd = end;
      if (b.notesByCycle?.[end] || l.records.some(r => r.benefitId === b.id && (r.cycleEnd === end || r.date <= end))) b.since = b.since < "2025-12-01" ? b.since : "2025-12-01";
    }
    b.legacyNoteReviewed = true;
  }
  return l;
}

/** 회차명은 종료 연도 기준이며 실제 이용기간을 함께 표시합니다. */
export const cycleLabel = (c: Cycle) => `${c.end.slice(0, 4)}년 회차 (${dot(c.start)} ~ ${dot(c.end)})`;
export function historyPeriods(l: Ledger, card: Card, today: string): Cycle[] {
  const current = cycleOf(card.renew, today), previous = prevCycle(card.renew, current);
  const benefits = l.benefits.filter(b => b.cardId === card.id);
  let earliest = previous.start;
  for (const b of benefits) {
    if (b.since < earliest) earliest = b.since;
    for (const end of Object.keys(b.notesByCycle ?? {})) if (end < earliest) earliest = end;
  }
  for (const r of l.records.filter(r => benefits.some(b => b.id === r.benefitId))) {
    const date = r.cycleEnd || r.date;
    if (date < earliest) earliest = date;
  }
  const periods: Cycle[] = [];
  for (let c = current; c.end >= earliest && periods.length < 100; c = prevCycle(card.renew, c)) periods.push(c);
  return periods;
}

/** 사용자가 지정한 두 카드의 바우처 연도 마감일. 기존 v2 데이터에도 적용합니다. */
export function knownRenew(issuer: string, name: string): string | undefined {
  const s = `${issuer} ${name}`.replace(/\s/g, "").toLowerCase();
  if ((s.includes("삼성") || s.includes("samsung")) && (s.includes("platinum") || s.includes("플래티넘") || s.includes("플래티늄"))) return "03-31";
  if (s.includes("rovl") || s.includes("로블")) return "11-30";
  return undefined;
}
export function guessRenew(issuer: string, name: string, expires: string) {
  return knownRenew(issuer, name) ?? (isYmd(expires) ? expires.slice(5) : "12-31");
}
export const renewLabel = (renew: string) => {
  const next = addDays(endIn(2025, renew), 1);
  return `매년 ${+next.slice(5, 7)}월 ${+next.slice(8)}일 새 바우처 · ${+renew.slice(0, 2)}월 ${+renew.slice(3)}일 마감`;
};
export const isSamsungPlat = (c: Card) => guessRenew(c.issuer, c.name, "") === "03-31";
/** 삼성 The Platinum에 추가해 달라고 하신 항목 (횟수·조건은 카드사 안내 확인 후 수정) */
export const SAMSUNG_EXTRA = ["항공권 1+1 바우처", "Be My Guest", "아티제 음료 1+1"];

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
      l.records.push({ id: text(a.id, 80) || uid(), benefitId: b.id, kind: a.kind, date: ymdOr(a.date, today), count: positive(a.count), note: text(a.note, 300), ...(isYmd(a.cycleEnd) ? { cycleEnd: text(a.cycleEnd) } : {}) });
  }
  for (const c of l.cards.filter(isSamsungPlat)) {
    const since = cycleOf(c.renew, today).start;
    for (const t of SAMSUNG_EXTRA) if (!l.benefits.some(b => b.cardId === c.id && b.title.replace(/\s/g, "").toLowerCase().includes(t.replace(/\s|바우처/g, "").toLowerCase())))
      l.benefits.push({ id: uid(), cardId: c.id, title: t, quota: 1, unit: "cycle", since, note: "제공 횟수·이용 조건은 카드사 안내를 확인해 수정하세요." });
  }
  return normalise(l);
}
export const fromAny = (d: unknown): Ledger => {
  const o = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
  if (o.ledger) return normalise(o.ledger);
  if (Array.isArray(o.cards)) return normalise(o);
  if (Array.isArray(o.items)) return migrateV1(o.items);
  if (Array.isArray(o.vouchers)) return migrateV1(o.vouchers);
  if (Array.isArray(d)) return migrateV1(d);
  return EMPTY;
};
export const isEmpty = (l: Ledger) => !l.cards.length;
export const same = (a: Ledger, b: Ledger) => JSON.stringify(a) === JSON.stringify(b);
export const nk = (v: string) => v.replace(/\s/g, "").toLowerCase();
/** 두 기기에 서로 다른 기록이 있을 때: 지우지 않고 합칩니다 (같은 카드·바우처·기록은 하나로) */
export function mergeLedgers(base: Ledger, extra: Ledger): Ledger {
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

