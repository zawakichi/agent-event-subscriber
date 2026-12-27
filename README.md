# Agent Event Subscriber

GitHub、Slack、Discord、Google Drive などのイベントを購読し、条件に合うイベントを AI Agent に渡します。Google Meet の議事録をきっかけに、[Agentic Harness](https://github.com/zawakichi/agentic-harness) を導入した Codex へバグ修正や実装を依頼できます。

Node.js 24 以上が必要です。実行時の外部パッケージはありません。イベントと配送の契約は [仕様書](docs/spec.md) にあります。

## Google Meet の議事録から Codex を起動する

1. [examples/meet-codex.json](examples/meet-codex.json) を `config.local.json` にコピーします。
2. `folderId` に、Agent に渡してよい Google ドキュメントを置く Drive フォルダの ID を設定します。Meet の自動保存先を直接使う場合は、主催者の `Google Meet` フォルダを指定し、`recursive` を `true` にします。どちらの場合も `startsWith.name` を実際の議事録名の前方一致に合わせます。 [Meet の保存先](https://support.google.com/meet/answer/12849897)
3. Google Cloud プロジェクトで Drive API を有効にし、対象文書を閲覧できるアカウントで、読み取りスコープ `https://www.googleapis.com/auth/drive.readonly` の OAuth オフラインアクセスを許可します。クライアント ID、クライアントシークレット、リフレッシュトークンを、それぞれ `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REFRESH_TOKEN` としてサービスの環境に設定します。 [Google OAuth の設定手順](https://developers.google.com/identity/protocols/oauth2/web-server)
4. サービスの実行ユーザーで Codex にログインし、Agentic Harness を登録します。セットアップコマンドは [Agentic Harness の README](https://github.com/zawakichi/agentic-harness#codex) にあります。設定内の `command` に同梱の [run-codex.sh](examples/run-codex.sh) の絶対パス、`args` に結果保存先の絶対パス、`cwd` に Agent 用の作業チェックアウトを指定します。
5. リポジトリのルートで `node src/cli.js serve config.local.json` を起動します。最初の同期後、条件に合う新規 Google ドキュメントが見つかると、本文と固定の依頼文を Codex に渡します。初回同期の完了は標準出力の `baseline_ready` で確認できます。

初回同期時に存在する文書とメッセージは処理済みとして記録します。Drive で監視を始めたあとにフォルダへ移した文書は受け付けます。同じ文書の編集は新しい作業を作りません。Codex の最終報告は出力先の `<job-id>.md` に保存され、実装差分は作業チェックアウトに残ります。設定例はコミット、push、PR 作成の権限を与えません。

## GitHub、Slack、Discord を購読する

[examples/webhooks.json](examples/webhooks.json) を参照し、使う接続と購読を設定ファイルに置きます。サービスは既定で `127.0.0.1:8787` にバインドします。外部 Webhook は HTTPS のリバースプロキシを経由して `/hooks/<接続ID>` に届けます。

| 接続 | SaaS 側の設定 |
| --- | --- |
| GitHub | リポジトリの Webhook に対象イベント、JSON 形式、`secretEnv` と同じシークレットを設定する |
| Slack | Slack App の Events API で Request URL と購読イベントを設定する。Bot を対象チャンネルへ招待し、`secretEnv` に Signing Secret を設定する |
| Discord | Bot に対象チャンネルの閲覧とメッセージ履歴を読む権限を付ける。チャンネル ID と Bot トークンを設定する。本文が必要な場合は Message Content Intent も有効にする |

GitHub のイベント種別は、たとえば `issues.opened` です。Slack は `app_mention` などの内側のイベント種別を使います。Discord の初期対応は新規メッセージの `message.created` です。 [GitHub Webhooks](https://docs.github.com/en/webhooks/webhook-events-and-payloads) · [Slack Events API](https://docs.slack.dev/apis/events-api/) · [Discord の Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent)

### その他の SaaS

接続の `source` に `webhook` を指定します。任意の SaaS の送信側や中継処理は、次の形式を `POST /hooks/<接続ID>` に送れます。

```json
{
  "id": "stable-delivery-id",
  "type": "work.created",
  "attributes": { "project": "demo" },
  "text": "Review the acceptance criteria.",
  "data": { "itemId": "42" }
}
```

`X-Event-Timestamp` に UNIX 時刻の秒を入れ、`X-Event-Signature` に `sha256=<hex>` を入れます。署名は UTF-8 の `<timestamp>.` と JSON の生バイトを連結したものの HMAC-SHA256 です。再配送には同じ `id` を使い、署名と時刻は配送ごとに作り直します。

## 購読と配送

- 購読ごとに `connection`、`types`、`target`、`instruction` を設定します。全イベント種別を受ける場合は `["*"]` を指定します。`equals` と `startsWith` に指定した属性条件をすべて満たすイベントが配送されます。
- `http` 宛先にはジョブ JSON を POST します。受信側は `Idempotency-Key` の値で重複実行を防ぎ、受け付けたら 2xx を返します。`authorizationEnv` には必要に応じて `Authorization` ヘッダーの値を持つ環境変数名を指定します。
- `command` 宛先では、固定の実行ファイルと引数を指定の `cwd` で起動し、同じジョブ JSON を標準入力に渡します。Agent に追加で渡す環境変数は `env` 配列で名前を指定できます。コマンド側で結果を必要な保存先へ書き出します。
- SQLite DB には配送したイベントの本文も保存されます。DB と結果ディレクトリはアクセスを制限した永続領域に置き、サービスは一つのプロセスで運用します。仕事用の書き込み Agent には専用のチェックアウト、確認済みの送信元、作業に必要な権限を設定します。

```sh
node src/cli.js status config.local.json
node src/cli.js failures config.local.json
node src/cli.js retry config.local.json <job-id>
node --test
```

失敗ジョブを再投入する前に、コマンドが途中まで行った変更や失われた HTTP 応答を確認します。GitHub 側に届かなかった Webhook は、GitHub の配信ログから再配送します。
