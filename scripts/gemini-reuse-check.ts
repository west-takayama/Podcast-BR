import assert from 'node:assert/strict';
import { findClips, generateEpisodeCopy, reasonFrom, __testThrowForStatus, type UploadedAudio } from '../src/lib/gemini';
import { DEFAULT_PROMPT_CONFIG, emptyFacts, type EpisodeFacts } from '../src/lib/prompt';

const originalFetch = globalThis.fetch;
const originalXHR = globalThis.XMLHttpRequest;
const originalInfo = console.info;
let uploads = 0, requests = 0;
const logs: unknown[][] = [];
const source: UploadedAudio = { name: 'files/private-name', uri: 'private-uri', expiresAt: Date.now() + 60_000, bytes: 8 };
class MockXHR {
  upload = {};
  status = 200;
  responseText = JSON.stringify({file: {...source, state: 'ACTIVE'}});
  onload?: () => void;
  onloadend?: () => void;
  open() {}
  setRequestHeader() {}
  send() { uploads++; queueMicrotask(() => { this.onload?.(); this.onloadend?.(); }); }
  abort() {}
}
try {
  globalThis.XMLHttpRequest = MockXHR as unknown as typeof XMLHttpRequest;
  console.info = (...args) => logs.push(args);
  const answers: string[] = [];
  const bodies: string[] = [];
  globalThis.fetch = async (_url, init) => {
    requests++;
    bodies.push(String(init?.body ?? ''));
    return new Response(JSON.stringify({candidates:[{content:{parts:[{thought:true,text:'ignore'}, {text: answers.shift() ?? '{}'}]},finishReason:'STOP'}]}));
  };
  const clip = {start:'00:10',end:'00:40',hook:'声の残し方',why:'完結している'};
  const find = (extra: object = {}) => findClips({apiKey:'private-key', model:'test', mp3:new ArrayBuffer(8), durationSec:120, onStatus() {}, ...extra});
  // 会話の分析ごと1回で返る
  let episode: EpisodeFacts = emptyFacts;
  answers.push(JSON.stringify({clips:[clip], episodeFacts:[' 会話の記録 ', 1, ''], topics:[{time:'01:00',label:'後半'},{time:'00:03',label:'導入'}], summary:'要約'}));
  assert.equal((await find({onEpisode: (value: EpisodeFacts) => { episode = value; }})).length, 1);
  assert.deepEqual(episode, {facts:['会話の記録'], topics:[{time:'00:00',label:'導入'},{time:'01:00',label:'後半'}], summary:'要約'});
  assert.deepEqual([uploads, requests], [1, 1], 'clips, facts, topics and summary come from one request');
  // 返しきれなければ、分析を外してもう一度だけ。音声は送り直さない
  uploads = requests = 0; bodies.length = 0;
  let uploadedAudio: UploadedAudio | undefined;
  answers.push('{"clips": [{"start"', JSON.stringify({clips:[clip]}));
  const saved = { onEpisode() {}, onUploaded: (audio: UploadedAudio) => { uploadedAudio = audio; } };
  assert.equal((await find(saved)).length, 1);
  assert.equal(requests, 2, 'one bounded slim retry');
  assert.equal(uploads, 1, 'slim retry must reuse uploaded audio');
  assert.ok(uploadedAudio && bodies[0].includes('episodeFacts') && !bodies[1].includes('episodeFacts'), 'the retry asks for less');
  uploads = requests = 0;
  answers.push('{"clips": [{"start"', '{"clips": [{"start"');
  await assert.rejects(find(saved), /準備済みの音声/);
  assert.equal(requests, 2, 'never more than one retry');
  // 期限切れの参照は一度だけ送り直し、有効なら送らない
  uploads = 0; answers.push(JSON.stringify({clips:[clip]}));
  await find({audio: source});
  assert.equal(uploads, 0, 'valid source needs no upload');
  answers.push(JSON.stringify({clips:[clip]}));
  await find({audio: {...source, expiresAt: 0}});
  assert.equal(uploads, 1, 'expired source is replaced once');
  // 文章は事実だけから作る。音声は添えない
  const copyOf = (extra: object = {}) => generateEpisodeCopy({apiKey:'private-key', model:'test', episode, audio:source, config:{...DEFAULT_PROMPT_CONFIG, fixedFooter:'お便り'}, previousTitles:[], signal:new AbortController().signal, ...extra});
  bodies.length = 0;
  answers.push(JSON.stringify({titles:['声の残し方','声の残し方','記録'], description:'会話の具体的な記録。', hashtags:['記録','＃声 の'], keywords:['#声']}));
  assert.deepEqual(await copyOf(), {titles:['声の残し方','記録'], description:'会話の具体的な記録。\n\nお便り', hashtags:['#記録','#声の'], keywords:['声']});
  assert.ok(!bodies[0].includes('file_data'), 'grounded copy sends no audio');
  answers.push(JSON.stringify({titles:['題'], description:'本文'}));
  await copyOf({episode: emptyFacts});
  assert.ok(bodies[1].includes('file_data'), 'without facts the audio is the evidence');
  await assert.rejects(copyOf({episode: emptyFacts, audio: undefined}), /根拠の音声/);
  answers.push(JSON.stringify({titles:[], description:'本文'}));
  await assert.rejects(copyOf(), /不足/);
  globalThis.fetch = async () => new Response('invalid', {status:400});
  await assert.rejects(copyOf());
  assert.ok(logs.some(args => (args[1] as {stage?:string;success?:boolean})?.stage === 'metadata-total' && (args[1] as {success?:boolean}).success === false), 'failed workflows are timed');
  globalThis.fetch = async () => new Response(JSON.stringify({error:{message:'Rejected URL ?key=private-key and credential private-key'}}), {status:400});
  await assert.rejects(copyOf(), (error: Error) => !error.message.includes('private-key') && error.message.includes('[redacted]'));
  assert.ok(!reasonFrom('https://example.invalid/?key=secret-value&x=1').includes('secret-value'));
  assert.throws(() => __testThrowForStatus(403, 'File files/missing', '生成'), /元の音声を選び直して/);
  assert.ok(!JSON.stringify(logs).includes('private-'), 'diagnostics must not expose credentials or file references');
  console.log('PASS: analysis in one request, one bounded retry without re-upload, copy from facts only, no private diagnostics');
} finally {
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXHR;
  console.info = originalInfo;
}
