# clusterbox 設計（v3, 2026-12-09）

Gmail から用途ごとに決めたメールだけを取り、決めた項目だけを取り出して、消費側に渡し続ける。
名前は集合ポスト（cluster box）から取った。受付は 1 つで、住人（用途の消費側）ごとに鍵の掛かった区画があり、
各自が自分の鍵でしか開けられない。
最初の用途は楽天市場の注文確認メール。ほかに株などの電子交付、銀行の入出金通知、ポイント制度の改定通知などにも使う。

公開リポジトリ（`github.com/ikeyan/clusterbox`）にはコードと汎用の取り出し器だけを置く。
個人の用途設定（送信元・宛先・鍵）と承認記録は、非公開の `raspberrypi-configs` に置く。
動かすのは raspi-strong の compose サービス。

## 0. 方針

1. **漏れは漏洩より安全。** 欲しいメールを取りこぼしても、消費側が止まるだけで済む。
   違うメールや余計な項目を外へ出すのは情報漏洩になる。迷ったら**届けない**側に倒す。
2. **状態と場合分けを最小にする。** 取得側の状態は「最後に問い合わせた時刻」だけ。
   消費側に見せるのは「指定時刻以降」の 1 種類だけ。
3. **読む範囲も最小にする。** 承認済みの用途の検索に当たるメールしか、Gmail から取らない。

## 1. メールの取り方: Gmail API（`gmail.readonly`）

v1 では IMAP を勧めたが、Gmail API に改める。

- **審査が要らないケースがある。** 個人用（ユーザー 100 人未満）のアプリは審査なしで使える。
  使うときに「未確認のアプリ」の警告をクリックして進む形になる。
  「本番」状態にすれば、テスト状態の「更新トークンが 7 日で失効する」問題は無くなる。
- **権限が読み取りだけに絞られる。** 読み取りしかできないことを Google 側が保証するので、こちらのコードに頼らずに済む。
  アプリパスワードはメールボックス全体の読み書きと送信までできてしまう。漏洩を最も嫌うという方針にはこちらが合う。
- **検索で取る範囲を絞れる。** `messages.list` の検索 `q` には秒単位の時刻（`after:1733600000`）を書ける。
  用途ごとの検索に `after:` を付けて問い合わせれば、それに当たったメールしか本文を取らない。
- **Google Cloud のプロジェクトは authentik の Google ログインと分ける。** 同意画面の設定と「未確認」の状態はプロジェクト単位なので、
  `gmail.readonly` を同じプロジェクトに足すと、authentik のログイン画面にまで影響しかねない。
- **更新トークンは Mac で 1 回だけ取る。** デスクトップ用 OAuth クライアントで、ループバックのフローを使う。
  取ったトークンは raspi-strong の秘密として置く（3 章）。Gmail の権限を含むトークンはパスワード変更で失効するので、そのときは監視で気づき、取り直す。

### 取得の手順

```
毎回（例: 15 分ごと）:
  t0 = 今
  各承認済み用途 p について:
    q = (p.gmailQuery) after:(前回の t0 − 重なり幅)       # 重なり幅は 1 日。遅れて索引されたメールを拾うため
    messages.list(q) → まだ持っていないメール ID だけ messages.get(format=raw)
  前回の t0 = t0（成功したときだけ更新）
```

- 重なり幅のぶん同じメールが何度も当たるが、メール ID で重複を捨てる。追加の状態は持たない。
- 用途を新しく承認したときだけ、その用途を `after:` なし（または設定の `since`）で 1 回遡る。

## 2. 用途の設定と取り出し

設定ファイルは YAML。例を示す（実物は非公開リポジトリに置く）。

```yaml
id: rakuten-order-confirmation
gmailQuery: 'from:order@rakuten.co.jp subject:"注文内容ご確認"'
match: # すべて満たしたものだけが対象
  from: [order@rakuten.co.jp]
  subject: "^【楽天市場】注文内容ご確認（自動配信メール）$"
extractor: rakuten-order-confirmation@1 # 公開リポジトリにある取り出し器の名前と版
output: # 外へ出す項目の許可リストと、値の形
  orderNumber: { type: string, pattern: '^\d{6}-\d{8}-\d{8,10}$' }
  orderedAt: { type: datetime }
  shopName: { type: string, maxLength: 80 }
  expectedPoints: { type: integer, min: 0, max: 100000 }
  couponTotal: { type: integer, min: 0 }
  pointsUsed: { type: integer, min: 0 }
  items:
    {
      type: array,
      maxItems: 50,
      of:
        {
          name: { type: string, maxLength: 200 },
          price: { type: integer },
          units: { type: integer },
        },
    }
recipient: age1… # 消費側の公開鍵。届ける中身はこの鍵で暗号化する
```

- 取り出し器はコードで、公開リポジトリの `extractors/` に置く。個人情報を含まない形で書けるので公開してよい。版を上げたら承認し直しになる。
- `output` に書いていない項目は外へ出ない。値は型・正規表現・長さで検査し、外れたら届けない（4 章）。
  自由文の欄から本文が漏れるのを防ぐため、文字列には必ず `maxLength` か `pattern` を付ける。

## 3. raspi-strong での配置

```
raspberrypi-configs（非公開）
└ raspi-strong/compose/clusterbox/
   ├ compose.yaml               # build: /home/pi/clusterbox（music-analyzer と同じ方式）
   └ purposes/
      ├ rakuten-order-confirmation.yaml
      └ rakuten-order-confirmation.lock   # 承認記録（4 章）
```

- コンテナは 1 つ（取得・取り出し・消費側 API）。データは名前付きボリュームの SQLite に置く。
  中身は、当たったメールの生データ（取り出し直しに使う）と、暗号化済みのレコード。
- 秘密は既存の方式に合わせる。`/etc/raspi-strong-compose/secrets/` → `LoadCredential=` → `bin/up` の `FILE_DELIVERED` → `/run/secrets/`。
  対象: `CLUSTERBOX_OAUTH_CLIENT_ID`、`CLUSTERBOX_OAUTH_CLIENT_SECRET`、`CLUSTERBOX_REFRESH_TOKEN`、消費側トークン。
  `raspi-strong/audit.ts` に生成手順付きで登録する。
- 監視は既存の healthchecks.io に合わせる。
  - 同期が成功するたびに `clusterbox` に ping する。
  - 失敗・隔離・承認不一致のときは `/fail` に送る。本文には用途名と理由だけを書き、メールの中身は書かない。
- ネットワークは外向き（`gmail.googleapis.com`、`oauth2.googleapis.com`、`hc-ping.com`）と、tailnet 上の消費側 API だけ（5 章）。

## 4. 承認と「届けない」判定

### 承認

既存の `bin/review-interfaces` と同じ流れにする。

1. `clusterbox review <id>` をホストで実行する（コンテナ内）。用途の検索と照合を手元のメールに試しに当てて、レポートを出す。
   - 当たった件数（送信元 × 件名の型ごと）
   - 照合で惜しくも落ちたメール
   - 項目ごとの「取れた／空／形が不正」の割合
   - **実際に外へ出る中身の例**（許可リストと形の検査を通したもの）、宛先の鍵のフィンガープリント
   - レポートにはメールの中身が含まれるので、ホスト上にだけ置き、どこにもコミットしない。
2. 内容を見て `clusterbox review <id> --accept` を実行すると、`purposes/<id>.lock` を書く。
   - 書く内容: 設定のハッシュ、取り出し器の名前と版、イメージのコミット、レポートのハッシュ、承認日時
   - これは非公開リポジトリにコミットする。
3. 実行時に設定・取り出し器・イメージがロックと合わない用途は、**取得も配信もしない**。
   監視に `/fail` を送る（漏れる側に倒す）。

### 届けない判定（隔離）

承認時に当たったメール群から「いつもの形」を記録する。新しいメールが次のどれかに当たったら隔離し、届けずに通知する。

- 送信元・件名の型が、承認時に無かったもの
- MIME の構造（パートの種類・文字コード）が違う
- 本文の骨格（数字を `#` にした行のうち、いつも出る行）が欠けている
  行の中身は記録せず、鍵付きのハッシュ（HMAC-SHA256）だけを記録する。鍵は記録とは別に秘密として置く
  （鍵の無いハッシュだと、名前のように推測しやすい行は総当たりで戻せるため）。
- 取り出した値が `output` の型・範囲・長さに合わない、または必須の項目が空

隔離したメールは次の `review` で一覧に出る。承認し直せば、新しい形として受け入れる。
楽天の注文確認は書式が 4 世代あったので、承認時に世代ごとの形をまとめて登録できるようにする。

当たる件数が急に減ったとき（書式や件名が変わったかもしれない）は、通知だけする。届ける側の動作は変えない。

## 5. 消費側とのやりとり: 「指定時刻以降」だけ

```
GET /v1/purposes/{id}/records?since=<RFC 3339 時刻>
→ {"records": [...], "asOf": "<時刻>"}
```

- 各レコードは `availableAt` を持つ。これは、そのレコードを消費側に出せるようになった時刻（clusterbox 側の時計）。
  メールの受信時刻ではない。遅れて索引されたメールや、後から承認した用途の過去分も、取り出した時刻が `availableAt` になる。
- 応答は `availableAt >= since` のレコードをすべて含み、最後に `asOf` を返す。
  `asOf` は「`asOf` より前に出せるようになったものは、これで全部」という意味。ここまで受け取れば「一通り取り終えた」ことになる。
  レコードが多いときは同じ形の応答を何度かに分け、`asOf` は最後の応答にだけ付ける。
- 消費側が持つ状態は、前回の `asOf` だけ。次回は `since=前回の asOf` で問い合わせる。
  - 最初から全部ほしい: `since=1970-01-01T00:00:00Z`
  - 今からだけほしい: `since=今`
  - 続きから: `since=前回の asOf`
- 順序と重複なしは保証しない。消費側はメール ID で上書きする。
  取り出し器の版が上がって取り出し直したレコードは、新しい `availableAt` で出し直す。
- レコードの `data` は消費側の公開鍵（age）で暗号化してある。clusterbox の外では、平文の項目はメール ID と時刻だけになる。
- 認証は用途ごとのトークン。

### 経路: Tailscale

消費側（Mac の 楽天市場watcher）と raspi-strong は同じ tailnet に入っている。外には公開しない。

- **ポートは raspi-strong の tailnet 用アドレスにだけ開く。** compose の `ports:` に tailnet の IPv6（`fd7a:115c:a1e0::…`）を書く。
  authentik が `127.0.0.1:9000` に開いているのと同じ書き方で、設定がリポジトリに残り、差分監査の対象になる。
  - tailscaled より先に起動するとポートを開けずに失敗する。unit に `After=tailscaled.service` を足す。
    それでも失敗した場合は、既存の OnFailure 通知で気づける。
- **`tailscale serve` は使わない。** その設定は tailscaled の状態ファイル（root 専用）に入り、非 root の監査から見えないため。
  通信は WireGuard で暗号化されるので、HTTP のままでよい。
- **Tailscale のアクセス制御で、消費側の端末 → raspi-strong のこのポートだけを許可する。** 初期設定の「全部許可」のままにしない。
- **トークンと age の暗号化は残す。** tailnet に入っていることを、メールを読める権利にはしない。
  別の端末が乗っ取られても、得られるのは暗号文だけになる。
- 消費側から取りに行く形なので、Mac がスリープしていても困らない。起きたときに `since=前回の asOf` で続きを取る。

## 6. リポジトリ構成（公開）

```
clusterbox/
├ src/                  取得（Gmail API）・照合・形の検査・暗号化・HTTP・CLI
├ extractors/           用途ごとの取り出し器（rakuten-order-confirmation など）。個人情報を含まない
├ examples/purposes/    設定の例（架空の値）
├ test/fixtures/        架空化したメール本文
├ Dockerfile
└ docs/design.md
```

TypeScript + Bun（userscripts・music-analyzer と揃える）。公開リポジトリなので、フィクスチャは必ず架空化する。

## 7. 決定事項

| 項目               | 決定                                                                                                              | 日付                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 名前               | clusterbox（集合ポスト）                                                                                          | 2026-12-09                        |
| 公開               | `github.com/ikeyan/clusterbox`（公開リポジトリ）。個人の設定・承認記録は非公開の raspberrypi-configs              | 2026-12-08                        |
| ライセンス         | MIT                                                                                                               | 2026-12-09                        |
| 取得               | Gmail API（`gmail.readonly`）。個人用の審査免除で「本番」状態にし、Google Cloud プロジェクトは authentik と分ける | 2026-12-08                        |
| 安全側             | 取りこぼし（消費側が止まるだけ）＜ 漏洩。迷ったら届けない                                                         | 2026-12-08                        |
| 消費側の問い合わせ | 「指定時刻以降」だけ（`since` → `records` ＋ `asOf`）                                                             | 2026-12-08                        |
| 動かす場所         | raspi-strong の compose サービス                                                                                  | 2026-12-08                        |
| 消費側への経路     | Tailscale（tailnet のアドレスにだけ開き、アクセス制御で絞る）                                                     | 2026-12-09                        |
| 設定の書式         | YAML                                                                                                              | 2026-12-08（v2 で提案、異論なし） |
