// ==UserScript==
// @name         Kickコメントスクロール（新規版）
// @namespace    masamasa1029.kick-comment-scroll-new
// @version      0.1.17
// @description  Kick のライブチャットをニコニコ風に動画上へ流す（Canvas 描画）。
// @author       masamasa1029
// @match        https://kick.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/masamasa1029/KickCommentScrollNew/main/KickCommentScrollNew.user.js
// @downloadURL  https://raw.githubusercontent.com/masamasa1029/KickCommentScrollNew/main/KickCommentScrollNew.user.js
// @noframes
// ==/UserScript==

"use strict";

/*
 * 用語ガイド
 * - セグメント: コメント本文を順番どおりに並べた部品。テキスト部品と画像部品がある
 * - スプライト: コメント1件分をあらかじめ描いておいたオフスクリーン Canvas。
 *   毎フレームの描画はスプライトを貼るだけにして負荷を下げる
 * - レーン: コメントが流れる横の帯。上から順に空きを探す
 * - エモート: Kick のスタンプ画像。行の中では data-emote-id 付きの span で表される
 * - バッキングストア: Canvas の実ピクセル数。CSS サイズとは別に管理する
 */

const SETTINGS_STORAGE_KEY = "settings.v1";

/** 設定の初期値。設定パネルの項目と1対1で対応する */
const DEFAULT_SETTINGS = {
  fontSize: 46, // フォントサイズ (px)
  fontFamily: "Meiryo", // フォント名 (Twitch 版と同一の扱い)
  opacity: 0.5, // 透過度 (0〜1)
  durationSec: 3.4, // 横切る時間 (秒)
  outlineWidth: 3, // 縁取りの太さ (px)
  textColor: "white", // 文字色 (CSS の色指定)
  outlineColor: "black", // 縁取り色 (CSS の色指定)
  imageScale: 1, // 画像の大きさ (倍率)
  canvasMaxWidth: 1920, // Canvas 最大幅 (0 = 無制限)
  laneCount: "", // レーン数 (空欄 = 自動)。数値が入ればその値を使う
  laneMode: "top", // レーン配置モード: "top" = 上から優先 / "spread" = 均等にばらける / "sequential" = 上から順番
  overflowMode: "wait", // レーンが埋まっているとき: "wait" = 空くまで待つ / "overlap" = 重ねて流す / "drop" = 捨てる
  overflowGraceSec: 2, // "overlap" / "drop" で、処分する前に空きを待つ猶予 (秒)
  showImages: true, // 画像 (エモート) を表示
  animateStamps: true, // 動くスタンプを動かす
};

/** 現在有効な設定 (読み込み時に保存値で上書きされる) */
let settings = { ...DEFAULT_SETTINGS };

/** 設定値を取りうる範囲に丸める (保存値とフォーム入力の両方に使う) */
function normalizeSettings() {
  if (
    settings.laneMode !== "top" &&
    settings.laneMode !== "spread" &&
    settings.laneMode !== "sequential"
  ) {
    settings.laneMode = DEFAULT_SETTINGS.laneMode;
  }
  if (
    settings.overflowMode !== "wait" &&
    settings.overflowMode !== "overlap" &&
    settings.overflowMode !== "drop"
  ) {
    settings.overflowMode = DEFAULT_SETTINGS.overflowMode;
  }
  settings.fontFamily =
    String(settings.fontFamily)
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 100) || DEFAULT_SETTINGS.fontFamily;
  settings.fontSize = Math.min(120, Math.max(8, settings.fontSize));
  settings.opacity = Math.min(1, Math.max(0, settings.opacity));
  settings.durationSec = Math.min(30, Math.max(0.5, settings.durationSec));
  settings.overflowGraceSec = Math.min(5, Math.max(0, settings.overflowGraceSec));
  settings.outlineWidth = Math.min(20, Math.max(0, settings.outlineWidth));
  settings.imageScale = Math.min(4, Math.max(0.1, settings.imageScale));
  settings.canvasMaxWidth = Math.max(0, settings.canvasMaxWidth);
}

/**
 * 保存済み設定を GM ストレージから読み込む。
 * 型が合わない項目は初期値のままにして、壊れた保存値で止まらないようにする。
 */
function loadSettings() {
  try {
    const savedText = GM_getValue(SETTINGS_STORAGE_KEY, "");
    if (!savedText) return;
    const saved = JSON.parse(savedText);
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (saved[key] === undefined) continue;
      if (typeof saved[key] !== typeof DEFAULT_SETTINGS[key]) continue;
      settings[key] = saved[key];
    }
    normalizeSettings();
  } catch (error) {
    console.warn("[KickScrollNew] 設定の読み込みに失敗:", error);
  }
}

/** 現在の設定を GM ストレージへ保存する */
function saveSettings() {
  GM_setValue(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

// ---------------------------------------------------------------------------
// 全体の状態
// ---------------------------------------------------------------------------

const state = {
  videoElement: null, // 現在オーバーレイ対象にしている <video>
  canvas: null, // オーバーレイ用 Canvas
  canvasContext: null,
  canvasCssWidth: 0, // Canvas の CSS 上の大きさ
  canvasCssHeight: 0,
  canvasScale: 1, // バッキングストア / CSS サイズ の倍率
  resizeObserver: null,
  resizeObservedVideo: null,
  chatRoot: null, // 監視中のチャット欄要素
  chatObserver: null,
  suppressIngestUntil: 0, // この時刻までは行を取り込まない (履歴の一括描画対策)
  activeComments: [], // 画面を流れている最中のコメント
  pendingComments: [], // レーンの空き待ちコメント
  sequentialNextLaneIndex: 0, // "sequential" モードで次に試すレーン
  animationFrameId: 0, // 0 = 描画ループ停止中
  lastFrameTime: 0,
  currentUrl: location.href,
};

const PENDING_LIMIT = 80; // 空き待ちの上限。超えたら古いものから捨てる
const SPRITES_PER_FRAME = 3; // 1フレームで作るスプライトの上限 (バースト対策)
const MAX_SPRITE_WIDTH = 6000; // スプライト幅の上限 (px)。極端に長いコメント対策

/**
 * Canvas 用のフォント指定を作る (Twitch 版と同じ作り)。
 * フォント名を引用符で囲み、汎用の sans-serif を後ろに付ける。
 */
function canvasFontFamily(value) {
  return `"${String(value).replace(/["\\]/g, "\\$&")}", sans-serif`;
}

/** 現在の設定でのフォント指定文字列 (太字固定) */
function currentFontSpec() {
  return `bold ${settings.fontSize}px ${canvasFontFamily(settings.fontFamily)}`;
}

/** レーン1本の高さ (px)。文字サイズから決める */
function laneHeightPx() {
  return Math.ceil(settings.fontSize * 1.35);
}

/** 有効なレーン数。設定が空欄なら Canvas の高さから自動で決める */
function effectiveLaneCount() {
  const configured = Number.parseInt(settings.laneCount, 10);
  if (Number.isFinite(configured) && configured > 0) return configured;
  if (state.canvasCssHeight <= 0) return 1;
  return Math.max(1, Math.floor(state.canvasCssHeight / laneHeightPx()));
}

// ---------------------------------------------------------------------------
// 画像キャッシュ (静止画)
// ---------------------------------------------------------------------------

/** URL → { image, loaded, failed } 。静止画としての読み込み状態を持つ */
const imageCache = new Map();

/**
 * エモート画像の読み込み状態を返す。未登録なら読み込みを開始する。
 * 読み込みが終わったら、その画像を使うスプライトを作り直させる。
 */
function getImageEntry(imageUrl) {
  let entry = imageCache.get(imageUrl);
  if (entry) return entry;
  entry = { image: new Image(), loaded: false, failed: false };
  entry.image.crossOrigin = "anonymous";
  entry.image.onload = () => {
    entry.loaded = true;
    markSpritesForRebuild(imageUrl);
  };
  entry.image.onerror = () => {
    entry.failed = true;
  };
  entry.image.src = imageUrl;
  imageCache.set(imageUrl, entry);
  return entry;
}

/** 画像のアスペクト比 (幅/高さ)。未読み込みなら 1、極端な比率は丸める */
function imageAspectRatio(entry) {
  if (!entry.loaded || !entry.image.naturalHeight) return 1;
  const ratio = entry.image.naturalWidth / entry.image.naturalHeight;
  return Math.min(4, Math.max(0.25, ratio));
}

/** 指定 URL の画像を使うコメントのスプライトを、次フレームで作り直す対象にする */
function markSpritesForRebuild(imageUrl) {
  for (const comment of [...state.pendingComments, ...state.activeComments]) {
    if (comment.usesImages.has(imageUrl)) comment.spriteDirty = true;
  }
}

// ---------------------------------------------------------------------------
// アニメーションスタンプ (ImageDecoder)
// ---------------------------------------------------------------------------

const ANIM_CACHE_LIMIT = 32; // フレームを保持するエモートの上限件数

/** URL → アニメーション登録情報 */
const animationCache = new Map();

/**
 * アニメーション登録情報:
 * - status: "loading" | "ready" | "still" | "failed"
 * - frames: [{ frame (VideoFrame), durationMs }]、still のときは空
 * - totalDurationMs: 1ループの長さ
 * - retired: キャッシュから外れた印。使っているコメントが無くなったらフレームを閉じる
 * - framesClosed: フレームを閉じ済みかどうか
 */

/** バイト列の先頭から画像形式を見分ける (サーバーの Content-Type が当てにならないため) */
function sniffImageType(bytes) {
  const text4 = String.fromCharCode(...bytes.slice(0, 4));
  if (text4.startsWith("GIF8")) return "image/gif";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (text4 === "RIFF") return "image/webp";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "";
}

/**
 * エモートのアニメーション情報を返す。未登録ならデコードを開始する。
 * 動かす設定が無効なときや ImageDecoder が無い環境では null を返し、静止画に任せる。
 */
function getAnimationEntry(imageUrl) {
  if (!settings.animateStamps) return null;
  if (typeof ImageDecoder !== "function") return null;
  let entry = animationCache.get(imageUrl);
  if (entry) return entry;
  entry = {
    status: "loading",
    frames: [],
    totalDurationMs: 0,
    retired: false,
    framesClosed: false,
  };
  animationCache.set(imageUrl, entry);
  decodeAnimation(imageUrl, entry);
  return entry;
}

/** エモートを取得して全フレームをデコードする。1フレームだけなら静止画扱いにする */
async function decodeAnimation(imageUrl, entry) {
  try {
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const imageType = sniffImageType(bytes);
    if (!imageType) throw new Error("unknown image type");
    const decoder = new ImageDecoder({ data: bytes, type: imageType });
    // トラック情報 (フレーム数) が揃うまで待つ。
    // decoder.completed だけでは selectedTrack がまだ空のことがあり、
    // 動く GIF を静止画と誤判定してしまう (実測で確認済み)。
    await decoder.tracks.ready;
    const frameCount = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (frameCount <= 1) {
      entry.status = "still";
      decoder.close();
      // 静止画と分かったので、空けておいた枠へ焼き直させる
      markSpritesForRebuild(imageUrl);
      return;
    }
    const frames = [];
    let totalDurationMs = 0;
    for (let index = 0; index < frameCount; index++) {
      if (entry.retired) {
        // デコード中にキャッシュから外れたら、作った分を閉じて中断する
        for (const item of frames) item.frame.close();
        decoder.close();
        entry.status = "failed";
        return;
      }
      const result = await decoder.decode({ frameIndex: index });
      const durationMs = Math.max(20, (result.image.duration ?? 100000) / 1000);
      frames.push({ frame: result.image, durationMs });
      totalDurationMs += durationMs;
    }
    decoder.close();
    entry.frames = frames;
    entry.totalDurationMs = totalDurationMs;
    entry.status = "ready";
    enforceAnimationCacheLimit();
  } catch {
    entry.status = "failed";
    // デコードできない場合は静止画に切り替えるため、枠へ焼き直させる
    markSpritesForRebuild(imageUrl);
  }
}

/**
 * フレーム保持中の登録が上限を超えたら、古いものから引退させる。
 * 引退した登録のフレームは、使用中のコメントが無くなった時点で閉じる
 * (使用中フレームを閉じると描画が例外で止まるため、即時には閉じない)。
 */
function enforceAnimationCacheLimit() {
  const frameHolders = [...animationCache.entries()].filter(
    ([, entry]) => entry.frames.length > 0 && !entry.retired,
  );
  while (frameHolders.length > ANIM_CACHE_LIMIT) {
    const [url, entry] = frameHolders.shift();
    entry.retired = true;
    animationCache.delete(url);
    closeRetiredAnimationIfUnused(entry);
  }
}

/** 引退した登録が、表示中・待ち行列のどのコメントからも使われていなければフレームを閉じる */
function closeRetiredAnimationIfUnused(entry) {
  if (!entry.retired || entry.framesClosed) return;
  const stillUsed = [...state.pendingComments, ...state.activeComments].some(
    (comment) => comment.animationEntries.has(entry),
  );
  if (stillUsed) return;
  for (const item of entry.frames) item.frame.close();
  entry.frames = [];
  entry.framesClosed = true;
}

/** コメントが画面を出たときに、そのコメントが使っていた引退済み登録を閉じる */
function releaseCommentAnimations(comment) {
  const entries = [...comment.animationEntries];
  // 先に自分の参照を外してから「まだ使われているか」を判定する
  // (自分の参照が残っていると、永遠に使用中と判定されて閉じられないため)
  comment.animationEntries.clear();
  for (const entry of entries) {
    if (entry.retired) closeRetiredAnimationIfUnused(entry);
  }
}

/**
 * 指定時刻に表示すべきフレームを返す。
 * 位相はページ全体の時計で決めるので、同じエモートは画面内で同期して動く。
 */
function currentAnimationFrame(entry, nowMs) {
  if (!entry || entry.status !== "ready" || entry.framesClosed) return null;
  if (entry.frames.length === 0 || entry.totalDurationMs <= 0) return null;
  let position = nowMs % entry.totalDurationMs;
  for (const item of entry.frames) {
    if (position < item.durationMs) return item.frame;
    position -= item.durationMs;
  }
  return entry.frames[0].frame;
}

// ---------------------------------------------------------------------------
// テキスト計測とスプライト生成
// ---------------------------------------------------------------------------

/** 計測専用の Canvas コンテキスト。フォントを変えたらキャッシュは無効になる */
const measureContext = document.createElement("canvas").getContext("2d");
const textWidthCache = new Map();
let measureFontSpec = "";

/** テキストの描画幅を測る (同じ文字列はキャッシュから返す) */
function measureTextWidth(text) {
  const fontSpec = currentFontSpec();
  if (fontSpec !== measureFontSpec) {
    measureFontSpec = fontSpec;
    textWidthCache.clear();
    measureContext.font = fontSpec;
  }
  let width = textWidthCache.get(text);
  if (width === undefined) {
    width = measureContext.measureText(text).width;
    if (textWidthCache.size > 500) textWidthCache.clear();
    textWidthCache.set(text, width);
  }
  return width;
}

/** 画像部品の表示高さ (px) */
function imageDisplayHeight() {
  return settings.fontSize * settings.imageScale;
}

/**
 * コメントオブジェクトを作る。
 * - segments: 本文の部品列 [{ type: "text", text } | { type: "image", src, name }]
 * - parts: スプライト内の配置 [{ segment, offsetX, width }] (CSS px 基準)
 * - sprite: 描き上がったオフスクリーン Canvas (未完成なら null)
 * - usesImages: 使っている画像 URL の集合 (読み込み完了時の作り直し判定用)
 * - animationEntries: 使っているアニメーション登録の集合 (後片付け用)
 */
function createComment(segments) {
  const comment = {
    segments,
    parts: [],
    sprite: null,
    spriteDirty: true,
    spritePadding: 0,
    usesImages: new Set(
      segments
        .filter((segment) => segment.type === "image")
        .map((segment) => segment.src),
    ),
    animationEntries: new Set(),
    width: 0, // コメント全体の幅 (CSS px)
    positionX: 0, // 左端の現在位置 (CSS px)
    speedPerSec: 0, // 移動速度 (px/秒)
    laneIndex: -1,
    queuedAt: performance.now(), // 待ち行列に入った時刻 (猶予の判定用)
  };
  return comment;
}

/** 画像が絡む境目に空ける隙間の幅 (フォントサイズの15%、最低2px) */
function segmentGapWidth() {
  return Math.max(2, settings.fontSize * 0.15);
}

/**
 * 部品列の配置 (幅と並び) を計算する。
 * 画像の比率は読み込み後に変わることがあるので、スプライト生成のたびに計算し直す。
 */
function layoutCommentParts(comment) {
  const parts = [];
  let offsetX = 0;
  const imageHeight = imageDisplayHeight();
  let previousSegment = null;
  for (const segment of comment.segments) {
    if (offsetX >= MAX_SPRITE_WIDTH) break;
    // 画像が絡む境目には隙間を空ける (テキスト同士の境目には空けない)
    if (
      previousSegment &&
      (previousSegment.type === "image" || segment.type === "image")
    ) {
      offsetX += segmentGapWidth();
    }
    if (segment.type === "text") {
      const width = measureTextWidth(segment.text);
      parts.push({ segment, offsetX, width, animationEntry: null });
      offsetX += width;
    } else {
      const entry = getImageEntry(segment.src);
      if (entry.failed) {
        // 読めなかった画像は名前テキストに置き換える
        const width = measureTextWidth(segment.name);
        parts.push({
          segment: { type: "text", text: segment.name },
          offsetX,
          width,
          animationEntry: null,
        });
        offsetX += width;
        previousSegment = segment;
        continue;
      }
      const width = imageHeight * imageAspectRatio(entry);
      parts.push({ segment, offsetX, width, animationEntry: null });
      offsetX += width;
    }
    previousSegment = segment;
  }
  comment.parts = parts;
  comment.width = offsetX;
}

/**
 * コメントのスプライトを生成する。
 * テキストと静止画を焼き込み、動くスタンプの場所は空けておく。
 * 空けた場所には描画ループが現在フレームを直接描く。
 */
function buildCommentSprite(comment) {
  layoutCommentParts(comment);
  // 作り直しの前に、前のスプライトが使っていたアニメーション登録を解放する
  // (引退済みで他に使うコメントが無ければ、ここでフレームが閉じられる)
  releaseCommentAnimations(comment);
  const scale = state.canvasScale;
  const padding = Math.ceil(settings.outlineWidth) + 2;
  const spriteWidthCss = Math.ceil(comment.width) + padding * 2;
  const spriteHeightCss = laneHeightPx();
  const sprite = document.createElement("canvas");
  sprite.width = Math.max(1, Math.round(spriteWidthCss * scale));
  sprite.height = Math.max(1, Math.round(spriteHeightCss * scale));
  const context = sprite.getContext("2d");
  context.scale(scale, scale);
  context.font = currentFontSpec();
  context.textBaseline = "middle";
  context.lineJoin = "round";

  const imageHeight = imageDisplayHeight();
  const imageTop = (spriteHeightCss - imageHeight) / 2;
  const textCenterY = spriteHeightCss / 2;

  for (const part of comment.parts) {
    const drawX = padding + part.offsetX;
    if (part.segment.type === "text") {
      if (settings.outlineWidth > 0) {
        context.strokeStyle = settings.outlineColor;
        context.lineWidth = settings.outlineWidth * 2;
        context.strokeText(part.segment.text, drawX, textCenterY);
      }
      context.fillStyle = settings.textColor;
      context.fillText(part.segment.text, drawX, textCenterY);
    } else {
      const animationEntry = getAnimationEntry(part.segment.src);
      if (
        animationEntry &&
        animationEntry.status !== "still" &&
        animationEntry.status !== "failed"
      ) {
        // 動く (可能性がある) スタンプはスプライトに焼き込まない。
        // 静止画を焼いた上に現在フレームを重ねると、フレームの透明な部分から
        // 1フレーム目が透けて二重映りになるため、枠だけ空けておき、
        // 描画ループ側で静止画または現在フレームを直接描く。
        part.animationEntry = animationEntry;
        comment.animationEntries.add(animationEntry);
      } else {
        const entry = getImageEntry(part.segment.src);
        if (entry.loaded) {
          context.drawImage(
            entry.image,
            drawX,
            imageTop,
            part.width,
            imageHeight,
          );
        }
      }
    }
  }

  comment.sprite = sprite;
  comment.spritePadding = padding;
  comment.spriteDirty = false;
}

// ---------------------------------------------------------------------------
// レーン配置と描画ループ
// ---------------------------------------------------------------------------

/**
 * そのレーンに新しいコメントを出せるか判定する。
 * 前のコメントが画面に全部入りきっていて、かつ画面を出るまでに追いつかないこと。
 */
function canPlaceInLane(laneLastComment, newComment) {
  if (!laneLastComment) return true;
  const canvasWidth = state.canvasCssWidth;
  const lastTail = laneLastComment.positionX + laneLastComment.width;
  if (lastTail >= canvasWidth) return false; // まだ入りきっていない
  if (newComment.speedPerSec <= laneLastComment.speedPerSec) return true;
  // 追いつくまでの時間 vs 前のコメントが画面を出るまでの時間
  const gap = canvasWidth - lastTail;
  const catchUpSec =
    gap / (newComment.speedPerSec - laneLastComment.speedPerSec);
  const exitSec = lastTail / laneLastComment.speedPerSec;
  return catchUpSec > exitSec;
}

/**
 * 待ち行列の先頭から、置けるコメントをレーンへ出す。
 * overflowMode が "wait" のときは空くまで待ち続ける。"drop" /
 * "overlap" のときは overflowGraceSec の猶予だけ待ち、過ぎても
 * 置けない先頭コメントを捨てる／重ねて出す。
 */
function placePendingComments() {
  const laneCount = effectiveLaneCount();
  const laneLastComments = new Array(laneCount).fill(null);
  for (const comment of state.activeComments) {
    if (comment.laneIndex < laneCount) {
      laneLastComments[comment.laneIndex] = comment;
    }
  }
  const now = performance.now();
  const graceMillis = settings.overflowGraceSec * 1000;

  while (state.pendingComments.length > 0) {
    const comment = state.pendingComments[0];
    if (!comment.sprite) break; // スプライトが出来るまで後ろも待つ (順番を保つ)
    comment.speedPerSec =
      (state.canvasCssWidth + comment.width) / settings.durationSec;
    const graceExpired = now - comment.queuedAt >= graceMillis;
    const laneIndex = chooseLane(
      laneLastComments,
      comment,
      settings.overflowMode === "overlap" && graceExpired,
    );
    if (laneIndex < 0) {
      if (settings.overflowMode !== "drop" || !graceExpired) break;
      // 「捨てる」: 待ち行列から外して間引く (上限あふれ時と同じ後始末)
      state.pendingComments.shift();
      releaseCommentAnimations(comment);
      continue;
    }
    comment.laneIndex = laneIndex;
    comment.positionX = state.canvasCssWidth;
    laneLastComments[laneIndex] = comment;
    state.activeComments.push(comment);
    state.pendingComments.shift();
  }
}

/**
 * コメントを出すレーンを選ぶ。置けない場合は -1。
 * - "top" モード: 上から順に探して最初に置けたレーン
 * - "spread" モード: 置けるレーンの中で、前のコメントの末尾が
 *   いちばん左にある (＝最も空いている) レーン。空レーンが最優先になる
 * - "sequential" モード: 前回置いたレーンの一つ下から順に探し、
 *   一番下の次は一番上へ戻る。置けないレーンは飛ばす
 * - allowOverlap が true のときは、置けるレーンが無くても
 *   末尾がいちばん左にあるレーンへ重ねて出す
 */
function chooseLane(laneLastComments, comment, allowOverlap) {
  const laneTail = (lastComment) =>
    lastComment ? lastComment.positionX + lastComment.width : -Infinity;
  const chooseSmallestTailLane = (onlyPlaceable) => {
    let chosenLane = -1;
    let smallestTail = Infinity;
    for (let laneIndex = 0; laneIndex < laneLastComments.length; laneIndex++) {
      const lastComment = laneLastComments[laneIndex];
      if (onlyPlaceable && !canPlaceInLane(lastComment, comment)) continue;
      const tail = laneTail(lastComment);
      if (tail < smallestTail) {
        smallestTail = tail;
        chosenLane = laneIndex;
      }
    }
    return chosenLane;
  };

  if (settings.laneMode === "spread") {
    const chosenLane = chooseSmallestTailLane(true);
    if (chosenLane >= 0 || !allowOverlap) return chosenLane;
  } else if (settings.laneMode === "sequential") {
    const laneCount = laneLastComments.length;
    if (laneCount === 0) return -1;
    const firstLaneIndex = state.sequentialNextLaneIndex % laneCount;
    for (let offset = 0; offset < laneCount; offset++) {
      const laneIndex = (firstLaneIndex + offset) % laneCount;
      if (canPlaceInLane(laneLastComments[laneIndex], comment)) {
        state.sequentialNextLaneIndex = (laneIndex + 1) % laneCount;
        return laneIndex;
      }
    }
    if (!allowOverlap) return -1;
  } else {
    for (let laneIndex = 0; laneIndex < laneLastComments.length; laneIndex++) {
      if (canPlaceInLane(laneLastComments[laneIndex], comment)) {
        return laneIndex;
      }
    }
    if (!allowOverlap) return -1;
  }
  // 「重ねて流す」: 衝突判定を無視して、最も進んでいるレーンを選ぶ
  const overlapLane = chooseSmallestTailLane(false);
  if (settings.laneMode === "sequential" && overlapLane >= 0) {
    state.sequentialNextLaneIndex =
      (overlapLane + 1) % laneLastComments.length;
  }
  return overlapLane;
}

/** 描画ループを開始する (既に回っていたら何もしない) */
function startDrawLoop() {
  if (state.animationFrameId !== 0) return;
  state.lastFrameTime = performance.now();
  const step = (nowMs) => {
    state.animationFrameId = requestAnimationFrame(step);
    drawFrame(nowMs);
  };
  state.animationFrameId = requestAnimationFrame(step);
}

/** 描画ループを止めて Canvas を消す */
function stopDrawLoop() {
  if (state.animationFrameId !== 0) {
    cancelAnimationFrame(state.animationFrameId);
    state.animationFrameId = 0;
  }
  if (state.canvasContext) {
    state.canvasContext.clearRect(
      0,
      0,
      state.canvasCssWidth,
      state.canvasCssHeight,
    );
  }
}

/** 1フレーム分の更新と描画 */
function drawFrame(nowMs) {
  const deltaSec = Math.min(0.1, (nowMs - state.lastFrameTime) / 1000);
  state.lastFrameTime = nowMs;

  // 流すものが無ければループを止める (Canvas 未設置でもここで止まる)
  if (state.activeComments.length === 0 && state.pendingComments.length === 0) {
    stopDrawLoop();
    return;
  }
  if (!state.canvas || !state.canvasContext) return;

  // スプライト未完成・作り直し対象を、1フレーム最大件数まで生成する
  let builtCount = 0;
  for (const comment of [...state.pendingComments, ...state.activeComments]) {
    if (builtCount >= SPRITES_PER_FRAME) break;
    if (comment.spriteDirty || !comment.sprite) {
      buildCommentSprite(comment);
      builtCount += 1;
    }
  }

  placePendingComments();

  // 移動と画面外の回収
  const remaining = [];
  for (const comment of state.activeComments) {
    comment.positionX -= comment.speedPerSec * deltaSec;
    if (comment.positionX + comment.width < 0) {
      releaseCommentAnimations(comment);
    } else {
      remaining.push(comment);
    }
  }
  state.activeComments = remaining;

  // 描画
  const context = state.canvasContext;
  context.clearRect(0, 0, state.canvasCssWidth, state.canvasCssHeight);
  context.globalAlpha = settings.opacity;
  const heightPerLane = laneHeightPx();
  const imageHeight = imageDisplayHeight();
  const imageTopOffset = (heightPerLane - imageHeight) / 2;
  for (const comment of state.activeComments) {
    if (!comment.sprite) continue;
    const drawY = comment.laneIndex * heightPerLane;
    const drawX = comment.positionX - comment.spritePadding;
    context.drawImage(
      comment.sprite,
      drawX,
      drawY,
      comment.sprite.width / state.canvasScale,
      comment.sprite.height / state.canvasScale,
    );
    // 動くスタンプの枠には、現在フレーム (無ければ読み込み中の静止画) を描く
    for (const part of comment.parts) {
      if (!part.animationEntry) continue;
      const imageTop = drawY + imageTopOffset;
      const drawX = comment.positionX + part.offsetX;
      const frame = currentAnimationFrame(part.animationEntry, nowMs);
      if (frame) {
        context.drawImage(frame, drawX, imageTop, part.width, imageHeight);
      } else {
        const stillEntry = getImageEntry(part.segment.src);
        if (stillEntry.loaded) {
          context.drawImage(
            stillEntry.image,
            drawX,
            imageTop,
            part.width,
            imageHeight,
          );
        }
      }
    }
  }
  context.globalAlpha = 1;

  // 流すものが無くなったらループを止める
  if (state.activeComments.length === 0 && state.pendingComments.length === 0) {
    stopDrawLoop();
  }
}

/** 表示中と待ち行列のコメントをすべて消す (設定適用時やリセット時) */
function clearAllComments() {
  for (const comment of [...state.activeComments, ...state.pendingComments]) {
    releaseCommentAnimations(comment);
  }
  state.activeComments = [];
  state.pendingComments = [];
  stopDrawLoop();
}

// ---------------------------------------------------------------------------
// チャット欄からの取り込み
// ---------------------------------------------------------------------------

/**
 * 処理済みの行ノードと、そのときの署名。
 * 同じノードが同じ内容で再び追加されたら二重に流さない。
 * 仮想リストがノードを使い回して別コメントに差し替えた場合は、
 * 署名が変わるので新しいコメントとして扱う。
 */
const processedRowSignatures = new WeakMap();

/**
 * data-index + ユーザー名 + 本文 の記録 (行が作り直されて再追加された場合の検出用)。
 * data-index は使い回される位置番号なので、ユーザー名を含めないと
 * 「別の人が同じスタンプを送っただけ」の新規投稿まで巻き添えで落としてしまう。
 */
const processedIndexSignatures = new Set();
const INDEX_SIGNATURE_LIMIT = 600;

/** 最近取り込んだコメントの指紋 (ユーザー名 + 本文) と、最後に見た時刻 */
const recentIngestedFingerprints = new Map();
const RECENT_INGESTED_LIMIT = 2000;

/** 再配信とみなす時間窓 (ミリ秒) */
const REDELIVERY_WINDOW_MS = 30000;

/**
 * 一度にこの件数を超える行が追加されたら、履歴の一括描画とみなして流さない。
 * レイアウト変更やチャット欄の作り直しでは表示範囲の行がまとめて戻るため。
 */
const HISTORY_BATCH_ROW_LIMIT = 20;

/**
 * いまチャット欄の DOM にある行の data-index の最大値を返す。
 * 新規投稿は必ず末尾 (この最大値の位置) に来るので、再配信との切り分けに使う。
 */
function currentDomMaxIndex() {
  const root = state.chatRoot ?? document;
  let maxIndex = null;
  for (const row of root.querySelectorAll("[data-index]")) {
    const value = Number(row.getAttribute("data-index"));
    if (Number.isFinite(value) && (maxIndex === null || value > maxIndex)) {
      maxIndex = value;
    }
  }
  return maxIndex;
}

/**
 * 行のユーザー名を返す。指紋に使う。
 * 通常は行ヘッダーの button の title 属性に入っている。
 * title が無い作りに変わっても、同じ button の表示文字で代用する。
 */
function usernameOfRow(rowElement) {
  const usernameButton = rowElement.querySelector("button[title]");
  const title = usernameButton?.getAttribute("title")?.trim();
  if (title) return title;
  return usernameButton?.textContent?.trim() ?? "";
}

/**
 * その行を本物の新規投稿として扱えるか判定する。
 * 1件だけ末尾へ追加された行は、過去と同じ署名でも再投稿として通す。
 * 複数行のバッチは、コメントが多いときに仮想リストが末尾付近を
 * 連番で作り直す場合と区別できないため、この例外を使わない。
 * 2026-12-26 の実地プローブでは、20秒で追加された137行のうち
 * 129行が末尾までの連番バッチで、その大半が既出コメントだった。
 */
function isArrivalTailRow(dataIndexNumber, ingestContext) {
  if (!Number.isFinite(dataIndexNumber)) return false;
  const { batchRowCount = 1, domMaxIndex = null } = ingestContext ?? {};
  return batchRowCount === 1 && dataIndexNumber === domMaxIndex;
}

/** data-index 署名を最新として記録し、上限を超えたら古いものから捨てる */
function rememberIndexSignature(signature) {
  processedIndexSignatures.delete(signature);
  processedIndexSignatures.add(signature);
  if (processedIndexSignatures.size > INDEX_SIGNATURE_LIMIT) {
    const oldestKey = processedIndexSignatures.keys().next().value;
    processedIndexSignatures.delete(oldestKey);
  }
}

/** 指紋を最新として記録し、上限を超えたら古いものから捨てる */
function rememberFingerprint(fingerprint, seenAt) {
  recentIngestedFingerprints.delete(fingerprint);
  recentIngestedFingerprints.set(fingerprint, seenAt);
  if (recentIngestedFingerprints.size > RECENT_INGESTED_LIMIT) {
    const oldestKey = recentIngestedFingerprints.keys().next().value;
    recentIngestedFingerprints.delete(oldestKey);
  }
}

/**
 * 行の本文部分を取り出す。
 * Kick の行では本文は class に leading-[1.55] と font-normal を持つ span に入る。
 */
function findBodySpan(rowElement) {
  return rowElement.querySelector("span.leading-\\[1\\.55\\].font-normal");
}

/**
 * 本文 span の中身を、DOM の並び順どおりにセグメント化する。
 * テキストはそのまま、エモート span は画像セグメントにし、
 * それ以外の要素 (リンクやメンション) は中身を再帰的にたどる。
 */
function extractSegments(bodySpan) {
  const segments = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const text = child.textContent;
        if (text) segments.push({ type: "text", text });
      } else if (child.nodeType === 1) {
        if (child.hasAttribute("data-emote-id")) {
          const image = child.querySelector("img");
          const src = image?.getAttribute("src") ?? "";
          if (src) {
            segments.push({
              type: "image",
              src,
              name: child.getAttribute("data-emote-name") ?? "",
            });
          }
        } else {
          walk(child);
        }
      }
    }
  };
  walk(bodySpan);
  // 連続するテキストはまとめる (計測と描画を単純にするため)
  const merged = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (segment.type === "text" && last?.type === "text") {
      last.text += segment.text;
    } else {
      merged.push(segment);
    }
  }
  return merged;
}

/** セグメント列から重複判定用の署名を作る */
function segmentsSignature(segments) {
  return segments
    .map((segment) =>
      segment.type === "text" ? `t:${segment.text}` : `i:${segment.src}`,
    )
    .join("|");
}

/**
 * チャットの行を1件取り込む。
 * 同じノード・同じ署名の再追加と、末尾以外へ再配達された行はここで落とす。
 * ただし新規投稿は表示範囲の末尾番号が固定されるため、同じ人が同じ内容を
 * 再投稿すると data-index まで一致する。1件だけ末尾へ追加された行は、
 * 署名が過去の投稿と一致しても本物の新規投稿として通す。
 */
function ingestChatRow(rowElement, ingestContext = {}) {
  const bodySpan = findBodySpan(rowElement);
  if (!bodySpan) return; // 本文が無い行 (区切り行など) は対象外

  let segments = extractSegments(bodySpan);
  if (!settings.showImages) {
    // 画像を表示しない設定では、エモートを名前テキストとして流す
    segments = segments.map((segment) =>
      segment.type === "image" ? { type: "text", text: segment.name } : segment,
    );
  }
  const hasContent = segments.some(
    (segment) =>
      (segment.type === "text" && segment.text.trim() !== "") ||
      segment.type === "image",
  );
  if (!hasContent) return;

  const dataIndex = rowElement.getAttribute("data-index");
  if (dataIndex === null) return;
  const username = usernameOfRow(rowElement);
  const bodySignature = segmentsSignature(segments);
  const signature = `${dataIndex}|${username}|${bodySignature}`;
  const arrivalTail = isArrivalTailRow(Number(dataIndex), ingestContext);

  if (processedRowSignatures.get(rowElement) === signature) return;
  processedRowSignatures.set(rowElement, signature);

  if (processedIndexSignatures.has(signature) && !arrivalTail) return;
  rememberIndexSignature(signature);

  // 行の再配信対策: 同じ指紋 (ユーザー名 + 本文) が短時間に再び届いたとき、
  // 1件だけ末尾へ追加された行でなければ、行の作り直しによる再配信とみなして落とす。
  // 実地ログで、同じコメントが index を少しずつずらしながら
  // (例: 299 → 298 → 282) 何度も再配達されることを確認済み。
  const fingerprint = `${username}\n${bodySignature}`;
  const ingestNow = Date.now();
  const isHistoryBatch =
    (ingestContext.batchRowCount ?? 1) > HISTORY_BATCH_ROW_LIMIT;

  // チャット一覧の高さを確保した直後や、履歴が一括で描画されたときは、
  // 過去の行を流さないよう、記録だけして取り込まない。
  if (ingestNow < state.suppressIngestUntil || isHistoryBatch) {
    rememberFingerprint(fingerprint, ingestNow);
    return;
  }

  const previousIngestAt = recentIngestedFingerprints.get(fingerprint);
  if (
    previousIngestAt !== undefined &&
    ingestNow - previousIngestAt <= REDELIVERY_WINDOW_MS &&
    !arrivalTail
  ) {
    // 再配信が続く間は記録を新しく保ち、連鎖する再配信も防ぎ続ける
    rememberFingerprint(fingerprint, ingestNow);
    return;
  }
  rememberFingerprint(fingerprint, ingestNow);

  state.pendingComments.push(createComment(segments));
  if (state.pendingComments.length > PENDING_LIMIT) {
    const dropped = state.pendingComments.shift();
    releaseCommentAnimations(dropped);
  }
  startDrawLoop();
}

/**
 * 追加されたノードの中からチャット行を集める。
 * 行の中身だけが後から追加された場合は、その行自体も候補に入れる。
 * 完成前に取りこぼした行を、中身が揃った時点で拾い直すため。
 */
function collectChatRows(node, rows) {
  if (node.nodeType !== 1) return;
  if (node.hasAttribute("data-index")) {
    rows.push(node);
    return;
  }
  const descendantRows = node.querySelectorAll("[data-index]");
  if (descendantRows.length > 0) {
    for (const row of descendantRows) rows.push(row);
    return;
  }
  const ancestorRow = node.closest("[data-index]");
  if (ancestorRow && state.chatRoot?.contains(ancestorRow)) {
    rows.push(ancestorRow);
  }
}

/** チャット欄の監視対象を探す */
function findChatRoot() {
  return (
    document.querySelector("#chatroom-messages") ??
    document.querySelector("#channel-chatroom")
  );
}

/** チャット欄の監視を開始する (対象が差し替わっていたら付け直す) */
function observeChat() {
  const chatRoot = findChatRoot();
  if (!chatRoot) return;
  if (state.chatObserver && state.chatRoot === chatRoot) return;
  state.chatObserver?.disconnect();
  state.chatRoot = chatRoot;
  state.chatObserver = new MutationObserver((records) => {
    const collectedRows = [];
    for (const record of records) {
      for (const node of record.addedNodes) {
        collectChatRows(node, collectedRows);
      }
    }
    const rows = [...new Set(collectedRows)];
    const domMaxIndex = currentDomMaxIndex();
    for (const row of rows) {
      ingestChatRow(row, {
        batchRowCount: rows.length,
        domMaxIndex,
      });
    }
  });
  state.chatObserver.observe(chatRoot, { childList: true, subtree: true });
}

/** 高さを確保するときにチャット一覧へ付ける目印属性 */
const CHAT_FORCED_HEIGHT_ATTRIBUTE = "data-kick-scroll-new-forced-height";
/** 確保するチャット一覧の高さ (px)。行が十分描画される大きさ */
const CHAT_FORCED_HEIGHT_PX = 400;
/** チャット一覧の高さがこれ未満なら「潰れている」とみなす (px) */
const CHAT_COLLAPSED_HEIGHT_PX = 30;
/** 親要素の高さがこれ以上に戻ったら確保をやめる (px)。付け外しの往復防止に差を付ける */
const CHAT_RESTORE_PARENT_HEIGHT_PX = 60;
/** 高さ確保の直後に履歴の一括描画を流さない時間 (ミリ秒) */
const CHAT_HISTORY_SUPPRESS_MS = 1500;

/**
 * チャット一覧の高さが潰れていたら、CSS で高さを確保して行を描画させる。
 *
 * 狭くて低いウィンドウではチャットが映像の下に回り、リーダーボードや
 * 入力欄に場所を取られて一覧 (#chatroom-messages) の高さが 0 になる。
 * Kick の一覧は仮想リストで、見える高さの分だけ行を描画するため、
 * 高さ 0 では行が DOM に1件も作られず、コメントが流れてこなくなる
 * (2026-12-24 実測: 572x349 で rows 0、高さ強制で 23 行復活)。
 *
 * margin-bottom の負値で相殺するので、ページ全体の高さや入力欄の
 * 位置は変わらない。親要素の高さは確保中も自然な値のまま (実測 0) なので、
 * ウィンドウを大きくして親に高さが戻ったら確保をやめる判定に使える。
 */
function ensureChatListHeight() {
  const chatList = document.querySelector("#chatroom-messages");
  if (!chatList) return;

  if (!document.querySelector("#kick-scroll-new-chat-height-style")) {
    const styleElement = document.createElement("style");
    styleElement.id = "kick-scroll-new-chat-height-style";
    styleElement.textContent =
      `#chatroom-messages[${CHAT_FORCED_HEIGHT_ATTRIBUTE}] {` +
      ` height: ${CHAT_FORCED_HEIGHT_PX}px !important;` +
      ` min-height: ${CHAT_FORCED_HEIGHT_PX}px !important;` +
      ` margin-bottom: -${CHAT_FORCED_HEIGHT_PX}px !important; }`;
    document.head.appendChild(styleElement);
  }

  if (chatList.hasAttribute(CHAT_FORCED_HEIGHT_ATTRIBUTE)) {
    const parentHeight = chatList.parentElement?.clientHeight ?? 0;
    if (parentHeight >= CHAT_RESTORE_PARENT_HEIGHT_PX) {
      chatList.removeAttribute(CHAT_FORCED_HEIGHT_ATTRIBUTE);
    }
    return;
  }

  if (chatList.clientHeight < CHAT_COLLAPSED_HEIGHT_PX) {
    chatList.setAttribute(CHAT_FORCED_HEIGHT_ATTRIBUTE, "");
    // 確保直後に描画される過去の履歴を流さない
    state.suppressIngestUntil = Date.now() + CHAT_HISTORY_SUPPRESS_MS;
  }
}

// ---------------------------------------------------------------------------
// プレイヤーと Canvas の管理
// ---------------------------------------------------------------------------

/**
 * 動画要素が実際に見える状態かどうかを判定する。
 * Kick のプレイヤーには、透明なオーバーレイ層 (opacity: 0) の中にも
 * 動画要素が置かれている。ウィンドウ幅によってはそちらが本命より
 * 大きくなるため、面積だけで選ぶと透明な層に Canvas を付けてしまい、
 * コメントが描かれていても見えなくなる (2026-12-18 実測)。
 * 祖先までたどって、非表示・透明な層の中の動画を除外する。
 */
function isVideoVisible(videoElement) {
  let element = videoElement;
  while (element && element !== document.body) {
    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number.parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    element = element.parentElement;
  }
  return true;
}

/**
 * メインの動画要素を探す。
 * ページには小さいプレビュー動画や透明オーバーレイ内の動画も混ざるので、
 * 見えている動画だけを候補にし、本命の id (video-player) を優先する。
 * id が無い場合は、映像データを持っている (readyState >= 2) ものを優先し、
 * その中で表示面積が最大のものを本命とする。
 */
function findMainVideo() {
  const candidates = [];
  for (const video of document.querySelectorAll("video")) {
    if (video.clientWidth < 200) continue;
    if (!isVideoVisible(video)) continue;
    candidates.push(video);
  }
  if (candidates.length === 0) return null;

  const byAreaDescending = (first, second) =>
    second.clientWidth * second.clientHeight -
    first.clientWidth * first.clientHeight;

  const namedPlayer = candidates
    .filter((video) => video.id === "video-player")
    .sort(byAreaDescending);
  if (namedPlayer.length > 0) return namedPlayer[0];

  const withVideoData = candidates
    .filter((video) => video.readyState >= 2)
    .sort(byAreaDescending);
  if (withVideoData.length > 0) return withVideoData[0];

  return candidates.sort(byAreaDescending)[0];
}

/** Canvas を動画の親要素へ差し込み、動画の表示位置にぴったり重ねる */
function attachCanvasToVideo(video) {
  const parent = video.parentElement;
  if (!parent) return;
  if (!state.canvas) {
    state.canvas = document.createElement("canvas");
    state.canvasContext = state.canvas.getContext("2d");
    state.canvas.style.position = "absolute";
    state.canvas.style.pointerEvents = "none";
    state.canvas.style.zIndex = "5";
  }
  if (state.canvas.parentElement !== parent) {
    parent.appendChild(state.canvas);
  }
  state.videoElement = video;
  syncCanvasGeometry();
  watchVideoResize(video);
}

/** 動画要素の大きさ変化を ResizeObserver で追う */
function watchVideoResize(video) {
  if (state.resizeObserver && state.resizeObservedVideo === video) return;
  state.resizeObserver?.disconnect();
  state.resizeObserver = new ResizeObserver(() => syncCanvasGeometry());
  state.resizeObservedVideo = video;
  state.resizeObserver.observe(video);
}

/**
 * Canvas の位置・大きさを動画に合わせ、バッキングストアを再計算する。
 * 内部幅は設定の上限 (0 = 無制限) と devicePixelRatio で決める。
 */
function syncCanvasGeometry() {
  const video = state.videoElement;
  if (!video || !state.canvas) return;
  const cssWidth = video.clientWidth;
  const cssHeight = video.clientHeight;
  if (cssWidth <= 0 || cssHeight <= 0) return;

  let scale = window.devicePixelRatio || 1;
  if (settings.canvasMaxWidth > 0) {
    const maxScale = settings.canvasMaxWidth / cssWidth;
    scale = Math.min(scale, Math.max(0.1, maxScale));
  }
  const backingWidth = Math.max(1, Math.round(cssWidth * scale));
  const backingHeight = Math.max(1, Math.round(cssHeight * scale));
  const left = `${video.offsetLeft}px`;
  const top = `${video.offsetTop}px`;
  const width = `${cssWidth}px`;
  const height = `${cssHeight}px`;
  const geometryUnchanged =
    state.canvasCssWidth === cssWidth &&
    state.canvasCssHeight === cssHeight &&
    state.canvas.width === backingWidth &&
    state.canvas.height === backingHeight &&
    state.canvas.style.left === left &&
    state.canvas.style.top === top &&
    state.canvas.style.width === width &&
    state.canvas.style.height === height;
  if (geometryUnchanged) return;

  state.canvas.style.left = left;
  state.canvas.style.top = top;
  state.canvas.style.width = width;
  state.canvas.style.height = height;

  const sizeChanged =
    state.canvas.width !== backingWidth ||
    state.canvas.height !== backingHeight;
  state.canvasCssWidth = cssWidth;
  state.canvasCssHeight = cssHeight;
  state.canvasScale = backingWidth / cssWidth;
  if (sizeChanged) {
    state.canvas.width = backingWidth;
    state.canvas.height = backingHeight;
    // スプライトは解像度依存なので作り直す
    for (const comment of [...state.pendingComments, ...state.activeComments]) {
      comment.spriteDirty = true;
    }
  }
  state.canvasContext.setTransform(
    state.canvasScale,
    0,
    0,
    state.canvasScale,
    0,
    0,
  );
}

/** プレイヤーが見つからなければ探し、Canvas が外れていれば付け直す */
function ensureOverlay() {
  const video = findMainVideo();
  if (!video) return;
  if (video !== state.videoElement || !state.canvas?.isConnected) {
    attachCanvasToVideo(video);
  } else {
    syncCanvasGeometry();
  }
}

// ---------------------------------------------------------------------------
// ウォッチドッグ (SPA 遷移と DOM の作り直しへの追随)
// ---------------------------------------------------------------------------

/**
 * 1秒ごとにページの状態を確認する。
 * - URL が変わっていたら (SPA 遷移) 監視と Canvas を新しいページに合わせる
 * - プレイヤーやチャット欄が作り直されていたら付け直す
 * - チャット一覧の高さが潰れていたら確保し、戻ったら解除する
 */
function runWatchdog() {
  if (location.href !== state.currentUrl) {
    state.currentUrl = location.href;
    clearAllComments();
    state.chatObserver?.disconnect();
    state.chatRoot = null;
    state.videoElement = null;
  }
  ensureOverlay();
  observeChat();
  ensureChatListHeight();
}

// ---------------------------------------------------------------------------
// 設定パネル
// ---------------------------------------------------------------------------

/** 設定パネルの項目定義 (表示順 = この並び) */
const SETTING_FIELDS = [
  { key: "fontSize", label: "フォントサイズ", type: "number", step: "1" },
  { key: "fontFamily", label: "フォント名", type: "text" },
  { key: "opacity", label: "透過度 (0〜1)", type: "number", step: "0.05" },
  { key: "durationSec", label: "横切る時間 (秒)", type: "number", step: "0.1" },
  { key: "outlineWidth", label: "縁取りの太さ", type: "number", step: "0.5" },
  { key: "textColor", label: "文字色", type: "text" },
  { key: "outlineColor", label: "縁取り色", type: "text" },
  {
    key: "imageScale",
    label: "画像の大きさ (倍率)",
    type: "number",
    step: "0.1",
  },
  {
    key: "canvasMaxWidth",
    label: "Canvas最大幅 (0=無制限)",
    type: "number",
    step: "50",
  },
  { key: "laneCount", label: "レーン数 (空欄=自動)", type: "text" },
  {
    key: "laneMode",
    label: "レーン配置モード",
    type: "select",
    options: [
      { value: "top", label: "上から優先" },
      { value: "spread", label: "均等にばらける" },
      { value: "sequential", label: "上から順番" },
    ],
  },
  {
    key: "overflowMode",
    label: "レーンが埋まっているとき",
    type: "select",
    options: [
      { value: "wait", label: "空くまで待つ" },
      { value: "overlap", label: "重ねて流す" },
      { value: "drop", label: "捨てる" },
    ],
  },
  {
    key: "overflowGraceSec",
    label: "捨てる／重ねるまでの猶予 (秒)",
    type: "number",
    step: "0.5",
  },
  { key: "showImages", label: "画像 (エモート) を表示", type: "checkbox" },
  { key: "animateStamps", label: "動くスタンプを動かす", type: "checkbox" },
];

let settingsPanel = null;
const settingsInputs = new Map();

/** 設定パネルを組み立てる (開閉は表示切り替えで使い回す) */
function buildSettingsPanel() {
  settingsInputs.clear();
  const panel = document.createElement("div");
  panel.style.cssText = [
    "position:fixed",
    "top:64px",
    "right:16px",
    "z-index:2147483647",
    "background:#1f2428",
    "color:#e8ecef",
    "border:1px solid #3a4249",
    "border-radius:10px",
    "padding:14px 16px",
    "font:13px/1.5 sans-serif",
    "width:300px",
    "box-shadow:0 8px 28px rgba(0,0,0,0.5)",
  ].join(";");

  const title = document.createElement("div");
  title.textContent = "コメントスクロール設定（新規版）";
  title.style.cssText = "font-weight:bold;margin-bottom:10px;font-size:14px";
  panel.appendChild(title);

  for (const field of SETTING_FIELDS) {
    const row = document.createElement("label");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 0";
    const caption = document.createElement("span");
    caption.textContent = field.label;
    row.appendChild(caption);
    let input;
    if (field.type === "select") {
      input = document.createElement("select");
      for (const option of field.options) {
        const optionElement = document.createElement("option");
        optionElement.value = option.value;
        optionElement.textContent = option.label;
        input.appendChild(optionElement);
      }
    } else {
      input = document.createElement("input");
      input.type = field.type;
      if (field.step) input.step = field.step;
    }
    if (field.type !== "checkbox") {
      input.style.cssText =
        "width:110px;background:#12161a;color:#e8ecef;border:1px solid #3a4249;border-radius:6px;padding:4px 6px;text-align:right";
    }
    row.appendChild(input);
    settingsInputs.set(field.key, input);
    panel.appendChild(row);
  }

  const buttonRow = document.createElement("div");
  buttonRow.style.cssText =
    "display:flex;gap:8px;justify-content:flex-end;margin-top:12px";
  const makeButton = (label, onClick) => {
    const button = document.createElement("button");
    button.textContent = label;
    button.style.cssText =
      "background:#2c343b;color:#e8ecef;border:1px solid #3a4249;border-radius:6px;padding:5px 10px;cursor:pointer";
    button.addEventListener("click", onClick);
    buttonRow.appendChild(button);
  };
  makeButton("初期値に戻す", () => fillSettingsForm(DEFAULT_SETTINGS));
  makeButton("閉じる", () => toggleSettingsPanel(false));
  makeButton("保存して適用", () => {
    readSettingsForm();
    saveSettings();
    applySettings();
    toggleSettingsPanel(false);
  });
  panel.appendChild(buttonRow);

  const note = document.createElement("div");
  note.textContent =
    "Alt+Shift+K でも開閉できます。適用すると表示中のコメントは消えます。";
  note.style.cssText = "margin-top:8px;font-size:11px;color:#9aa7b1";
  panel.appendChild(note);

  panel.style.display = "none";
  document.body.appendChild(panel);
  return panel;
}

/** フォームへ設定値を流し込む */
function fillSettingsForm(source) {
  for (const field of SETTING_FIELDS) {
    const input = settingsInputs.get(field.key);
    if (!input) continue;
    if (field.type === "checkbox") input.checked = Boolean(source[field.key]);
    else input.value = String(source[field.key]);
  }
}

/** フォームの値を設定へ読み取る (数値項目は変換できない値を初期値で置き換える) */
function readSettingsForm() {
  for (const field of SETTING_FIELDS) {
    const input = settingsInputs.get(field.key);
    if (!input) continue;
    if (field.type === "checkbox") {
      settings[field.key] = input.checked;
    } else if (field.type === "select") {
      settings[field.key] = input.value;
    } else if (field.type === "number") {
      const value = Number.parseFloat(input.value);
      settings[field.key] = Number.isFinite(value)
        ? value
        : DEFAULT_SETTINGS[field.key];
    } else {
      settings[field.key] = input.value;
    }
  }
  normalizeSettings();
}

/** 設定を画面へ反映する (表示中のコメントは作り直しになるので消す) */
function applySettings() {
  state.sequentialNextLaneIndex = 0;
  clearAllComments();
  textWidthCache.clear();
  syncCanvasGeometry();
}

/** 設定パネルの開閉。引数なしならトグル */
function toggleSettingsPanel(forceState) {
  if (!settingsPanel?.isConnected) settingsPanel = buildSettingsPanel();
  const willShow =
    forceState !== undefined
      ? forceState
      : settingsPanel.style.display === "none";
  if (willShow) fillSettingsForm(settings);
  settingsPanel.style.display = willShow ? "block" : "none";
}

// ---------------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------------

loadSettings();

GM_registerMenuCommand("コメントスクロール設定を開く", () =>
  toggleSettingsPanel(true),
);
GM_registerMenuCommand("コメント表示をリセット", () => clearAllComments());

document.addEventListener("keydown", (event) => {
  if (event.altKey && event.shiftKey && event.code === "KeyK") {
    event.preventDefault();
    toggleSettingsPanel();
  }
});

ensureOverlay();
observeChat();
ensureChatListHeight();
setInterval(runWatchdog, 1000);
