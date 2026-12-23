# A05-STUDIO-SNS-01 クラウド投稿エンジン

Google Drive への納品を起点に、検査・承認確認・予約・投稿・照合までを行う。STUDIO を閉じていても動く。
**既定は模擬運転で、定期実行も入っていない。** 本番投稿・定期運用の有効化はCEO承認制。

調査日 2026-12-23。外部サービスの条件は変わるため、本番化の前に出典を見直すこと。

## 1. 構成

```mermaid
flowchart LR
  S[STUDIO・制作室] -->|素材・投稿文・指示書| D[(Google Drive)]
  D --> E[投稿エンジン<br>Google Apps Script・10分ごと]
  E <--> L[(台帳 JSON<br>非公開Drive)]
  E -->|依頼書| A[A04の定例タスク] --> M[Metricool] --> SNS1[Instagram・TikTok]
  A -->|結果| E
  E -->|公式API| SNS2[YouTube・Instagram・Threads]
  E -->|手動の依頼| H[担当者] --> SNS3[X]
  E -->|状態| P[STUDIO PUBLISHER・ANALYTICS]
  P -->|承認・停止・取消| E
```

### Apps Script を選んだ理由

| 候補 | 判断 | 理由 |
| --- | --- | --- |
| **Google Apps Script** | 採用 | 無料。Drive と YouTube を本人の権限で直接使えるため、Google の鍵を保管しなくてよい。1日90分・1回6分・送信50MBまで |
| GitHub Actions | 不採用 | このリポジトリは公開で、実行記録も公開される。混雑時は遅延・欠落があり、60日更新が無いと止まる。Driveの鍵も別に要る |
| Metricool の API | 不採用 | Advanced 以上の有料プランが必要。無料プランで使えるのは MCP と Planner だけ |

### 投稿先ごとの経路

| 投稿先 | 経路 | 自動化 | 理由・代替 |
| --- | --- | --- | --- |
| YouTube | 公式API | 可 | 予約は YouTube 側に持たせる。未審査アプリの非公開固定は 2026-11-02 に撤廃 |
| Instagram | Metricool(A04) → 枠が無ければ公式API | 可 | 公式APIは自分のアカウントだけなら審査不要(Standard Access)。画像は JPEG・4:5〜1.91:1 のみ |
| TikTok | Metricool(A04) | 可 | 公式APIは「自分やチームのアカウントへの投稿ツール」を審査対象外と明記。未審査は非公開投稿のみ |
| Threads | 公式API → Metricool(A04) | 可 | テスター登録した自分のアカウントに投稿できる |
| X | 手動 | 不可 | 公式APIは従量課金のみ(1件およそ$0.015、リンク付き$0.20)。Metricool は有料プラン＋追加料金。エンジンが時刻に文面を用意し、人が投稿して結果を記録する |

### Metricool の無料枠

月20本(SNSごとに1本と数える)。**漫画を毎朝7時に出すだけで月30〜31本になり、漫画だけで足りない。** TikTok は Metricool しか経路が無いので、
既定で8本を残し、YouTube は最初から公式APIへ回す。枠が尽きた Instagram は公式APIへ回る。公式APIの準備ができるまでは、理由つきで保留になる。

## 2. Drive フォルダ

| フォルダ | 役割 | 書く人 |
| --- | --- | --- |
| `番組制作/04_ショート動画`(既存) | R5 の3点セット。納品＝公開承認(A00-DEC-20261213-02) | STUDIO |
| `漫画投稿キュー` シート(既存) | 予約・公開の実績。二重投稿の防止に使う。未予約の行は投稿対象 | B03・A04 |
| `BRIDGE RADIO 投稿エンジン/受付` | 素材と `<制作ID>.post.json` | STUDIO・制作室 |
| `…/操作` | 承認・停止・取消。`STOP` で始まる名前のものを置くと全停止 | STUDIO・CEO |
| `…/依頼`・`…/結果` | A04 とのやり取り | エンジン・A04 |
| `…/台帳` | 台帳(模擬・本番は別)、7日分の控え | エンジンだけ |
| `…/一時公開` | 公式APIに渡す複製。公開後に消す | エンジンだけ |

エンジンは素材を読むだけで、移動・変更・削除をしない(権限も読み取り専用)。`02_承認済み` などを受付に足すときは、フォルダIDを `EXTRA_INTAKE_FOLDERS` に書く。
**投稿状態はフォルダの位置では決まらない。** 台帳が、ファイルID・制作ID・SHA-256・投稿先ごとの状態・媒体側の投稿IDを持つ。

## 3. 投稿の進み方

`保留 → 承認待ち → 送信待ち → 送信中 → (依頼済み／処理中) → 予約済み → 公開済み`。ほかに `失敗` `結果不明` `取消済み`。

- **検査**: 形式・寸法・長さ・容量・文字数・権利確認・生成AI表示・子ども向け設定。ひとつでも欠ければ保留にし、理由を出す
- **承認**: 素材のSHA-256・文面・日時・投稿先・確認事項をまとめた値に結びつく。どれかが変わると承認は無効になる
- **方式**: 種類ごとに 手動／承認制(既定)／完全自動。完全自動でも、確認事項が未確認なら出さない
- **日時**: 指定がなければ、その投稿先の空いている最初の日に入れる。漫画は7時、ショートは Instagram・TikTok 10時、YouTube 16時
- **二重投稿**: 送る前に「送信中」を書く。応答が失われたら媒体に照会して確定させる。**結果不明からは自動で再送しない**
- **遅れ**: 予定から3時間を超えたら黙って出さず、日時を決め直す
- **停止**: STUDIO の「緊急停止」、`操作` に `STOP` を置く、Apps Script の `emergencyStop` の3通り。公開の直前にも確かめる

## 4. 導入(模擬運転まで・約15分)

1. `npm run engine` で `dist-engine/` を作る(または CI の成果物 `sns-engine`)。`SHA256SUMS` と照合する
2. [script.google.com](https://script.google.com/) で新しいプロジェクトを作り、`Code.gs` を貼り付ける。設定で `appsscript.json` を表示し、同名ファイルの内容に置き換える
3. `setup` を実行し、権限を確認して許可する。マイドライブに「BRIDGE RADIO 投稿エンジン」ができる
4. プロジェクトの設定 → スクリプト プロパティに追加する

   | 名前 | 値 |
   | --- | --- |
   | `POSTING_FOLDER` | 04_ショート動画のフォルダID |
   | `MANGA_SHEET_ID` | 漫画投稿キューのスプレッドシートID |

5. `tick` を手で実行する。STUDIO の「投稿」タブで `engine-status.json` を選ぶと状態が見える
6. 数日試すなら `startSchedule`(10分ごと)。止めるのは `stopSchedule`

模擬では、投稿・メールの権限を求めない。SNS への通信も起きない。

## 5. 本番化(CEO承認後)

1. `appsscript.live.json` の内容に置き換え、YouTube Data API を有効にして `tick` を実行し、権限を許可する
2. スクリプト プロパティ `LIVE` に、許可する投稿先だけを書く(例 `youtube`)。**1つずつ**増やす。空に戻せば模擬に戻る
3. 最初の1本は公開まで見届け、二重になっていないことを媒体の画面で確かめる
4. 知らせが要るなら `ALERTS` を `on`(本人宛てメール。同じ内容は繰り返さない)

本番の台帳は模擬とは別で、空から始まる。既に予約済みの漫画はキューから読み取るので、重ねて出ることはない。
**ショートを Metricool で予約済みの場合は、始める前に `quota` と STUDIO の履歴を合わせること。**

- **Instagram・Threads の公式API**: Meta のアプリを作り、`IG_TOKEN` `IG_USER_ID`(`THREADS_TOKEN` `THREADS_USER_ID`)をスクリプト プロパティに入れる。トークンは毎週自動で更新する。
  画像を渡すため、投稿の直前だけ**複製**をリンク公開する。`CONFIG` に `{"allowPublicCopy": true}` を書くまでは使わない(共有設定の変更に当たるため承認が要る)
- **漫画の縦横比**: 現在の 1086×1448(3:4)は公式APIの範囲外。STUDIO の「投稿セットを作る」で、左右に余白を足した 4:5 の JPEG にできる
- **番組ごとの既定**: 毎回同じ確認事項は `CONFIG` の `reviewDefaults` に書ける(例 `{"reviewDefaults":{"manga":{"rights":"confirmed","ai":"none"}}}`)。CEOの判断で設定する

### A04 の手順(Metricool)

1. `依頼` の `request-*.json` を読む。`expiresAt` を過ぎたもの、`cancel-<同じID>.json` があるもの、`結果` に同じ `requestId` があるものは扱わない
2. `media.driveFileId` を取得し、SHA-256 が `media.sha256` と一致することを確かめる
3. Planner と媒体の履歴に同じ投稿がないことを確かめ、`post.publishAt` で予約する
4. 予約一覧で取り直したIDを、`結果` に次の形で保存する。公開後は同じIDで `PUBLISHED` を送る

```json
{ "schema": "bridge-radio.engine.receipt.v1", "requestId": "…", "idempotencyKey": "…", "network": "tiktok", "sha256": "…",
  "observedAt": "2027-01-05T01:00:00Z", "provider": { "apiState": "SCHEDULED", "postId": "予約ID", "url": "公開後のURL" },
  "metrics": { "views": 120, "likes": 8 } }
```

応答が分からないときは `apiState` を `UNKNOWN` にする。予約し直さない。

## 6. 困ったとき

| 表示 | すること |
| --- | --- |
| 結果不明 | 媒体・Planner を見て、「公開を確認」か「投稿されていない」を記録する。後者のあとだけ「やり直す」が使える |
| 台帳がほかの処理に書き換えられました | 次の実行で自動的に続く。続くときは、同じスクリプトが2つ動いていないか確かめる |
| 台帳が読めない | **空の台帳を作らない**(全部をもう一度投稿してしまう)。`台帳` の `控え-*.json` の新しいものの中身を、元のファイルへ貼り戻す |
| 1時間以上更新されていません | Apps Script の「実行数」を見る。権限の再確認が求められていることが多い |

**切り戻し**: `LIVE` を空にするか `stopSchedule`。媒体側に残った予約は STUDIO の一覧から取り消すか、媒体の画面で消す。既存の A04 の手順はそのまま使える。

## 7. 試験

```bash
npm run test:engine                          # 配布する Code.gs を偽の Drive・SNS に対して動かす
npm run build && npx tsx scripts/engine-studio-check.ts   # STUDIO の画面とエンジンの往復
```

偽の媒体は、応答の喪失・途中の打ち切り・503 を起こせる。`FUZZ=300` で回数を増やせる。
防止策を外した版では二重投稿を検出して失敗することも確かめてある。

### 未確認(実環境が要る)

- 実際の Apps Script・YouTube・Meta・Metricool に対する動作。試験はすべて模擬
- `UrlFetchApp` での再開可能アップロードと、`Content-Range` による問い合わせ
- Meta が Drive のリンクから画像を取得できるか
- PNG → JPEG 変換(`getAs`)の画質
- A04 の定例タスクが依頼書を読み、結果を書けるか

## 8. 媒体ごとの条件(出典)

- Metricool: [プランとAPI](https://help.metricool.com/plans-add-ons-and-api-access-explained-xux1u) · [MCPの制限](https://help.metricool.com/mcp-limits-and-plan-requirements-h72jg)
- Instagram: [審査の要否](https://developers.facebook.com/documentation/instagram-platform/app-review) · [画像の条件](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media/) · [公開の手順](https://developers.facebook.com/docs/instagram-platform/content-publishing/)
- Threads: [投稿](https://developers.facebook.com/documentation/threads/posts)
- TikTok: [Content Sharing Guidelines](https://developers.tiktok.com/docs/en/content-sharing-guidelines)
- YouTube: [変更履歴](https://developers.google.com/youtube/v3/revision_history) · [videos](https://developers.google.com/youtube/v3/docs/videos)
- X: 公式の料金ページは確認できていない。[第三者のまとめ](https://postproxy.dev/blog/x-api-pricing-2026/)
- Apps Script: [割り当て](https://developers.google.com/apps-script/guides/services/quotas) · [トリガー間隔](https://developers.google.com/apps-script/reference/script/clock-trigger-builder)
- GitHub Actions: [schedule](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)

開発環境から公式ページを直接開けなかったため、いずれも検索結果に示された公式ページの記述で確認した。
