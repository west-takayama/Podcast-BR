# BRIDGE RADIO RETRO STANDARD

| 書き出し | 標準 | SNS向け／従来の選択肢 |
| --- | --- | --- |
| ショート（9:16） | 360 × 640、15 fps、映像目標450 kbps | 720 × 1280・30 fps（SNS向け）、1080 × 1920・30 fps |
| 横長（16:9） | 640 × 360、15 fps、映像目標180 kbps | 360p・24 fps（従来）、480p・24 fps、720p・24 fps |

音声は既存の録音トラックとAAC設定を使う。字幕は時刻、色、話者表示、縁取りを保ち、フレームに合わせて描画する。フレームの更新間隔は15 fpsで約67 msとなる。実ビットレートは素材・エンコーダーにより変動する。

STUDIOのショートとYouTube本編画面で「画質」を切り替えられる。既存のショート履歴に記録された画質を復元する。CONNECTの新規v4指示は `videoProfile` を省略すると標準となり、`"videoProfile": "sns"` で短尺720 × 1280・30 fps、横長1280 × 720・24 fpsを選べる。旧v2、v3および開始済みの従来ジョブは従来設定を保持する。設定はジョブの再試行で維持する。

### 投稿互換性

- TikTokのContent Posting APIおよびMetricoolの仕様では15 fpsは範囲外。TikTokとInstagram Reels用の短尺には720 × 1280・30 fpsの選択肢を使う。 https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide https://help.metricool.com/publishing-requirements-for-images-and-videos-from-metricool-vfc8n
- YouTube公式の推奨設定はH.264とAAC-LC。24 fpsなどの一般的なフレームレートも案内している。15 fps版はローカルのデコードを検証し、サービス側の取り込みは未確認。既存の360p・24 fpsを選べる。 https://support.google.com/youtube/answer/1722171

### 計測

既存のChromium環境で `RETRO_ORIGIN=http://127.0.0.1:4375 node e2e/bench-retro-video.js` を実行する。30秒の同じ48 kHz合成音源を、従来・軽量の各設定で3回ずつ書き出す。ネットワークはローカルの開発サーバーだけに制限する。FFprobeで設定、FFmpegで全編デコードとPCMハッシュを比較する。CPU時間はブラウザーの各プロセスの合計、メモリは100ミリ秒間隔で観測したRSS合計の開始時からの最大増分。SafariのCPU・メモリ実測は別途行う。
