# 画面ごしの検証

`npm test` は部品の正しさを見ます。ここは**出来上がった物**を見ます。
書き出した動画の画素と音、Drive へ渡した3点の中身、端末に残る履歴、画面の寸法。

「画面には出ているのに、渡したファイルだけが空」のような状態は、部品ごとの試験では捕まりません。

## 走らせ方

```bash
npm ci                         # Playwright を含む
npx playwright install chromium # システムに Chromium が無い場合だけ
npm run build
npm run e2e                    # 全部。4コアで1〜2分
npm run e2e -- screens         # 1つだけ
E2E_JOBS=1 npm run e2e         # 順番に（遅い端末で待ち時間切れになるとき）
PREVIOUS_DIST=<公開版の dist> npm run e2e -- migration
```

- H.264 と `ffmpeg` が要ります。ブラウザは `E2E_CHROMIUM=/usr/bin/google-chrome` のように指定できます。
- 音声のもと（`speechlike.wav`）は初回に自動で作ります。
- 何を見るかの一覧は `run.js` の先頭にあります。名前を足せば `npm run e2e` に入ります。

手で回すもの: `bench-*.js`（書き出しの速さ）、`caption-media-bench.js`・`short-recording-audio.js`（長い素材の端の正確さ）、
`distribution.js`（配布用 ZIP）、`iphone-codecs.html`（実機の対応形式）。

## 書き方の決まり

- 共通の道具は `studio.js`。画面の操作と Gemini の模擬はここを使う。
- **Gemini への通信はすべて差し替える。** 本物の鍵は要りません。
- 応答は**部品が複数に分かれた形**でも試す。本物はそう返ることがあります。
- 模擬の応答は、回数ではなく時間か中身で切り替える。
- 「落ちなかった」ではなく出来上がった物を見る。
- 直す前に**まず再現させる**。直したあとに、直す前の版でその試験が落ちることを確かめる。
