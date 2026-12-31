#!/usr/bin/env node
/**
 * server.js v2.0 — Unified Final
 * Handles: gzip, AES-256-GCM, SHA256, auth token, DELETE_TEST
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');
const { Transform } = require('stream');

const args = process.argv.slice(2);
function getArg(n, d) { const i = args.indexOf(n); return i === -1 ? d : (args[i + 1] || d); }

const PORT = parseInt(getArg('-lport', '2222'), 10);
const SAVE_PATH = getArg('-save-path', './received');
const PASSWORD = getArg('-password', '');
const TOKEN = getArg('-token', '');
const VERBOSE = !args.includes('-quiet');

fs.mkdirSync(SAVE_PATH, { recursive: true });

function humanSize(b) {
  if (!b) return '0 B';
  const u = ['B','KB','MB','GB','TB'];
  const i = Math.floor(Math.log(b) / Math.log(1024));
  return `${(b / Math.pow(1024, i)).toFixed(2)}${u[i]}`;
}
function log(...a) { if (VERBOSE) console.log(...a); }
function deriveKey(pw, salt) { return crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }); }

let fileSeq = 0;
function safeName(origPath) {
  const base = path.basename(origPath);
  const ext = path.extname(base).slice(0, 10);
  const ascii = base.replace(ext, '').replace(/[^\x20-\x7E]/g, '_').replace(/[^\w.\-() ]/g, '_').slice(0, 40);
  const hash = crypto.createHash('md5').update(origPath).digest('hex').slice(0, 8);
  return `${String(++fileSeq).padStart(5, '0')}_${ascii}_${hash}${ext}`;
}

const server = net.createServer(sock => {
  const remote = `${sock.remoteAddress}:${sock.remotePort}`;
  log(`[+] Connection from ${remote}`);
  sock.setNoDelay(true);
  sock.setKeepAlive(true, 10000);

  let buf = Buffer.alloc(0);
  let state = 'HELLO';
  let expected = 0, received = 0;
  let destPath = null, destStream = null;
  let startTime = 0, lastDraw = 0;
  let flags = {};
  let isTest = false, keepTest = false;
  let lastTestPath = null;
  let shaExpected = '';
  let hash = null;
  let decipher = null;
  let gunzip = null;
  let pipeline = null;
  let authTagExpected = null;
  let pipeEnded = false;

  function reset() {
    expected = 0; received = 0; destPath = null; destStream = null;
    flags = {}; isTest = false; keepTest = false;
    shaExpected = ''; hash = null; decipher = null; gunzip = null;
    pipeline = null; authTagExpected = null; pipeEnded = false;
  }

  function drawProgress(force = false) {
    const now = Date.now();
    if (!force && now - lastDraw < 100) return;
    lastDraw = now;
    const el = (now - startTime) / 1000 || 0.001;
    const sp = received / el;
    const pct = expected ? (received / expected) * 100 : 100;
    const w = 30, f = Math.floor((pct / 100) * w);
    const bar = '█'.repeat(f) + '░'.repeat(w - f);
    process.stdout.write(`\r  [${bar}] ${pct.toFixed(1).padStart(5)}%  ${humanSize(received)}/${humanSize(expected)}  ${humanSize(sp)}/s   `);
  }

  function parseFlags(str) {
    const out = {};
    for (const p of str.split(',')) {
      if (!p) continue;
      const i = p.indexOf('=');
      if (i === -1) out[p] = true;
      else out[p.slice(0, i)] = p.slice(i + 1);
    }
    return out;
  }

  function buildPipeline() {
    const stages = [];
    if (decipher) stages.push(decipher);
    if (gunzip) stages.push(gunzip);
    if (hash) {
      const h = new Transform({
        transform(c, e, cb) { hash.update(c); cb(null, c); }
      });
      stages.push(h);
    }
    stages.push(destStream);
    for (let i = 0; i < stages.length - 1; i++) stages[i].pipe(stages[i + 1]);
    pipeline = stages[0];
  }

  function feedData(chunk) {
    if (!pipeline) buildPipeline();
    pipeline.write(chunk);
  }

  function finishPipeline(cb) {
    if (!pipeline) {
      if (destStream) destStream.end(cb); else cb();
      return;
    }
    pipeline.end(cb);
  }

  function handleLine(line) {
    if (state === 'HELLO') {
      if (!line.startsWith('HELLO')) { sock.write('ERR bad hello\n'); sock.destroy(); return; }
      if (TOKEN) {
        const m = line.match(/AUTH=([0-9a-f]+)/);
        const expectedAuth = crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 16);
        if (!m || m[1] !== expectedAuth) { sock.write('ERR unauthorized\n'); sock.destroy(); return; }
      }
      sock.write('OK hello\n');
      state = 'IDLE';
      return;
    }

    if (state === 'IDLE') {
      if (line === 'DELETE_TEST') {
        if (lastTestPath && fs.existsSync(lastTestPath)) {
          try { fs.unlinkSync(lastTestPath); log(`[🗑️] Deleted: ${lastTestPath}`); sock.write('OK deleted\n'); }
          catch (e) { sock.write(`ERR ${e.message}\n`); }
        } else sock.write('OK nothing\n');
        return;
      }

      const parts = line.split('\t');
      if (parts.length < 2) { sock.write('ERR bad header\n'); return; }
      const size = parseInt(parts[0], 10);
      const orig = parts[1];
      flags = parseFlags(parts[2] || '');
      if (isNaN(size) || size < 0) { sock.write('ERR bad size\n'); return; }

      isTest = !!flags['TEST'];
      keepTest = !!flags['KEEP'];
      shaExpected = flags['sha'] || '';
      expected = size;
      received = 0;
      destPath = path.join(SAVE_PATH, safeName(orig));
      destStream = fs.createWriteStream(destPath, { highWaterMark: 1024 * 1024 });
      destStream.on('error', e => { log(`[!] Write error: ${e.message}`); try { sock.write('ERR write\n'); } catch (_) {} sock.destroy(); });

      if (flags['enc']) {
        if (!PASSWORD) { sock.write('ERR no-password\n'); destStream.end(); return; }
        const salt = Buffer.from(flags['salt'], 'base64');
        const iv = Buffer.from(flags['iv'], 'base64');
        const key = deriveKey(PASSWORD, salt);
        decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      }
      if (flags['gz']) {
        gunzip = zlib.createGunzip();
        gunzip.on('error', e => { log(`[!] Gunzip: ${e.message}`); try { sock.write('ERR gunzip\n'); } catch (_) {} sock.destroy(); });
      }
      if (shaExpected) hash = crypto.createHash('sha256');

      startTime = Date.now();
      lastDraw = 0;
      log(`\n[>] Receiving${isTest ? ' [TEST]' : ''}${flags['enc'] ? ' [ENC]' : ''}${flags['gz'] ? ' [GZ]' : ''}: ${orig}`);
      log(`    -> ${destPath}  (${humanSize(size)})`);
      sock.write('OK\n');

      if (size === 0) {
        finalizeEmpty();
      } else {
        state = 'DATA';
      }
      return;
    }
  }

  function finalizeEmpty() {
    finishPipeline(() => {
      sock.write('OK done\n');
      finalizeHash();
      reset();
      state = 'IDLE';
    });
  }

  function finalizeHash() {
    if (shaExpected && hash) {
      const got = hash.digest('hex');
      if (got === shaExpected) {
        sock.write(`OK HASH ${got}\n`);
        log(`[✓] SHA256 OK: ${got.slice(0, 16)}...`);
      } else {
        sock.write(`ERR HASH\n`);
        log(`[✗] SHA256 MISMATCH: exp=${shaExpected.slice(0, 16)} got=${got.slice(0, 16)}`);
      }
    }
  }

  function processBufferLines() {
    let idx;
    while ((idx = buf.indexOf(0x0a)) !== -1 && state !== 'DATA') {
      const line = buf.slice(0, idx).toString('utf8').replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      handleLine(line);
    }
    if (state === 'DATA' && buf.length > 0) {
      const b = buf; buf = Buffer.alloc(0);
      sock.emit('data', b);
    }
  }

  sock.on('data', chunk => {
    if (state !== 'DATA' && state !== 'AWAIT_TAG') {
      buf = Buffer.concat([buf, chunk]);
      processBufferLines();
      return;
    }

    if (state === 'AWAIT_TAG') {
      buf = Buffer.concat([buf, chunk]);
      let idx;
      while ((idx = buf.indexOf(0x0a)) !== -1) {
        const line = buf.slice(0, idx).toString('utf8').replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('AUTHTAG ')) {
          try {
            const tag = Buffer.from(line.slice(8).trim(), 'base64');
            if (decipher) decipher.setAuthTag(tag);
            log(`[✓] AuthTag set`);
            finishPipeline(() => {
              drawProgress(true);
              process.stdout.write('\n');
              const el = (Date.now() - startTime) / 1000;
              log(`[✓] Saved: ${destPath}  (${humanSize(received)}, ${humanSize(received / el)}/s)`);
              if (isTest && !keepTest) lastTestPath = destPath;
              sock.write('OK done\n');
              finalizeHash();
              reset();
              state = 'IDLE';
            });
          } catch (e) {
            log(`[!] AuthTag error: ${e.message}`);
            sock.write(`ERR authTag\n`);
            sock.destroy();
          }
          return;
        }
      }
      return;
    }

    // DATA
    const need = expected - received;
    const take = Math.min(need, chunk.length);
    if (take > 0) {
      received += take;
      feedData(chunk.slice(0, take));
      drawProgress();
    }
    if (received >= expected) {
      state = 'AWAIT_TAG';
      if (chunk.length > take) buf = Buffer.concat([buf, chunk.slice(take)]);
      // إذا لم يكن هناك تشفير، أنهِ مباشرة
      if (!decipher) {
        finishPipeline(() => {
          drawProgress(true);
          process.stdout.write('\n');
          const el = (Date.now() - startTime) / 1000;
          log(`[✓] Saved: ${destPath}  (${humanSize(received)}, ${humanSize(received / el)}/s)`);
          if (isTest && !keepTest) lastTestPath = destPath;
          sock.write('OK done\n');
          finalizeHash();
          reset();
          state = 'IDLE';
          if (buf.length > 0) { const b = buf; buf = Buffer.alloc(0); sock.emit('data', b); }
        });
      } else {
        processBufferLines();
      }
    }
  });

  sock.on('error', e => { log(`[!] Socket error (${remote}): ${e.message}`); if (destStream) { try { destStream.end(); } catch (_) {} } });
  sock.on('close', () => { if (destStream) { try { destStream.end(); } catch (_) {} } log(`[-] Disconnected: ${remote}`); });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[*] Loot server v2.0 on 0.0.0.0:${PORT}`);
  console.log(`[*] Save: ${path.resolve(SAVE_PATH)}`);
  console.log(`[*] Password: ${PASSWORD ? '✅ set' : '❌ not set'}`);
  console.log(`[*] Token: ${TOKEN ? '✅ set' : '❌ not set'}`);
});
