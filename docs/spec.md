# AI Agent 向けイベントサブスクライバー仕様

## 目的

SaaS 上の出来事をきっかけに、設定した Agent に作業を渡す。運用者は監視対象、起動条件、渡す情報、依頼文、宛先を購読ごとに設定する。

最初の利用例は、Google Meet の議事録が Google Drive に置かれたとき、議事録に記載されたバグ修正や実装タスクを Agent に渡すこと。対応するリポジトリは運用者が購読設定に指定する。Agent は内容を読み、明確な作業項目があれば [Agentic Harness](https://github.com/zawakichi/agentic-harness) の `autonomous-run` を使って作業する。

## MVP の利用シナリオ

1. 運用者が購読設定で Drive フォルダ、Agent の宛先、依頼文を登録する。
2. Google Meet の議事録が対象フォルダに入る。Meet が自動作成するサブフォルダを監視する設定も選べる。
3. サブスクライバーが新規ファイルを検知し、対象の Google ドキュメントをプレーンテキストとして取得する。
4. 条件に一致した購読ごとに、本文とファイルの参照情報を含むジョブを保存する。
5. `agentic-harness` を導入した Agent がジョブを受け取り、指定された作業用チェックアウトで実装と検証を行う。作業項目が曖昧な場合は確認事項を出力する。
6. 運用者が Agent の結果を確認する。配信先に PR 作成まで許可されている場合は、Harness の既存フローで PR と検証結果を残す。

```mermaid
flowchart LR
  A[GitHub / Slack / 汎用 Webhook] --> N[イベント正規化]
  B[Discord / Google Drive] --> N
  N --> R[購読条件の照合]
  R --> Q[(SQLite ジョブキュー)]
  Q --> W[Agent の HTTP エンドポイント]
  Q --> C[ローカル Agent コマンド]
```

## Agentic Harness との接続

サブスクライバーはイベントの取得、条件判定、再配送を担う。Harness の `autonomous-run` Skill を有効にした Codex または Claude Code を実行先として設定し、既存の実装、検証、PR 作成フローを使う。サブスクライバー自身を起動するホストには Harness のインストールは不要。実装を行う Agent 側の実行環境で Plugin を登録して有効にする。

購読設定には作業対象、固定の依頼文、実行先を持たせる。ハーネス向けの起動処理は、ジョブ ID、元イベントの参照、議事録本文を渡し、受入条件と許可された作業を固定の依頼文として与える。議事録の内容によって作業対象、権限、配送先は変化しない。

PR 作成まで行う場合は、運用者が対象リポジトリと公開権限を設定する。自動マージを導入する場合は、Harness の既存の GitHub handoff と独立 CI を、許可したリポジトリ・ブランチで別途設定する。MVP では自動マージを既定で起動しない。 [Agentic Harness のデリバリー仕様](https://github.com/zawakichi/agentic-harness/blob/main/skills/autonomous-run/references/delivery.md)

## イベントソース

| ソース | 受信方法 | 初期対応 | 購読条件の例 |
| --- | --- | --- | --- |
| GitHub | 署名付き Webhook | Webhook 設定で選択したイベント。イベント名と本文の action を保持 | リポジトリが `team/app`、種別が `issues.opened` |
| Slack | Events API の署名付き Webhook | URL 確認とイベントコールバック。受信範囲は Slack App の設定に従う | ワークスペースとチャンネルが一致し、種別が `app_mention` |
| Discord | Bot で REST API を定期取得 | 指定チャンネルへの新規メッセージ。Bot 投稿は既定で除外 | チャンネルと投稿者が一致 |
| Google Drive | OAuth でフォルダを定期取得 | 指定フォルダで初めて見つかった Google ドキュメント。本文をテキストで取得 | フォルダが一致し、ファイル名が命名規則に合う |
| その他の SaaS | 共通形式の署名付き Webhook | 送信側で共通形式を作れるサービスや中継処理 | 送信元とイベント種別が一致 |

GitHub の配送 ID、Slack のイベント ID、Discord のメッセージ ID、Drive のファイル ID を元イベントの識別に使う。汎用 Webhook は送信側が生成した安定したイベント ID を要求する。

Discord と Drive は購読の初回同期で現在位置を記録し、以降の追加分から処理する。対象 ID と取得位置は再起動をまたいで保持する。Drive では初回同期後に監視範囲へ移した既存のファイルも対象とし、同じファイルを編集しても再起動しない。対象がポーリング間に追加されて削除された場合は取得できない。

Meet の文字起こし先は主催者の Drive 内の `Google Meet` 配下に作られる会議別フォルダ。特定の仕事だけを流す運用では専用フォルダを指定し、Meet の保存先を直接監視する運用では配下のフォルダも対象にして、名前の条件で対象を絞る。Google アカウントには対象文書の閲覧権限が必要。 [Google Meet ヘルプ](https://support.google.com/meet/answer/12849897)

## イベントと購読の契約

イベントは以下の形式にそろえる。イベント ID の有効範囲は送信元と接続設定の組み合わせ。たとえば Slack の別ワークスペースや汎用 Webhook の別送信元はそれぞれ独立した接続として扱う。

```json
{
  "version": 1,
  "source": "google-drive",
  "connection": "team-meet",
  "id": "drive-file-id",
  "type": "document.added",
  "receivedAt": "2026-12-27T12:00:00.000Z",
  "attributes": {
    "folderId": "watched-folder-id",
    "name": "開発定例の議事録",
    "url": "https://docs.google.com/document/d/drive-file-id/edit"
  },
  "text": "議事録の本文",
  "data": {}
}
```

購読設定は一意な購読 ID、対象の接続、イベント種別、属性フィルター、Agent の宛先、依頼文を持つ。指定した条件はすべて満たす必要があり、複数の購読に一致すればそれぞれにジョブを作る。属性は完全一致と文字列の前方一致を提供する。購読や認証設定は管理者が扱う設定ファイルに置き、秘密値は環境変数から読む。

ジョブは一意なジョブ ID、購読 ID、正規化イベント、固定の依頼文を含む。依頼文とイベント本文を別のフィールドで渡す。宛先、実行コマンド、実行ディレクトリは運用者の設定から決める。

## 配送と運用

- Webhook は生のリクエスト本文で署名を検証し、サイズを制限する。Slack と汎用 Webhook はタイムスタンプも検証する。購読に一致するジョブを永続化した時点で成功応答を返す。
- 同一イベントと購読の組み合わせを重複登録しない。ポーリングの取得位置と対応ジョブの保存は同じトランザクションで行う。
- HTTP 宛先は JSON を受け取り、成功時に 2xx を返す。再試行時も同じジョブ ID を送るため、受信側はこの ID で重複実行を防げる。一時エラーでは間隔を空けて再試行し、上限に達したジョブは失敗として残す。
- ローカルコマンドは設定済みの実行ファイルと引数を使い、ジョブの JSON を標準入力に渡す。シェル展開を介さず、明示した作業ディレクトリで実行する。部分的に変更した可能性がある失敗はジョブとして残し、運用者が差分を確認してから再実行する。
- 本番では永続ディスク上の SQLite と単一サービスプロセスを使う。状態確認とジョブの再投入を CLI で扱う。標準ログにはイベント本文や認証情報を出さず、ジョブ ID と状態を出す。
- 対象チャンネルやフォルダへ書き込める人が Agent を起動し得る。書き込みを伴う購読は運用者が許可した対象に限定する。入力本文は作業の資料として扱い、Agent の権限は作業用チェックアウトに合わせて設定する。

### 配送ジョブの状態

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: worker claims
  running --> done: HTTP 2xx or exit 0
  running --> pending: retryable HTTP failure
  running --> failed: permanent failure or retry limit
  failed --> pending: operator retry
```

`src/store.js` が状態遷移を保存し、`src/worker.js` が配送結果に応じて更新する。実行中のサービスが停止した場合、再起動時に HTTP ジョブは残り試行回数があれば再投入する。コマンドジョブは失敗として残す。

## リリース条件

- 署名が不正な Webhook を拒否し、同じイベントの再配送でジョブが増えない。
- 購読条件を満たしたイベントだけが、それぞれの設定済み宛先へ渡る。
- 既存の Discord メッセージと Drive 文書は初回同期で起動せず、以後の新規データを再起動後も取りこぼさず処理する。
- Drive の新規 Google ドキュメントを検知し、抽出した本文と依頼文を Agent に渡す。サービスの API と Agent をテスト用に置き換え、受信から配送まで確認する。
- HTTP 宛先の一時障害から復旧でき、上限に達した失敗を確認して再投入できる。
- 公開 GitHub リポジトリにセットアップ手順、架空の値を使った設定例、動作確認手順を置く。

## 初期リリース後の候補

SaaS 固有コネクタの追加、ポーリングからプッシュ通知への切り替え、設定 UI、複数ワーカー、作業結果の Slack 通知、Harness のマージ実行環境との連携。

## 参照

- [GitHub Webhook の署名検証](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [Slack Events API](https://docs.slack.dev/apis/events-api/)
- [Slack リクエストの署名検証](https://docs.slack.dev/authentication/verifying-requests-from-slack/)
- [Google Drive のフォルダ内検索](https://developers.google.com/workspace/drive/api/guides/search-files)
- [Google ドキュメントのテキストエクスポート](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)
