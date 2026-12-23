# CONNECT 制作ディレクション

非公開CONNECTに登録する `bridge-connect-v4` の指示形式。既存のv2・v3指示と結果JSONの基本形式は継続する。制作担当端末とDriveの権限を設定済みなら、指示を選び「制作開始」を1回押す。

| プリセット | MP3 | タイトル | 説明文 | ショート上限 | 横長 | SNS投稿文 |
| --- | --- | --- | --- | --- | --- | --- |
| `normal`（通常・既定） | ○ | ○ | ○ | 0 | — | — |
| `enhanced`（強化） | ○ | ○ | ○ | 1 | — | ○ |
| `focus`（重点） | ○ | ○ | ○ | 3 | ○ | ○ |

`outputs` を指定すると、そのオブジェクトだけで制作内容を決める。省略した項目は生成しない。項目は `mp3`、`title`、`description`、`shorts`（0〜3）、`feature`、`social`。タイトル・説明文の生成を依頼しない場合は、指示にある既存の文言を保持する。

`shortRanges` は元音源先頭からのミリ秒で `startMs` と `endMs` を指定する。各区間は3〜60秒で、重複を許さない。指定区間は固定し、残りの枠だけをAIで選ぶ。`shortTheme` はその自動選定に適用する。候補が不足する場合は成果物件数を無理に増やさず、`shortfall` を結果に記録する。ショートには既存の字幕生成・同期補正を使う。

```json
{
  "format": "bridge-connect-v4",
  "preset": "focus",
  "jobId": "direction-test-01",
  "episodeId": "existing-test-episode",
  "executorId": "00000000-0000-4000-8000-000000000000",
  "sourceDriveId": "REPLACE_WITH_DRIVE_AUDIO_FILE_ID",
  "sourceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "title": "既存タイトル",
  "description": "既存説明文",
  "number": "42",
  "outputs": { "shorts": 2, "social": true },
  "shortRanges": [{ "startMs": 10500, "endMs": 38000 }],
  "shortTheme": "会話で出てきた新しい視点",
  "productionApproved": true
}
```

指示は `connect-instruction-<jobId>.json` として既存の専用フォルダに登録する。同じ指示の再実行ではジョブIDを維持し、修正した指示には新しいジョブIDを使う。生成文章は結果JSONの `generatedCopy` に、動画とMP3はDriveに保存する。入力がMP3の場合はそのまま再利用し、WAVの場合は音量調整なしでMP3化する。SNS投稿文は選択された場合のみ生成し、ショート候補にも添付する。投稿承認状態は別管理する。

Geminiが必要な処理だけを実行し、候補・文章間で有効な全編音声アップロードを共有する。固定区間だけのショートでは全編候補選定を省く。MP3・横長だけの指示でGeminiは使わない。予算と利用記録は既存台帳を継承する。
