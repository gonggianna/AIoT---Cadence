'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const [url, directory] = process.argv.slice(2);

async function main() {
  const browser = await chromium.launch({
    channel: process.env.CADENCE_BROWSER || 'msedge',
    headless: true,
    args: ['--mute-audio', '--disable-background-timer-throttling']
  });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => liveMode && eventSource.readyState === EventSource.OPEN);
    await page.locator('#start').click();
    await page.waitForFunction(() => ctx?.state === 'running' && current !== null);
    await page.evaluate(() => {
      const probe = globalThis.cadenceProbe = { blocks: [], clock: null };
      const original = AudioParam.prototype.setValueCurveAtTime;
      AudioParam.prototype.setValueCurveAtTime = function (values, start, duration) {
        if (probe.clock === null) {
          const audioTime = ctx.currentTime;
          const epochMs = performance.timeOrigin + performance.now();
          probe.clock = { audioTime, epochMs, start, duration };
        }
        return original.call(this, values, start, duration);
      };
      const tap = ctx.createScriptProcessor(2048, 1, 1);
      tap.onaudioprocess = event => {
        const pcm = event.inputBuffer.getChannelData(0);
        probe.blocks.push({
          audioTime: event.playbackTime - pcm.length / ctx.sampleRate,
          samples: Float32Array.from(pcm)
        });
      };
      master.connect(tap);
      tap.connect(ctx.destination);
    });
    await fs.writeFile(path.join(directory, 'player-ready'), '');
    await page.waitForFunction(() => logs.some(entry => entry.action === 'crossfade_completed'),
      null, { timeout: 45000 });
    await page.waitForTimeout(400);
    const result = await page.evaluate(() => {
      const { blocks, clock } = globalThis.cadenceProbe;
      const blockDuration = blocks[0].samples.length / ctx.sampleRate;
      const overlap = blocks.filter(b => b.audioTime >= clock.start &&
        b.audioTime + blockDuration <= clock.start + clock.duration);
      const rms = overlap.map(b => Math.sqrt(b.samples.reduce((sum, v) => sum + v * v, 0) / b.samples.length));
      const rmsFloor = rms.length ? Math.min(...rms) : null;
      const maxCaptureSpacingMs = 1000 * Math.max(0, ...overlap.slice(1).map((b, i) => b.audioTime - overlap[i].audioTime));
      const bytes = new Uint8Array(blocks.reduce((n, b) => n + b.samples.length * 2, 0));
      const view = new DataView(bytes.buffer);
      let offset = 0;
      for (const block of blocks) for (const sample of block.samples) {
        view.setInt16(offset, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true);
        offset += 2;
      }
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return {
        pcm: btoa(binary), sampleRate: ctx.sampleRate, blockDurationMs: blockDuration * 1000,
        overlapBlocks: overlap.length, rmsFloor, maxCaptureSpacingMs, clock,
        estimatedStartEpochMs: clock.epochMs + (clock.start - clock.audioTime) * 1000,
        playbackLogs: logs.filter(entry => entry.action.startsWith('crossfade'))
      };
    });
    const pcm = Buffer.from(result.pcm, 'base64');
    delete result.pcm;
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(result.sampleRate, 24); header.writeUInt32LE(result.sampleRate * 2, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
    await fs.writeFile(path.join(directory, 'cadence_crossfade_capture.wav'), Buffer.concat([header, pcm]));
    await fs.writeFile(path.join(directory, 'playback-result.json'), JSON.stringify(result));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
