import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** コメントと文字列リテラルを取り除く（id名などで 誤検出しないように。テンプレートの ${} は残す） */
function stripNoise(source) {
  let s = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  s = s.replace(/`(?:[^`\\]|\\.)*`/g, (m) => (m.match(/\$\{[^}]*\}/g) || []).join(' '));
  return s.replace(/'(?:[^'\\]|\\.)*'/g, ' ').replace(/"(?:[^"\\]|\\.)*"/g, ' ');
}

const IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*['"]\.\.\/game\/([\w.-]+\.js)['"]/g;

test('v123: UI から game モジュールへ import した名前は すべて実在する（import 側の検査）', () => {
  const uiDir = join(root, 'js', 'ui');
  for (const file of readdirSync(uiDir).filter((f) => f.endsWith('.js'))) {
    const source = readFileSync(join(uiDir, file), 'utf8');
    for (const m of source.matchAll(IMPORT_RE)) {
      const names = m[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean);
      const moduleSource = readFileSync(join(root, 'js', 'game', m[2]), 'utf8');
      for (const name of names) {
        const exported = new RegExp(`export\\s+(?:const|function|class)\\s+${name}\\b`).test(moduleSource)
          || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`).test(moduleSource);
        assert.ok(exported, `js/ui/${file}: '../game/${m[2]}' は ${name} を export していない`);
      }
    }
  }
});

test('v123: UI で使っている game モジュールの export 名は すべて import している（v121 の未import再発防止）', () => {
  const uiDir = join(root, 'js', 'ui');
  for (const file of readdirSync(uiDir).filter((f) => f.endsWith('.js'))) {
    const source = readFileSync(join(uiDir, file), 'utf8');
    const body = stripNoise(source);
    /* 未importでも 問題ない名前: ローカル宣言・関数パラメータ・アロー引数 */
    const localNames = new Set();
    for (const m of body.matchAll(/\b(?:const|let|var|function|class)\s+(\w+)/g)) localNames.add(m[1]);
    for (const m of body.matchAll(/\(([^()]*)\)\s*=>/g)) {
      for (const t of m[1].match(/[A-Za-z_$][\w$]*/g) || []) localNames.add(t);
    }
    for (const m of body.matchAll(/\bfunction\s*[\w$]*\s*\(([^()]*)\)/g)) {
      for (const t of m[1].match(/[A-Za-z_$][\w$]*/g) || []) localNames.add(t);
    }
    /* ファイル内の すべての import（任意パス）に現れる名前は 検査対象外（data/pets.js と game/pet.js の同名export衝突など） */
    const allImported = new Set();
    for (const m of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g)) {
      for (const raw of m[1].split(',')) {
        const nm = raw.trim().split(/\s+as\s+/)[0];
        if (nm) allImported.add(nm);
      }
    }
    const imported = new Map();
    for (const m of source.matchAll(IMPORT_RE)) {
      const names = m[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean);
      if (!imported.has(m[2])) imported.set(m[2], new Set());
      for (const name of names) imported.get(m[2]).add(name);
    }
    for (const [moduleFile, names] of imported) {
      const moduleSource = readFileSync(join(root, 'js', 'game', moduleFile), 'utf8');
      const exportedNames = new Set();
      for (const m of moduleSource.matchAll(/export\s+(?:const|function|class)\s+(\w+)/g)) exportedNames.add(m[1]);
      for (const m of moduleSource.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const raw of m[1].split(',')) exportedNames.add(raw.trim().split(/\s+as\s+/)[0]);
      }
      for (const name of exportedNames) {
        /* ドットアクセス(obj.name)とオブジェクトキー(name:)は 使っているとみなさない */
        const used = new RegExp(`(?<![\\w.$])${name}\\b(?!\\s*:)`).test(body);
        assert.ok(imported.get(moduleFile).has(name) || !used || localNames.has(name) || allImported.has(name),
          `js/ui/${file}: ${name} を使っているのに '../game/${moduleFile}' からの import に無い（未import）`);
      }
    }
  }
});
