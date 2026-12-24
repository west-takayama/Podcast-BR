# STUDIO の監査と、実環境での確認

基本開発の最終整理（A05-STUDIO-QUALITY-05）でまとめたもの。前半は独立監査（A07・Codex）向け、後半は CEO が iPhone で行う確認の手順です。

自動の試験は通信をすべて模擬しています。**実際の Gemini と iPhone 実機では、まだ何も確かめていません。**

## 1. 監査の対象

- PR #77（`claude/podcast-tool-design-90xzf5` → `main`）。監査するコミットは、PR の先頭のものに固定してください。
- 公開版は `main` の `0f0d580` のまま。差分は `git diff origin/main...HEAD`。
- 変えた理由と前後の数値は [`studio-quality-progress.md`](./studio-quality-progress.md)、外した機能は [`studio-refactor.md`](./studio-refactor.md)、納品の形式は [`a05-short-r5.md`](./a05-short-r5.md)。

## 2. 動かし方

```bash
npm ci
npm test; echo "exit=$?"     # 部品の試験 20本
npm run build
npm run e2e                  # 画面ごしの試験 22本。4コアで約2分。ffmpeg と Chromium が要る
```

公開版との行き来（`migration`）には公開版の組み立てが要ります。

```bash
git worktree add --detach ../published origin/main && (cd ../published && npm ci && npm run build)
PREVIOUS_DIST=../published/dist npm run e2e -- migration
```

指摘は PR #77 にレビューかコメントで書いてください。A05 が読み、直すか、直さない理由を返します。

## 3. 特に見てほしい所

| 何が起きると困るか | 守っている所 | 試験 |
| --- | --- | --- |
| 有料の設定で、課金されたか分からない要求を自動で送り直す | `src/lib/gemini.ts` の `callWithModelFallback`・`tryAlternatives`・`transcribeRange`、`src/modules/budget/store.ts` の `reserveRequest` | `e2e/resume.js`、`e2e/budget.js` |
| 2つの画面から同時に使い、上限2,000円を超える | `src/modules/budget/store.ts`、`src/modules/budget/ledger.ts` | `e2e/budget.js` |
| 別の回・別の素材の音声や字幕を使う | `src/core/productionSession.ts`、`src/components/ShortsPanel.tsx`、`src/components/ClipStudio.tsx` | `production-session-check`、`e2e/archive.js`、`e2e/history-caption-race.js` |
| 途中で閉じたとき、済んだ分を失う・二重に送る | `src/modules/shorts/checkpoint.ts`、`src/lib/gemini.ts` | `e2e/resume.js`、`e2e/recovery.js` |
| 公開版から移ると、履歴・設定・台帳が消える | `src/lib/history.ts`、`src/lib/legacyData.ts`、`src/lib/backup.ts` | `e2e/migration.js`、`e2e/backup-audit.js` |
| 承認していない動画や、途中の3点が投稿に回る | `src/lib/driveSave.ts`、`src/lib/deliveryCheck.ts`、`src/components/DriveSavePanel.tsx` | `e2e/posting-delivery.js`、`a04-delivery-check` |
| 字幕の言葉が欠ける・別の発言に入れ替わる | `src/lib/captionResponse.ts`、`src/lib/video/captionStarts.ts`、`src/lib/video/captionPages.ts` | `caption-stability-check`、`caption-alignment-check`、`e2e/archive.js` |
| 言っていない数字や発言が、気づかれずに公開される | `src/lib/grounding.ts`、`src/lib/prompt.ts` | `smoke-test`、`e2e/screens.js` |
| 他人の書き込みを指示として扱う | `scripts/ai-link.mjs` | `ai-link-check` |

## 4. すでに分かっている限界

直していないものです。新しい機能になる、端末の記録を消す、共通仕様の決定を待つ、のどれかに当たります。

**文章と字幕**

- 「音声で確認できなかった表現」の注意は、数字・長い引用・英字の名前だけを見る。**短い引用、カタカナや漢字の名前、人の取り違え、結論の逆転、因果の創作は見つけられない。** わざと入れた誤り14件のうち、拾えたのは8件。
- この注意は作成の画面だけに出る。履歴から開き直した回には出ない。
- 声があるのに Gemini が字幕を返さなかった所は、印が付かない。字幕の欠けは、書き出した動画を見て確かめる。
- 全文の文字起こしは、終わりが3分より手前で止まったときだけ続きを頼む。途中の抜けは分からない。

**素材と重複**

- 履歴の回に元の素材を選び直すとき、照合するのは長さ（±3秒）だけ。同じ長さの別の回は止められない。
- 同じ場面でも、始まりか終わりが少しでもずれたショートと、音声を書き出し直した後のショートは、別の作品として扱う。重複とはみなさない。
- 2台の端末から同時に納品すると、同じ作品が2組できることがある。受け取り側が、早い1組だけを使う。

**端末の中**

- 制作ごとの途中の記録（書き出した動画を含む。1本あたり数MB）は、制作を終えても、履歴の回を消しても残る。片づけは端末の記録を消すことなので、承認が要る。
- 公開の住所（オリジン）を変えると、履歴・設定・台帳は引き継がれない。
- 有料の設定では、料金表（`src/modules/budget/pricing.ts`、2026-11-28 確認）に無いモデルを使えず、案内を出して止まる。

## 5. 実環境で試すための条件

| 条件 | 理由 |
| --- | --- |
| **公開版とは別の住所**に、試験用の組み立てを置く（HTTPS） | 公開版の履歴と台帳に触れずに試せる。置く場所は外部公開に当たるので、CEO の承認が要る |
| 納品先を試験用フォルダにする（`VITE_CANDIDATE_FOLDER_ID` と `VITE_POSTING_FOLDER_ID` を指定して組み立て、`scripts/check-staging-build.mjs` で確かめる） | 本物の「04_ショート動画」への納品は公開承認になるため |
| Drive を試すなら、その住所を Google のログイン設定に足す | 足さないとログインできない。Drive を後回しにするなら不要 |
| 素材は**配信済みの回**を使う | 無料枠で送った内容は、Google の製品改善に使われることがある |
| 予算の設定は「無料設定」のまま | 追加費用0円。1本の制作で Gemini への要求は約7件（模擬での実測） |

## 6. iPhone での確認（CEO。操作は約20分、ほかに待ち時間）

配信済みの20〜60分の回を1本、iPhone の「ファイル」に入れておきます。

| # | すること | 合格 | 書き留めること |
| --- | --- | --- | --- |
| 1 | Safari で試験用の住所を開き、「設定」に API キーを入れて保存 | 保存できる | — |
| 2 | 「作成」→「音声または動画を選択」で回を選ぶ。画面は付けたまま | 候補と文章が出る。Safari が落ちない | 選んでから候補が出るまでの分 |
| 3 | もう1本、別の回を選び、途中で Safari を閉じて開き直し、「続きから再開する」（または「分析を再開する」） | 最初からやり直しにならない | 再開できたか |
| 4 | タイトル・概要欄・チャプターを読む | 7章の点検 | 誤りの数 |
| 5 | 「ショートを作る」→ 1本を書き出し、最後まで見る | 最初の一言に字幕がある。声と字幕が合う。終わりが切れない | 書き出しの秒数 |
| 6 | もう1本を書き出す間に、画面を10秒消して戻す | 完成する。または、理由が出てやり直せる | どちらだったか |
| 7 | 「共有・保存」で写真に保存し、写真アプリで再生 | 音と映像が出る | — |
| 8 | 機内モードにして開き直す | 画面が開き、履歴を読める | — |
| 9 | 「設定」の「生成の成功率と失敗の内訳」と「うまくいかなかった記録」をコピーして送る | — | 貼り付けるだけ |

途中でエラーが出たら、その画面の写真だけで十分です。原因は9の記録から追えます。

## 7. 文章・字幕・候補の点検（配信済みの3回分）

自動の試験では良し悪しを決められないので、人が数えます。数値は A05 の案で、経営本部の決定を待ちます。

| 見るもの | 数え方 | 合格の案 |
| --- | --- | --- |
| 重い誤り | 言っていない発言、人の取り違え、結論の逆転 | 3回で0件 |
| 軽い誤り | 数字・名前の間違い。画面の注意が付いていたかも記録する | 1回につき1件まで |
| チャプター | 話題が始まる時刻とのずれ | 9割が15秒以内 |
| 字幕 | ショート3本の全字幕のうち、言葉が違う・抜けている枚数 | 5%以下 |
| タイトル | 「そのまま使う・少し直す・使わない」。実際に公開した題名と並べて選ぶ | どの回にも「そのまま」か「少し直す」が1つ以上 |
| 候補の面白さ | 5本ずつ「投稿したい・直せば・しない」 | 「投稿したい」が1回につき2本以上 |

- 面白さは CEO の判断だけを数えます。AI の採点は混ぜません。
- 3回分では、生成の成功率は決められません。99%以上と言うには、失敗0でも約300件の要求が要ります。普段の制作で「生成の成功率と失敗の内訳」に貯めて判断します。

## 8. 公開の後に戻す手順

`main` へのマージを取り消すコミットを `main` に入れます。端末の記録は作り直していないので、整理前の版でもそのまま読めます（`e2e/migration.js`）。
