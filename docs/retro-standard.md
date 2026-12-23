# BRIDGE RADIO RETRO STANDARD

| 用途 | 標準の内部描画 | 投稿用の書き出し |
| --- | --- | --- |
| Instagram Reels・TikTok・YouTube Shorts（9:16） | 360 × 640・15 fps | H.264/AAC MP4、720 × 1280・30 fps、映像目標650 kbps |
| YouTube本編（16:9） | 640 × 360の静止画を1回描画 | H.264/AAC MP4、640 × 360・24 fps、映像目標180 kbps |

縦型は1描画につき1回だけ等倍比で拡大し、同じ出力キャンバスから連続する2フレームを書き出す。元動画を使う場合も15 fpsの位置だけを描画に使う。横長は同じ静止画を使うH.264の2秒分のフレーム列を再利用するため、中間動画や拡大は不要。映像エンコードは1回。音声トラックの選択、チャンネル、ビットレート、字幕の時間軸と装飾は既存処理を使う。短尺の字幕の描画間隔は67 ms。実ビットレートは素材とエンコーダーに依存する。

STUDIOの画質選択では標準、15 fpsの確認用、従来の直接描画、高画質を選べる。履歴の明示的な画質選択は復元する。CONNECTの新規v4指示は `videoProfile` 省略、`"sns"` または `"retro"` で投稿向け標準、`"high"` で1080 × 1920・30 fpsの縦型と1280 × 720・24 fpsの横長を選べる。旧v2・v3指示、開始済みのジョブはそれぞれ元の画質を維持する。

### 公式仕様との照合

- Metaの投稿API、TikTokのContent Posting API、MetricoolのTikTok・Instagram投稿仕様は23〜60 fps。Instagramアプリ向けの案内も考慮して30 fps・幅720 pxを共通の運用下限にした。TikTokのAPIに記載される辺の下限360 pxおよびMetricoolのTikTok向け案内（540 px〜）も満たす。短い動画の尺、アカウント条件、SNS別の設定は引き続き既存の投稿時に確認する。
  - https://help.instagram.com/1038071743007909
  - https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api
  - https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide
  - https://help.metricool.com/publishing-requirements-for-images-and-videos-from-metricool-vfc8n
  - https://help.metricool.com/schedule-and-post-on-tiktok-bkepi
- YouTubeはH.264/AACと24・30 fpsなどを案内。縦型はShorts用の縦長比率を使う。横長本編は既存の360p・24 fpsを維持して映像目標ビットレートを下げる。サービスへの試験投稿は行わない。
  - https://support.google.com/youtube/answer/1722171
  - https://support.google.com/youtube/answer/15424877

### 計測方法

`RETRO_ORIGIN=http://127.0.0.1:4375 node e2e/bench-retro-video.js`。同じ30秒・48 kHz合成音源で、同一出力サイズ・fpsの従来と標準を各3回比較する。短尺には同じ字幕とロゴを使用する。描画（拡大を含む）、映像エンコード待ち時間、総時間、CPU、100 ms間隔のブラウザー合計RSSの開始時からの最大増分、容量を記録する。横長の映像エンコードは2秒のフレーム列の生成計測で、全編の保存は総時間に含まれる。FFmpegで全編を復号し、同一用途のデコード後の音声ハッシュを比較する。
