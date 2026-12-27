# ペット20種デザイン刷新（第3弾）検証手順

## 1. 環境
```
node --version   # 22.x で確認
cd tamago-friends
npm ci           # playwright のみ（devDependencies）
npx playwright install chromium
```

## 2. 単体テスト（73件）
```
npm test
```
期待: `# tests 73 / # pass 73 / # fail 0`
- うち `tests/sprite.test.mjs` が 17件（20種×3段階のグリッド・段階差・190ペア判別・顔/色/シルエットの割当・表情）
- `tests/sw.test.mjs` が 3件（precache 漏れの再発防止。js/ と data/ の全モジュールが SW の ASSETS に入っているか）

## 3. E2E（56件・ローカル）
```
npm run test:e2e
```
期待: `56/56 PASS`（375/320px・孵化・お世話・部屋・オフライン・コンソールエラー0）
ポート 4320 を使う（他プロジェクトと衝突する場合は `PORT=4321 npm run test:e2e`）。

## 4. 数値レポート（機械可読）
```
node tools/pet-design-report.mjs          # reports/pet-design-report.json を再生成
```
`checks` がすべて true であること。主な数値:
- `minPairDiff` 23（190ペアの最小シルエット差。基準 20 以上）
- `stageDiff15`: 全20種で隣接段階 15ドット以上
- `heights` 14/16/17、`footRow` y=21、`outlineRow` y=22
- `bands` pastel 6 / warm 5 / cool 5 / deep 4、`neighborsOk` 一覧の隣接色
- `faceCombos`: 目5種×口5種、同一の目＋口の組み合わせは最大3種
- `shapeMaxPerShape` 4（8系統すべて使用）

## 5. 見た目の確認（開発用ツール）
```
node tools/preview-sprites.mjs            # screenshots/pet-sprites-20x3.png（132px と実効36px）
node tools/capture-pet-designs.mjs        # カード/詳細/部屋/孵化の 375・320 スクショ
```
どちらもローカルサーバーを自動起動して Chromium で撮る。dist には含まれない。

## 6. デプロイ（今回は未実施・受入後にオーナー判断）
```
npm run deploy
```
`sw.js` の `VERSION` は v14。デプロイ・GitHub push は受入まで禁止。
