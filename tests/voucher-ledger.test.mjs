import assert from 'node:assert/strict';
import test from 'node:test';
import { normalise, cycleOf, periodOf, tally, stateOf, migrateV1, mergeLedgers, nowKst, fromAny, historyPeriods, cycleLabel } from '../lib/voucher-ledger.ts';

const cards = [
  { id: 'rovl', issuer: 'KB국민카드', name: 'ROVL', renew: '12-31', note: '' },
  { id: 'samsung', issuer: '삼성카드', name: 'the Platinum', renew: '12-31', note: '' },
  { id: 'other', issuer: '다른카드', name: '기타', renew: '06-30', note: '' },
];
const benefit = { id: 'hotel', cardId: 'rovl', title: '호텔 1박', quota: 1, unit: 'cycle', since: '2025-12-01', note: '' };
const booking = { id: 'booking', benefitId: 'hotel', kind: 'reserved', date: '2026-11-30', count: 1, note: '내년 1월 숙박' };
const ledger = () => normalise({ cards, benefits: [benefit], records: [booking] });

test('기존 v2의 두 카드 기준일을 바로잡고 나머지 카드와 사용 기록은 유지', () => {
  const l = ledger();
  assert.deepEqual(l.cards.map(c => c.renew), ['11-30', '03-31', '06-30']);
  assert.deepEqual(l.records, [booking]);
  assert.deepEqual(normalise(l), l);
});

test('ROVL은 한국 날짜 11/30까지 이전 발급분, 12/1부터 새 발급분', () => {
  assert.deepEqual(cycleOf('11-30', '2026-11-30'), { start: '2025-12-01', end: '2026-11-30' });
  assert.deepEqual(cycleOf('11-30', '2026-12-01'), { start: '2026-12-01', end: '2027-11-30' });
  assert.deepEqual(cycleOf('11-30', '2027-01-01'), { start: '2026-12-01', end: '2027-11-30' });
  assert.deepEqual(cycleOf('11-30', '2027-12-01'), { start: '2027-12-01', end: '2028-11-30' });
});

test('삼성은 3/31까지 기존 발급분, 4/1에 새 발급분으로 전환', () => {
  const l = ledger(), c = l.cards[1], b = { ...benefit, cardId: c.id };
  l.benefits = [b]; l.records = [{ ...booking, date: '2027-03-31', kind: 'used' }];
  assert.deepEqual(periodOf(c, b, '2027-03-31'), { start: '2026-04-01', end: '2027-03-31' });
  assert.equal(tally(l, b, periodOf(c, b, '2027-03-31')).remaining, 0);
  assert.deepEqual(periodOf(c, b, '2027-04-01'), { start: '2027-04-01', end: '2028-03-31' });
  assert.equal(tally(l, b, periodOf(c, b, '2027-04-01')).remaining, 1);
});

test('예약분은 이전 기간에 남고 새 기간은 0회 사용, 미사용분은 이월되지 않음', () => {
  const l = ledger(), c = l.cards[0];
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2026-11-30')).remaining, 0);
  const fresh = tally(l, benefit, periodOf(c, benefit, '2026-12-08'));
  assert.deepEqual([fresh.used, fresh.reserved, fresh.remaining], [0, 0, 1]);
  l.records = [];
  assert.equal(stateOf(tally(l, benefit, periodOf(c, benefit, '2026-11-30')), true), 'lapsed');
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2026-12-08')).remaining, 1);
});

test('숙박 완료 전환 후에도 원래 예약일이 속한 기간에서만 차감', () => {
  const l = ledger(), c = l.cards[0], past = periodOf(c, benefit, '2026-11-30');
  assert.equal(stateOf(tally(l, benefit, past), true), 'reserved');
  l.records[0].kind = 'used';
  assert.equal(tally(l, benefit, past).used, 1);
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2027-01-23')).remaining, 1);
});

test('두 기간에 각각 예약·사용한 횟수를 독립 집계', () => {
  const l = ledger(), c = l.cards[0];
  l.records.push({ ...booking, id: 'new-booking', date: '2026-12-01' });
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2026-12-08')).reserved, 1);
  assert.equal(l.records.length, 2);
});

test('매월 제공 혜택은 연간 갱신일과 별개로 매월 계산', () => {
  const l = ledger(), c = l.cards[1], b = { ...benefit, unit: 'month', cardId: c.id };
  assert.deepEqual(periodOf(c, b, '2027-03-15'), { start: '2027-03-01', end: '2027-03-31' });
  assert.deepEqual(periodOf(c, b, '2028-02-29'), { start: '2028-02-01', end: '2028-02-29' });
});

test('구형 백업 이전 및 다른 기기 병합에도 기준일과 기록 유지', () => {
  const l = migrateV1([{ id: 'legacy', issuer: '국민카드', card: '로블', title: '호텔', quota: 1, expiresAt: '2026-12-31', activities: [{ ...booking }] }]);
  assert.equal(l.cards[0].renew, '11-30');
  assert.equal(l.records[0].date, '2026-11-30');
  assert.equal(mergeLedgers(ledger(), ledger()).records.length, 1);
  assert.match(nowKst(), /^\d{4}-\d{2}-\d{2}$/);
});


test('한국 자정 기준으로 갱신하며 서버나 브라우저의 현지 시간대에 의존하지 않음', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T14:59:59Z') });
  assert.equal(nowKst(), '2026-11-30');
  t.mock.timers.tick(1000);
  assert.equal(nowKst(), '2026-12-01');
  assert.equal(cycleOf('11-30', nowKst()).start, '2026-12-01');
  t.mock.timers.setTime(new Date('2027-03-31T14:59:59Z').getTime());
  assert.equal(nowKst(), '2027-03-31');
  t.mock.timers.tick(1000);
  assert.equal(nowKst(), '2027-04-01');
  assert.equal(cycleOf('03-31', nowKst()).start, '2027-04-01');
});

test('일부만 사용한 이전 기간의 잔여는 소멸하며 새 기간에 합산되지 않음', () => {
  const l = ledger(), c = l.cards[0], b = { ...benefit, quota: 3 };
  l.benefits = [b]; l.records[0].kind = 'used';
  const past = tally(l, b, periodOf(c, b, '2026-11-30'));
  assert.deepEqual([past.used, past.remaining, stateOf(past, true)], [1, 2, 'lapsed']);
  assert.equal(tally(l, b, periodOf(c, b, '2026-12-01')).remaining, 3);
});


test('항공권 공통 메모에서 잘못 붙은 숙박 내역만 제거', () => {
  const l = normalise({ cards, benefits: [{ ...benefit, cardId: 'samsung', title: '항공권 1+1 바우처', note: '항공권 발권 시 적용\n2027-01-23 ~ 24 예시 호텔 숙박 예약함.' }], records: [] });
  assert.equal(l.benefits[0].note, '항공권 발권 시 적용');
  assert.equal(l.records.length, 0);
  assert.deepEqual(normalise(l), l);
});

test('ROVL 호텔 할인 메모와 잘못 차감된 기록을 2026년 회차로 보관', () => {
  const l = normalise({ cards, benefits: [{ ...benefit, title: '호텔 20만원 할인 바우처', note: '예시 호텔에서 사용', since: '2026-12-01' }], records: [{ ...booking, date: '2027-01-23' }] });
  const b = l.benefits[0], c = l.cards[0];
  assert.equal(b.note, '');
  assert.equal(b.notesByCycle['2026-11-30'], '예시 호텔에서 사용');
  assert.equal(l.records[0].date, '2027-01-23');
  assert.equal(l.records[0].cycleEnd, '2026-11-30');
  assert.equal(tally(l, b, periodOf(c, b, '2026-12-08')).remaining, 1);
  assert.equal(tally(l, b, periodOf(c, b, '2026-11-30')).reserved, 1);
  assert.equal(tally(l, b, periodOf(c, b, '2026-11-30')).remaining, 0);
  assert.deepEqual(normalise(l), l);
  assert.deepEqual(fromAny(JSON.parse(JSON.stringify({ ledger: l }))), l);
});

test('보정 이후 새로 등록한 현재 회차 사용 기록과 공통 메모는 다시 이동하지 않음', () => {
  const l = normalise({ cards, benefits: [{ ...benefit, title: '호텔 20만원 할인', note: '기존 사용처' }], records: [] });
  l.benefits[0].note = '새 공통 조건';
  l.records.push({ ...booking, id: 'current', date: '2026-12-08', kind: 'used' });
  const again = normalise(l), b = again.benefits[0];
  assert.equal(b.note, '새 공통 조건');
  assert.equal(again.records[0].cycleEnd, undefined);
  assert.equal(tally(again, b, periodOf(again.cards[0], b, '2026-12-08')).used, 1);
});

test('기록 시작일이 이번 회차여도 2026년 회차 선택 가능하며 회차별 기간을 표시', () => {
  const l = normalise({ cards, benefits: [{ ...benefit, since: '2026-12-01' }], records: [] });
  const periods = historyPeriods(l, l.cards[0], '2026-12-08');
  assert.deepEqual(periods.slice(0, 2), [{ start: '2026-12-01', end: '2027-11-30' }, { start: '2025-12-01', end: '2026-11-30' }]);
  assert.equal(cycleLabel(periods[1]), '2026년 회차 (2025.12.01 ~ 2026.11.30)');
});

test('이전 회차 지정 기록을 완료 처리해도 현재 회차에서 차감되지 않음', () => {
  const l = ledger(), c = l.cards[0];
  l.records[0] = { ...booking, date: '2027-01-23', cycleEnd: '2026-11-30', kind: 'used' };
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2026-11-30')).used, 1);
  assert.equal(tally(l, benefit, periodOf(c, benefit, '2027-01-23')).remaining, 1);
});
