/**
 * 日の出・日の入り（v82）の純関数。DOM / DB / Date.now() に依存しない。
 *
 * - 太陽の視運動の標準近似式（NOAA / SunCalc 方式）で計算する。外部APIは使わない
 *   （天気と違ってオフラインでも決定論的に計算できる）。
 * - 緯度経度は data/prefectures.js の県庁所在地の代表点（天気と同じ値）なので、
 *   県内の場所による誤差は数分の範囲に収まる。
 * - 極夜・白夜（日本では起きない）や不正値は null を返し、呼び出し側は固定時刻に
 *   フォールバックする（実天気と偽らない方針と同じ）。
 */

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
/** 太陽の中心でなく「縁」が地平線に見える高さ（大気差 -0.833°） */
const HORIZON_ANGLE = -0.833 * RAD;
const J0 = 0.0009;
const EARTH_TILT = RAD * 23.4397;

function toJulian(ms) {
  return ms / DAY_MS - 0.5 + J1970;
}
function fromJulian(j) {
  return (j + 0.5 - J1970) * DAY_MS;
}
/** J2000 からの日数 */
function toDays(ms) {
  return toJulian(ms) - J2000;
}
function solarMeanAnomaly(d) {
  return RAD * (357.5291 + 0.98560028 * d);
}
function eclipticLongitude(M) {
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  return M + C + RAD * 102.9372 + Math.PI;
}
/** 太陽の赤緯（黄緯は0で近似） */
function declination(l) {
  return Math.asin(Math.sin(EARTH_TILT) * Math.sin(l));
}
function julianCycle(d, lw) {
  return Math.round(d - J0 - lw / (2 * Math.PI));
}
function approxTransit(hourAnglePart, lw, ds) {
  return J0 + (hourAnglePart + lw) / (2 * Math.PI) + ds;
}
function solarTransitJ(ds, M, L) {
  return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
}
function hourAngleOf(h, phi, dec) {
  return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec)));
}

/**
 * その日（now の現地暦日）の日の出・日の入り（ms）。
 * @param {number} now 端末の実時刻（ms）
 * @param {{lat?:number, lon?:number}|null} coord 緯度経度（北緯・東経が正）。null なら null を返す
 * @returns {{sunrise:number, sunset:number, noon:number}|null} 計算できないときは null
 */
export function sunTimes(now, coord = {}) {
  const ms = Number(now);
  const latN = Number(coord?.lat);
  const lonN = Number(coord?.lon);
  if (!Number.isFinite(ms) || !Number.isFinite(latN) || !Number.isFinite(lonN)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  // 現地暦日の「正午」を基準にする（UTC ではなく端末の暦日を使う）
  const localNoon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0, 0).getTime();
  const lw = RAD * -lonN;
  const phi = RAD * latN;
  const d = toDays(localNoon);
  const n = julianCycle(d, lw);
  const ds = approxTransit(0, lw, n);
  const M = solarMeanAnomaly(ds);
  const L = eclipticLongitude(M);
  const dec = declination(L);
  const noon = solarTransitJ(ds, M, L);
  const w = hourAngleOf(HORIZON_ANGLE, phi, dec);
  if (!Number.isFinite(w)) return null; // 極夜・白夜
  const sunset = solarTransitJ(approxTransit(w, lw, n), M, L);
  const sunrise = noon - (sunset - noon);
  return { sunrise: fromJulian(sunrise), sunset: fromJulian(sunset), noon: fromJulian(noon) };
}

/** 朝の長さ（日の出からこの時間まで morning）。固定時刻の「朝」の長さに合わせて2時間 */
export const SUN_MORNING_MS = 2 * 60 * 60 * 1000;
/** 夕方の始まり（日の入り何分前か） */
export const SUN_EVENING_BEFORE_MS = 60 * 60 * 1000;
/** 夜の始まり（日の入り何分後か。薄暮のぶんだけ夕方を残す） */
export const SUN_NIGHT_AFTER_MS = 45 * 60 * 1000;

/**
 * 日の出・日の入りから時間帯を決める（純関数）。
 * - 日の入り前 60分 〜 日の入り後 45分 … evening
 * - 日の出〜 +2時間 … morning / そのあと … day / それ以外（夜明け前・薄暮あけ）… night
 * @param {number} now
 * @param {{sunrise:number, sunset:number}} times 当日の sunTimes() の結果
 */
export function sunPeriod(now, times, {
  morningMs = SUN_MORNING_MS,
  eveningBeforeMs = SUN_EVENING_BEFORE_MS,
  nightAfterMs = SUN_NIGHT_AFTER_MS,
} = {}) {
  const ms = Number(now);
  const sunrise = Number(times?.sunrise);
  const sunset = Number(times?.sunset);
  if (!Number.isFinite(ms) || !Number.isFinite(sunrise) || !Number.isFinite(sunset)) return 'day';
  if (ms < sunrise || ms >= sunset + nightAfterMs) return 'night';
  if (ms < sunrise + morningMs) return 'morning';
  if (ms >= sunset - eveningBeforeMs) return 'evening';
  return 'day';
}
