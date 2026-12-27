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

### 速いフロント（試験中）

依頼のたびに agent が 1 ターン回り、調べれば 1 回で済む答えでも数秒かかります。プロジェクトが読み取り専用の道具を talk2agent に渡しておくと、依頼は同時に 2 か所へ行きます。

- 今までどおり agent へ
- その道具を呼べる小さなモデル（Fish Audio Live の文章を書くモデル。`T2A_LLM_MODEL`）へ

小さなモデルは、言葉が 0.3 秒止まった時点で、声が agent に渡すと決める前に調べ始めます。そのため発話のたびに 1 回呼ばれます。道具の結果で答えが出そろえば、それを言います。2〜4 秒ほどです。それ以外では何も言わずに任せます。agent はもう動いているので、任せても遅くなりません。agent にはフロントが何と言ったかが、依頼と一緒に、または作業の合間に届きます。合っていれば黙って依頼を閉じ（`talk_reply` の `silent: true`）、違っていれば訂正だけを言います。フロントの答えと行き違いになった agent の答えは、二重には読み上げません。

使うには、プロジェクトの `.claude/t2a-front.json` にファイルを置きます。形は `.mcp.json` と同じです。プログラムを起動するファイルなので、プロジェクトに置いてあるだけでは使いません。話し始めるときに、Claude が何を起動するかを伝えて、使ってよいか尋ねます。尋ねられたくなければ、自分で `T2A_FRONT` にファイルを指定します（`.claude/t2a-front.json` のようにプロジェクトからの相対パスで書くと、そのファイルがあるどのプロジェクトでも有効になります）。

```json
{
  "mcpServers": {
    "notes": { "command": "node", "args": ["scripts/notes-mcp.mjs"], "env": { "READ_ONLY": "1" }, "tools": ["search", "show"] }
  },
  "notes": "skills/notes/SKILL.md"
}
```

- サーバーは、話し始めるときに talk2agent がプロジェクトのフォルダで起動します。Claude Code が動かしているものとは別のプロセスです。環境変数はその項目に書いたものだけが渡り、声のプロバイダーのキーは渡りません。
- `tools` を書くと、そのサーバーの道具をそこに挙げたものに限ります。書かなければ全部を渡します。
- `notes` は、道具の使い方を小さなモデルに教えるテキストのファイルです（このファイルからの相対パス）。プロジェクトのスキルが向いています。
- **何も変えられない道具だけを渡してください。** ここからの呼び出しは Claude Code の権限の確認を通りません。小さなモデルには調べるだけと指示していますが、書ける道具はいつか書くのに使われます。

## トラブルシューティング

手元で改造しているときは、ビルドのあと `/mcp` で `plugin:t2a:voice` を再接続すると、新しいサーバーに入れ替わります（`/reload-plugins` では、動いているサーバーは入れ替わりません）。一覧に `plugin:t2a:voice` がなければ、Claude Code を終了し、同じディレクトリで `claude --plugin-dir /path/to/talk2agent --continue` を実行してください。パスは手元のリポジトリの絶対パスに置き換えます。

通話の記録は `~/.local/state/talk2agent/talk.log` に残ります。出来事と時間だけで、話した内容は書きません。

[設定一覧と開発手順（英語）](reference.md#settings)
