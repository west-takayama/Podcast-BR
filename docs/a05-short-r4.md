# A05-SHORT-R4 期間限定検証ページと実機試験の準備

関連決裁：A00-DEC-20261213-04（期間限定の検証ページ公開）、A00-DEC-20261213-03。

## 1. 検証ページ

| 項目 | 内容 |
| --- | --- |
| URL | https://west-takayama.github.io/Podcast-BR-preview/ |
| 配信元 | 既存の別リポジトリ `west-takayama/Podcast-BR-preview` の GitHub Pages（無料） |
| 中身 | Podcast-BR f0efcb9 を、検証用フォルダ2つのIDを指定し、`--mode private`（Service Workerなし）でビルドしたもの |
| 公開期限 | 2026-12-16 20:00 JST。期限を過ぎると、ページ自身が「停止しました」の画面へ切り替わる |
| 停止方法 | Podcast-BR-preview の Actions →「Deploy A05-SHORT-R4 verification page」→ Run workflow → mode を `stopped` にする（スマホのGitHubアプリやブラウザからも操作できる）。停止の画面だけを配信し直す |

### 本番への影響がないことの確認

- 本番サイトは `west-takayama/Podcast-BR` の Pages で、`main` への push でだけ配信される。検証ページは別のリポジトリの Pages で、URLのパスも別。
- 本番の最新配信は、R4の前後で同じ（c9b5b1c、2026-12-06）。Podcast-BR の `main` は c9b5b1c のまま。
- Podcast-BR-preview の配信設定では、`main` からしか配信できない。このためCEOの了承を得て、Podcast-BR-preview の `main` を更新した（7fba048 → 186d144）。11月の旧プレビュー（iPhoneメディア試験）は 7fba048 に残っている。

### 検証ページの安全措置

- 画面上部に赤い帯で「検証環境（期限）：合成素材のみ・保存先は検証用フォルダ・本番ではありません」と表示する。題名も【検証】で始まる。
- 検索エンジンへの登録抑制：`<meta name="robots" content="noindex,nofollow,noarchive">` を入れている。サブパスに置いた `robots.txt` は検索エンジンが読まないため、効果は meta の側にある。
- 本番の01・04のIDを含まない（ビルド時の確認と、配信ワークフローの確認の両方で検査）。中にあるのは検証用の2つのIDだけ。
  - 候補：STUDIO_R3_TEST_候補_20261213 `14gPMP3R1-Ry0F15qF7B0hVTYAMKWZTtQ`
  - 納品：STUDIO_R3_TEST_納品_20261213 `1wnWXZQJ0QWEPTI4uoHEZgCc3ESHS1G9o`
  - Driveで確認：どちらも非公開（PRIVATE）で、マイドライブの直下にある。01・04とは別の場所
- 認証情報、APIキー、トークン、制作データを含まない（`check-public-build.mjs` で確認）。
- 権限は `drive.file` のまま。トークンはページのメモリだけに置く（アプリの既存動作）。
- アプリにはSNSへ投稿する機能がない。通信先は Drive と Gemini だけ。
- 以前のプレビューの Service Worker が端末に残っていた場合は、それを解除する `sw.js` を置いている。キャッシュは消さない（同じ配信元の本番アプリと共有しているため）。

### 必ずSafariのプライベートタブで開く

検証ページと本番アプリは、どちらも `west-takayama.github.io` という同じ配信元です。そのため、通常のタブで開くと、端末内の履歴・設定・Google接続設定を本番アプリと共有します。合成素材の履歴が本番の履歴に混ざるのを防ぐため、プライベートタブで開いてください。

プライベートタブでは、本番アプリの接続設定が見えません。最初に次の3つを入力する必要があります。本番アプリの「設定」で表示されるものと同じ値です。

- OAuthクライアントID
- Google Cloudプロジェクト番号
- Picker用ブラウザ制限キー

## 2. Google OAuth

- 【推定】OAuthの「承認済みのJavaScript生成元」は、パスを含まない `https://west-takayama.github.io` 単位で登録する仕組み。本番アプリが同じ生成元で動いているため、検証ページでも既存のクライアントIDでGoogle接続ができる見込み。
- 【未確認】Picker用のAPIキーに「HTTPリファラー」の制限が `https://west-takayama.github.io/Podcast-BR/*` のようにパス単位で付いている場合、検証ページではフォルダ選択（Picker）が失敗する。
  - そのときは手順3で「アクセスを許可」が失敗する
  - Google Cloud の設定は変更せず、A00に報告する
- この開発環境からは github.io と Google に接続できないため、実際の接続は試していない。iPhoneでの確認が初めての試験になる。

## 3. iPhone実機確認手順（CEO向け・約10分）

準備するもの：iPhoneのSafari、合成の音声ファイル（無音や読み上げの短い音声。実際の番組音源は使わない）。

1. Safariでプライベートタブを開き、上記URLを開く。赤い帯の「検証環境」が表示されることを確認する。
2. 「設定」で接続設定の3項目を入力し、Google接続を行う。
   - 画面には「01_投稿候補を開く」と表示されるが、リンク先は検証用の候補フォルダ（表示の文言は本番と共通のまま）
3. 合成音声で短いショートを1本書き出す。「MP4（H.264 / AAC）」と表示されることを確認する。
   - WebMと表示された場合は、そこまでを記録して終了する
4. 「Googleドライブへ保存」→ その動画の「候補として保存」を押す。Driveアプリの STUDIO_R3_TEST_候補 に、MP4・TXT・JSONの3つができていることを確認する。
   - 初回は、Pickerで STUDIO_R3_TEST_候補 を選ぶ
5. 「投稿用に納品」を押し、確認ダイアログでOKを押す。
   - 初回は「アクセスを許可」でPickerを開き、STUDIO_R3_TEST_納品 を選んでから、もう一度押す
   - 「納品完了・公開承認済み」と表示されることを確認する
6. Driveアプリで STUDIO_R3_TEST_納品 を開き、3つのファイルがあることを確認する。TXTを開き、文字化けがないこと、「第◯回」と表記されていることを確認する。
   - 番組を選ばずに作った動画には「第◯回」の行が出ない。その場合は「該当なし」と記録する
7. ショート画面に戻り、同じ動画の投稿文を1文字変えて「投稿用に納品」を押す。「別の版…が納品済み」と表示され、止まることを確認する。
8. 確認できた項目と、できなかった項目をA05に返信する。

注意：本番アプリでは、この手順を行わないでください。

## 4. appProperties の調査結果とA04の照合方式（実装前の報告）

### 事実

- Drive APIの仕様では、`appProperties` は、書き込んだアプリ（OAuthクライアント）だけが読める非公開の項目。別のアプリからは見えない。
- A04の朝の定例タスクと同じ読み取り経路（Google Drive コネクタ）で、04のファイルの情報を取得して確認した。返ってくる項目は次のとおり。
  - 返る：ID・名前・MIMEタイプ・親フォルダID・サイズ・作成日時・更新日時・ごみ箱の状態
  - 返らない：`appProperties`、`properties`、`sha256Checksum` / `md5Checksum`
  - 中身は、読み取りやダウンロードの機能で取得できる
- 結論：A04は、STUDIOが付けた `appProperties` を使えない。R2仕様の判定条件③（appPropertiesの一致）は、この経路では確認できない。

### `properties` との比較

| 方式 | 別のアプリから読めるか | A04の経路で読めるか | 判断 |
| --- | --- | --- | --- |
| `appProperties`（現行） | 読めない | 読めない | STUDIO内部の重複防止と再送に必要なため、そのまま残す |
| `properties`（公開の項目） | Drive APIでは読める | 読めない（コネクタが返さない） | 追加しても、A04の照合には役立たない |
| JSONの中身＋Driveの基本情報 | 読める | 読める | 代替方式として採用を提案 |

### 代替の照合方式（提案。A00の承認前のため未実装）

A04は、次をすべて満たすセットだけを完成済みとして扱います。どれか1つでも満たさなければ投稿しません。安全判定を省くことはしません。

1. JSONの親フォルダIDが納品フォルダのIDである。JSONの中身が次を満たす。
   - `schemaVersion` が 2、`status` が `approved_for_posting`、`delivery.kind` が `posting`
   - `delivery.folderId` が納品フォルダのID
2. `video.driveFileId` のファイルが次を満たす。
   - 存在し、ごみ箱になく、親フォルダが同じ
   - 名前が `files.video` と一致し、MIMEタイプが `video/mp4`
3. `delivery.text.driveFileId` のファイルが次を満たす。
   - 存在し、ごみ箱になく、親フォルダが同じ
   - 名前が `files.text` と一致する
4. 3ファイルの名前の先頭25文字（候補ID12桁＋`-`＋版ID12桁）が同じで、JSONの `candidateId`・`versionId` の先頭12桁と一致する。
5. 実MP4のSHA-256：MP4をダウンロードしてSHA-256を計算し、JSONの `videoSha256` と一致する。
   - 動画が改ざんされたり差し替えられたりしていないことを確認するため
   - 1本あたり数MB
6. 重複：ほかの完成済みセットと比べ、`candidateId` または `videoSha256` が同じものがあれば、`deliveredAt` が最も早い1組だけを投稿の候補にする。

追加を提案する項目（STUDIOの小さな変更。承認後に実装します）：

- JSONに `video.bytes`（MP4のサイズ）を入れる。A04は、ダウンロードの前にDriveのサイズと照合できる。
- JSONに `delivery.text.sha256` と `delivery.text.bytes` を入れる。
  - TXTはJSONより前に保存されるので、その値を記録できる
  - TXTの改ざんを検出できる

現在のJSONだけでも、上の1〜6はすべて判定できます。TXTのSHA-256照合だけは、追加の項目がないとできません。

## 5. A04への引き渡し（実機試験の後）

CEOの実機試験が終わったら、STUDIO_R3_TEST_納品 にある3点セットのファイルIDをA05が読み取って報告します（読み取りのみ）。A04は、朝の定例タスクと同じ経路で、上記1〜6の照合を試します。試験素材は予約も投稿もしません。

## 6. 試験の記録（R4）

- `npm test`：18本すべて成功（R3と同じコミット。R4ではアプリのコードを変えていない）
- 検証用IDを入れたビルド：`check-staging-build.mjs` で本番IDが0件。`check-public-build.mjs` も成功
- 同じIDで `drive-save` を実行：成功。本番フォルダへの通信は0件
- 配信物をローカルの `/Podcast-BR-preview/` パスで表示（390px）：
  - 赤い帯と【検証】の題名が出る。noindexが入っている。ページのエラーは0件。Service Workerの登録は0件
  - 期限後の時刻にして開くと、停止画面に切り替わる
- Podcast-BR-preview の配信ワークフロー（main、run 49102396747）：成功
  - ワークフロー内で、ファイルのハッシュ、本番IDがないこと、検証用IDがあること、noindexを検査
- 本番の Podcast-BR：配信は c9b5b1c（2026-12-06）のまま
- iPhoneからのHTTPS接続とOAuth：この環境からは github.io に接続できないため、未確認
