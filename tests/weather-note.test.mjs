import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEATHER_NOTE_NEVER,
  WEATHER_NOTE_NO_PREFECTURE,
  WEATHER_NOTE_STALE,
  WEATHER_STALE_MS,
  weatherNoteText,
  weatherView,
} from '../js/game/weather.js';

/**
 * v22: 天気の注記（`#roomWeatherNote`）の3分岐。
 * 「地域が未設定」を取得失敗と同じ文言で出していた不具合の回帰テスト。
 */

const NOW = new Date('2026-10-28T21:00:00+09:00').getTime();
const fresh = { code: 2, fetchedAt: NOW };
const old = { code: 2, fetchedAt: NOW - WEATHER_STALE_MS - 60_000 };
const never = { code: null, fetchedAt: 0 };

test('天気の注記: 地域が未設定なら、天気の有無に関係なく「せってい」への案内', () => {
  assert.equal(weatherNoteText('', weatherView(never, NOW)), WEATHER_NOTE_NO_PREFECTURE);
  // 保存値が実データでも、地域が空なら取得しない仕様なので案内を出す
  assert.equal(weatherNoteText('', weatherView(fresh, NOW)), WEATHER_NOTE_NO_PREFECTURE);
  assert.equal(weatherNoteText(undefined, weatherView(fresh, NOW)), WEATHER_NOTE_NO_PREFECTURE, 'undefined も未設定');
  assert.equal(weatherNoteText(null, weatherView(fresh, NOW)), WEATHER_NOTE_NO_PREFECTURE, 'null も未設定');
});

test('天気の注記: 設定済みで一度も取れていない → 「まだ 天気が とれていないよ」', () => {
  assert.equal(weatherNoteText('tokyo', weatherView(never, NOW)), WEATHER_NOTE_NEVER);
});

test('天気の注記: 設定済みで取得済みだが古い → 「まえに とれた 天気の まま」', () => {
  assert.equal(weatherNoteText('tokyo', weatherView(old, NOW)), WEATHER_NOTE_STALE);
});

test('天気の注記: 新しく取れていれば出さない（空文字）', () => {
  assert.equal(weatherNoteText('tokyo', weatherView(fresh, NOW)), '');
});

test('天気の注記: 60分ちょうどはまだ新しく、超えたら古い（境界）', () => {
  const edge = { code: 0, fetchedAt: NOW - WEATHER_STALE_MS };
  assert.equal(weatherNoteText('tokyo', weatherView(edge, NOW)), '', 'ちょうど60分は「古い」にしない');
  const over = { code: 0, fetchedAt: NOW - WEATHER_STALE_MS - 1 };
  assert.equal(weatherNoteText('tokyo', weatherView(over, NOW)), WEATHER_NOTE_STALE);
});

test('天気の注記: 3つの文言は互いに違い、空文字でない', () => {
  const texts = [WEATHER_NOTE_NO_PREFECTURE, WEATHER_NOTE_NEVER, WEATHER_NOTE_STALE];
  assert.equal(new Set(texts).size, 3);
  for (const text of texts) assert.ok(text.trim().length > 0);
  assert.ok(WEATHER_NOTE_NO_PREFECTURE.includes('せってい'), '未設定は設定への案内になっている');
});
