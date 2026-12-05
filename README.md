# brave-tab-switcher（試作）

Brave（Chromium 系）向けの、プレビュー画像つきタブ切り替え拡張機能（Manifest V3）です。
macOS の AltTab や Dia ブラウザのように、**最近使った順（MRU）** に並んだタブをサムネイル付きで一覧し、選んで切り替えます。

- ビルド不要の素の JavaScript（ES modules）。依存パッケージなし
- テストは Node.js 標準の `node --test`
- 実ブラウザでの動作確認はまだしていません（下の「未確認の点」を参照）

## ファイル構成

```
extension/               ← Brave に読み込むのはこのフォルダ
  manifest.json
  background.js          service worker。MRU の記録、サムネイル撮影、UI を開く
  popup/                 切り替え UI（popup.html / popup.css / popup.js）
  options/               設定ページ
  lib/
    mru.js               MRU の並べ替え・再起動後の照合（純粋関数）
    thumbs.js            縮小サイズ計算・削除計画・表示画像の選択（純粋関数）
    selection.js         選択位置・キー操作の判定（純粋関数）
    url.js               URL の正規化・撮影可否の判定（純粋関数）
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
5. いくつかのタブを順に表示してから `⌥Q` を押す

最初は、読み込み後に一度も表示していないタブにはサムネイルがありません（favicon とタイトルで表示）。
タブを表示するたびに撮影されて溜まっていきます。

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
| `Esc` | 閉じる |

開いた直後は 2 番目（＝直前に使っていたタブ）が選ばれているので、`⌥Q` を押してすぐ離すだけで直前のタブと行き来できます。
既定では全ウィンドウのタブが対象です。別ウィンドウのタブを選ぶとそのウィンドウが前面に来ます（設定で「いまのウィンドウだけ」にもできます）。

設定は拡張の「詳細」→「拡張機能のオプション」から開けます。

## UI 方式の選択

| 方式 | 良い点 | 問題点 |
| --- | --- | --- |
| **ツールバーのポップアップ**（`chrome.action.openPopup()`） | `brave://` や新しいタブページ、Web ストア、PDF ビューアの上でも開ける。開いた時点でキーボードフォーカスを持つので keydown/keyup を受け取れる。表示が速い | 画面中央ではなくツールバーの右上に出る。大きさは最大 800×600 |
| 別ウィンドウ（`chrome.windows.create({type:'popup'})`） | 位置・大きさが自由（画面中央に出せる） | 生成が遅くチラつく。macOS のフルスクリーンでは別スペースに飛ぶことがある。フォーカスが外れても自動では閉じない |
| content script のオーバーレイ | 画面中央に AltTab そっくりの UI を重ねられる。速い | `brave://`・新しいタブ・Web ストア・PDF などには差し込めず、そこでは動かない。全ページへのスクリプト注入が要り、ページ側のキー処理と衝突しうる |

**ポップアップ方式を採用し、`openPopup()` が失敗したとき（フォーカス中のウィンドウが無い等）だけ別ウィンドウで開く**ようにしました。

理由: タブ切り替えは「どのページにいても必ず動く」ことが最優先で、`brave://newtab` のような内部ページで使えないオーバーレイ方式は致命的です。
ポップアップならどのページの上でも開け、フォーカスも取れるので、キー操作（次へ・確定・修飾キーを離して確定）を UI 側で処理できます。
見た目の位置（右上）は妥協点です。

### 「修飾キーを離したら確定」はどこまでできるか

- ポップアップが開いてフォーカスを得た後なら、修飾キーの keyup を受け取って確定できます。
- **ポップアップが表示される前に離してしまった場合は keyup を受け取れません**（ページが無いため）。
  その場合は UI が開いたまま残るので、`Enter`・クリック・もう一度 `⌥Q` してから離す、のいずれかで確定します。
  素早く「押してすぐ離す」と、この状態になりやすいです。
- 拡張のショートカットがポップアップ表示中に押されたとき、ページの keydown と `chrome.commands` のどちらに届くかはブラウザ次第なので、
  両方を受けて 150ms 以内の重複は 1 回として数えています。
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
- 付け替え後に Brave へ届くのは `Option+Q` なので、Tab を離した時点で `Option` の keyup が届き、
  押したままの `Ctrl` も一時的に離れたように見える可能性があります。拡張側では「Ctrl / Option / Cmd が**全部**離れた keyup」でだけ確定し、さらに 120ms の猶予を置いているので、
  Ctrl を押したまま Tab を連打するあいだは確定しない想定です。
  **ただし実機では未確認です。** Tab を 1 回離しただけで確定してしまう場合は、設定で「修飾キーを離したら切り替える」をオフにし、
  `Enter` / クリックで確定してください（その場合の操作は「Ctrl+Tab を何回か押す → Enter」）。

## サムネイル

- 撮るタイミング: タブが表示されたとき（`tabs.onActivated`、ウィンドウのフォーカス移動を含む）、
  表示中のタブの読み込み完了時（`tabs.onUpdated` の `status=complete` かつアクティブ）、
  切り替え UI を開くショートカットが押されたとき（離れる直前の画面を残すため）。
- 撮り方: `chrome.tabs.captureVisibleTab` → `OffscreenCanvas` で最大幅 480px に縮小 → JPEG（品質 0.72）で IndexedDB に Blob として保存。
  1 枚おおよそ 20〜60KB の想定。ポップアップ自体は写りません。
- `captureVisibleTab` は 1 秒 2 回までの制限があるので、撮影は直列化して 600ms 以上空けています。
  撮影の前後でタブがまだ表示中か確かめ、途中で切り替わっていたら捨てます（別タブの画像を保存しないため）。
- 保存キーは `#` を除いた URL です（同じページを開いた複数タブは同じ画像を共有）。
  URL が一致しない場合は、同じブラウザセッション中に同じタブで撮った同一オリジンの画像を薄く表示します（SPA で URL だけ変わった場合など）。
- 上限: 既定で 300 件・50MB。超えたら撮影の古いものから削除します（設定で変更可）。
- `brave://`・`chrome://`・拡張ページ・Web ストアなどは撮影できないので、favicon とタイトルで表示します。
  一度も表示していないタブ、最小化したウィンドウのタブも同様です。
- IndexedDB に保存しているので、ブラウザを再起動しても前回の画像が出ます。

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

- 状態の正は常に `chrome.storage.local`（MRU）と IndexedDB（サムネイル）。メモリ上の値はキャッシュで、SW が起きたら必ず読み直して照合します。
- イベントリスナーはすべてトップレベルで同期的に登録しています（止まった SW がイベントで起こされたときに取りこぼさないため）。
- 状態の更新は 1 本の Promise チェーンで直列化し、連続するイベントでの読み書きの競合を防いでいます。
- ブラウザセッションの ID は `chrome.storage.session` に置いています（再起動で消え、SW 停止では消えない）。

## 権限

| 権限 | 用途 |
| --- | --- |
| `tabs` | タブの URL・タイトルの取得と切り替え |
| `<all_urls>`（host_permissions） | `captureVisibleTab` に必要 |
| `storage` | MRU と設定の保存 |
| `favicon` | `chrome-extension://<id>/_favicon/` から favicon を取得（内部ページ含む） |

## テスト

```sh
npm test
# 中身は: node --test "test/*.test.js"
```

純粋関数（MRU の更新・照合・並べ替え、サムネイルの削除計画と選択、キー判定、URL 判定、設定の検証）を対象にしています。
chrome.* API を呼ぶ部分（background.js、popup.js、IndexedDB）は自動テストしていません。

## 未確認の点・妥協した点

- **実ブラウザ（Brave）での動作は未確認**です。特に次の点は実機で確かめる必要があります。
  - `chrome.action.openPopup()` がショートカットから確実に開くか（Chromium 127 以降で一般の拡張にも開放）。失敗時は別ウィンドウで開きます。
  - ポップアップ表示中に `⌥Q` を押したとき、ページの keydown とコマンドのどちらに届くか（両対応済み）。
  - Karabiner 経由での「修飾キーを離したら確定」のタイミング（上記）。
- UI は画面中央ではなくツールバー右上に出ます（ポップアップ方式の制約）。
- 素早く押して離すと keyup を受け取れず、UI が開いたまま残ることがあります（`Enter` などで確定）。
- サムネイルは「最後に表示していたとき」の画面です。背景タブで内容が変わっても更新されません。
- タブを閉じる、検索して絞り込む、といった AltTab の追加機能は未実装です。
- アイコン画像は用意していません（Brave が既定のアイコンを表示します）。
- シークレットウィンドウは対象外です（拡張がシークレットで許可されていないため）。
