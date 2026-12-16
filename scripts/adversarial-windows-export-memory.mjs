// Throwaway adversarial test for the Windows master-copy memory fix.
// Runs on a real windows-latest runner, holds real physical memory below 4 GiB,
// then compares 0.5.7 (two copy workers) with the fix (one worker) using real FFmpeg.
// Run as: node --expose-gc scripts/adversarial-windows-export-memory.mjs
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GiB = 2 ** 30;
const MiB = 2 ** 20;
const EXPECTED_FRAMES = 120;
const FINE_THRESHOLD = 4 * GiB;
const TARGET_FREE = 3.5 * GiB;
const SOURCE_PATTERNS = [
  { name: 'testsrc2', pattern: 'testsrc2=s=1080x1920:r=30:d=4' },
  { name: 'smptebars', pattern: 'smptebars=s=1080x1920:r=30:d=4' },
];
const SELF = fileURLToPath(import.meta.url);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function startFfmpegMonitor(dir) {
  const ps1 = join(dir, 'monitor.ps1');
  const stop = join(dir, 'monitor.stop');
  const out = join(dir, 'monitor.out');
  const ready = join(dir, 'monitor.ready');
  const lines = [
    'param([string]$Stop, [string]$Out, [string]$Ready)',
    '$peak = [int64]0',
    "Set-Content -LiteralPath $Ready -Value 'ready'",
    'while (-not (Test-Path -LiteralPath $Stop)) {',
    '  $sum = [int64]0',
    '  $procs = @(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue)',
    '  foreach ($p in $procs) { try { $sum += $p.WorkingSet64 } catch { } }',
    '  if ($sum -gt $peak) { $peak = $sum }',
    '  Start-Sleep -Milliseconds 80',
    '}',
    'Set-Content -LiteralPath $Out -Value $peak',
  ];
  writeFileSync(ps1, lines.join('\r\n'));
  let spawnError = null;
  let exited = false;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1,
    '-Stop', stop, '-Out', out, '-Ready', ready], { windowsHide: true, stdio: 'ignore' });
  child.on('error', error => { spawnError = error; });
  child.once('exit', () => { exited = true; });
  return {
    async ready() {
      for (let i = 0; i < 600; i++) {
        if (spawnError) throw spawnError;
        if (existsSync(ready)) return;
        if (exited) throw new Error('ffmpeg memory monitor exited before ready');
        await delay(50);
      }
      throw new Error('ffmpeg memory monitor did not start');
    },
    async stop() {
      writeFileSync(stop, 'stop');
      const until = Date.now() + 8000;
      while (!exited && Date.now() < until) await delay(50);
      if (!exited) try { child.kill(); } catch { /* ended */ }
      if (spawnError) throw spawnError;
      if (!existsSync(out)) throw new Error('ffmpeg memory monitor wrote no peak');
      const value = Number(readFileSync(out, 'utf8').trim());
      if (!Number.isFinite(value) || value < 0) throw new Error('invalid ffmpeg memory monitor value: ' + value);
      return value;
    },
  };
}

async function workerMain() {
  const label = process.env.ADV_LABEL;
  const root = process.env.ADV_ROOT;
  const scenarioRoot = process.env.ADV_SCENARIO_ROOT;
  const moduleFile = join(process.env.ADV_MODULE_ROOT, 'packages/openfilm/src/seekable.mjs');
  const { seekableCopies, observeMediaCopies } = await import(pathToFileURL(moduleFile).href);
  const sources = SOURCE_PATTERNS.map(item => join(root, 'sources', item.name + '.mp4'));
  const inputs = sources.map((source, index) => {
    const file = join(scenarioRoot, 'input-' + index + '.mp4');
    copyFileSync(source, file);
    return file;
  });
  const monitor = startFfmpegMonitor(scenarioRoot);
  await monitor.ready();
  const events = [];
  let active = 0;
  let peakConcurrent = 0;
  const freeSamples = [];
  const timer = setInterval(() => { freeSamples.push(os.freemem()); }, 100);
  const started = Date.now();
  const startFreeBytes = os.freemem();
  let copies = null;
  let error = null;
  try {
    copies = await observeMediaCopies(event => {
      events.push({ kind: event.kind, scope: event.scope, state: event.state, durationMs: event.durationMs ?? null });
      if (event.state === 'started') {
        active++;
        if (active > peakConcurrent) peakConcurrent = active;
      } else if (active > 0) active--;
    }, () => seekableCopies(inputs, scenarioRoot, { fine: true, slow: true }));
  } catch (caught) {
    error = caught && caught.stack ? caught.stack : String(caught);
  } finally {
    clearInterval(timer);
  }
  let monitorError = null;
  let ffmpegPeakWorkingSetBytes = null;
  try { ffmpegPeakWorkingSetBytes = await monitor.stop(); }
  catch (caught) { monitorError = caught && caught.stack ? caught.stack : String(caught); }
  const elapsedMs = Date.now() - started;
  const copyFiles = inputs.map(file => copies && copies.get(file) ? copies.get(file) : null);
  const minFreeBytes = freeSamples.length ? Math.min(...freeSamples) : os.freemem();
  const result = {
    label, platform: process.platform, moduleFile, startFreeBytes, minFreeBytes, freeSamples: freeSamples.length,
    elapsedMs, peakConcurrent, activeAtEnd: active, success: !error && !monitorError && copies?.size === inputs.length,
    error, monitorError, copyCount: copies ? copies.size : 0, copyFiles, ffmpegPeakWorkingSetBytes, events,
  };
  writeFileSync(join(scenarioRoot, 'result.json'), JSON.stringify(result, null, 2));
  console.log('ADVERSARIAL_RESULT ' + JSON.stringify(result));
}

function makeSources(dir) {
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const item of SOURCE_PATTERNS) {
    const file = join(dir, item.name + '.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', item.pattern, '-c:v', 'libx264',
      '-preset', 'ultrafast', '-g', '120', '-pix_fmt', 'yuv420p', file], { windowsHide: true });
    if (!existsSync(file)) throw new Error('ffmpeg did not create source ' + file);
    files.push(file);
  }
  return files;
}

function frameLines(file) {
  const text = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-fps_mode', 'passthrough',
    '-f', 'framehash', '-hash', 'sha256', '-'], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * MiB });
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}

function createPressure() {
  const held = [];
  const page = randomBytes(4096);
  let heldBytes = 0;
  const total = os.totalmem();
  const cap = Math.min(12 * GiB, Math.floor(total * 0.72));
  const fill = () => {
    while (heldBytes < cap && os.freemem() > TARGET_FREE) {
      const chunk = Buffer.allocUnsafe(256 * MiB);
      for (let offset = 0; offset < chunk.length; offset += page.length) page.copy(chunk, offset);
      held.push(chunk);
      heldBytes += chunk.length;
    }
    return os.freemem();
  };
  return {
    held,
    get allocatedBytes() { return heldBytes; },
    get capBytes() { return cap; },
    fill,
    release() { held.length = 0; },
  };
}

function runWorker(label, root, moduleRoot) {
  const scenarioRoot = join(root, 'work', label);
  mkdirSync(scenarioRoot, { recursive: true });
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SELF, '--worker'], {
      env: { ...process.env, ADV_LABEL: label, ADV_ROOT: root, ADV_SCENARIO_ROOT: scenarioRoot, ADV_MODULE_ROOT: moduleRoot },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      const line = stdout.split(/\r?\n/).find(item => item.startsWith('ADVERSARIAL_RESULT '));
      if (!line) {
        reject(new Error('worker ' + label + ' exited ' + code + ' without a result\n' + stdout + '\n' + stderr));
        return;
      }
      try { resolvePromise(JSON.parse(line.slice('ADVERSARIAL_RESULT '.length))); }
      catch (error) { reject(error); }
    });
  });
}

function compareFrames(baseline, fixedLow, fixedHigh) {
  const results = [];
  for (let index = 0; index < SOURCE_PATTERNS.length; index++) {
    const baseFile = baseline?.copyFiles?.[index];
    const lowFile = fixedLow?.copyFiles?.[index];
    const highFile = fixedHigh?.copyFiles?.[index];
    const entry = { source: SOURCE_PATTERNS[index].name, framesBaseline: null, framesFixedLow: null,
      framesFixedHigh: null, baselineMatchesFixedLow: false, baselineMatchesFixedHigh: null, error: null };
    try {
      if (!baseFile || !lowFile || !existsSync(baseFile) || !existsSync(lowFile)) throw new Error('missing copy file');
      const baseLines = frameLines(baseFile);
      const lowLines = frameLines(lowFile);
      entry.framesBaseline = baseLines.length;
      entry.framesFixedLow = lowLines.length;
      entry.baselineMatchesFixedLow = baseLines.length === EXPECTED_FRAMES && lowLines.length === EXPECTED_FRAMES
        && baseLines.every((line, frame) => line === lowLines[frame]);
      if (highFile && existsSync(highFile)) {
        const highLines = frameLines(highFile);
        entry.framesFixedHigh = highLines.length;
        entry.baselineMatchesFixedHigh = highLines.length === EXPECTED_FRAMES
          && baseLines.every((line, frame) => line === highLines[frame]);
      }
    } catch (caught) {
      entry.error = caught && caught.message ? caught.message : String(caught);
    }
    results.push(entry);
  }
  return results;
}

function summarize(result) {
  if (!result) return null;
  const states = {};
  for (const event of result.events) states[event.state] = (states[event.state] || 0) + 1;
  return {
    label: result.label, platform: result.platform, success: result.success, error: result.error, monitorError: result.monitorError,
    startFreeGiB: +(result.startFreeBytes / GiB).toFixed(3), minFreeGiB: +(result.minFreeBytes / GiB).toFixed(3),
    peakConcurrent: result.peakConcurrent, copyCount: result.copyCount, elapsedMs: result.elapsedMs,
    ffmpegPeakMiB: result.ffmpegPeakWorkingSetBytes == null ? null : +(result.ffmpegPeakWorkingSetBytes / MiB).toFixed(1),
    events: states,
  };
}

async function parentMain() {
  if (process.platform !== 'win32') throw new Error('This adversarial test must run on a real Windows runner.');
  const fixedRoot = resolve(process.env.FIXED_ROOT || process.cwd());
  const baselineRoot = resolve(process.env.BASELINE_ROOT || '');
  if (!baselineRoot || !existsSync(join(baselineRoot, 'packages/openfilm/src/seekable.mjs'))) {
    throw new Error('BASELINE_ROOT does not contain packages/openfilm/src/seekable.mjs');
  }
  if (!existsSync(join(fixedRoot, 'packages/openfilm/src/seekable.mjs'))) {
    throw new Error('FIXED_ROOT does not contain packages/openfilm/src/seekable.mjs');
  }
  const root = mkdtempSync(join(process.env.RUNNER_TEMP || os.tmpdir(), 'of-win-memory-adv-'));
  mkdirSync(join(root, 'sources'), { recursive: true });
  mkdirSync(join(root, 'work'), { recursive: true });
  const failures = [];
  let report = null;
  const pressure = createPressure();
  try {
    const sourceFiles = makeSources(join(root, 'sources'));
    const env = {
      platform: process.platform, release: os.release(), version: typeof os.version === 'function' ? os.version() : null,
      totalMemGiB: +(os.totalmem() / GiB).toFixed(2), initialFreeGiB: +(os.freemem() / GiB).toFixed(2),
      sourceFiles, root, fixedRoot, baselineRoot,
    };
    console.log('ADVERSARIAL_ENV ' + JSON.stringify(env));
    const freeAfterFill = pressure.fill();
    const pressureInfo = {
      targetFreeGiB: +(TARGET_FREE / GiB).toFixed(2), allocatedGiB: +(pressure.allocatedBytes / GiB).toFixed(2),
      capGiB: +(pressure.capBytes / GiB).toFixed(2), freeAfterFillGiB: +(freeAfterFill / GiB).toFixed(2),
    };
    console.log('ADVERSARIAL_PRESSURE ' + JSON.stringify(pressureInfo));
    if (freeAfterFill >= FINE_THRESHOLD) {
      failures.push('could not bring real Windows free memory below the 4 GiB threshold (free=' + pressureInfo.freeAfterFillGiB + ' GiB)');
    }
    let baseline = null;
    let fixedLow = null;
    let fixedHigh = null;
    let frames = [];
    let freeAfterReleaseGiB = null;
    try {
      baseline = await runWorker('baseline-0.5.7', root, baselineRoot);
      pressure.fill();
      fixedLow = await runWorker('fixed-low-memory', root, fixedRoot);
      pressure.release();
      let freeNow = os.freemem();
      for (let attempt = 0; attempt < 30 && freeNow <= FINE_THRESHOLD + 0.25 * GiB; attempt++) {
        if (typeof global.gc === 'function') global.gc();
        await delay(400);
        freeNow = os.freemem();
      }
      freeAfterReleaseGiB = +(freeNow / GiB).toFixed(2);
      if (freeNow > FINE_THRESHOLD + 0.25 * GiB) fixedHigh = await runWorker('fixed-high-memory', root, fixedRoot);
      frames = compareFrames(baseline, fixedLow, fixedHigh);
      const check = (ok, message) => { if (!ok) failures.push(message); };
      check(baseline.startFreeBytes < FINE_THRESHOLD, 'baseline did not run below 4 GiB free memory');
      check(fixedLow.startFreeBytes < FINE_THRESHOLD, 'fixed run did not run below 4 GiB free memory');
      check(baseline.peakConcurrent === 2, 'baseline should run 2 concurrent copy workers, saw ' + baseline.peakConcurrent);
      check(fixedLow.peakConcurrent === 1, 'fixed should run 1 concurrent copy worker, saw ' + fixedLow.peakConcurrent);
      check(baseline.success && baseline.copyCount === 2, 'baseline copy preparation failed');
      check(fixedLow.success && fixedLow.copyCount === 2, 'fixed copy preparation failed');
      if (baseline.ffmpegPeakWorkingSetBytes != null && fixedLow.ffmpegPeakWorkingSetBytes != null) {
        check(fixedLow.ffmpegPeakWorkingSetBytes < baseline.ffmpegPeakWorkingSetBytes,
          'fixed FFmpeg working set peak was not lower than baseline');
      } else {
        failures.push('could not measure FFmpeg working set peak');
      }
      check(frames.length === SOURCE_PATTERNS.length && frames.every(item => item.baselineMatchesFixedLow),
        'serial and parallel copies do not have identical decoded frames/timestamps');
      if (freeAfterReleaseGiB != null && freeAfterReleaseGiB > 4.25) {
        check(fixedHigh && fixedHigh.peakConcurrent === 2, 'fixed should return to 2 workers when memory is ample, saw ' + fixedHigh?.peakConcurrent);
        check(fixedHigh && fixedHigh.success, 'fixed high-memory copy preparation failed');
        check(frames.every(item => item.baselineMatchesFixedHigh === true), 'high-memory copies do not match baseline frames');
      } else {
        failures.push('free memory did not recover above 4.25 GiB for the high-memory control');
      }
    } catch (error) {
      failures.push('worker execution error: ' + (error && error.stack ? error.stack : String(error)));
    }
    report = {
      env, pressure: { ...pressureInfo, freeAfterReleaseGiB }, baseline: summarize(baseline), fixedLow: summarize(fixedLow),
      fixedHigh: summarize(fixedHigh), frames, failures,
    };
    console.log('ADVERSARIAL_REPORT_BEGIN');
    console.log(JSON.stringify(report, null, 2));
    console.log('ADVERSARIAL_REPORT_END');
  } finally {
    pressure.release();
    try { if (typeof global.gc === 'function') global.gc(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* temp kept */ }
  }
  if (failures.length) process.exitCode = 1;
}

if (process.argv.includes('--worker')) await workerMain();
else await parentMain();
