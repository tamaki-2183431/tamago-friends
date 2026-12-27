import test from 'node:test';
import assert from 'node:assert/strict';
import { formatGameCount, formatKanjiNumber, milestoneFor } from '../js/game/double.js';

test('formatGameCount は1万未満をカンマ付きで返す（v103）', () => {
  assert.equal(formatGameCount(0), '0');
  assert.equal(formatGameCount(1024), '1,024');
  assert.equal(formatGameCount(9999), '9,999');
});

test('formatKanjiNumber はBigIntで4桁区切りし無量大数まで対応（v107）', () => {
  assert.equal(formatKanjiNumber(10000), '1万');
  assert.equal(formatKanjiNumber(11000), '1万1000');
  assert.equal(formatKanjiNumber(235000000), '2億3500万');
  assert.equal(formatKanjiNumber(1099511627776), '1兆995億1162万7776');
  assert.equal(formatKanjiNumber(100000000000000000000), '1垓');
});

test('milestoneFor は到達した未発表の最大マイルストーンを返す（v107・十から無量大数）', () => {
  assert.equal(milestoneFor(8, []), null);
  assert.deepEqual(milestoneFor(16, []), { value: 10, label: '10', se: 'ms10' });
  assert.deepEqual(milestoneFor(1024, [10, 100]), { value: 1000, label: '1000', se: 'ms1000' });
  assert.equal(milestoneFor(1024, [10, 100, 1000]), null);
  assert.deepEqual(milestoneFor(16384, [10, 100, 1000]), { value: 10000, label: '1万', se: 'ms1man' });
  assert.deepEqual(milestoneFor(2e68, []), { value: 1e68, label: '1無量大数', se: 'ms1muryou' });
});
