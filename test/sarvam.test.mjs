import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sarvam from '../lib/sarvam.mjs';
import { createPipeline } from '../lib/pipeline.mjs';
import { submitReport } from '../lib/reports.mjs';

const { chat, speechToText, SPEECH_LANGUAGES, textToSpeech, translate } = sarvam;
const V3_SHORT_SPEAKERS = new Set(['pooja', 'priya', 'rehan', 'ratan', 'mani', 'shubh']);
// Minimal valid JPEG fixture accepted by isJpeg() (SOI, SOS marker, and EOI, >20 bytes).
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02,
  0x00, 0xff, 0xd9,
]);

function withMockFetch(t, handler) {
  const prevKey = process.env.SARVAM_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.SARVAM_API_KEY = 'test-sarvam-key';
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.SARVAM_API_KEY;
    else process.env.SARVAM_API_KEY = prevKey;
  });
}

test('textToSpeech uses bulbul:v4-flash with v4 persona IDs including Odia', async (t) => {
  const calls = [];
  withMockFetch(t, async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return Response.json({ audios: [Buffer.from('ok').toString('base64')] });
  });

  for (const lang of SPEECH_LANGUAGES) {
    await textToSpeech('Test reply', lang);
  }

  assert.equal(calls.length, SPEECH_LANGUAGES.size);
  for (const call of calls) {
    assert.equal(call.url, 'https://api.sarvam.ai/text-to-speech');
    assert.equal(call.body.model, 'bulbul:v4-flash');
    assert.equal(call.body.output_audio_codec, 'mp3');
    assert.equal(typeof call.body.speaker, 'string');
    assert.equal(V3_SHORT_SPEAKERS.has(call.body.speaker), false, `v3 speaker leaked for ${call.body.language_code}`);
    assert.match(call.body.speaker, /^[a-z]+_[a-z]{2}_[a-z]+$/);
    if (call.body.language_code === 'od-IN') {
      assert.equal(call.body.speaker, 'niranjan_or_companion');
    }
  }
});

test('speechToText keeps saaras:v4, translate keeps sarvam-translate:v1, chat defaults to gemma4 and accepts sarvam-105b-conversations', async (t) => {
  const seen = [];
  withMockFetch(t, async (url, init) => {
    if (url.endsWith('/speech-to-text')) {
      seen.push({ url, model: init.body.get('model'), mode: init.body.get('mode') });
      return Response.json({ transcript: 'hello', language_code: 'ml-IN' });
    }
    const body = JSON.parse(init.body);
    seen.push({ url, model: body.model });
    if (url.endsWith('/translate')) return Response.json({ translated_text: 'നമസ്കാരം' });
    if (url.endsWith('/v2/chat/completions')) return Response.json({ choices: [{ message: { content: '{}' } }] });
    throw new Error(`unexpected ${url}`);
  });

  await speechToText(Buffer.from('audio'), 'audio/webm', 'transcribe');
  await translate('hello', 'ml-IN', 'en-IN');
  await chat([{ role: 'user', content: 'hi' }], { model: 'sarvam-105b-conversations' });
  await chat([{ role: 'user', content: 'photo' }]);

  assert.deepEqual(seen, [
    { url: 'https://api.sarvam.ai/speech-to-text', model: 'saaras:v4', mode: 'transcribe' },
    { url: 'https://api.sarvam.ai/translate', model: 'sarvam-translate:v1' },
    { url: 'https://api.sarvam.ai/v2/chat/completions', model: 'sarvam-105b-conversations' },
    { url: 'https://api.sarvam.ai/v2/chat/completions', model: 'gemma4' },
  ]);
});

test('pipeline text extraction uses sarvam-105b-conversations while receipt and report photos keep gemma4', async (t) => {
  const calls = [];
  withMockFetch(t, async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model, hasImage: JSON.stringify(body.messages).includes('image_url') });
    if (body.model === 'sarvam-105b-conversations') {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              kind: 'sewage_pumpout',
              method: 'suction_truck',
              vehicle_number: 'TN-07-AB-1234',
              handed_to: null,
              facility_mentioned: null,
              quantity: '300 litres',
              summary_en: 'The crew handed over 300 litres to a suction truck.',
            }),
          },
        }],
      });
    }
    const isReceiptCall = JSON.stringify(body.messages).includes('is_receipt');
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify(
            isReceiptCall
              ? { issuer: 'Coastal Septic Services', date: null, amount: null, caption: 'A handover slip.', is_receipt: true }
              : { description: 'Plastic floating near the jetty.', plausible_waste_in_water: true },
          ),
        },
      }],
    });
  });

  const uploadsDir = await mkdtemp(path.join(os.tmpdir(), 'sagar-log-test-'));
  t.after(() => rm(uploadsDir, { recursive: true, force: true }));

  const boat = { id: 'sagar-rani', name: 'Sagar Rani', registration: 'SAMPLE-IND-0101' };
  const store = {
    boat: (id) => (id === boat.id ? boat : null),
    facilities: [],
    addEntry: async (entry) => entry,
    entriesFor: () => [],
    addReport: async (report) => report,
  };
  const pipeline = createPipeline({ sarvam, store, uploadsDir, overdueDays: 90 });

  await pipeline.logEvent({
    boatId: boat.id,
    text: 'A septic truck TN-07-AB-1234 took 300 litres.',
    photoBase64: TINY_JPEG.toString('base64'),
  });
  await submitReport({
    body: { boatId: boat.id, photoDataUri: `data:image/jpeg;base64,${TINY_JPEG.toString('base64')}` },
    sarvam,
    store,
    uploadsDir,
  });

  assert.deepEqual(calls, [
    { url: 'https://api.sarvam.ai/v2/chat/completions', model: 'sarvam-105b-conversations', hasImage: false },
    { url: 'https://api.sarvam.ai/v2/chat/completions', model: 'gemma4', hasImage: true },
    { url: 'https://api.sarvam.ai/v2/chat/completions', model: 'gemma4', hasImage: true },
  ]);
});
