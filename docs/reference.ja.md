# [talk2agent](../README.ja.md) の詳細

## 設定と更新

- キーはインストール時に入力するか、環境変数 `OPENAI_API_KEY`、`FISH_API_KEY` に設定します。未設定の場合は、Claude Code がプロジェクトの `.env` を探し、利用前に確認します。
- SSH では表示された URL のポートを手元の PC に転送して、手元のブラウザで開きます。
- 更新は `/plugin` から行い、Claude Code を再起動してください。
- 「割り込む」には Claude Code の関数フックが必要です。通常は、話すだけで次の区切りに依頼が届きます。

## 声の違い

| | GPT-Live | Fish Audio Live 3 |
|---|---|---|
| モデル | `gpt-live-1.1` | `live-3` と、返事の文章を作る小さな LLM |
| キー | OpenAI | OpenAI ＋ Fish Audio |
| 音の通り道 | ブラウザ ⇄ OpenAI（WebRTC）。Discord 経由では 手元の PC ⇄ OpenAI（WebSocket） | ブラウザ ⇄ 手元の PC ⇄ Fish Audio |

料金は各社に直接かかります。どちらも、黙っている間を含めて、つないでいる時間に課金されます。タブを閉じたときと、10 分間会話がないとき（作業中は 30 分）は、自動で通話を終えます。

### 上級者向けの設定（公式サポート対象外）

Fish Audio の会話文を作るモデルは、ストリーミングとツール呼び出しに対応した Chat Completions 互換サービスに変更できます。OpenAI のキーの代わりに、接続先の `T2A_LLM_BASE_URL`、`T2A_LLM_API_KEY`、`T2A_LLM_MODEL` を設定します。Fish Audio のキーは引き続き必要です。

## しくみ

音声モデルと Claude Code は、直接にはつながりません。間に入るのは手元で動く 1 つのプロセスです。プラグインと一緒に Claude Code が起こす MCP サーバーで、ページも配ります。片側では音声の提供元の手順で話し、もう片側では MCP の道具になります。

### GPT-Live の場合

![GPT-Live での構成](architecture-gpt-live.png)

GPT-Live には、このための機能 **client delegation** があります。セッションを `delegation: { type: "client" }` で作ると、モデルは話すことだけを受け持ち、考える仕事はセッションにつないでいる側に渡します。

1. **話す。** 音声はブラウザから OpenAI へ WebRTC で直接届きます。手元のプロセスは接続の取り次ぎだけをするので、API キーはブラウザに渡りません。
2. **GPT-Live が会話し、中身のある頼みは委ねる。** 手元のプロセスは、同じセッションに sideband の WebSocket（`/v1/live/sessions/{id}/attach`）でつないでいます。委譲は `session.delegation.created` として届き、待ち行列に入ります。
3. **Claude Code が作業する。** 道具 `talk_next` はこれを待っていて、頼みごとを持って戻ります。Claude はいつものセッションで、いつもの道具と権限で作業し、`talk_reply` で答えます。
4. **GPT-Live が答えを言う。** 手元のプロセスが、その文を `session.commentary.append` で WebSocket に送り返します。コードやパスやリンクは、声ではなく画面に出ます。

### Fish Audio Live の場合

![Fish Audio Live での構成](architecture-fish-live.png)

Fish Audio Live は、聞く・間合いを取る・話すを受け持ちますが、言葉を書くのは別のモデルです。既定では OpenAI のテキストモデルがそれを書き、唯一の道具 `ask_agent` が委譲にあたります。こちらは音声が手元のプロセスを通ります。その先は GPT-Live と同じです。

## トラブルシューティング

手元で改造しているときは、ビルドのあと `/mcp` で `plugin:t2a:voice` を再接続すると、新しいサーバーに入れ替わります（`/reload-plugins` では、動いているサーバーは入れ替わりません）。一覧に `plugin:t2a:voice` がなければ、Claude Code を終了し、同じディレクトリで `claude --plugin-dir /path/to/talk2agent --continue` を実行してください。パスは手元のリポジトリの絶対パスに置き換えます。

通話の記録は `~/.local/state/talk2agent/talk.log` に残ります。出来事と時間だけで、話した内容は書きません。

[設定一覧と開発手順（英語）](reference.md#settings)
