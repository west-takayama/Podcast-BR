# A05-SHORT-R2 投稿用納品とA04向け納品データ仕様

関連決裁：A00-DEC-20261213-02（指定フォルダへの納品＝公開承認）、A00-DEC-20261213-03（本件）

## 1. 保存と納品の違い

ショート画面の「Googleドライブへ保存」を開くと、動画ごとにボタンが2つあります。

| 操作 | 保存先 | 公開承認 | 自動投稿 |
| --- | --- | --- | --- |
| 候補として保存（従来の保存） | 01_投稿候補 `14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu` | なし（`pending_owner_approval`） | 対象外 |
| 投稿用に納品（新規） | 04_ショート動画 `1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq` | あり（`approved_for_posting`） | A04の対象 |

- 納品ボタンを押すと確認ダイアログを出し、公開承認になることを示します。ボタンの近くにも同じ説明を表示しています。
- 納品先はフォルダIDで照合します。名前が同じでもIDが違うフォルダは受け付けません。
- 初回だけ「04_ショート動画へのアクセスを許可」を押し、Pickerで04を選びます。権限は従来どおり `drive.file` で、共有設定は変えません。以後は同じGoogleアカウントであれば選び直しは不要です（drive.file の許可はファイル単位で保持されます）。認証トークンはページのメモリだけに置きます。
- まとめて納品する機能は設けていません。公開承認は1本ずつ行います。

## 2. 納品できる動画

完成ファイルの中身を読み取って判定します（拡張子やMIMEラベルでは判定しません）。

- コンテナ：MP4
- 映像：H.264
- 音声：AAC
- フレームレート：30fps（±0.5）
- 解像度：720×1280（標準）または1080×1920（高画質）

条件を満たさない動画（WebM、360pの確認用など）は、1件も書き込まずに納品を止め、理由を表示します。候補としての保存はできます。エンコード処理は変更していません。

## 3. 納品セット（A04向け仕様）

1回の納品で、04_ショート動画に次の3ファイルを、この順に保存します。

| 順 | ファイル | 内容 |
| --- | --- | --- |
| 1 | `<候補ID12桁>-<版ID12桁>-<タイトル>.mp4` | 完成動画 |
| 2 | `<同じ識別子>.txt` | 投稿文（UTF-8、BOMなし）。区切り線より上をコピーする |
| 3 | `<同じ識別子>.json` | 正式な管理情報。最後に保存し、3点がそろった目印になる |

3ファイルすべてに次のDrive `appProperties` を付けます：`candidateId`、`versionId`、`studioRole`（`video` / `text` / `manifest`）、`videoSha256`、`deliveryKind=posting`。

### 完成済み納品セットの判定条件（A04はこれを満たすものだけを投稿対象にする）

> R5で置き換えました。A04の照合は [A05-SHORT-R5](a05-short-r5.md) に従ってください（appPropertiesはA04の経路では読めないため、JSON・ファイルID・親フォルダ・名前・実SHA-256で照合します）。以下はR2時点の記録です。

1. 04_ショート動画（ID `1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq`）の直下にあるJSONで、`schemaVersion` が `2`、`status` が `approved_for_posting`、`delivery.kind` が `posting`、`delivery.folderId` が上記ID。
2. JSONの `video.driveFileId` と `delivery.text.driveFileId` のファイルが同じフォルダにあり、ごみ箱に入っておらず、3ファイルの `appProperties.candidateId`・`versionId`・`videoSha256` が一致している。
3. JSONのないMP4やTXTは、保存途中の可能性があるため投稿しない。STUDIOは完了前に失敗した分を同じIDで再送する。

### 重複の確認

- STUDIOは、同じ切り抜き（`candidateId`）で別の版がすでに納品済みの場合と、同じ動画（`videoSha256`）が投稿文違いの版で納品済みの場合には、納品を止めます。
- A04は、`candidateId`（同じ切り抜き）と `videoSha256`（同じ動画）で照合し、媒体ごとの投稿履歴と突き合わせてください。投稿文だけを直した版は `versionId` が変わり、`videoSha256` は変わりません。
- 2台の端末で同時に納品すると、両方とも重複確認を通過する可能性があります。納品は1台で行ってください。

### JSONの主な項目

| 項目 | 内容 |
| --- | --- |
| `status` | `approved_for_posting`（候補は `pending_owner_approval` のまま） |
| `approval` | `state: "approved"`、決裁番号、承認の根拠 |
| `delivery` | 納品先ID・フォルダ名、納品日時 `deliveredAt`（ISO 8601、UTC）、適用決裁 `A00-DEC-20261213-03`、`videoSha256`、TXTのID |
| `rightsReview` | `thirdPartyRights`・`aiDisclosure`・`audience`。すべて `null`（未確認）。公開承認とは別項目 |
| `videoSpec` | 完成ファイルから読んだコンテナ・尺・解像度・fps・コーデック |
| `title`・`description`・`hashtags` | 投稿文（TXTと同じ） |
| `parent`・`source` | 回番号・本編タイトル・RSS GUID（端末の履歴にある場合のみ）・元音源の時刻 |
| `files` | 3ファイルの名前 |

権利・AI申告・視聴者区分は、STUDIOでは確定しません。A04の投稿前確認で扱ってください。

### 旧来の素材との互換

- STUDIOは04にある旧ファイル（`short1.mp4`、タイトルだけの `.txt` など）を読み書きしません。これらは従来のA04の手順で扱います。
- 01_投稿候補の候補セット（R1形式、CONNECT形式）は従来どおり `pending_owner_approval` です。投稿タブの読み込みは、04の納品JSONを候補として扱いません（テストで確認済み）。

## 4. CONNECT

CONNECTの v3・v4 指示でショートを作ると、動画とJSONに加えて `connect-<ジョブID>-short-N-text.txt` を保存します。JSONは最後に保存し、`files.text` と結果JSONの `publisherTextId` で対応づけます。状態は `pending_owner_approval` のままで、CONNECTから公開承認されることはありません。v2はJSONを作らない形式なので、TXTも作りません。Geminiへの追加通信はありません。

## 5. 番組回数の表記

新しく作る投稿文の末尾は `本編 第42回「番組タイトル」` になります（変更前は `本編 #42「…」`）。端末にすでに保存されている原稿で旧表記のものは書き換えず、新表記を重ねて付けることもしません。公開済みの投稿は変更しません。

## 6. iPhone実機での確認手順（CEO向け・約10分）

実際の01_投稿候補と04_ショート動画は使いません。準備として、技術担当が非公開の検証用ステージを用意し、`VITE_CANDIDATE_FOLDER_ID=<検証用候補フォルダID> VITE_POSTING_FOLDER_ID=<検証用納品フォルダID> npm run build` で保存先を2つとも検証用フォルダに差し替えたビルドのURLを渡します（R3で、片方だけの指定や本番IDの指定はビルドを止めるようにしました。手順は [A05-SHORT-R3](a05-short-r3.md)）。本番ビルドではどちらも設定しないため、01と04のIDが使われます。

1. Safariで検証用URLを開き、設定でGoogle接続をして、合成の音声で短いショートを1本書き出す。「出力形式 MP4（H.264 / AAC）」と表示されることを確認する。WebMと表示された場合は、その旨を記録して終了する。
2. 「Googleドライブへ保存」を開き、その動画の「候補として保存」を押す。検証用の候補フォルダに、MP4・TXT・JSONの3つがあることをDriveアプリで確認する。
3. 「投稿用に納品」を押す。確認ダイアログが出ることを確かめてOKを押す。初回はアクセスの許可を求められるので、Pickerで検証用の納品フォルダを選び、もう一度「投稿用に納品」を押す。
4. 「納品完了・公開承認済み」と表示されたら、DriveアプリでTXTを開き、文字化けしていないこと、本文に「第◯回」と出ていることを確認する。
5. もう一度「投稿用に納品」が押せないこと（完了表示に変わっていること）と、投稿文を1文字変えて納品すると「別の版が納品済み」で止まることを確認する。
6. 確認できた項目と、できなかった項目をA05に返信する。

## 7. 自動テストの実行方法

```bash
npm test                      # 18本（short-delivery-check を含む）
npm run build && node e2e/run.js drive-save   # 候補保存、WebMの納品停止、フォルダIDの照合
# MP4での納品（Chrome と開発用のAACエンコーダーが必要）
CONNECT_E2E=1 npx vite --host 127.0.0.1 --port 4380 --strictPort &
(cd e2e && E2E_CHROMIUM=/usr/bin/google-chrome node posting-delivery.js http://127.0.0.1:4380)
```

`posting-delivery.js` はCIに入っていません（CIの変更は今回の対象外）。
