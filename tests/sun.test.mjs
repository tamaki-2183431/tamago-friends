import test from 'node:test';
import assert from 'node:assert/strict';
import { sunTimes, sunPeriod, SUN_MORNING_MS, SUN_EVENING_BEFORE_MS, SUN_NIGHT_AFTER_MS } from '../js/game/sun.js';
import { periodFor } from '../js/game/room.js';

// 参考: 国立天文台の値（2026-12-11 東京）日の出 6:47 / 日の入り 16:35 前後（JST）
// サンドボックスのタイムゾーンに依存しないよう、UTC の絶対時刻で比較する。
const TOKYO = { lat: 35.69, lon: 139.69 };
const SAPPORO = { lat: 43.06, lon: 141.35 };
const NAHA = { lat: 26.21, lon: 127.68 };
const MIN = 60 * 1000;

test('v82: 東京の冬至前の日の出・日の入りは天文台の値に近い', () => {
  const noon = Date.UTC(2026, 11, 11, 3, 0, 0); // JST 12:00
  const t = sunTimes(noon, TOKYO);
  assert.ok(t, 'sunTimes returns a value');
  assert.ok(Math.abs(t.sunrise - Date.UTC(2026, 11, 10, 21, 47)) < 8 * MIN, `sunrise=${new Date(t.sunrise).toISOString()}`);
  assert.ok(Math.abs(t.sunset - Date.UTC(2026, 11, 11, 7, 35)) < 8 * MIN, `sunset=${new Date(t.sunset).toISOString()}`);
});

test('v82: 北の方ほど冬は日の出が遅く日の入りが早い（札幌 vs 東京）', () => {
  const noon = Date.UTC(2026, 11, 11, 3, 0, 0);
  const tk = sunTimes(noon, TOKYO);
  const sp = sunTimes(noon, SAPPORO);
  assert.ok(sp && tk, 'both return a value');
  assert.ok(sp.sunrise > tk.sunrise);
  assert.ok(sp.sunset < tk.sunset);
});

test('v82: 南の方ほど日の出の季節変化が小さい（那覇 vs 東京）', () => {
  // 単一時差（UTC+9・135°E基準）のため、経度が西の那覇は時刻そのものは両季節で東京より遅い。
  // 緯度の効果は「同じ都市の冬と夏の差（季節変化の大きさ）」で検証する。
  const tkW = sunTimes(Date.UTC(2026, 11, 11, 3, 0, 0), TOKYO);
  const tkS = sunTimes(Date.UTC(2026, 5, 21, 3, 0, 0), TOKYO);
  const nhW = sunTimes(Date.UTC(2026, 11, 11, 3, 0, 0), NAHA);
  const nhS = sunTimes(Date.UTC(2026, 5, 21, 3, 0, 0), NAHA);
  assert.ok(tkW && tkS && nhW && nhS, 'all return a value');
  const tkSwing = tkW.sunrise - tkS.sunrise; // 冬の日の出は夏より遅い（正の差）
  const nhSwing = nhW.sunrise - nhS.sunrise;
  assert.ok(tkSwing > 0 && nhSwing > 0, `swing tokyo=${tkSwing} naha=${nhSwing}`);
  assert.ok(tkSwing > nhSwing, `tokyo=${(tkSwing / 60000).toFixed(0)}min naha=${(nhSwing / 60000).toFixed(0)}min`);
});

test('v82: 極夜では null を返す（呼び出し側は固定時刻にフォールバック）', () => {
  const noon = Date.UTC(2026, 5, 21, 12, 0, 0); // 6月・北緯78度は白夜
  assert.equal(sunTimes(noon, { lat: 78, lon: 15 }), null);
  assert.equal(sunTimes(noon, null), null);
  assert.equal(sunTimes(noon, {}), null);
});

test('v82: sunPeriod は日の出・日の入りで4時間帯を切り替える', () => {
  const day = Date.UTC(2026, 11, 11);
  const sunrise = day + 7 * 3600000;   // 7:00
  const sunset = day + 16.5 * 3600000; // 16:30
  const times = { sunrise, sunset };
  assert.equal(sunPeriod(day + 3 * 3600000, times), 'night');   // 日の出前
  assert.equal(sunPeriod(day + 7.5 * 3600000, times), 'morning');
  assert.equal(sunPeriod(sunrise + SUN_MORNING_MS + 1, times), 'day');
  assert.equal(sunPeriod(sunset - SUN_EVENING_BEFORE_MS, times), 'evening');
  assert.equal(sunPeriod(sunset + SUN_NIGHT_AFTER_MS - 1, times), 'evening');
  assert.equal(sunPeriod(sunset + SUN_NIGHT_AFTER_MS, times), 'night');
});

test('v82: sunPeriod は不正値なら day を返す（壊さない）', () => {
  assert.equal(sunPeriod(Date.now(), null), 'day');
});

test('v82: periodFor は sun を渡すと日の出・日の入りに従う', () => {
  const day = Date.UTC(2026, 11, 11);
  const times = { sunrise: day + 7 * 3600000, sunset: day + 16.5 * 3600000 };
  assert.equal(periodFor(day + 3 * 3600000, times), 'night');
  assert.equal(periodFor(day + 7.5 * 3600000, times), 'morning');
  assert.equal(periodFor(day + 12 * 3600000, times), 'day');
  assert.equal(periodFor(day + 16.2 * 3600000, times), 'evening');
  assert.equal(periodFor(day + 18 * 3600000, times), 'night');
});

test('v82: sun なしの periodFor は従来どおり固定時刻（4・10・16・19時）', () => {
  assert.equal(periodFor(new Date(2026, 11, 11, 5, 0).getTime()), 'morning');
  assert.equal(periodFor(new Date(2026, 11, 11, 12, 0).getTime()), 'day');
  assert.equal(periodFor(new Date(2026, 11, 11, 17, 0).getTime()), 'evening');
  assert.equal(periodFor(new Date(2026, 11, 11, 20, 0).getTime()), 'night');
});
