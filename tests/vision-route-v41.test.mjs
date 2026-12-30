// Regression tests for DSH 0.4 DeepSeek-V4.1-Flash native vision integration:
// 1. deepseek-vision adapter exposes prepareCall() for DSH 0.3/0.4 runtimes.
// 2. deepseek-vision preserves native image blocks when the delegated model
//    already declares inputModalities: ['text', 'image'] (deepseek-flash), and
//    strips them only for text-only models (deepseek-v4-pro).
// 3. agent/pre-step skips redundant transcription for native-vision models and
//    uses hostVision (zero-config DSH ctx.llm) for text-only models.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { installVisionRoute } from '../src/vision-route.mjs';
import { createHostVisionDescriber, describeFileWithProvenance, NATIVE_VISION_MODEL } from '../src/multimodal.mjs';

function fakeVisionHost() {
  let registeredAdapter = null;
  let preStepListener = null;
  const streamedRequests = [];
  const uniquePayload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(8)]);
  const models = [
    { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', inputModalities: ['text', 'image'] },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', inputModalities: ['text'] },
  ];

  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['deepseek-vision']);
        registeredAdapter = adapter;
        return () => { registeredAdapter = null; };
      },
      async listModels(provider) {
        return provider === 'deepseek-official' ? models : [];
      },
      async resolveModelInfo(provider, model) {
        if (provider === 'deepseek-official') {
          return models.find((m) => m.id === model) ?? { id: model, name: model, inputModalities: ['text'] };
        }
        return { id: model, name: model, inputModalities: ['text', 'image'] };
      },
      async *stream(options) {
        streamedRequests.push(options);
        yield { type: 'text-delta', text: 'host-flash-saw-red-square' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    attachments: {
      async readImage() {
        return { data: uniquePayload };
      },
      async saveImage(input) {
        return { id: 'att-1', mediaType: input.mediaType, name: input.name };
      },
    },
    on(event, listener) {
      if (event === 'agent/pre-step') preStepListener = listener;
      return () => {};
    },
  };

  return {
    ctx,
    streamedRequests,
    getAdapter: () => registeredAdapter,
    getPreStep: () => preStepListener,
  };
}

test('deepseek-vision implements prepareCall and passes images natively to V4.1-Flash while stripping for V4-Pro', async () => {
  const host = fakeVisionHost();
  const dispose = installVisionRoute(host.ctx, () => ({ vision_provider: 'native' }));
  try {
    const adapter = host.getAdapter();
    assert.equal(typeof adapter.prepareCall, 'function');

    const prepared = await adapter.prepareCall('deepseek-vision', 'deepseek-flash');
    assert.equal(prepared.model.id, 'deepseek-flash');
    assert.equal(typeof prepared.stream, 'function');

    const imageMsg = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: { id: 'img-1' } }] }];

    // Native-vision model (deepseek-flash): image block preserved.
    for await (const _chunk of prepared.stream({ provider: 'deepseek-vision', model: 'deepseek-flash', messages: imageMsg })) { /* consume */ }
    assert.equal(host.streamedRequests.at(-1).provider, 'deepseek-official');
    assert.equal(host.streamedRequests.at(-1).messages[0].content.some((b) => b.type === 'image'), true);

    // Text-only model (deepseek-v4-pro): image block stripped defensively.
    for await (const _chunk of adapter.stream({ provider: 'deepseek-vision', model: 'deepseek-v4-pro', messages: imageMsg })) { /* consume */ }
    assert.equal(host.streamedRequests.at(-1).provider, 'deepseek-official');
    assert.equal(host.streamedRequests.at(-1).messages[0].content.some((b) => b.type === 'image'), false);
  } finally {
    dispose();
  }
});

test('agent/pre-step skips transcription on native-vision models and transcribes via hostVision on text-only models', async () => {
  const host = fakeVisionHost();
  let hostVisionCalls = 0;
  const hostVision = async () => {
    hostVisionCalls += 1;
    return { text: 'a crisp architecture diagram', model: NATIVE_VISION_MODEL };
  };
  const dispose = installVisionRoute(host.ctx, () => ({ vision_provider: 'native' }), hostVision);
  try {
    const preStep = host.getPreStep();
    const msg = () => [{
      role: 'user',
      content: [{ type: 'image', attachment: { id: 'img-1', mediaType: 'image/png', name: 'shot.png' } }],
    }];

    // Native deepseek-official / deepseek-flash: skipped untouched.
    const nativeDecision = await preStep(
      { modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      async () => ({ kind: 'enter', messages: msg() }),
    );
    assert.equal(hostVisionCalls, 0);
    assert.equal(nativeDecision.messages[0].content.length, 1);

    // deepseek-vision wrapping native deepseek-flash: also skipped untouched.
    const wrappedNative = await preStep(
      { modelSelection: { provider: 'deepseek-vision', model: 'deepseek-flash' } },
      async () => ({ kind: 'enter', messages: msg() }),
    );
    assert.equal(hostVisionCalls, 0);
    assert.equal(wrappedNative.messages[0].content.length, 1);

    // deepseek-vision wrapping text-only deepseek-v4-pro: transcribed via hostVision.
    const proDecision = await preStep(
      { modelSelection: { provider: 'deepseek-vision', model: 'deepseek-v4-pro' } },
      async () => ({ kind: 'enter', messages: msg() }),
    );
    assert.equal(hostVisionCalls, 1);
    assert.equal(proDecision.messages[0].content.length, 2);
    assert.match(proDecision.messages[0].content[1].text, /a crisp architecture diagram/);
  } finally {
    dispose();
  }
});

test('createHostVisionDescriber streams through host ctx.llm using deepseek-flash without requiring an external API key', async () => {
  const host = fakeVisionHost();
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-v41-'));
  const imgPath = join(dir, 'sample.png');
  writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, Date.now() & 0xff]));
  try {
    const describer = createHostVisionDescriber(host.ctx);
    const result = await describeFileWithProvenance(() => ({ vision_provider: 'native' }), imgPath, 'What colour?', describer);
    assert.equal(result.text, 'host-flash-saw-red-square');
    assert.equal(result.model, 'deepseek-flash');
    assert.match(result.provider, /^host · deepseek-flash/);
    assert.equal(host.streamedRequests.length, 1);
    assert.equal(host.streamedRequests[0].provider, 'deepseek-official');
    assert.equal(host.streamedRequests[0].model, 'deepseek-flash');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
