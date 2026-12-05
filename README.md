# brave-tab-switcher（試作）

Brave（Chromium 系）向けの、プレビュー画像つきタブ切り替え拡張機能（Manifest V3）です。
macOS の AltTab や Dia ブラウザのように、**最近使った順（MRU）** に並んだタブをサムネイル付きで**画面中央**に一覧し、選んで切り替えます。

- ビルド不要の素の JavaScript（ES modules）。依存パッケージなし
- テストは Node.js 標準の `node --test`
- 実ブラウザでの動作確認はまだしていません（下の「手で確かめてほしい項目」を参照）

## ファイル構成

```
extension/               ← Brave に読み込むのはこのフォルダ
  manifest.json
  background.js          service worker。MRU の記録、サムネイル撮影・定期更新、UI を開く・切り替える
  content/overlay.js     通常ページの中央に UI（iframe）を重ねる content script（開くときだけ差し込む）
  popup/                 切り替え UI 本体（popup.html / popup.css / popup.js）。overlay と別ウィンドウで共用
  options/               設定ページ
  lib/
    mru.js               MRU の並べ替え・再起動後の照合（純粋関数）
    thumbs.js            縮小サイズ計算・削除計画・表示画像の選択（純粋関数）
    refresh.js           撮り直しの判定・自動撮影の回数上限・定期更新の対象選び（純粋関数）
    geometry.js          別ウィンドウを元ウィンドウの中央に置く計算（純粋関数）
    selection.js         選択位置・キー操作の判定（純粋関数）
    url.js               URL の正規化・撮影／差し込み可否の判定（純粋関数）
    settings.js          設定の既定値と検証
    thumb-store.js       IndexedDB への保存
karabiner/
  brave-ctrl-tab.json    Karabiner-Elements の complex_modifications 例
test/                    node --test のテスト
```

## 試し方

1. Brave で `brave://extensions` を開く
2. 右上の「デベロッパーモード」をオンにする
3. 「パッケージ化されていない拡張機能を読み込む」を押し、このリポジトリの **`extension/` フォルダ** を選ぶ
4. `brave://extensions/shortcuts` で、「タブ切り替えを開く／次のタブへ」が `⌥Q`（Option+Q）になっているか確認する
   （他の拡張と衝突していると未設定になります。その場合はここで割り当ててください）
5. いくつかのタブを順に表示してから `⌥Q` を押す（ツールバーの拡張ボタンを押しても開きます）

最初は、読み込み後に一度も表示していないタブにはサムネイルがありません（favicon とタイトルで表示）。
タブを表示するたびに撮影されて溜まっていきます。

拡張を読み込む前から開いていたタブにも、そのまま使えます（content script は開くときにその都度差し込むため、タブの再読み込みは不要）。

コードを直したら `brave://extensions` の拡張カードの再読み込みボタンを押します。
service worker のログはカードの「Service Worker」リンクから DevTools で見られます。

### 操作

| キー | 動作 |
| --- | --- |
| `⌥Q`（Karabiner 設定後は `Ctrl+Tab`） | 開く。開いている間はもう一度押すと次へ |
| `⌥⇧Q`（同 `Ctrl+Shift+Tab`） | 開く（末尾から）。開いている間は前へ |
| `Tab` / `Shift+Tab` | 次へ / 前へ |
| `← ↑ ↓ →` | グリッド上で移動 |
| 修飾キー（Ctrl / Option / Cmd）を全部離す | 選択中のタブに切り替え（設定でオフにできる） |
| `Enter` / クリック | 選択中のタブに切り替え |
| `Esc` / 周りの暗い部分をクリック | 閉じる |

開いた直後は 2 番目（＝直前に使っていたタブ）が選ばれているので、`⌥Q` を押してすぐ離すだけで直前のタブと行き来できます。
既定では全ウィンドウのタブが対象です。別ウィンドウのタブを選ぶとそのウィンドウが前面に来ます（設定で「いまのウィンドウだけ」にもできます）。

設定は拡張の「詳細」→「拡張機能のオプション」から開けます。

## UI 方式の選択（必ず画面中央に出す）

| 方式 | 開く速さ | チラつき | フォーカス | フルスクリーン時 | 離して確定 | 使えるページ |
| --- | --- | --- | --- | --- | --- | --- |
| content script のオーバーレイ（ページ中央に iframe） | 速い（差し込み + iframe 読み込み） | なし（ページ内の描画） | iframe に移せる | ページ内なのでそのまま出る | ◎ 読み込み前に離してもページ側で拾える | 通常のページだけ（`brave://`・新しいタブ・Web ストアは不可） |
| 中央に置いた別ウィンドウ（`windows.create({type:'popup'})` を元ウィンドウの中央に） | 遅め（ウィンドウ生成） | 出入りのアニメーションがある | 新しいウィンドウが取る | macOS では別スペースに出る可能性あり（未確認） | ○ 開く前に離すと拾えない | すべて |
| ツールバーのポップアップ（前回の方式） | 速い | なし | 取れる | 出る | ○ | すべて。ただし**右上に出るので不採用** |

**採用: 通常のページではオーバーレイ、差し込めないページ（`brave://`・新しいタブ・Web ストア・拡張ページ・ローカルファイルの許可がない `file://` など）では元ウィンドウの中央に置いた別ウィンドウ。** どちらも中身は同じ `popup/popup.html` です。

理由:

- 普段の大半を占める通常ページでは、オーバーレイが速くチラつかず、フルスクリーンでも中央に出ます。
  さらに iframe が読み込まれる前の打鍵をページ側（content script）で拾えるので、`⌥Q` を押してすぐ離す操作でも AltTab と同じく直前のタブに切り替わります。
- 内部ページにはどんな拡張も content script を差し込めないので、そこだけは中央に置いた別ウィンドウにします。
  これでどのページでも中央に出ます（オーバーレイの差し込みが失敗・500ms 以内に終わらない場合も別ウィンドウに切り替えます）。
- 全部を別ウィンドウにする案は、毎回ウィンドウ生成の待ちとアニメーションが入り、フルスクリーン時の挙動も不安なので、内部ページ専用の代替に留めました。

実装の要点:

- content script は常駐させず、開くときに `chrome.scripting.executeScript` で差し込みます（全ページで常に動かさないため）。
- オーバーレイは closed shadow root に入れ、使えれば `popover`（top layer）で表示するので、ページの CSS や動画の全画面表示に隠れにくくしています。
- iframe（拡張オリジン）とページ側の content script のやり取りは `chrome.runtime` / `chrome.tabs` のメッセージで行い、`window.postMessage` は使いません（ページのスクリプトに見えないように）。
- `popup.html` は iframe に入れるため web_accessible_resources にしています。ページ側が勝手に埋め込んでもタブ一覧を受け取れないよう、開くたびに使い捨ての合言葉（nonce）を発行し、service worker はそれと一致する UI にだけ一覧を返します。
- 拡張オリジンの iframe はストレージ分割の対象外なので、iframe からそのまま IndexedDB のサムネイルを読めます（[Chrome の説明](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies)）。
- 切り替え（`tabs.update` と `windows.update`）は service worker が行います。iframe は閉じると同時に消えるので、iframe 側で実行すると途中で止まることがあるためです。

### 「修飾キーを離したら確定」はどこまでできるか

- **オーバーレイ**: 差し込んだ content script が、iframe の準備ができるまでの keyup / Tab / Enter をページ側で拾って溜め、準備ができたら渡します。素早く押して離しても確定できます。
  ただし差し込みが終わる前（ショートカット押下から数十 ms）に離した場合は拾えません。
- **別ウィンドウ**: ウィンドウが表示されてフォーカスを得る前に離すと拾えず、開いたまま残ります。`Enter`・クリック・もう一度 `⌥Q` してから離す、のいずれかで確定します。
- 開いている途中（UI のスクリプトがまだ動いていない間）に `⌥Q` が重ねて押された場合は、service worker が「次へ」として数えて読み込み後に反映します。
- 拡張のショートカットが UI 表示中に押されたとき、ページの keydown と `chrome.commands` のどちらに届くかはブラウザ次第なので、両方を受けて 150ms 以内の重複は 1 回として数えます。
- 「離した」と判定してから 120ms 待って確定します。その間に修飾キーが押し直されたり次へ送られたりしたら取り消します（下の Karabiner 対策）。

## Karabiner-Elements で Ctrl+Tab に割り当てる

`chrome.commands` には Tab キーを割り当てられず、`Ctrl+Tab` はブラウザが予約しているので拡張からは奪えません。
そこで、**Brave が前面にあるときだけ** Karabiner-Elements で `Ctrl+Tab` を `Option+Q` に付け替えます。

[`karabiner/brave-ctrl-tab.json`](karabiner/brave-ctrl-tab.json):

```json
{
  "title": "Brave: Ctrl+Tab をタブ切り替え拡張（Option+Q）に付け替え",
  "rules": [
    {
      "description": "Brave の中だけ Ctrl+Tab → Option+Q、Ctrl+Shift+Tab → Option+Shift+Q",
      "manipulators": [
        {
          "type": "basic",
          "from": { "key_code": "tab", "modifiers": { "mandatory": ["control", "shift"] } },
          "to": [{ "key_code": "q", "modifiers": ["left_option", "left_shift"] }],
          "conditions": [
            { "type": "frontmost_application_if", "bundle_identifiers": ["^com\\.brave\\.Browser(\\.beta|\\.nightly)?$"] }
          ]
        },
        {
          "type": "basic",
          "from": { "key_code": "tab", "modifiers": { "mandatory": ["control"] } },
          "to": [{ "key_code": "q", "modifiers": ["left_option"] }],
          "conditions": [
            { "type": "frontmost_application_if", "bundle_identifiers": ["^com\\.brave\\.Browser(\\.beta|\\.nightly)?$"] }
          ]
        }
      ]
    }
  ]
}
```

有効にする手順（Karabiner の設定ファイル `karabiner.json` を直接編集する必要はありません）:

1. このファイルを `~/.config/karabiner/assets/complex_modifications/` にコピーする
2. Karabiner-Elements の設定 → Complex Modifications → Add predefined rule で、このルールを Enable にする
3. Brave のバンドル ID が違う場合は Karabiner-EventViewer の Frontmost Application で確認して `bundle_identifiers` を直す

注意:

- Shift 付きのルールを先に書いています（Karabiner は上から順に照合するため）。
- これで Brave 標準の `Ctrl+Tab`（右隣のタブへ）は使えなくなります。隣のタブへは `⌘⌥→` などで移動できます。
- 別ウィンドウ方式で開いた UI（内部ページから開いた場合）も Brave のウィンドウなので、このルールが効きます。
- 付け替え後に Brave へ届くのは `Option+Q` なので、Tab を離した時点で `Option` の keyup が届き、
  押したままの `Ctrl` も一時的に離れたように見える可能性があります。拡張側では
  「Ctrl / Option / Cmd が**全部**離れた keyup」でだけ確定し、さらに 120ms の猶予を置いているので、
  Ctrl を押したまま Tab を連打するあいだは確定しない想定です。
  **ただし実機では未確認です。** Tab を 1 回離しただけで確定してしまう場合は、設定で「修飾キーを離したら切り替える」をオフにし、
  `Enter` / クリックで確定してください（その場合の操作は「Ctrl+Tab を何回か押す → Enter」）。

## サムネイル

### いつ撮るか

| きっかけ | 内容 | 同じページを撮り直す最短間隔 |
| --- | --- | --- |
| タブの表示 | `tabs.onActivated`、ウィンドウのフォーカス移動 | 1 秒 |
| 読み込み完了 | 表示中のタブの `tabs.onUpdated` `status=complete` | 1 秒 |
| UI を開く直前 | 離れる直前の画面。ショートカット／ボタンで起動した直後は `activeTab` が付くので、`brave://` などの内部ページもこのときだけ撮れる | 3 秒 |
| 内容の変化 | 読み込み済みの表示中タブで、タイトルや URL（SPA の遷移、未読数つきタイトルなど）が変わった。1.5 秒待って変化をまとめてから撮る | 15 秒 |
| 定期更新 | `chrome.alarms` で（既定 3 分ごと）各ウィンドウの表示中タブを見て、サムネイルが間隔より古ければ撮り直す。画面ロック中（`chrome.idle` が `locked`）は撮らない | 設定した間隔 |

### 負荷の上限

- `captureVisibleTab` は API 側で 1 秒 2 回までなので、撮影は直列化して 600ms 以上空けています。
- 自動撮影（内容の変化・定期更新）は **1 分あたり 6 回まで**（設定で 1〜30）。回数は `storage.session` に記録するので、service worker が止まっても数え直しになりません。
- 定期更新で 1 回に撮るのは最大 4 ウィンドウ（フォーカス中を優先）。最小化したウィンドウは撮りません。
- 定期更新は「サムネイルが古いときだけ」撮るので、表示し続けているタブでも撮影は間隔ごとに 1 回です。間隔を 0 にすると定期更新を止めます（alarm も消します）。
- 1 回の撮影は「表示領域の JPEG 取得 → 最大幅 480px に縮小 → JPEG で保存」で、1 枚おおよそ数十 KB の想定です。
  既定設定での自動撮影は多くても 1 分に数回なので、CPU・バッテリーへの影響は小さいと見込んでいます（実測はしていません）。
  定期更新のたびに service worker が起きるのもコストなので、気になる場合は間隔を延ばすか 0 にしてください。

### 写り込み・取り違えの防止

- 撮影の前後でタブがまだ表示中か確かめ、途中で切り替わっていたら捨てます。
- オーバーレイ表示中のタブは撮りません（UI が写り込むため）。UI を開く直前の撮影は 150ms 以内に終わらなければ結果を捨てます。

### 保存と表示

- `OffscreenCanvas` で縮小し、IndexedDB に Blob として保存します。ブラウザを再起動しても前回の画像が出ます。
- 保存キーは `#` を除いた URL です（同じページを開いた複数タブは同じ画像を共有）。
  URL が一致しない場合は、同じブラウザセッション中に同じタブで撮った同一オリジンの画像を薄く表示します。
- 上限: 既定で 300 件・50MB。超えたら撮影の古いものから削除します（設定で変更可）。
- Web ストア・拡張ページ、一度も表示していないタブ、最小化したウィンドウのタブは favicon とタイトルで表示します。

### 表示していない（背景の）タブは撮れないのか — 調べた結果

結論: **追加の重い権限や目に見える副作用なしに、背景タブの現在の画面を撮る手段はありません。** このため、背景タブは「最後に表示していたとき」の画像のままです（実装は上の範囲まで）。

| 手段 | できるか | 代償・根拠 |
| --- | --- | --- |
| `chrome.tabs.captureVisibleTab` | ✗ 背景タブは不可 | 「指定したウィンドウで現在アクティブなタブの表示領域を撮る」API。1 秒 2 回まで。`<all_urls>` か `activeTab` が必要で、`chrome:` のページは `activeTab` のときだけ撮れる（[tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab)）。今回はこの `activeTab` を使い、UI を開く直前に内部ページも撮るようにした |
| `chrome.tabCapture`（offscreen document と組み合わせ） | ✗ 実用上不可 | ユーザーが拡張を起動した（ボタン等）タブ＝ `activeTab` が付いたタブしか対象にできない。`getMediaStreamId` の `targetTabId` も `activeTab` 付与済みのタブに限られる（[tabCapture API](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)）。背景タブを順に撮る用途には使えない。さらにタブに「共有中」の表示が出る（Chromium の一般的な挙動。ドキュメントには記載なし） |
| `chrome.debugger` + CDP の `Page.captureScreenshot` | △ 動くか不確実（実装しない） | `debugger` 権限が必要で、インストール時に強い警告が出る。接続中は「拡張がこのブラウザのデバッグを開始しました」というバーが全タブに出て、拡張からは消せない（Chromium の既知の挙動。公式ドキュメントには明記されておらず、`onDetach` の `canceled_by_user` がこのバーを閉じた場合に相当すると思われる）（[debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger)）。しかも背景タブは描画が止まっているので、`Page.captureScreenshot` が返ってこない・タイムアウトする報告が多く、対処は「一度前面に出す（bringToFront）」＝結局タブ切り替えになる（例: Puppeteer の issue #4431、go-rod/rod の issue #1211） |
| offscreen document で同じ URL を読み込んで描画 | ✗ | 開いているタブの画面ではなく別の読み込みになる（ログイン状態やスクロール位置が違う、X-Frame-Options で多くのサイトが拒否、二重アクセスの副作用）。DOM を画像にする API もない |
| ブラウザ内部のタブプレビュー（タブにマウスを乗せたときのサムネイル） | ✗ | Chromium 内部の機能で、拡張向けの API は無い |
| 背景タブを一瞬アクティブにして撮る | ○ だが不採用 | 画面が切り替わって見えるので、ユーザーの作業を邪魔する |

既存の拡張も同じ制約の中で作られています。TabGlance は「サムネイルは Chromium の captureVisibleTab で撮った実際のスクリーンショット」で「全サイトへのアクセス」が必要と説明しています（[Chrome ウェブストア](https://chromewebstore.google.com/detail/ahpmohmhgbcfjmgcfjblgabinifmhpfn)）。
Tab Switcher Previews は「訪れたタブのスクリーンショット」をローカルに保存すると説明しています（[Chrome ウェブストア](https://chromewebstore.google.com/detail/noajejenjecjkdigjmnncomcbegpdaoh)）。
Tab Thumbnails も、検索結果に出たストアの説明では「タブを表示したとき・読み込み完了時に更新」です（ページそのものは開いて確認していません）。背景タブを撮っていると読める説明は見つかりませんでした（どれもソースまでは確認していません）。

## MRU の保存と再起動後の照合

- MRU は `chrome.storage.local` に毎回書き込みます（`{ tabId, windowId, url, title, lastActive }` の配列、最大 500 件）。
- タブ ID はブラウザを再起動すると振り直されるため、service worker が起きるたびに保存値と実在タブを次の順で突き合わせます（`lib/mru.js` の `reconcile`）。
  1. 同じタブ ID かつ同じ URL（SW が止まって起き直しただけの場合）
  2. URL の完全一致（同じ URL のタブが複数あればタイトル一致を優先）
  3. `#` を除いた URL の一致
- どれにも当たらなかった履歴は消さずに「孤児」として 3 日間残し、後からタブが作られた・URL が確定したとき（セッション復元が SW より遅れた場合など）に同じ URL なら元の順位に戻します。
- ウィンドウごと閉じたとき（ブラウザ終了時を含む）の `tabs.onRemoved` では履歴を消さずに孤児にします。終了時に履歴が全消しされるのを防ぐためです。
- 履歴に無いタブ（一度も表示していない背景タブなど）は、`tab.lastAccessed`（Chromium 121 以降）の新しい順に末尾へ並べます。
- 限界: 同じ URL のタブが複数あり、タイトルも同じ場合は、どれがどれかは区別できません（並び順が入れ替わることがある）。
  再起動前に履歴へ載っていない URL のタブは末尾に回ります。

## MV3 の service worker が止まることへの対策

- 状態の正は常に `chrome.storage.local`（MRU・設定）と IndexedDB（サムネイル）。メモリ上の値はキャッシュで、SW が起きたら必ず読み直して照合します。
- 開いている UI の情報（合言葉・向き・溜まった「次へ」）、オーバーレイ表示中の印、自動撮影の回数は `chrome.storage.session` に置きます（再起動で消え、SW 停止では消えない）。
- 定期更新は `setInterval` ではなく `chrome.alarms` を使います（SW が止まっても起こしてもらえる）。SW が起きるたびに alarm を作り直すとタイマーがリセットされ続けるので、周期が変わったときだけ作ります。
- イベントリスナーはすべてトップレベルで同期的に登録しています。
- 状態の更新・撮影・UI を開く処理は、それぞれ 1 本の Promise チェーンで直列化しています。

## 権限

| 権限 | 用途 |
| --- | --- |
| `tabs` | タブの URL・タイトルの取得と切り替え |
| `<all_urls>`（host_permissions） | `captureVisibleTab` と、オーバーレイの差し込み |
| `scripting` | 開くときにオーバーレイの content script を差し込む |
| `activeTab` | ショートカット／ボタンで起動した直後に `brave://` などの内部ページも撮る |
| `alarms` | サムネイルの定期更新 |
| `idle` | 画面ロック中は定期更新しない |
| `storage` | MRU・設定・UI の状態の保存 |
| `favicon` | `chrome-extension://<id>/_favicon/` から favicon を取得（内部ページ含む） |

`popup/popup.html` を web_accessible_resources にしているため、Web ページから「この拡張が入っているか」を調べられます（中身のタブ一覧は合言葉が無いと受け取れません）。

## テスト

```sh
npm test
# 中身は: node --test "test/*.test.js"
```

純粋関数を対象にしています。MRU の更新・照合・並べ替え、サムネイルの削除計画と選択、撮り直しの判定・回数上限・定期更新の対象選び、中央配置の計算、キー判定、URL 判定、設定の検証です。
chrome.* API を呼ぶ部分（background.js、content/overlay.js、popup.js、IndexedDB）は自動テストしていません。

## 手で確かめてほしい項目

1. 通常のページ（例: https://example.com）で `⌥Q` → ページ中央に一覧が出て、カードが選択されている（2 番目）
2. `⌥Q` を押してすぐ離す → 直前のタブに切り替わる（オーバーレイが一瞬出て消える）
3. `⌥` を押したまま `Q` を数回 → 選択が進み、`⌥` を離すとそのタブに切り替わる。`⌥⇧Q` で逆方向
4. `brave://newtab`・`brave://settings` で `⌥Q` → 元ウィンドウの中央に別ウィンドウで一覧が出る。選ぶと切り替わり、ウィンドウが閉じる
5. 4 の状態で、別ウィンドウが出る前に `⌥` を離した場合 → 開いたまま残る（既知の制約）。`Enter` で確定できる
6. `brave://settings` を一度 `⌥Q` で開いてから閉じ、他のタブから一覧を開く → `brave://settings` にもサムネイルが付いている（activeTab での撮影）
7. フルスクリーン（緑ボタン）のウィンドウで、通常ページ・`brave://newtab` それぞれで `⌥Q` → どこに出るか（別ウィンドウが別スペースに飛ばないか）
8. YouTube の動画を全画面表示中に `⌥Q` → オーバーレイが動画の上に出るか
9. `Esc`・暗い部分のクリック・`⌘Tab` で他アプリへ → 閉じる。閉じた後、元のページの入力欄にフォーカスが戻る
10. オーバーレイを開いたまま待っても、そのタブのサムネイルに UI が写り込まない
11. 表示したままのページ（時計サイト、チャットなど）で 3 分以上待ってから一覧を開く → サムネイルが新しくなっている
12. SPA（GitHub のリポジトリ内のページ移動など）で URL が変わった後、15 秒ほどして一覧を開く → 新しい画面のサムネイル
13. 拡張を読み込む前から開いていたタブで `⌥Q` → オーバーレイが出る（再読み込み不要）
14. ブラウザを再起動 → 順序と前回のサムネイルが残っている
15. Karabiner の設定後、`Ctrl` を押したまま `Tab` を連打 → 途中で確定せず、`Ctrl` を離したときに確定する（確定してしまう場合は設定で「離して確定」をオフ）
16. service worker の DevTools で、定期更新の撮影が 1 分 6 回を超えていない（Console の `capture skipped` などのログ）
17. ページ側の CSS が強いサイト（例: 全要素に `z-index` を付けるサイト）でもオーバーレイが最前面・中央に出る

## 未確認の点・妥協した点

- **実ブラウザ（Brave）での動作は未確認**です（上の項目を参照）。
- 内部ページでは別ウィンドウになるため、開くのが通常ページより遅く、ウィンドウのアニメーションが入ります。macOS のフルスクリーン中にどこへ出るかは未確認です。
- 内部ページから開いたとき、別ウィンドウが出る前に修飾キーを離すと確定できず、開いたまま残ります。
- 背景タブのサムネイルは「最後に表示していたとき」のままです（上の調査のとおり、軽い手段では撮れません）。
- ページのズーム倍率を変えているとオーバーレイの大きさもそれに合わせて変わります。
- シークレットウィンドウは対象外です（拡張がシークレットで許可されていないため）。
