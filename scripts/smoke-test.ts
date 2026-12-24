// 音声処理とプロンプト生成の検証スモークテスト。
// 実行: npx tsx scripts/smoke-test.ts
import { decodeWav, parseWavHeader, decodeBlock } from "../src/lib/audio/wav";
import { decimationFactor, encodeMp3 } from "../src/lib/audio/mp3";
import { LowPassFilter, PauseFinder } from "../src/lib/audio/speech";
import { buildCopyPrompt, DEFAULT_PROMPT_CONFIG, emptyFacts } from "../src/lib/prompt";
import { unverified } from "../src/lib/grounding";
import { parseTimestamp } from "../src/lib/timecode";
import { wrapJapanese } from "../src/lib/video/wrap";
import { DEFAULT_SETTINGS, loadSettings, portableSettings, saveSettings } from "../src/lib/settings";
import {
  __testAnswerFrom,
  __testIsDailyQuota,
  __testRetryDelayMs,
  __testExtractJson,
  isPreviewModel,
  listModels,
  pickDefaultModel,
  snapChapters,
  transcriptToText,
} from "../src/lib/gemini";
import { buildInsights, digestForPrompt, normalizeWord } from "../src/lib/insights";
import { hitToClip, normalize, searchEpisodes } from "../src/lib/search";
import { __testNormalizeClips, __testNormalizeTopics, __testThrowForStatus, reasonFrom } from "../src/lib/gemini";
import { castLine, parseCast, withCast } from "../src/lib/cast";
import { formatChapters, parseChapters } from "../src/lib/chapters";
import { backupFileName, buildBackup, parseBackup, unsavedSince } from "../src/lib/backup";
import { suggestTopics } from "../src/lib/gemini";
import { clearPlan, loadPlan, planAsText, savePlan } from "../src/lib/plan";

const SR = 44100;
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function rmsDb(ch: Float32Array, from = 0, to = ch.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += ch[i] * ch[i];
  return 20 * Math.log10(Math.sqrt(sum / (to - from)) + 1e-12);
}

function makeWav(bits: 16 | 24 | 32, float: boolean, channels: number, seconds = 2): ArrayBuffer {
  const frames = SR * seconds;
  const bytesPerSample = bits / 8;
  const dataSize = frames * channels * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + dataSize, true); w(8, "WAVE");
  w(12, "fmt "); v.setUint32(16, 16, true);
  v.setUint16(20, float ? 3 : 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * channels * bytesPerSample, true);
  v.setUint16(32, channels * bytesPerSample, true);
  v.setUint16(34, bits, true);
  w(36, "data"); v.setUint32(40, dataSize, true);
  for (let i = 0; i < frames; i++) {
    const s = 0.25 * Math.sin((2 * Math.PI * 440 * i) / SR);
    for (let ch = 0; ch < channels; ch++) {
      const p = 44 + (i * channels + ch) * bytesPerSample;
      if (float) v.setFloat32(p, s, true);
      else if (bits === 16) v.setInt16(p, Math.round(s * 32767), true);
      else if (bits === 24) {
        const iv = Math.round(s * 8388607);
        v.setUint8(p, iv & 0xff); v.setUint8(p + 1, (iv >> 8) & 0xff); v.setUint8(p + 2, (iv >> 16) & 0xff);
      } else v.setInt32(p, Math.round(s * 2147483647), true);
    }
  }
  return buf;
}

(async () => {
  console.log("\n[1] WAVデコード + MP3エンコード(各ビット深度)");
  for (const [bits, float, ch] of [[16, false, 1], [16, false, 2], [24, false, 2], [32, true, 1]] as const) {
    const decoded = decodeWav(makeWav(bits, float, ch));
    const okMeta = decoded.sampleRate === SR && decoded.channels.length === ch && Math.abs(decoded.durationSec - 2) < 0.01;
    // デコード値が実際に正しいか(440Hz 振幅0.25 → RMS ≈ -15dB)
    const okValue = Math.abs(rmsDb(decoded.channels[0]) - 20 * Math.log10(0.25 / Math.SQRT2)) < 0.5;
    const mp3 = await encodeMp3(decoded.channels, SR, 96);
    check(`${bits}bit${float ? " float" : ""} ${ch}ch`, okMeta && okValue && mp3.byteLength > 5000,
      `mp3=${(mp3.byteLength / 1024).toFixed(0)}KB`);
  }

  console.log("\n[2] ブロック分割デコードが一括デコードと一致すること");
  {
    const buf = makeWav(16, false, 2, 3);
    const info = parseWavHeader(buf);
    const whole = decodeWav(buf);
    const blockFrames = SR; // 1秒ずつ
    const block = Array.from({ length: 2 }, () => new Float32Array(blockFrames));
    let maxDiff = 0;
    for (let start = 0; start < info.frameCount; start += blockFrames) {
      const n = Math.min(blockFrames, info.frameCount - start);
      const byteStart = info.dataOffset + start * info.bytesPerFrame;
      decodeBlock(buf.slice(byteStart, byteStart + n * info.bytesPerFrame), info, n, block);
      for (let c = 0; c < 2; c++)
        for (let i = 0; i < n; i++)
          maxDiff = Math.max(maxDiff, Math.abs(block[c][i] - whole.channels[c][start + i]));
    }
    check("ブロック分割でも同じ値", maxDiff === 0, `最大差 ${maxDiff}`);
  }

  console.log("\n[11] モデル一覧の絞り込みと優先順位");
  {
    const catalog = {
      models: [
        { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.5-flash-preview-05-20", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-pro", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-pro-image-preview", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/imagen-4.0", supportedGenerationMethods: ["generateContent"] },
        { name: "models/veo-3", supportedGenerationMethods: ["generateContent"] },
      ],
    };
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(catalog), { status: 200 })) as typeof fetch;
    const models = await listModels("dummy");
    globalThis.fetch = original;

    const ids = models.map((m) => m.id);
    check("音声に使えないモデルを除く", !ids.some((i) => /embedding|imagen|veo/.test(i)), ids.join(", "));
    check("最新の安定版 flash が先頭", pickDefaultModel(models) === "gemini-3.5-flash", `先頭 ${ids[0]}`);
    check("プレビュー版は安定版より後", ids.indexOf("gemini-3.5-flash-preview-05-20") > ids.indexOf("gemini-3.5-flash"));
    check("古い世代は後ろ", ids.indexOf("gemini-2.5-flash") > ids.indexOf("gemini-3.5-flash"));
    check("空の一覧でも落ちない", pickDefaultModel([]) === null);
    check("画像生成のモデルは一覧に出さない", !ids.some((i) => i.includes("image")), ids.join(", "));

    // 実際に起きた不具合: 新しい世代が試験版しか出ていない時期に、
    // 世代の新しさ(+100)が試験版の減点(-60)を上回り、
    // わざわざ詰まりやすいほうを既定にしていた
    const nextGen = {
      models: [
        { name: "models/gemini-4-flash-preview-11-20", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-4-flash-exp", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-flash-001", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-pro", supportedGenerationMethods: ["generateContent"] },
      ],
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(nextGen), { status: 200 })) as typeof fetch;
    const nextModels = await listModels("dummy");
    globalThis.fetch = original;
    const nextIds = nextModels.map((m) => m.id);

    check("世代が新しくても試験版は選ばない",
      pickDefaultModel(nextModels) === "gemini-3-flash", `選ばれた ${nextIds[0]}`);
    check("試験版はすべて安定版より後",
      Math.min(...nextIds.map((i, k) => (isPreviewModel(i) ? k : 99))) >
        Math.max(...nextIds.map((i, k) => (isPreviewModel(i) ? -1 : k))),
      nextIds.join(" > "));
    check("番号付きの正式版を試験版扱いしない",
      !isPreviewModel("gemini-3-flash-001") &&
        nextIds.indexOf("gemini-3-flash-001") < nextIds.indexOf("gemini-4-flash-exp"),
      `-001 は ${nextIds.indexOf("gemini-3-flash-001")} 番目`);

    check("試験版の見分け",
      isPreviewModel("gemini-4-flash-preview-11-20") &&
        isPreviewModel("gemini-4-flash-exp") &&
        isPreviewModel("gemini-2-flash-thinking-exp-1219") &&
        !isPreviewModel("gemini-3-flash") &&
        !isPreviewModel("gemini-3-flash-001") &&
        !isPreviewModel("gemini-3-pro"));
  }

  console.log("\n[12] 見出し・字幕の折り返しと禁則処理");
  {
    // measureText を全角1文字=1単位とみなす簡易実装で代用する
    const ctx = { measureText: (t: string) => ({ width: [...t].length }) } as CanvasRenderingContext2D;
    const lines = wrapJapanese(ctx, "AIに任せられる仕事、まだ無理な仕事。", 8);
    check("指定幅で折り返す", lines.every((l) => [...l].length <= 8), lines.join(" / "));
    check("全文が保たれる", lines.join("") === "AIに任せられる仕事、まだ無理な仕事。");
    check("行頭に句読点が来ない", lines.every((l) => !"、。".includes(l[0])), lines.join(" / "));

    const withBreaks = wrapJapanese(ctx, "一行目\n二行目", 20);
    check("改行を尊重する", withBreaks.length === 2 && withBreaks[0] === "一行目");
    check("空文字でも落ちない", wrapJapanese(ctx, "", 10).length === 0);
  }

  console.log("\n[13] 話の切り替わり検出");
  {
    // 3秒 声 / 1.5秒 無音 / 3秒 声 / 0.2秒 無音(短いので候補にしない) / 2秒 声
    const total = SR * 10;
    const make = (noise: number) => {
      const ch = new Float32Array(total);
      const voiced = (t: number) => t < 3 || (t >= 4.5 && t < 7.5) || t >= 7.7;
      for (let i = 0; i < total; i++) ch[i] = (voiced(i / SR) ? 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR) : 0) + (Math.random() - 0.5) * noise;
      return ch;
    };
    const find = (ch: Float32Array, block: number) => {
      const finder = new PauseFinder(SR);
      for (let i = 0; i < ch.length; i += block) { const part = ch.subarray(i, i + block); finder.push(part, part.length); }
      return finder.result();
    };
    for (const [name, noise] of [["静かな部屋", 0.0005], ["ざわつく部屋", 0.02], ["完全な無音", 0]] as const) {
      const ch = make(noise), found = find(ch, SR);
      check(`${name}: 長い沈黙の後だけを候補にする`, found.length === 1 && Math.abs(found[0] - 4.5) < 0.05, `${found.map((v) => v.toFixed(2)).join(", ")} 秒 (期待 4.50)`);
      check(`${name}: 読む単位を変えても同じ`, JSON.stringify(find(ch, 777)) === JSON.stringify(found));
    }
    check("全編無音でも落ちない", find(new Float32Array(SR), 100).length === 0);
    check("10サンプルでも落ちない", find(new Float32Array(10), 10).length === 0);
    const many = new Float32Array(SR * 200);
    for (let i = 0; i < many.length; i++) many[i] = (i / SR) % 2 < 1.2 ? 0.2 * Math.sin(i / 9) : 0;
    const picked = find(many, SR);
    check("候補は60件まで・時刻順", picked.length === 60 && picked.every((v, i) => !i || v > picked[i - 1]), `${picked.length}件`);
  }

  console.log("\n[14] チャプター時刻の吸着");
  {
    const pauses = [0, 62.4, 185.1, 402.8];
    const r = snapChapters(
      [
        { time: "00:00", label: "オープニング" },
        { time: "01:08", label: "本題" },       // 68秒 → 62.4秒へ寄る
        { time: "03:00", label: "話題転換" },   // 180秒 → 185.1秒へ寄る
        { time: "09:00", label: "遠い" },       // 540秒 → 候補まで137秒あるので動かさない
      ],
      pauses,
    );
    const times = r.chapters.map((c) => c.time);
    check("冒頭は動かさない", times[0] === "00:00");
    check("近い候補へ寄せる", times[1] === "01:02" && times[2] === "03:05", times.join(" / "));
    check("遠い時刻は動かさない", times[3] === "09:00", times[3]);
    check("補正件数を報告する", r.movedCount === 2, `${r.movedCount}件`);
    check("候補が無ければそのまま", snapChapters([{ time: "01:08", label: "x" }], []).movedCount === 0);
    check("読めない時刻は素通し", snapChapters([{ time: "??", label: "x" }], pauses).chapters[0].time === "??");
  }

  console.log("\n[15] 書き起こしの整形");
  {
    const text = transcriptToText([
      { time: "00:00", speaker: "たかやま", text: "はじめます。" },
      { time: "00:12", speaker: "", text: "本題です。" },
    ]);
    check("時刻と話者が付く", text.includes("00:00 たかやま") && text.includes("はじめます。"));
    check("話者が空なら時刻だけ", text.includes("00:12\n本題です。"), JSON.stringify(text.slice(-20)));
  }

  console.log("\n[17] タイトル・概要欄の依頼文");
  {
    const facts = { facts: ["たかやまは18歳で上京した", "「泣いても笑っても最後だ」と話した"], topics: [{ time: "00:00", label: "上京の話" }], summary: "上京の思い出" };
    const p = buildCopyPrompt({ ...DEFAULT_PROMPT_CONFIG, showName: "ブリッジラジオ", showContext: "テスト番組", bannedWords: "超, 神回", glossary: "ネギ塩" }, facts);
    for (const word of ["番組名: ブリッジラジオ", "テスト番組", "超 / 神回", "ネギ塩", "18歳で上京", "00:00 上京の話", "上京の思い出"]) check(`依頼文に入る: ${word}`, p.includes(word));
    check("事実だけを根拠にすると伝える", p.includes("これだけを根拠にする"));
    check("定型文はAIに任せない", !buildCopyPrompt({ ...DEFAULT_PROMPT_CONFIG, fixedFooter: "お便りはこちら" }, facts).includes("お便り"));
    check("出演者は設定の話者より優先", buildCopyPrompt({ ...DEFAULT_PROMPT_CONFIG, speakers: "いつもの" }, facts, { cast: "ゲスト山田" }).includes("今回の出演者: ゲスト山田"));
    const recent = buildCopyPrompt(DEFAULT_PROMPT_CONFIG, facts, { previousTitles: ["#12 前回の話"] });
    check("過去回のタイトルが入る", recent.includes("#12 前回の話") && recent.includes("根拠にはしない"));
    check("過去回が無ければ触れない", !p.includes("直近のタイトル"));
    check("事実が無ければ音声を根拠にする", buildCopyPrompt(DEFAULT_PROMPT_CONFIG, emptyFacts).includes("添付の音声"));
  }

  console.log("\n[18] 話題の流れと、確認できない表現");
  {
    const topics = __testNormalizeTopics([{ time: "05:00", label: "本題" }, { time: "00:08", label: "導入" }, { time: "??", label: "x" }, { time: "99:00", label: "長さの外" }, { time: "05:04", label: "近すぎ" }, { time: "06:00", label: "" }], 600);
    check("時刻順・読めない行と長さの外を落とす", JSON.stringify(topics) === JSON.stringify([{ time: "00:00", label: "導入" }, { time: "05:00", label: "本題" }]), JSON.stringify(topics));
    check("配列でなくても落ちない", __testNormalizeTopics("x", 600).length === 0);
    const evidence = ["たかやまは18歳で上京し、家賃は3万5千円だった", "「泣いても笑っても最後だ」と話した", "Suicaを初めて使った", "動画の再生は1,200回"];
    check("事実どおりなら何も出ない", unverified(["18歳の上京", "「泣いても笑っても最後だ」。Suicaと1200回の話"], evidence).length === 0, unverified(["18歳の上京", "「泣いても笑っても最後だ」。Suicaと1200回の話"], evidence).join());
    check("無い数字を拾う", unverified(["25歳の上京"], evidence).join() === "25歳");
    check("言っていない引用を拾う", unverified(["「東京なんて大嫌いだった」と語る"], evidence).length === 1);
    check("無い英字の固有名詞を拾う", unverified(["PayPayに驚く"], evidence).join() === "PayPay");
    check("1桁でも金額と年数は拾う", unverified(["家賃8万円で5年間"], evidence).join() === "8万,5年", unverified(["家賃8万円で5年間"], evidence));
    check("漢数字も同じ数として比べる", unverified(["十八歳の上京。三十年前"], evidence).join() === "三十年", unverified(["十八歳の上京。三十年前"], evidence));
    check("ふつうの言い回しは拾わない", unverified(["この一年を二人で十分に振り返る。三代目の1人と、2回の失敗"], evidence).length === 0, unverified(["この一年を二人で十分に振り返る。三代目の1人と、2回の失敗"], evidence));
    check("聴きどころの数え方は拾わない", unverified(["3つの聴きどころ。「上京」の話"], evidence).length === 0);
    check("根拠が無ければ判定しない", unverified(["25歳"], []).length === 0);
  }

  console.log("\n[21] AI に聴かせる音声の速い経路");
  {
    check("44.1kHz は半分に間引く", decimationFactor(44100) === 2, `${44100 / decimationFactor(44100)}Hz`);
    check("48kHz は1/3に間引く", decimationFactor(48000) === 3, `${48000 / decimationFactor(48000)}Hz`);
    check("32kHz は半分に間引く", decimationFactor(32000) === 2, `${32000 / decimationFactor(32000)}Hz`);
    check("22.05kHz はそのまま", decimationFactor(22050) === 1);
    check("16kHz はそのまま", decimationFactor(16000) === 1);
    check("8kHz はそのまま(これ以上落とさない)", decimationFactor(8000) === 1);
    // 割り切れない変な値でも壊れない
    check("半端な周波数はそのまま", decimationFactor(37800) === 1);
    check("行き先は MPEG-2 が受け付ける値だけ",
      [44100, 48000, 32000, 22050, 16000, 8000, 37800]
        .every((r) => { const o = r / decimationFactor(r);
          return decimationFactor(r) === 1 || [16000, 22050, 24000, 32000].includes(o); }));

    // 折り返し防止のローパス。間引いたあとに化けて残る高い音を落とせているか
    const sr = 44100;
    const tone = (hz: number) => {
      const n = sr; // 1秒
      const ch = new Float32Array(n);
      for (let i = 0; i < n; i++) ch[i] = Math.sin((2 * Math.PI * hz * i) / sr);
      // ワーカーと同じ3段重ね
      for (let k = 0; k < 3; k++) new LowPassFilter(sr, 1, 22050 * 0.4).process([ch], n);
      // 立ち上がりを避けて後半だけ測る
      let sum = 0;
      for (let i = n / 2; i < n; i++) sum += ch[i] * ch[i];
      return Math.sqrt(sum / (n / 2));
    };
    const db = (v: number, ref: number) => 20 * Math.log10(v / ref);
    const pass = tone(1000);
    const voice = tone(6000);
    const edge = tone(12000); // 新しいナイキスト(11.025kHz)のすぐ上。ここが折り返す
    const high = tone(18000);
    check("声の帯域は通す(1kHz)", pass > 0.6, pass.toFixed(3));
    check("子音の帯域も残る(6kHz)", db(voice, pass) > -8, `${db(voice, pass).toFixed(1)}dB`);
    check("折り返す帯域を落とす(12kHz)", db(edge, pass) < -24, `${db(edge, pass).toFixed(1)}dB`);
    check("さらに上も落とす(18kHz)", db(high, pass) < -40, `${db(high, pass).toFixed(1)}dB`);
  }

  console.log("\n[23] これまでの傾向");
  {
    const DAY = 86400000;
    const now = Date.UTC(2026, 7, 3);
    // 7日おきに10回。話題を意図的に散らす
    const ep = (i: number, opts: {
      keywords?: string[]; hashtags?: string[]; title?: string; titles?: string[];
      minutes?: number; chapters?: number; gapDays?: number;
    } = {}) => ({
      id: `e${i}`,
      // i=0 が最古。7日おき
      createdAt: now - (10 - i) * 7 * DAY,
      fileName: `ep${i}.wav`,
      durationSec: (opts.minutes ?? 30) * 60,
      removedSec: 0,
      chosenTitle: opts.title ?? `第${i}回`,
      meta: {
        titles: opts.titles ?? [opts.title ?? `第${i}回`, "別案", "もう1案"],
        description: "",
        showNotes: "",
        chapters: Array.from({ length: opts.chapters ?? 4 }, (_, k) => ({ time: "00:00", label: `話題${k}` })),
        hashtags: opts.hashtags ?? [],
        transcriptSummary: `${i}回目の要約`,
        keywords: opts.keywords ?? [],
        imageQuote: "",
      },
    });

    const eps = [
      ep(1, { keywords: ["ねぎ塩", "ラーメン"] }),
      ep(2, { keywords: ["ねぎ塩", "餃子"] }),
      ep(3, { keywords: ["ラーメン", "旅行"] }),
      ep(4, { keywords: ["旅行"] }),
      ep(5, { keywords: ["映画"] }),
      ep(6, { keywords: ["映画", "音楽"], minutes: 40 }),
      ep(7, { keywords: ["音楽"], minutes: 40 }),
      ep(8, { keywords: ["音楽", "ジャガイモ"], minutes: 40 }),
      ep(9, { keywords: ["ジャガイモ"], minutes: 40 }),
      ep(10, { keywords: ["カメラ"], hashtags: ["#カメラ"], minutes: 40 }),
    ] as unknown as Parameters<typeof buildInsights>[0];

    const ins = buildInsights(eps, now);
    check("回数を数える", ins.count === 10, `${ins.count}回`);
    check("投稿間隔の中央値", ins.medianGapDays === 7, `${ins.medianGapDays}日`);
    check("最後の回からの日数", ins.daysSinceLast === 0, `${ins.daysSinceLast}日`);
    // 30分が5回、40分が5回 → 中央値は 35
    check("長さの中央値", ins.medianMinutes === 35, `${ins.medianMinutes}分`);
    check("直近が長くなっているのを拾う", ins.minutesTrend === 10, `${ins.minutesTrend}分`);
    check("1回あたりの話題数", ins.medianChapters === 4, `${ins.medianChapters}個`);

    const top = ins.topTopics.map((t) => t.word);
    check("2回以上の語だけを「よく扱う」に入れる",
      top.includes("音楽") && top.includes("ねぎ塩") && !top.includes("カメラ"), top.join(","));
    check("回数の多い語が先頭", ins.topTopics[0].word === "音楽",
      `${ins.topTopics[0].word}(${ins.topTopics[0].episodes}回)`);

    // 「最近出てきた」は直近5回で初めて出た語だけ。
    // 「最後に出たのが直近」にすると昔からある語まで入り、上の一覧と丸かぶりになる
    const rising = ins.risingTopics.map((t) => t.word);
    // 音楽は6回目が初出(=4回前)なので「最近出てきて、いま伸びている」で正しい。
    // 映画は5回目が初出(=5回前)なので入らない
    check("直近で初めて出た語を「最近出てきた」に入れる",
      rising.includes("カメラ") && rising.includes("ジャガイモ") && rising.includes("音楽"),
      rising.join(","));
    check("直近5回より前から出ている語は入れない",
      !rising.includes("映画") && !rising.includes("ねぎ塩"), rising.join(","));

    const dormant = ins.dormantTopics.map((t) => t.word);
    check("しばらく触れていない語を拾う",
      dormant.includes("ねぎ塩") && dormant.includes("ラーメン"), dormant.join(","));
    check("直近に出た語は「触れていない」に入れない",
      !dormant.includes("音楽") && !dormant.includes("ジャガイモ"), dormant.join(","));

    // ハッシュタグとキーワードは同じ語として数える
    const same = buildInsights([
      ep(1, { keywords: ["カメラ"] }),
      ep(2, { hashtags: ["#カメラ"] }),
    ] as unknown as Parameters<typeof buildInsights>[0], now);
    check("# 付きと素の語を同じものとして数える",
      same.topTopics.length === 1 && same.topTopics[0].episodes === 2,
      same.topTopics.map((t) => `${t.word}:${t.episodes}`).join(","));
    check("語のならし", normalizeWord("＃ＡＢＣ ") === "abc", normalizeWord("＃ＡＢＣ "));
    check("1文字の語は数えない",
      buildInsights([ep(1, { keywords: ["回", "ねぎ塩"] })] as never, now).count === 1 &&
      !buildInsights([ep(1, { keywords: ["回"] }), ep(2, { keywords: ["回"] })] as never, now)
        .topTopics.some((t) => t.word === "回"));

    // 第1案の採用率
    const picks = buildInsights([
      ep(1, { title: "A", titles: ["A", "B", "C"] }),
      ep(2, { title: "B", titles: ["A", "B", "C"] }),
      ep(3, { title: "A", titles: ["A", "B", "C"] }),
      ep(4, { title: "C", titles: ["A", "B", "C"] }),
    ] as never, now);
    check("第1案の採用率", picks.firstPickRate === 0.5, `${picks.firstPickRate}`);

    const q = buildInsights([
      ep(1, { title: "これは何だろう" }),
      ep(2, { title: "ねぎ塩とは" }),
      ep(3, { title: "言い切る回" }),
      ep(4, { title: "終わりの話" }),
    ] as never, now);
    check("問いかけ型のタイトルの割合", q.questionRate === 0.5, `${q.questionRate}`);

    // 履歴が少なくても落ちない
    const one = buildInsights([ep(1, {})] as never, now);
    check("1回だけでも落ちない", one.count === 1 && one.medianGapDays === null && one.minutesTrend === null);
    const none = buildInsights([], now);
    check("履歴ゼロでも落ちない", none.count === 0 && none.topTopics.length === 0);

    // AI に渡す抜粋。音声も書き起こし本文も入らないこと
    const digest = digestForPrompt(eps as never, 3);
    check("抜粋は新しい順", digest.indexOf("第10回") < digest.indexOf("第9回"));
    check("抜粋は指定した件数まで", digest.split("\n- ").length === 3, `${digest.split("\n- ").length}件`);
    check("抜粋に日付が入る", /2026\/\d\d\/\d\d/.test(digest));
    check("抜粋に要約と流れが入る",
      digest.includes("要約:") && digest.includes("流れ:"));
  }

  console.log("\n[24] 過去回の横断検索");
  {
    const ep = (i: number, opts: {
      title?: string; transcript?: { time: string; speaker: string; text: string }[];
      chapters?: string[]; summary?: string; audio?: boolean;
    } = {}) => ({
      id: `s${i}`,
      createdAt: Date.UTC(2026, 6, i),
      fileName: `ep${i}.wav`,
      durationSec: 1800,
      removedSec: 0,
      chosenTitle: opts.title ?? `第${i}回`,
      audio: opts.audio ? ({ size: 100 } as Blob) : undefined,
      transcript: opts.transcript,
      meta: {
        titles: [opts.title ?? `第${i}回`],
        description: "",
        showNotes: "",
        chapters: (opts.chapters ?? []).map((label, k) => ({ time: `0${k}:00`, label })),
        hashtags: [],
        transcriptSummary: opts.summary ?? "",
        keywords: [],
        imageQuote: "",
      },
    });

    const eps = [
      ep(1, {
        title: "ねぎ塩の回",
        audio: true,
        transcript: [
          { time: "01:20", speaker: "たかやま", text: "ねぎ塩は万能だと思うんですよ。" },
          { time: "05:40", speaker: "にし", text: "ジャガイモを入れると全部壊れます。" },
          { time: "09:00", speaker: "たかやま", text: "関係ない雑談です。" },
        ],
      }),
      ep(5, {
        title: "旅行の回",
        transcript: [{ time: "02:00", speaker: "にし", text: "ネギシオの話はもういいです。" }],
      }),
      // 書き起こしが無い回。タイトルとチャプターと要約だけ
      ep(9, { title: "カメラの回", chapters: ["ジャガイモ談義"], summary: "写真の話をした回。" }),
    ] as unknown as Parameters<typeof searchEpisodes>[0];

    const r = searchEpisodes(eps, "ねぎ塩");
    check("書き起こしから場面を引く", r.hits.length === 1, `${r.hits.length}件`);
    check("時刻が付く", r.hits[0].atSec === 80, `${r.hits[0].atSec}秒`);
    check("音声の有無が分かる", r.hits[0].hasAudio === true);
    check("検索できる回数を返す", r.searchableEpisodes === 2 && r.totalEpisodes === 3,
      `${r.searchableEpisodes}/${r.totalEpisodes}`);

    // カタカナ⇔ひらがなは畳める。ただし漢字とかなは別物のまま
    // (「ネギシオ」と「ねぎ塩」を繋ぐには読みの辞書が要る)
    const kana = searchEpisodes(eps, "ねぎしお");
    check("カタカナをひらがなとして引ける",
      kana.hits.length === 1 && kana.hits[0].text.includes("ネギシオ"),
      kana.hits.map((h) => h.text).join(" / "));
    check("漢字とかなは別物のまま(既知の限界)",
      !r.hits.some((h) => h.text.includes("ネギシオ")));

    // 複数の回にまたがる語で並び順を見る
    const c = searchEpisodes(eps, "ジャガイモ");
    check("複数の回から拾う", c.hits.length === 2, `${c.hits.length}件`);
    check("新しい回から並ぶ", c.hits[0].episodeTitle === "カメラの回",
      c.hits.map((h) => h.episodeTitle).join(" / "));
    const where = c.hits.map((h) => `${h.episodeTitle}:${h.where}`);
    check("書き起こしが無い回はチャプターから拾う",
      where.includes("カメラの回:chapter"), where.join(" / "));
    check("書き起こしがある回は書き起こしを優先",
      where.includes("ねぎ塩の回:transcript"), where.join(" / "));
    check("音声が消えている回も出す(位置は分かる)",
      c.hits.some((h) => !h.hasAudio));

    check("タイトルからも引ける",
      searchEpisodes(eps, "カメラ").hits.some((h) => h.where === "title"));
    check("要約からも引ける",
      searchEpisodes(eps, "写真").hits.some((h) => h.where === "notes"));

    // 複数語は AND
    check("複数語はすべて含む文だけ",
      searchEpisodes(eps, "ジャガイモ 全部").hits.filter((h) => h.where === "transcript").length === 1);
    check("片方しか無い文は出さない",
      searchEpisodes(eps, "ねぎ塩 カメラ").hits.length === 0);
    check("空の検索は何も返さない", searchEpisodes(eps, "   ").hits.length === 0);
    check("見つからなければ空", searchEpisodes(eps, "存在しない語").hits.length === 0);

    check("全角と大文字を畳む", normalize("ＡＢＣ ａｂｃ") === "abcabc", normalize("ＡＢＣ ａｂｃ"));

    // 見つけた場面を切り抜き候補にする
    const clip = hitToClip(r.hits[0]);
    check("少し前から始める", clip.start === "01:17", clip.start);
    check("既定は40秒", clip.end === "01:57", `${clip.start}〜${clip.end}`);
    check("先頭が0秒でも負にならない",
      hitToClip({ ...r.hits[0], atSec: 1 }).start === "00:00");
    const long = hitToClip({ ...r.hits[0], text: "あ".repeat(60) });
    check("見出しは切り詰める", long.hook.length <= 25, `${long.hook.length}文字`);
  }

  console.log("\n[31] 次のお題(検索での裏取りと、決めたことの持ち回り)");
  {
    const original = globalThis.fetch;
    const calls: { body: string; hasSearch: boolean }[] = [];
    const answer = {
      patterns: ["傾向1"], gaps: ["穴1"],
      ideas: [{ title: "お題1", why: "理由", angles: ["切り口1"], hook: "引き", related: [] }],
    };
    const reply = (text: string, sources?: { uri: string; title: string }[]) =>
      new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text }] },
          ...(sources ? { groundingMetadata: { groundingChunks: sources.map((web) => ({ web })) } } : {}),
        }],
      }), { status: 200 });

    const install = (handler: (n: number, hasSearch: boolean) => Response) => {
      let n = 0;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const hasSearch = body.includes("google_search");
        calls.push({ body, hasSearch });
        return handler(++n, hasSearch);
      }) as unknown as typeof fetch;
    };

    const ask = (extra: Record<string, unknown> = {}) =>
      suggestTopics({
        apiKey: "k", model: "gemini-3-flash", digest: "過去回", stats: "傾向",
        config: { ...DEFAULT_PROMPT_CONFIG, audience: "30代前半の社会人" },
        onStatus: () => {}, ...extra,
      });

    // 検索つきで通る場合
    calls.length = 0;
    install(() => reply("```json\n" + JSON.stringify(answer) + "\n```",
      [{ uri: "https://example.com/a", title: "出典A" }]));
    const withSearch = await ask();
    check("既定で検索を使う", calls[0].hasSearch);
    check("聴き手をプロンプトに入れる", calls[0].body.includes("30代前半の社会人"));
    check("検索を使うときは JSON 強制を外す", !calls[0].body.includes("response_mime_type"));
    check("``` で囲まれていても読める", withSearch.ideas[0].title === "お題1");
    check("出典を返す", withSearch.sources?.length === 1 && withSearch.sources[0].title === "出典A");
    check("調べたと言える", withSearch.searched === true);

    // 検索が使えないキー/モデル → 黙って過去回だけに落とす
    calls.length = 0;
    install((n) => n === 1
      ? new Response(JSON.stringify({ error: { message: "Search tool is not supported" } }), { status: 400 })
      : reply(JSON.stringify(answer)));
    const fallback = await ask();
    check("検索が駄目なら落として出す", fallback.ideas.length === 1, `呼び出し ${calls.length} 回`);
    check("2回目は検索なし", calls.length === 2 && !calls[1].hasSearch);
    check("2回目は JSON を強制する", calls[1].body.includes("response_mime_type"));
    check("調べていないと分かる", !fallback.searched);

    // 出典が返らなければ「調べた」と言わない
    calls.length = 0;
    install(() => reply(JSON.stringify(answer)));
    const noSources = await ask();
    check("出典が無ければ調べたと言わない", !noSources.searched);

    // 検索を切ることもできる
    calls.length = 0;
    install(() => reply(JSON.stringify(answer)));
    await ask({ useSearch: false });
    check("切れば検索を使わない", !calls[0].hasSearch);

    // 400 以外は落とさずに伝える(混雑などは待つべき)
    calls.length = 0;
    install(() => new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503 }));
    let raised = "";
    try { await ask(); } catch (e) { raised = e instanceof Error ? e.message : String(e); }
    check("混雑は落とさず伝える", raised.includes("混雑"), raised.slice(0, 40));

    globalThis.fetch = original;

    // 決めたお題の持ち回り
    const store: Record<string, string> = {};
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    };
    check("何も決めていなければ空", loadPlan() === null);
    const saved = savePlan({ title: "お題1", hook: "引き", angles: ["切り口1", "切り口2"] });
    check("決めたら残る", loadPlan()?.title === "お題1" && saved.savedAt > 0);
    check("収録メモとして読める",
      planAsText(loadPlan()!) === "お題1\n「引き」\n- 切り口1\n- 切り口2",
      JSON.stringify(planAsText(loadPlan()!)));
    clearPlan();
    check("消せる", loadPlan() === null);
    store["podcast-br-plan"] = "{壊れている";
    check("壊れていても落ちない", loadPlan() === null);
  }

  console.log("\n[30] 履歴の控え");
  {
    const ep = (id: string, createdAt: number, title: string) => ({
      id, createdAt, fileName: "a.wav", durationSec: 100, removedSec: 0,
      chosenTitle: title,
      meta: { titles: [title], description: "d", showNotes: "", chapters: [],
              hashtags: [], transcriptSummary: "", keywords: [] },
    });

    const backup = await buildBackup([
      { ...ep("a", 100, "ひとつめ"), audio: new Blob(["x"]) } as never,
      ep("b", 200, "ふたつめ") as never,
    ]);
    check("控えの形が分かる", backup.format === "podcast-br-backup" && backup.version === 2,
      `v${backup.version}`);
    check("2件入る", backup.episodes.length === 2);
    // 端末を替えたときに書き直しにならないよう、設定も一緒に持ち出す
    check("設定も入る", !!backup.settings && "prompt" in backup.settings);
    check("APIキーは入らない", !!backup.settings && !("apiKey" in backup.settings),
      Object.keys(backup.settings ?? {}).join(","));
    // 音声は入れない。数百MBになるうえ、元の録音から作り直せる
    check("音声は入れない", !("audio" in backup.episodes[0]),
      Object.keys(backup.episodes[0]).join(","));
    check("作り直せないものは入る",
      backup.episodes[0].meta.titles[0] === "ひとつめ" && backup.episodes[0].chosenTitle === "ひとつめ");

    // 名前に日付を入れて、世代を並べても分かるようにする
    check("ファイル名に日付", backupFileName(new Date(2026, 7, 15)) === "podcast-br-20260815.json",
      backupFileName(new Date(2026, 7, 15)));

    // 他所のファイルを投げ込まれても壊れない
    const rejects = (text: string) => {
      try { parseBackup(text); return false; } catch { return true; }
    };
    check("JSON でなければ弾く", rejects("これはテキスト"));
    check("別のアプリの JSON は弾く", rejects(JSON.stringify({ hello: 1 })));
    check("新しい版の控えは弾く",
      rejects(JSON.stringify({ format: "podcast-br-backup", version: 99, episodes: [] })));
    check("中身が空なら弾く",
      rejects(JSON.stringify({ format: "podcast-br-backup", version: 1, episodes: [] })));
    // 一部が壊れていても、読める回は拾う
    const mixed = parseBackup(JSON.stringify({
      format: "podcast-br-backup", version: 1,
      episodes: [ep("a", 1, "読める"), { id: "b" }, null],
    }));
    check("読める回だけ拾う", mixed.episodes.length === 1 && mixed.episodes[0].id === "a");

    check("書き出して読み戻せる",
      parseBackup(JSON.stringify(backup)).episodes.length === 2);
  }

  console.log("\n[29] チャプターの手直し");
  {
    const list = [
      { time: "00:00", label: "オープニング" },
      { time: "03:20", label: "本題" },
    ];
    check("画面の形にする", formatChapters(list) === "00:00 オープニング\n03:20 本題");

    const back = parseChapters("00:00 オープニング\n03:20 本題");
    check("そのまま読み戻せる",
      JSON.stringify(back.chapters) === JSON.stringify(list) && back.dropped.length === 0);

    // 打ち間違いで全部消えるのがいちばん困る
    const partial = parseChapters("00:00 オープニング\nこれは時刻がない\n05:00 まとめ");
    check("読める行だけ拾う", partial.chapters.length === 2,
      partial.chapters.map((c) => c.time).join(","));
    check("読めなかった行を知らせる",
      partial.dropped.length === 1 && partial.dropped[0] === "これは時刻がない");

    // 打ち足した行が途中に入っても順番を直す
    const added = parseChapters("00:00 冒頭\n10:00 終わり\n05:00 途中で足した");
    check("時刻順に並べ直す",
      added.chapters.map((c) => c.time).join(",") === "00:00,05:00,10:00",
      added.chapters.map((c) => c.time).join(","));

    // 打ちやすさ。全角空白やタブ、時分秒でも受ける
    check("全角空白でも読む", parseChapters("00:00　オープニング").chapters[0]?.label === "オープニング");
    check("タブでも読む", parseChapters("01:30\tひとつめ").chapters[0]?.time === "01:30");
    check("時分秒でも読む", parseChapters("01:02:03 長い回").chapters[0]?.time === "62:03",
      parseChapters("01:02:03 長い回").chapters[0]?.time);
    check("60分を超えても分表記のまま", parseChapters("72:30 後半").chapters[0]?.time === "72:30");
    check("空行は落とす", parseChapters("\n\n00:00 冒頭\n\n").chapters.length === 1);
    check("何も無ければ空", parseChapters("").chapters.length === 0);

    // 見出しだけを直すのがいちばん多い使い方
    const relabeled = parseChapters("00:00 直した見出し\n03:20 本題");
    check("見出しだけ直せる",
      relabeled.chapters[0].label === "直した見出し" && relabeled.chapters[0].time === "00:00");
  }

  console.log("\n[28] 今回の出演者(聞く前に分かるように)");
  {
    // どう打っても同じ並びになる
    check("読点で区切る", castLine("たかやま、にし") === "出演: たかやま・にし", castLine("たかやま、にし"));
    check("中黒で区切る", castLine("たかやま・にし") === "出演: たかやま・にし");
    check("カンマで区切る", castLine("たかやま, にし") === "出演: たかやま・にし");
    check("改行で区切る", castLine("たかやま\nにし") === "出演: たかやま・にし");
    check("余計な空白を落とす", castLine("  たかやま 、 にし  ") === "出演: たかやま・にし",
      castLine("  たかやま 、 にし  "));
    check("空なら行を作らない", castLine("") === "" && castLine("  、 ,") === "");
    // 名前に空白が入ることはある(「ゲスト 山田さん」)。1つの空白では割らない
    check("名前の中の空白では割らない",
      castLine("たかやま、ゲスト 山田さん") === "出演: たかやま・ゲスト 山田さん",
      castLine("たかやま、ゲスト 山田さん"));
    check("名前を数える", parseCast("A、B・C").length === 3);

    // 説明文の頭に足す
    const desc = "今回は新しいマイクの話をしました。";
    check("説明文の頭に入る",
      withCast(desc, "たかやま、にし") === `出演: たかやま・にし\n\n${desc}`,
      JSON.stringify(withCast(desc, "たかやま、にし")));
    check("出演者が無ければ触らない", withCast(desc, "") === desc);

    // 何度足しても増えない。表示・コピー・保存で何度も通るため
    const once = withCast(desc, "たかやま");
    check("二重にならない", withCast(once, "たかやま") === once, JSON.stringify(withCast(once, "たかやま")));

    // 直したらちゃんと入れ替わる(前の名前が残らない)
    const changed = withCast(once, "にし、ゲスト 山田さん");
    check("直すと入れ替わる",
      changed.startsWith("出演: にし・ゲスト 山田さん") && !changed.includes("たかやま"),
      JSON.stringify(changed));
    check("消すと行ごと消える", withCast(once, "") === desc, JSON.stringify(withCast(once, "")));

    // AI が気を利かせて自分で書いてきた場合も、こちらの行で置き換える
    const aiWrote = "出演者: だれか\n\n" + desc;
    check("AI が書いた行を置き換える",
      withCast(aiWrote, "たかやま") === `出演: たかやま\n\n${desc}`,
      JSON.stringify(withCast(aiWrote, "たかやま")));
    check("全角コロンでも拾う",
      withCast("パーソナリティ:だれか\n\n" + desc, "たかやま") === `出演: たかやま\n\n${desc}`);

    // 本文が「出演」で始まる普通の文を消してしまわないこと
    const tricky = "出演したイベントの話をしました。";
    check("本文を出演者の行と間違えない", withCast(tricky, "") === tricky, withCast(tricky, ""));

    // プロンプトにも渡る(AI が二重に書かないように頼む)
    const prompted = buildCopyPrompt(DEFAULT_PROMPT_CONFIG, emptyFacts, { cast: "たかやま、にし" });
    check("AI にも出演者を伝える", prompted.includes("今回の出演者: たかやま、にし"));
    check("「出演:」の行はアプリが付けるので書かせない", prompted.includes("「出演:」で始まる行は書かない"));
    check("出演者が無ければ触れない", !buildCopyPrompt(DEFAULT_PROMPT_CONFIG, emptyFacts).includes("出演"));
  }

  console.log("\n[27] うまくいかなかったときの案内");
  {
    const say = (status: number, body: string) => {
      try {
        __testThrowForStatus(status, body, "生成");
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
      return "(例外が投げられなかった)";
    };

    // 1分あたりの上限と1日あたりの上限は別物。
    // 「1分待って」は1日の枠を使い切った人には通用しない
    const perMinute = say(429, JSON.stringify({
      error: { message: "Quota exceeded for quota metric 'Generate Content API requests per minute'" },
    }));
    const perDay = say(429, JSON.stringify({
      error: { message: "You exceeded your current quota: generate_requests_per_model_per_day, limit: 50" },
    }));
    check("1分の上限は待つよう伝える", perMinute.includes("1分"), perMinute.slice(0, 40));
    check("1日の上限は待っても戻らないと伝える",
      perDay.includes("1日") && !perDay.includes("1分ほど待って"), perDay.slice(0, 50));
    check("1日の上限では打つ手を出す", perDay.includes("モデル"));

    // 403 を「音声の保持期限切れ」と決めつけない。
    // キーの制限で 403 になる人が、音声を上げ直し続けることになる
    const fileGone = say(403, JSON.stringify({
      error: { message: "You do not have permission to access the File files/abc123 or it may not exist." },
    }));
    const keyBlocked = say(403, JSON.stringify({
      error: { message: "Requests from referer <empty> are blocked." },
    }));
    check("音声の話なら保持期限を案内する", fileGone.includes("保持期限"), fileGone.slice(0, 40));
    check("キーの話を保持期限と言わない",
      !keyBlocked.includes("保持期限") && keyBlocked.includes("APIキー"), keyBlocked.slice(0, 50));
    check("キーの話では Google の説明を渡す",
      keyBlocked.includes("referer"), keyBlocked.slice(-60));

    // 待てば直る類いは、番号で伝え分ける
    const busy = say(503, JSON.stringify({ error: { message: "overloaded" } }));
    const internal = say(500, JSON.stringify({ error: { message: "internal" } }));
    check("503 は混雑と伝える", busy.includes("混雑") && busy.includes("503"));
    check("何をどこまで試したか伝える", busy.includes("別のモデル"), busy.slice(0, 70));
    check("500 はモデルを替える案内", internal.includes("モデル") && internal.includes("500"));
    check("音声の送り直しが要らないと伝える", busy.includes("送り直し"));

    // 説明の取り出し
    check("JSON から説明だけ取り出す",
      reasonFrom(JSON.stringify({ error: { message: "こういう理由です" } })) === "こういう理由です");
    check("JSON でなくても落ちない", reasonFrom("<html>502 Bad Gateway</html>").includes("502"));
    check("長すぎる説明は切り詰める", reasonFrom(JSON.stringify({ error: { message: "あ".repeat(500) } })).length <= 200);
  }

  console.log("\n[22] 切り抜き候補の受け取り(AIの返し方の揺れ)");
  {
    const n = (raw: unknown, dur?: number) => __testNormalizeClips(raw, dur);

    check("MM:SS を受け取る",
      n([{ start: "00:10", end: "00:40", hook: "h", why: "w" }]).length === 1);
    check("秒の数値でも受け取る",
      n([{ start: 10, end: 40, hook: "h", why: "w" }]).length === 1, "start:10 end:40");
    check("秒の文字列でも受け取る",
      n([{ start: "10", end: "40", hook: "h", why: "w" }]).length === 1);
    check("小数の時刻でも受け取る",
      n([{ start: "00:10.5", end: "00:40.2", hook: "h", why: "w" }]).length === 1);

    const noEnd = n([{ start: "00:10", hook: "h", why: "w" }]);
    check("終了が無ければ補う", noEnd.length === 1 && noEnd[0].end === "00:55", noEnd[0]?.end);
    const reversed = n([{ start: "00:30", end: "00:10", hook: "h", why: "w" }]);
    check("逆転していても直す", reversed.length === 1 && reversed[0].end === "01:15", reversed[0]?.end);

    // 動画の長さに収める
    const over = n([{ start: "00:10", end: "10:00", hook: "h", why: "w" }], 40);
    check("動画の長さを超えたら切り詰める", over.length === 1 && over[0].end === "00:40",
      `${over[0]?.start}〜${over[0]?.end}`);
    const long = n([{ start: "00:00", end: "20:00", hook: "h", why: "w" }]);
    check("長すぎる候補は切り詰める(捨てない)", long.length === 1 && long[0].end === "01:00",
      long[0]?.end);

    check("短すぎる候補は捨てる",
      n([{ start: "00:10", end: "00:12", hook: "h", why: "w" }]).length === 0);
    check("読めない時刻は捨てる",
      n([{ start: "??", end: "00:40", hook: "h", why: "w" }]).length === 0);
    check("配列でなければ空", n({ nope: 1 }).length === 0);

    // 以前はここで全滅していた: 20秒の動画に 30〜60秒の候補
    const shortVideo = n(
      [
        { start: "00:00", end: "00:30", hook: "h", why: "w" },
        { start: "00:05", end: "00:45", hook: "h2", why: "w2" },
      ],
      20,
    );
    check("短い動画でも候補が残る", shortVideo.length === 2,
      shortVideo.map((c) => `${c.start}〜${c.end}`).join(" / "));
  }

  console.log("\n[34] 応答の形の揺れ(本物は部品が分かれて返る)");
  {
    const IDEAS = '{"ideas":[{"title":"ねぎ塩の続き"}]}';
    const answer = (parts: unknown[], finishReason?: string, promptFeedback?: unknown) =>
      __testAnswerFrom(
        { candidates: parts ? [{ content: { parts }, finishReason }] : [], promptFeedback },
        "お題",
      );

    // これまでは parts[0] だけを見ていた。検索で裏を取らせると分かれて返る
    check("部品が1つ", answer([{ text: IDEAS }]).text === IDEAS);
    check("先頭が空でも読める", answer([{ text: "" }, { text: IDEAS }]).text === IDEAS);
    check("前置きの部品ごと繋ぐ",
      answer([{ text: "はい。\n" }, { text: IDEAS }]).text.includes(IDEAS));
    check("考えている途中の部品は答えではない",
      answer([{ text: "まず過去回を…", thought: true }, { text: IDEAS }]).text === IDEAS);
    check("文字以外の部品を混ぜない",
      answer([{ inlineData: { data: "x" } }, { text: IDEAS }]).text === IDEAS);

    // 空のときは、なぜ空なのかまで言う。同じ操作を繰り返させないため
    const why = (parts: unknown[], finishReason?: string, promptFeedback?: unknown) => {
      try {
        answer(parts, finishReason, promptFeedback);
        return "(例外にならなかった)";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    check("長さ上限は「切れた」と伝える", why([{ text: "" }], "MAX_TOKENS").includes("切れ"),
      why([{ text: "" }], "MAX_TOKENS").slice(0, 40));
    check("安全フィルタは理由を伝える", why([], "SAFETY").includes("安全"));
    check("入力側で止められた理由も伝える",
      why([], "", { blockReason: "OTHER" }).includes("OTHER"));

    // 字幕だけは空を許す(無音の範囲を選んだだけということがある)
    check("空を許す呼び方では例外にしない",
      __testAnswerFrom({ candidates: [{ content: { parts: [] } }] }, "字幕", true).text === "");

    // 途中で切れた JSON は、形の間違いではなく長さの問題として伝える
    let cut = "";
    try {
      __testExtractJson('{"ideas":[{"title":"ね', "お題", "MAX_TOKENS");
    } catch (e) {
      cut = e instanceof Error ? e.message : String(e);
    }
    check("切れた JSON は長さのせいだと伝える", cut.includes("切れ"), cut.slice(0, 40));

    // ``` で囲まれていても読める(検索を使うと JSON の形を強制できない)
    check("コードブロックから取り出す",
      (__testExtractJson("```json\n" + IDEAS + "\n```") as { ideas?: unknown[] }).ideas?.length === 1);
    check("前後に文が付いていても取り出す",
      (__testExtractJson("考えました。\n" + IDEAS + "\n以上です。") as { ideas?: unknown[] })
        .ideas?.length === 1);
  }

  console.log("\n[35] 無料枠の上限(429)の扱い");
  {
    // 1分の枠は60秒で戻る。1日の枠は待っても戻らない。混ぜてはいけない
    const perMinute = JSON.stringify({
      error: {
        code: 429, status: "RESOURCE_EXHAUSTED",
        message: "Quota exceeded for quota metric 'Generate Content API requests per minute'",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "24s" },
        ],
      },
    });
    const perDay = JSON.stringify({
      error: {
        code: 429, status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota",
        details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }],
      },
    });

    check("1分の上限を1日の上限と取り違えない", !__testIsDailyQuota(perMinute));
    check("1日の上限は待たせない側に振り分ける", __testIsDailyQuota(perDay));

    // 勝手に決めた秒数より、向こうの言う秒数のほうが確か
    check("向こうが言う待ち時間を使う", __testRetryDelayMs(perMinute) === 25000,
      `${__testRetryDelayMs(perMinute)}ms`);
    check("言われなければ60秒", __testRetryDelayMs(perDay) === 60000,
      `${__testRetryDelayMs(perDay)}ms`);
    // 何分も待たせない。1分の枠なのだから60秒で戻る
    check("長すぎる指示は切り詰める",
      __testRetryDelayMs('{"retryDelay":"600s"}') === 70000,
      `${__testRetryDelayMs('{"retryDelay":"600s"}')}ms`);
    check("小数の秒も読める", __testRetryDelayMs('{"retryDelay":"7.5s"}') === 9000,
      `${__testRetryDelayMs('{"retryDelay":"7.5s"}')}ms`);
    check("壊れた値でも落ちない", __testRetryDelayMs("なにこれ") === 60000);

    // 待っても駄目だったときの文面
    const say = (body: string) => {
      try {
        __testThrowForStatus(429, body, "お題の提案");
        return "";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    const min = say(perMinute);
    const day = say(perDay);
    check("1分の上限: 自動で試したことを伝える", min.includes("自動") && min.includes("別のモデル"),
      min.slice(0, 50));
    check("1分の上限: 変換が無駄でないと伝える", min.includes("準備済みの音声"));
    check("1日の上限: 押し直しても戻らないと伝える", day.includes("戻りません"), day.slice(0, 40));
    check("1日の上限: モデルを替える道を示す", day.includes("別のモデル"));
    check("1日の上限で「1分待って」と言わない", !day.includes("1分ほど待って"));
  }

  console.log("\n[36] 控え(端末を替えても失わないように)");
  {
    // localStorage はブラウザのもの。ここでは同じ振る舞いの入れ物を用意する
    const store = new Map<string, string>();
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    };

    // APIキーは控えに載せない。控えはメールや Drive に載せて運ぶもの
    const withKey = { ...DEFAULT_SETTINGS, apiKey: "AIzaSECRET" };
    check("控えにAPIキーを載せない",
      !JSON.stringify(portableSettings(withKey)).includes("AIzaSECRET"));
    check("控えに番組の設定は載せる",
      JSON.stringify(portableSettings({
        ...withKey, prompt: { ...DEFAULT_SETTINGS.prompt, showName: "ブリッジラジオ" },
      })).includes("ブリッジラジオ"));

    // savedAt は「中身が変わった時刻」。書いた時刻にすると、開くたびに
    // 新しくなって、まっさらな端末で控えが負けてしまう
    store.clear();
    saveSettings(DEFAULT_SETTINGS);
    check("既定のままなら時刻を持たない", loadSettings().savedAt === undefined,
      String(loadSettings().savedAt));
    saveSettings({ ...DEFAULT_SETTINGS, prompt: { ...DEFAULT_SETTINGS.prompt, showName: "R" } });
    const first = loadSettings().savedAt;
    check("中身を変えたら時刻が付く", typeof first === "number");
    saveSettings(loadSettings());
    check("中身が同じなら時刻は据え置き", loadSettings().savedAt === first);
    saveSettings({ ...loadSettings(), apiKey: "AIzaXXXX" });
    check("キーを入れ替えただけでは新しくしない", loadSettings().savedAt === first);

    // 古い控え(v1)も読める。設定が無いだけ
    const v1 = JSON.stringify({
      format: "podcast-br-backup", version: 1, exportedAt: 1,
      episodes: [{ id: "a", createdAt: 100, meta: { titles: ["t"] } }],
    });
    check("v1 の控えも読める", parseBackup(v1).episodes.length === 1);
    check("v1 には設定が無い", parseBackup(v1).settings === undefined);

    const v2 = JSON.stringify({
      format: "podcast-br-backup", version: 2, exportedAt: 2,
      episodes: [{ id: "a", createdAt: 100, updatedAt: 500, meta: { titles: ["t"] } }],
      settings: { ...portableSettings(DEFAULT_SETTINGS), savedAt: 9 },
    });
    check("v2 は設定も読める", parseBackup(v2).settings?.savedAt === 9);

    // 他所のファイルで履歴を虫食いにしない
    const rejects = (text: string) => {
      try { parseBackup(text); return ""; } catch (e) { return e instanceof Error ? e.message : "x"; }
    };
    check("よその JSON は弾く", rejects('{"hello":1}').includes("控えではない"));
    check("JSON でなければ弾く", rejects("なにこれ").includes("JSON"));
    check("新しすぎる版は弾く", rejects('{"format":"podcast-br-backup","version":99}').includes("新しい版"));

    // 前回の控えからいくつ増えたか。覚えている前提にしないための数
    const recs = [
      { id: "a", createdAt: 100, updatedAt: 100 },
      { id: "b", createdAt: 200, updatedAt: 900 },
      { id: "c", createdAt: 300 },
    ] as Parameters<typeof unsavedSince>[0];
    check("控えを取っていなければ全部が対象", unsavedSince(recs, null) === 3);
    check("控えのあとに触った回だけ数える", unsavedSince(recs, 250) === 2,
      String(unsavedSince(recs, 250)));
    check("控えのほうが新しければ0件", unsavedSince(recs, 1000) === 0);
  }

  console.log(failures === 0 ? "\n✅ ALL OK\n" : `\n❌ ${failures} 件失敗\n`);
  process.exit(failures === 0 ? 0 : 1);
})();
