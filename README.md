# Kickコメントスクロール v0.1.12

Kick のライブチャットを、ニコニコ動画風に動画の上へ右から左に流す
Tampermonkey スクリプトです。Canvas 1枚に描画するため、コメントが
大量に流れる配信でも負荷が膨らみにくい設計です。エモート
(スタンプ画像) も本文に混ざって流れ、アニメーションスタンプにも
対応します。

## 導入手順

1. ブラウザに Tampermonkey を入れる
2. [KickCommentScrollNew.user.js](https://raw.githubusercontent.com/masamasa1029/KickCommentScrollNew/main/KickCommentScrollNew.user.js)
   を開き、Tampermonkey の「インストール」画面で確定する
   (更新は Tampermonkey が自動で確認します)
3. Kick の配信ページを開けば自動で流れ始めます

## 使い方

- 設定画面: Tampermonkey メニューの「コメントスクロール設定を開く」、
  または **Alt+Shift+K**
- 表示のリセット: Tampermonkey メニューの「コメント表示をリセット」
- 設定は Tampermonkey の保存領域に自動で保存されます

## 設定項目

文字サイズ、フォント、透過度、流れる速さ、縁取りの太さと色、
描画解像度の上限、レーン数と配置モード、レーンが埋まっているときの
扱い (待つ / 重ねる / 捨てる)、エモート画像の表示とアニメーション、
などを設定画面から変更できます。設定を適用すると、表示中の
コメントはいったん消えます。

## 注意

- Kick 側の画面構成 (DOM) が変わると、チャットを取り込めなくなる
  可能性があります。
- 描画解像度の上限を無制限 (0) にすると、4K 画面では描画負荷が
  大きくなります。

## ライセンス

MIT License です。詳細は [LICENSE](LICENSE) を参照してください。
