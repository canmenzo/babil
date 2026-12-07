// The engine (src/offscreen.js) must never sit on "Loading model..." when its worker fails or goes quiet.
// Runs the real module, as built for Firefox and for Chrome, against a fake Worker and fake timers: npm test
import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';

const workers = [];
class FakeWorker {
  constructor(url) {
    this.url = url;
    this.posted = [];
    workers.push(this);
  }
  postMessage(m) {
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
}

const sent = [];
let chromeListener;
globalThis.window = globalThis;
globalThis.Worker = FakeWorker;
globalThis.chrome = {
  runtime: {
    sendMessage: (m) => sent.push(m) && Promise.resolve(),
    onMessage: { addListener: (f) => (chromeListener = f) },
  },
};
window.__babilHandleBgMessage = (m) => sent.push(m);
mock.timers.enable({ apis: ['setTimeout'] });

async function loadEngine(firefox) {
  const { outputFiles } = await esbuild.build({
    entryPoints: ['src/offscreen.js'],
    bundle: true,
    write: false,
    format: 'esm',
    define: { FIREFOX_BUILD: String(firefox) },
  });
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const receive = firefox ? window.__babilEngineMessage : chromeListener;
  return (m) => receive({ target: 'offscreen', ...m });
}

for (const firefox of [true, false]) {
  const engine = await loadEngine(firefox);
  const lastStatus = () => {
    const { state, text } = sent.filter((m) => m.type === 'status').at(-1);
    return { state, text };
  };
  const fromWorker = (data) => workers.at(-1).onmessage({ data });

  function start() {
    sent.length = 0;
    engine({ type: 'start-frames', settings: { model: 'base', source: 'en', target: 'en' } });
    assert.deepEqual(lastStatus().text, ['status_model_loading']);
    return workers.at(-1);
  }

  function retryWorks() {
    const w = start();
    fromWorker({ type: 'progress', progress: 40, fromDisk: false });
    fromWorker({ type: 'ready', device: 'wasm', model: 'base' });
    assert.equal(lastStatus().state, 'running');
    mock.timers.tick(10 * 60000);
    assert.equal(lastStatus().state, 'running', 'no stall timer after ready');
    engine({ type: 'stop' });
    assert.equal(w.terminated, true);
  }

  describe(firefox ? 'Firefox build' : 'Chrome build', () => {
    test('a worker that fails to start ends in an error, and Start works again', () => {
      const w = start();
      w.onerror({ message: '' });
      assert.deepEqual(lastStatus(), { state: 'error', text: ['status_model_failed', 'asr-worker.js'] });
      assert.equal(w.terminated, true);
      assert.equal(sent.filter((m) => m.type === 'status' && m.state !== 'loading').length, 1, 'one final status, not overwritten');
      retryWorks();
    });

    test('a load error keeps its message instead of a bare "Error"', () => {
      start();
      fromWorker({ type: 'error', message: 'Security error when calling GetDirectory' });
      assert.deepEqual(lastStatus(), { state: 'error', text: ['status_model_failed', 'Security error when calling GetDirectory'] });
      retryWorks();
    });

    test('a network failure says to check the connection', () => {
      for (const message of ['NetworkError when attempting to fetch resource.', 'Error in input stream', 'Failed to fetch']) {
        start();
        fromWorker({ type: 'error', message });
        assert.equal(lastStatus().text[0], 'status_model_offline', message);
      }
      retryWorks();
    });

    test('a silent worker times out with a stalled-download error', () => {
      const w = start();
      mock.timers.tick(119000);
      assert.equal(lastStatus().state, 'loading');
      mock.timers.tick(1000);
      assert.deepEqual(lastStatus(), { state: 'error', text: ['status_model_stalled'] });
      assert.equal(w.terminated, true);
      retryWorks();
    });

    test('progress keeps the download alive; a stall after it still fails', () => {
      start();
      for (let p = 10; p < 100; p += 10) {
        mock.timers.tick(100000);
        fromWorker({ type: 'progress', progress: p, fromDisk: false });
      }
      mock.timers.tick(100000);
      fromWorker({ type: 'alive' });
      assert.equal(lastStatus().state, 'loading');
      mock.timers.tick(120000);
      assert.deepEqual(lastStatus().text, ['status_model_stalled']);
      retryWorks();
    });

    test('building the model after the download gets longer before it counts as stuck', () => {
      start();
      fromWorker({ type: 'progress', progress: 100, fromDisk: true });
      mock.timers.tick(299000);
      assert.equal(lastStatus().state, 'loading');
      mock.timers.tick(1000);
      assert.deepEqual(lastStatus().text, ['status_model_prepare_stalled']);
      retryWorks();
    });

    test('without storage the progress says the model is not kept', () => {
      start();
      fromWorker({ type: 'progress', progress: 12.4, fromDisk: null });
      assert.deepEqual(lastStatus().text, ['status_model_downloading_unsaved_pct', 12]);
      fromWorker({ type: 'progress', progress: 50, fromDisk: false });
      assert.deepEqual(lastStatus().text, ['status_model_downloading_pct', 50]);
      engine({ type: 'stop' });
    });
  });
}
