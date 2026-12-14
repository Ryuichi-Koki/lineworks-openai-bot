# ApexBrain顧問先連携：所内グループの返信案専用受信

対象アカウント：`@778uumxe`、チャネルID `2013168950`、法人プロバイダー `2005948902`。

既存のスグ税（`@694ljrbp`）の `POST /api/line/callback` は変更しません。既存の環境変数、会員・課金台帳、承認フロー、LINE向け送信処理にも変更を加えません。

新規受信口は **`POST /api/line/drafts/callback`**。所内テスト専用で初期無効です。本番には未反映です。2026年12月14日に専用PreviewでLINEの接続検証と通常LINE投稿の受信に成功し、試験後にWebhookをオフ・一時公開例外を解除しました。WORKS投稿のWebhook受信は未確認です。現在の接続状態・診断・再試験手順は [Webhook接続診断](LINE_DRAFT_WEBHOOK_DIAGNOSTICS.md) を参照してください。

## 既存基盤を使う理由

現在のVercel Proプロジェクト `lineworks-openai-bot-mfrs`（`bot.abtax.jp`）、Upstash Redis、既存のLINE WORKS Bot認証を再利用できます。追加のn8n契約は不要です。OpenAIキーも再利用可能ですが、初期状態では模擬AIとし、実APIを呼びません。既存のPro契約・APIに利用料金があることと、LINE公式アカウントが月額0円であることは別です。

新しい処理には顧客向けのLINE Reply/Push API、チャネルアクセストークン、既存の承認レコード作成を組み込んでいません。所内通知も送信ボタンのないプレーンテキストです。`LINE_HYBRID_AUTO_REPLY_ENABLED` を新規側で切り替える方式にはしません。

## 実装

- 生のリクエストバイト列で新規チャネルのHMAC署名を検証してからJSONを解析。最大64KiB・100イベント。
- 空eventsには200。未登録グループ、個人宛て、登録されていない送信者、職員の発言、お礼だけの投稿は返信案の対象外。
- 許可グループと顧客役・職員役を、**最長23時間で物理的に期限切れするRedis登録**で指定。環境変数にgroupId・userIdの恒久台帳を作らない。
- グループごとに別のRedisキー。本文と案は固定20分のテストセッションで物理的に期限切れ。終了90秒前から新規受付は503にして、LINEの再送で次のセッションへ移れるようにする。
- イベントIDのハッシュは23時間保持し、本文の期限切れ後の再送も重複排除。状態保存と重複記録はLuaで原子的に行う。
- 約2.5秒連投をまとめ、受付保存後に速やかにHTTP応答。Next.js `after()` で処理を開始し、永続状態と1分間隔の専用Cronで停止・障害後の処理を再開。
- AI処理中の取消・職員回答・追加投稿による古い案を抑止。同時ワーカーの完了も重複掲載しない。
- 取消時は保持中の該当本文と関係する案を消去。所内通知済みの場合は案IDを指定した使用停止通知を作成。
- AI失敗は最大3回、以降は認証済み内部APIのPOSTで手動再試行。所内通知の成否が不明な場合は`uncertain`を残し、同じ案を自動再送しない。
- 画像・PDF等のファイル取得・解析なし。確認が必要な旨だけ担当者へ表示。
- ログに原文、実ID、署名、シークレット、外部APIの応答本文を出さない。

## 設定値

値はVercelの秘密情報管理に設定します。秘密値をソース、レポート、チャットに貼り付けません。

```text
LINE_DRAFT_RECEIVER_ENABLED=false
LINE_DRAFT_SCOPE=internal-synthetic-test
LINE_DRAFT_CHANNEL_SECRET=<新規チャネル専用のシークレット>
LINE_DRAFT_AI_MODE=mock
LINE_DRAFT_EXTERNAL_AI_APPROVED=false
LINE_DRAFT_NOTIFY_MODE=preview
LINE_DRAFT_LINEWORKS_CHANNEL_ID=<担当者だけの所内テストルーム>
```

既存の `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` / `CRON_SECRET` を利用します。所内への実通知を承認して試す場合だけ `LINE_DRAFT_NOTIFY_MODE=lineworks` にします。既存の `LINEWORKS_STAFF_CHANNEL_ID` へのフォールバックはありません。専用テストルームのIDがない場合は送信しません。

OpenAIを実行するのは、架空データのAPI利用と従量料金を別途確認した後です。その場合だけ `LINE_DRAFT_AI_MODE=openai` と `LINE_DRAFT_EXTERNAL_AI_APPROVED=true` を設定。モデルは `LINE_DRAFT_OPENAI_MODEL`、次いで既存の `OPENAI_MODEL`、未設定時は `gpt-4.1-mini`。`store:false`、構造化出力、25秒のタイムアウト。出力スキーマと原文にない期限の挿入を検査します。

## 所内グループと役割の一時登録

受信有効化後、内部API `PUT /api/internal/line-drafts` に `Authorization: Bearer <既存CRON_SECRET>` で、次の形の配列を登録します。認証情報はHTTPヘッダーでのみ扱い、URLには入れません。

```json
[
  {
    "groupId": "FAKE_GROUP_A",
    "label": "テストA社（架空）",
    "customers": ["FAKE_CUSTOMER_A"],
    "staff": ["FAKE_STAFF_A"],
    "registeredAt": 0,
    "expiresAt": 1
  }
]
```

例は架空です。実際の所内テストでは、目的を説明したテストグループのIDと参加者の役割を、確認して登録する必要があります。`registeredAt` は登録時刻のUnixミリ秒、`expiresAt` はそれから23時間以内。登録全体が最も早い期限で物理的に失効します。配列 `[]` で登録を解除できます。現段階では実IDは未取得・未登録です。

`GET /api/internal/line-drafts` は認証後に再処理と件数・失敗状態だけを返します。本文やIDを返しません。POSTはAI失敗分の再試行です。PUTのリクエスト本文はログに記録しない運用が必要です。

## 反映と試験の順序

1. ローカルの型検査・lint・新旧の試験・ビルドを完了して差分を確認。
2. 既存の本番系に影響するため、変更内容を示し承認後にGitへの反映とデプロイを行う。最初は受信無効、模擬AI、通知プレビューのみ。
3. Vercelに新規シークレットを登録。既存アカウントの秘密値や設定は上書きしない。
4. 必要な所内グループの作成、友だち追加、招待、顧客役・職員役のID確認と一時登録。
5. 新規LINEチャネルのWebhook URLは専用Previewの `/api/line/drafts/callback` を使用し、転送なしの200と不正署名拒否を確認。成功後にWebhook利用をオン。本番ドメインは使わない。
6. 同一イベントの再送、職員回答、お礼、未許可、不正署名、別グループ分離、取消、AI/通知障害を所内で試験。
7. 通常LINEとLINE WORKS混在を別々に試験し、参加・受信・両側識別を実測。混在を通常LINEと同じように扱えるとは仮定しない。
8. 3回、投稿・受信・所内通知のJST時刻と秒数を記録。顧客側の自動発言0を実際に確認する。

停止：新規アカウントのWebhookをオフ、または `LINE_DRAFT_RECEIVER_ENABLED=false`。再開は新しい期限付き登録を行い、検証成功後にオン。既存スグ税の設定はそのままです。

## 現段階の制約

- 実顧客・本番の顧問先グループは対象外。架空相談による所内検証専用。
- RedisのLuaは現段階ではテスト用Redis互換モックで検証。実Upstashでの競合・障害・TTL検証は、設定を確認して所内試験する必要がある。
- LINEの編集イベントは処理対象外。取消は保持中のテストセッション内を対象とし、本文期限切れ後の既送信通知の自動失効は未実装。
- 通知の配送成否が不明な場合は手動確認。取消通知と元通知が通信上前後した場合も、案IDに対する使用停止が優先する運用にする。
- 1分Cronは既存のVercel Proで実行する構成。新しい有料契約は作らないが、既存Vercel・Redis・OpenAI等の従量使用が完全無料とは保証しない。
- 連続運用、長期履歴、実行ログやバックアップを含む保持条件は未確定。正式な周知とポリシー確認が終わるまで実顧客運用へ移行しない。

## 検証コマンド

### 承認済みの実LINE所内試験（Preview限定）

`LINE_DRAFT_INTERNAL_TEST_ENABLED=true` を専用ブランチのPreviewだけに設定すると、`/preview/line-drafts/live` から20分間の試験を管理できます。操作APIは新チャネル専用シークレットによる認証が必要で、秘密値はブラウザのメモリだけに保持します。本番と未設定環境では404です。

開始後、画面に表示される別々の登録コードを、通常LINE側とLINE WORKS側から同じ所内トークに1件ずつ投稿します。署名検証後の一致する登録イベントだけから、トーク種別（group/room）とAPIのuserIdを期限付きで登録します。本文は登録用に保存しません。userIdが欠ける、同一人物が両役になる、別トークが混ざる場合は返信案を作りません。表示名Unknownを職員の識別根拠にはしません。

登録後に架空相談を投稿すると、模擬AIと通知プレビューだけで処理します。実AIやLINE WORKS送信の環境変数があっても、この試験モードでは外部AI・実通知を使いません。本文、案、登録、重複記録はすべて試験期限以内のTTL。停止時はRedisのガードを原子的に取り消し、実行中の古い処理が再保存することも防ぎます。既存のグループ処理とroom処理のキーは分離しています。

Vercelのプロジェクト全体のログイン保護を維持します。共有リンクは307となったため再利用しません。専用Previewドメインだけの20分間の保護例外を用いる場合は、対象・期限・停止方法を確認します。試験後は画面の停止操作に加え、LINEのWebhookをオフにし、保護例外を削除します。管理画面の表示確認と、APIの受信・送信者識別の結果は別に報告します。

通常の所内試験は、sourceType未指定ならgroupが既定です。roomを使う場合も、APIで識別できた顧客役・職員役と期限付き登録が必須です。

実LINEの検証で、ブランチ共有リンク（`_vercel_share`）はHTTP 307となりLINEの検証に失敗しました。Webhookをオンにせず、共有権限を取り消しました。この方式をWebhook用に再利用しません。

代替の公開方法の承認に備え、`proxy.ts` は実受信試験モードのPreviewで、署名付きcallback、認証必須の試験操作API、試験画面と静的アセット以外を404にします。既存の顧客返信・LINE WORKS callback・課金・管理画面は公開しません。本番環境ではこの制限を適用しません。Vercel側の対象ドメインの保護例外を設定する場合は、対象、20分の試験期間、共有リンク方式との公開範囲の違いを説明して明示承認を受けます。HMAC署名と試験操作APIの認証は必須のままです。

Vercelプレビューの `/preview/line-drafts` に、ブラウザで試せる所内試験画面を追加しています。「架空データで所内試験を実行」で、固定の架空相談だけを使った試験と3回の案作成を確認できます。署名・再送・取消等の処理は同じコードを通し、保存は使い捨てのテスト用メモリです。実Redis・実LINE・実AI・実通知は使いません。

画面から、実際のHTTP受信口が503で停止中であることと、内部APIが401で認証を要求することも確認します。試験画面と専用の結果APIは、`VERCEL_ENV=preview` 以外では404です。画面の秒数はクラウド内の架空イベントの処理時間であり、実LINE等の実測ではありません。

```text
pnpm test:all
pnpm typecheck
pnpm lint
pnpm build
node scripts/smoke-group-drafts-local.mjs
```

[Next.js after](https://nextjs.org/docs/app/api-reference/functions/after) は応答後実行の仕組みで、単体では永続キューではありません。RedisとCronで再開できる状態を保持しています。[OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) の形式に従い、完了状態とアプリ側の業務条件も検証します。
