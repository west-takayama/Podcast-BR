// A05-SHORT-R5: A04's check of a posting delivery, from file IDs, parents, names and real SHA-256 only.
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { checkDeliverySet, reviewFolder, type DriveFacts } from '../src/lib/deliveryCheck';
import { postingDetails, shortPostText, type ShortManifest } from '../src/lib/shortDelivery';

const hex = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
const folderId = 'test-posting-folder-0123';
const now = '2026-12-13T12:00:00.000Z';

function delivery(cut: string, version: string, videoBytes: Uint8Array, deliveredAt = now, prefix = 'v') {
  const candidateId = cut.repeat(64), versionId = version.repeat(64);
  const stem = `${candidateId.slice(0, 12)}-${versionId.slice(0, 12)}-合成の見出し`;
  const videoSha256 = hex(videoBytes);
  const ids = { video: `${prefix}-video`, text: `${prefix}-text`, manifest: `${prefix}-json` };
  const candidate: ShortManifest = {
    schemaVersion: 2, status: 'pending_owner_approval', candidateId, versionId, title: '合成の見出し', description: '本文\n\n本編 第42回「合成回」',
    hashtags: ['#BRIDGE_RADIO'], video: { driveFileId: ids.video, filename: `${stem}.mp4`, mimeType: 'video/mp4' },
    range: { startMs: 0, endMs: 5000 }, files: { video: `${stem}.mp4`, manifest: `${stem}.json`, text: `${stem}.txt` }, videoSha256,
  };
  const manifest = postingDetails(candidate, {
    kind: 'posting', folderId, folderName: '04_ショート動画', deliveredAt, decision: 'A00-DEC-20261213-03', videoSha256,
    text: { driveFileId: ids.text, filename: `${stem}.txt` },
  });
  const text = utf8ToBytes(shortPostText(manifest));
  manifest.delivery!.text.sha256 = hex(text);
  const files: DriveFacts[] = [
    { id: ids.video, name: `${stem}.mp4`, mimeType: 'video/mp4', parentId: folderId },
    { id: ids.text, name: `${stem}.txt`, mimeType: 'text/plain', parentId: folderId },
    { id: ids.manifest, name: `${stem}.json`, mimeType: 'application/json', parentId: folderId },
  ];
  return { manifest: JSON.parse(JSON.stringify(manifest)), files, ids, hashes: { [ids.video]: videoSha256, [ids.text]: hex(text) } as Record<string, string> };
}

const video = utf8ToBytes('synthetic mp4 bytes');
const a = delivery('a', 'b', video);
const check = (set: typeof a, over: Partial<Parameters<typeof checkDeliverySet>[0]> = {}) => checkDeliverySet({
  folderId, manifestFile: set.files[2], manifest: set.manifest, folder: set.files, hashes: set.hashes, ...over,
});

// A complete, matching set is postable.
const ok = check(a);
assert(ok.postable, JSON.stringify(ok));
assert.equal(ok.textSha256, a.manifest.delivery.text.sha256);

// The TXT was edited after delivery: its real hash no longer matches.
const edited = check(a, { hashes: { ...a.hashes, [a.ids.text]: hex(utf8ToBytes('edited')) } });
assert(!edited.postable && edited.status === 'mismatch' && edited.reasons.some(r => r.includes('TXTの実SHA-256')));
// The MP4 was replaced.
const swapped = check(a, { hashes: { ...a.hashes, [a.ids.video]: hex(utf8ToBytes('other')) } });
assert(!swapped.postable && swapped.reasons.some(r => r.includes('動画の実SHA-256')));
// A hash that could not be computed is not a pass.
assert.equal((check(a, { hashes: { [a.ids.video]: a.hashes[a.ids.video] } }) as { status: string }).status, 'unverifiable');

// File ID mismatch: the JSON names a video that is not in the folder.
const wrongId = check(a, { manifest: { ...a.manifest, video: { ...a.manifest.video, driveFileId: 'someone-else' } } });
assert(!wrongId.postable && wrongId.status === 'incomplete');
// A file moved out of the folder, or trashed.
assert(!check(a, { folder: a.files.map(f => f.id === a.ids.text ? { ...f, parentId: 'elsewhere' } : f) }).postable);
assert(!check(a, { folder: a.files.map(f => f.id === a.ids.video ? { ...f, trashed: true } : f) }).postable);
// Renamed file, wrong role or type.
assert(!check(a, { folder: a.files.map(f => f.id === a.ids.video ? { ...f, name: 'short9.mp4' } : f) }).postable);
assert(!check(a, { folder: a.files.map(f => f.id === a.ids.video ? { ...f, mimeType: 'video/webm' } : f) }).postable);
// A JSON for another folder, or without approval.
assert.equal((check(a, { manifest: { ...a.manifest, delivery: { ...a.manifest.delivery, folderId: 'other-folder-01' } } }) as { status: string }).status, 'mismatch');
assert.equal((check(a, { manifest: { ...a.manifest, status: 'pending_owner_approval' } }) as { status: string }).status, 'not_approved');
assert.equal((check(a, { manifest: undefined }) as { status: string }).status, 'not_approved');
// An R2–R4 JSON without the TXT hash is unverifiable, never legacy, never postable.
const { sha256: _drop, ...oldText } = a.manifest.delivery.text;
const r4 = check(a, { manifest: { ...a.manifest, delivery: { ...a.manifest.delivery, text: oldText } } });
assert(!r4.postable && r4.status === 'unverifiable' && r4.reasons[0].includes('R4以前'));

// Whole folder: JSON missing means in progress, not legacy; legacy files are listed apart.
const legacy: DriveFacts[] = [
  { id: 'old-1', name: 'short1.mp4', mimeType: 'video/mp4', parentId: folderId },
  { id: 'old-2', name: 'AI STUDIO ショート動画.txt', mimeType: 'text/plain', parentId: folderId },
];
const partial = delivery('c', 'd', utf8ToBytes('partial'), now, 'p');
const noJson = reviewFolder({ folderId, folder: [...partial.files.slice(0, 2), ...legacy], manifests: {}, hashes: partial.hashes });
assert.equal(noJson.chosen.length, 0, 'without its JSON nothing is posted');
assert.deepEqual(noJson.inProgress.map(f => f.id).sort(), [partial.ids.text, partial.ids.video].sort());
assert.deepEqual(noJson.legacy.map(f => f.id), ['old-1', 'old-2'], 'only non-STUDIO names go to the legacy procedure');

// Duplicates: the same cut in another version, or the same video under another caption: earliest wins.
const later = delivery('a', 'e', video, '2026-12-13T13:00:00.000Z', 'l');
const otherCut = delivery('f', '9', utf8ToBytes('another video'), now, 'o');
const all = [a, later, otherCut, partial];
const review = reviewFolder({
  folderId, folder: [...all.flatMap(s => s.files), ...legacy],
  manifests: Object.fromEntries(all.map(s => [s.ids.manifest, s.manifest])),
  hashes: Object.assign({}, ...all.map(s => s.hashes)),
});
assert.deepEqual(review.chosen.map(s => s.manifestId).sort(), [a.ids.manifest, otherCut.ids.manifest, partial.ids.manifest].sort());
assert.deepEqual(review.held.map(s => s.manifestId), [later.ids.manifest], 'the later version of the same cut is held');
assert.equal(review.inProgress.length, 0);
assert.equal(review.legacy.length, 2);

console.log('✅ a04-delivery-check: real MP4/TXT hashes, edited TXT, missing JSON, ID mismatch, R4 JSON, duplicates OK');
