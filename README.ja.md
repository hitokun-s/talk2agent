# talk2agent

**いつもの Claude Code に、リアルタイムで音声指示を。**

今のセッションのまま、声で頼んで、声で返事を聞けます。音声モデル（Speech-to-Speech、S2S）が会話を受け持つので、Claude Code の作業中も話し続けたり、途中で指示を変えたりできます。

[English](README.md)

> [!IMPORTANT]
> **公式サポート構成では OpenAI の API キーが必要です。** GPT-Live はこのキーだけで使えます。Fish Audio Live 3 を選ぶ場合は Fish Audio のキーも必要です。
> 音声 API は Claude Code とは別料金で、ミュート中も接続時間に応じて課金されます。

## はじめ方

Claude Code と Node.js 20 以上を用意し、Claude Code でプラグインをインストールします。

```
/plugin marketplace add hitokun-s/talk2agent
/plugin install t2a@talk2agent
```

1. 案内に従って API キーを入力します。
2. Claude Code に **「声で話そう」** と入力します。
3. ブラウザが自動で開いたら **「話し始める」** を押し、マイクの使用を許可します。

コマンドで始める場合は `/t2a:talk` も使えます。

![会話例。会議メモの要約中に話をさえぎって英語に変更し、決定事項を冒頭に載せるよう頼む](docs/screenshot.ja.png)

## 通話中の操作

- **ミュート** で自分のマイクだけを切ります。作業も返事の再生も続き、文字でも頼めます。
- **一時停止** で音声接続を切り、「話し始める」で再開します。**通話を終える** で待ち受けも終了します（`/t2a:stop` でも終了できます）。
- **割り込む** は Claude Code の作業中に新しい依頼が待っているときに表示されます。今の処理を中断して次の依頼を優先します。実行中のツールが止まることがあります。すでに行った変更は残り、別のバックグラウンド作業は続きます。

権限の確認は声と画面でお知らせします。**許可・拒否は Claude Code で行ってください。** 音声や会話の内容、返答は選択したサービスに送信されます。通話ページの URL は共有しないでください。

## スマホから

Claude Code を家の PC で動かしたまま、Discord 経由で話せます。ボイスチャンネルに入ると bot が入ってきます。文字で頼むこと、結果を読むこと、権限の確認にボタンや声で答えることもできます。Discord は追加の入口で、bot のトークンがなければ今までと変わらず、あればページと Discord の両方が使えます。[Discord の設定](docs/discord.ja.md)。

[音声モデル・設定・トラブルシューティング](docs/reference.ja.md) · [Discord](docs/discord.ja.md) · [MIT ライセンス](LICENSE)
