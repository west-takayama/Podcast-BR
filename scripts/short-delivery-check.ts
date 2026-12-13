// A05-SHORT-R1: delivery JSON additions, post TXT, and backward compatibility.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryDetails, probeShortVideo, shortPostText, sourceTimestamp, type ShortManifest } from '../src/lib/shortDelivery';
import { parseCandidate } from '../src/modules/publisher/drive';

const id = (c: string) => c.repeat(64);
const base = {
  schemaVersion: 2 as const, status: 'pending_owner_approval' as const, candidateId: id('a'), versionId: id('b'),
  title: '小学校の卒業式で先生がアカペラ熱唱した曲', description: '先生の歌に会場が静まった話。\n\n本編 #42「合成回の本編」',
  hashtags: ['#BRIDGE_RADIO', '#卒業式'], parent: { episodeId: 'ep-1', title: '合成回の本編', number: '42' },
  video: { driveFileId: 'video-1', filename: 'aaaaaaaaaaaa-bbbbbbbbbbbb-見出し.mp4', mimeType: 'video/mp4' },
  range: { startMs: 62_500, endMs: 90_000 },
};

assert.equal(sourceTimestamp(0), '00:00:00.000');
assert.equal(sourceTimestamp(62_500), '00:01:02.500');
assert.equal(sourceTimestamp(3_723_004), '01:02:03.004');

// Unknown facts stay null, never guessed.
const unknown = deliveryDetails({ files: { video: 'v.mp4', manifest: 'v.json', text: 'v.txt' }, range: base.range, videoSpec: null });
assert.equal(unknown.source.rssGuid, null);
assert.equal(unknown.source.episodeNumber, null);
assert.equal(unknown.aiUsage.captionsBurnedIn, null);
assert.equal(unknown.aiUsage.postTextOrigin, null);
assert.equal(unknown.audience, null);
assert.equal(unknown.rights.thirdPartyRights, null);
assert.equal(unknown.approval.state, 'pending_owner_approval', 'saving from STUDIO is not approval');

const spec = { durationMs: 27_500, width: 1080, height: 1920, frameRate: 30, videoCodec: 'avc', audioCodec: 'aac', audioSampleRate: 48_000, audioChannels: 2 };
const manifest: ShortManifest = { ...base, ...deliveryDetails({
  files: { video: base.video.filename, manifest: 'aaaaaaaaaaaa-bbbbbbbbbbbb-見出し.json', text: 'aaaaaaaaaaaa-bbbbbbbbbbbb-見出し.txt' },
  parent: base.parent, rssGuid: 'guid-123', range: base.range, videoSpec: spec, captions: true,
}) };
const text = shortPostText(manifest);
const [copyPart, adminPart] = text.split('以下は管理情報です。投稿本文に含めないでください。');
assert(copyPart && adminPart, 'post copy and management facts are clearly separated');
assert(copyPart.includes(`【タイトル】\n${base.title}\n`));
assert(copyPart.includes(`【本文＋ハッシュタグ（そのまま貼り付け用）】\n${base.description}\n\n#BRIDGE_RADIO #卒業式\n`));
for (const fact of ['候補ID', '版ID', '配信GUID', '生成AI', '視聴者区分', '公開承認', '使用楽曲']) assert(!copyPart.includes(fact + ':'), fact + ' stays out of the copy');
assert(adminPart.includes('配信GUID: guid-123'));
assert(adminPart.includes('元音源の範囲: 00:01:02.500〜00:01:30.000'));
assert(adminPart.includes('動画仕様: 27.5秒 / 1080×1920 / 30fps / 映像 H.264 / 音声 AAC 48kHz 2ch'));
assert(adminPart.includes('字幕の焼き込み あり'));
assert(adminPart.includes('視聴者区分: 未確認'));
assert(adminPart.includes('A00-DEC-20261213-02'));
assert(adminPart.includes(`版ID: ${id('b')}`));
const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(text));
assert.equal(roundTrip, text, 'Japanese text survives UTF-8 encoding');
assert(!text.startsWith('﻿'), 'no BOM leaks into a pasted title');

// A manifest saved before this change prints 未確認 instead of failing.
const legacyText = shortPostText(base);
assert(legacyText.includes('配信GUID: 未確認'));
assert(legacyText.includes('動画仕様: 未確認'));
assert(legacyText.includes('字幕の焼き込み 未確認'));

// The Publisher importer accepts the old and the extended manifest alike.
const folder = '14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu';
const props = (role: string) => ({ candidateId: id('a'), versionId: id('b'), studioRole: role });
const file = { id: 'manifest-1', name: 'm.json', mimeType: 'application/json', parents: [folder], appProperties: props('manifest') };
const movie = { id: 'video-1', name: base.video.filename, mimeType: 'video/mp4', parents: [folder], appProperties: props('video') };
const legacy = parseCandidate(JSON.parse(JSON.stringify(base)), file, movie);
const extended = parseCandidate(JSON.parse(JSON.stringify(manifest)), file, movie);
assert.deepEqual(extended, legacy, 'added fields do not change what the Publisher reads');
// Listing a folder that also holds the post TXT still yields the video/manifest pair.
const { listCandidates } = await import('../src/modules/publisher/drive');
const listed = [file, movie, { id: 'text-1', name: 'm.txt', mimeType: 'text/plain', parents: [folder], appProperties: props('text') }];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  if (url.pathname === '/drive/v3/files') return new Response(JSON.stringify({ files: listed }));
  if (url.pathname === '/drive/v3/files/manifest-1' && url.searchParams.get('alt') === 'media') return new Response(JSON.stringify(manifest));
  throw new Error('unexpected request ' + url);
}) as typeof fetch;
try {
  const { candidates, skipped } = await listCandidates('token', new AbortController().signal);
  assert.equal(skipped, 0, 'the TXT must not make the version look incomplete');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].videoId, 'video-1');
} finally { globalThis.fetch = realFetch; }
console.log('short-delivery: TXT layout, unknowns, UTF-8 and schemaVersion 2 compatibility OK');

// Probe a real H.264/AAC MP4 written by FFmpeg, as the exporter would produce.
let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
if (!ffmpeg) {
  console.log('short-delivery-probe: SKIPPED (ffmpeg not installed)');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'short-probe-'));
  try {
    const path = join(dir, 'probe.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=1080x1920:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=48000:d=2',
      '-ac', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', path]);
    const probed = await probeShortVideo(new Blob([readFileSync(path)], { type: 'video/mp4' }));
    assert(probed);
    assert.equal(probed.width, 1080);
    assert.equal(probed.height, 1920);
    assert.equal(probed.frameRate, 30);
    assert.equal(probed.videoCodec, 'avc');
    assert.equal(probed.audioCodec, 'aac');
    assert.equal(probed.audioSampleRate, 48_000);
    assert(probed.durationMs! >= 1900 && probed.durationMs! <= 2200, String(probed.durationMs));
    assert.equal(await probeShortVideo(new Blob(['not a video'], { type: 'video/mp4' })), null, 'unreadable output is 未確認, not assumed');
    console.log('short-delivery-probe: reads 1080x1920 30fps H.264/AAC from the file itself OK');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log('✅ ALL OK');
