# A05-SHORT-R5 自動投稿連携の最終仕様（A04の照合方式）

決裁：A00-DEC-20261213-05。この文書は、[R2仕様](a05-short-r2.md) 3章の「完成済み納品セットの判定条件」を置き換えます。保存の仕組み（3点セット、JSONを最後に保存、フォルダIDでの照合、重複時の停止）は、R2のとおりです。

## 1. R5での変更点

- 納品JSONの `delivery.text.sha256` に、DriveにあるTXTのバイト列のSHA-256（16進数64桁）を記録する。
  - TXTの中身はJSONより先に確定するため、TXT自身にはこの値を書かない
  - 途中で失敗してTXTだけが先にDriveにある場合は、STUDIOがそのTXTをDriveから読み直してハッシュを計算する
  - その場合の納品日時はTXTに記載済みのものを使い、TXTとJSONの納品日時を一致させる
- `appProperties` は、STUDIO内部の重複防止と再送のためにそのまま残す。A04は使わない（A04の読み取り経路では見えないため。R4で確認）。
- A04の照合手順を `src/lib/deliveryCheck.ts` に実装した。
  - 通信をしない純粋な関数で、アプリ本体からは読み込まない
  - A04の手順をそのまま関数にしたもので、手順の仕様書を兼ねる
  - テストは `scripts/a04-delivery-check.ts` と `e2e/posting-delivery.js`

## 2. A04の照合手順

使う情報：A04の読み取り経路で取得できる、ファイルID・名前・MIMEタイプ・親フォルダID・ごみ箱の状態と、ファイルの中身だけです。

1. 納品フォルダの直下（ごみ箱を除く）を一覧し、ファイルを次の3種に分ける。
   - 新方式：名前が `^[0-9a-f]{12}-[0-9a-f]{12}-.+\.(mp4|txt|json)$` に一致する
   - 旧方式：上に一致しないもの
   - 旧方式は従来の手順で扱う。新方式のファイルは、どんな場合も旧方式として扱わない
2. 新方式のJSONを1つずつ読み、次をすべて満たすものを「投稿可」とする。1つでも満たさなければ投稿対象外。
   1. JSONの親フォルダが納品フォルダで、ごみ箱にない
   2. 承認：`schemaVersion` が 2、`status` が `approved_for_posting`、`approval.state` が `approved`、`delivery.kind` が `posting`
   3. `delivery.folderId` がこのフォルダのID
   4. 次の項目がそろっている
      - `candidateId`・`versionId`・`videoSha256`（それぞれ64桁）
      - `delivery.videoSha256`（`videoSha256` と同じ値）
      - `video.driveFileId`・`delivery.text.driveFileId`・`delivery.text.sha256`・`delivery.deliveredAt`
      - `files.video`・`files.text`・`files.manifest`
   5. `video.driveFileId` と `delivery.text.driveFileId` のファイルが、同じフォルダにあり、ごみ箱にない
   6. 名前と役割：JSON・MP4・TXTの名前が `files.manifest`・`files.video`・`files.text` と一致する
      - 3つとも `<candidateId先頭12桁>-<versionId先頭12桁>-` で始まる
      - 拡張子がそれぞれ `.json`・`.mp4`・`.txt`
      - MP4のMIMEタイプが `video/mp4`
   7. A04がMP4とTXTをダウンロードして計算したSHA-256が、`videoSha256`・`delivery.text.sha256` とそれぞれ一致する
3. どのJSONからも参照されていない新方式のMP4・TXTは「保存途中」として扱う。
   - 投稿しない。旧方式の手順にも回さない
   - 24時間たってもそろわない場合は、A05とCEOに連絡する
4. 重複：投稿可のセットのうち、`candidateId` または `videoSha256` が同じものは、`deliveredAt` が最も早い1組だけを残す。残りは保留にしてA05に報告する。そのうえで、媒体ごとの投稿履歴と `candidateId`・`videoSha256` を照合する。
5. 権利・AI申告・視聴者区分（`rightsReview` がすべて `null`）は、公開承認とは別に、A04が投稿前に確認する。

判定の結果は次の4種類で、どれも投稿しません。

| 結果 | 意味 |
| --- | --- |
| `incomplete` | 保存途中、またはファイルIDが一致しない |
| `unverifiable` | 照合に必要な情報がない、またはハッシュを計算できなかった |
| `mismatch` | 名前・フォルダ・ハッシュが一致しない（TXTの改変を含む） |
| `not_approved` | 公開承認の記録がない |

## 3. R4以前のJSON（TXTハッシュなし）の扱い

- `delivery.text.sha256` のないJSONは `unverifiable`（照合不能）とする。投稿対象外で、旧方式としても扱わない。
- 本番の04では、STUDIOからの納品はまだ一度も行われていない（R2〜R4は本番に反映していない）。このため、該当するのは検証用フォルダの試験素材だけ。
- 同じ版をR5のSTUDIOで納品し直すと、STUDIOは「納品済み（再送なし）」と判断してJSONを作り直さない。
  - 同じ切り抜きの別の版も、重複として止まる
  - このため、R4以前の試験セットは照合不能のまま残す
  - R5の試験は、新しい切り抜き（別の範囲、または別の合成音声）で行う

## 4. 試験

- `npm test`：19本（R4までの18本に `a04-delivery-check` を追加）。次を確認する。
  - 実MP4・実TXTのハッシュ一致
  - TXTの改変、MP4の差し替え、ハッシュ未計算
  - ファイルIDの不一致、フォルダ外への移動、ごみ箱、名前や形式の変更
  - 別フォルダ宛てのJSON、承認がない場合
  - R4形式のJSON
  - JSONがない場合（保存途中）
  - 旧方式ファイルの分離
  - 重複の保留
- `e2e/posting-delivery.js`：STUDIOで実際に作った3点セットを、ブラウザ上で照合関数にかける。
  - TXTのSHA-256がDrive上のバイト列と一致すること
  - 途中失敗のあと、TXTを読み直してハッシュを計算し、納品日時を保つこと
  - 照合結果が「投稿可」になること
  - TXTを改変、JSONを外す、IDを変えると、投稿対象外になること
