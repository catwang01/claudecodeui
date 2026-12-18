import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
let warnedMissingRipgrep = false;

function resolveRipgrep() {
  const platforms = [`${process.platform}-${process.arch}`];
  if (process.platform === 'linux') platforms.push(`linuxmusl-${process.arch}`);
  for (const platform of platforms) {
    try {
      const root = path.dirname(require.resolve(`@github/copilot-sdk-${platform}/package.json`));
      const executable = path.join(root, 'ripgrep', 'bin', `${process.platform}-${process.arch}`,
        process.platform === 'win32' ? 'rg.exe' : 'rg');
      if (existsSync(executable)) return executable;
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  return 'rg';
}

function candidatePatterns(words) {
  // JS lowercasing can expand U+0130 to i + combining dot. A shorter fragment
  // remains a conservative filter even when ripgrep's Unicode folding differs.
  const fragments = words.flatMap(word => word.split('i\u0307')).filter(Boolean);
  const word = [...(fragments.sort((a, b) => b.length - a.length)[0] || '')].slice(0, 128).join('');
  const patterns = word ? [word, JSON.stringify(word).slice(1, -1)] : ['i\u0307', '\u0130'];
  if (word?.includes('i')) patterns.push('\u0130');
  const escapedCharacters = new Set((word ? word + word.toUpperCase() : '')
    .split('').map(character => character.charCodeAt(0).toString(16).padStart(4, '0')));
  if (word?.includes('i')) escapedCharacters.add('0130');
  if (word?.includes('k')) escapedCharacters.add('212a');
  // Only escapes relevant to the keyword should broaden ASCII/CJK searches.
  // Treating every Unicode escape as a candidate also selects ANSI tool logs.
  const hasUnicodeCaseVariants = !word || [...word].some(character =>
    character.charCodeAt(0) > 127 && character.toLowerCase() !== character.toUpperCase());
  const unicodePattern = hasUnicodeCaseVariants
    ? String.raw`\\u[0-9a-f]{4}`
    : String.raw`\\u(?:${[...escapedCharacters].join('|')})`;
  return [
    ...[...new Set(patterns)]
      .filter(pattern => !pattern.includes('\0'))
      .map(pattern => pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replaceAll('/', String.raw`\\?/`)),
    unicodePattern,
  ];
}

export async function* findConversationCandidates(filePaths, words, signal) {
  const files = [...new Set(filePaths)];
  const patterns = candidatePatterns(words);
  const executable = resolveRipgrep();
  let unavailable = false;

  for (let offset = 0; offset < files.length;) {
    if (signal?.aborted) return;
    const batch = [];
    let argumentLength = 0;
    while (offset < files.length && (argumentLength < 14000 || batch.length === 0)) {
      const file = files[offset++];
      batch.push(file);
      argumentLength += file.length + 3;
    }
    if (unavailable) {
      for (const file of batch) {
        if (signal?.aborted) return;
        yield file;
      }
      continue;
    }

    const child = childProcess.spawn(executable, [
      '--no-config', '--text', '--ignore-case',
      '--files-with-matches', '--null', '--threads', '1',
      ...patterns.flatMap(pattern => ['-e', pattern]), '--', ...batch,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let processError;
    let stderr = '';
    let closed = false;
    const exited = new Promise(resolve => {
      child.once('error', error => { processError = error; });
      child.once('close', code => { closed = true; resolve(code); });
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-8192);
    });
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    const yielded = new Set();
    try {
      if (signal?.aborted) {
        abort();
        return;
      }
      child.stdout.setEncoding('utf8');
      let pending = '';
      for await (const chunk of child.stdout) {
        if (signal?.aborted) return;
        pending += chunk;
        let separator;
        while ((separator = pending.indexOf('\0')) !== -1) {
          const file = pending.slice(0, separator);
          pending = pending.slice(separator + 1);
          yielded.add(file);
          yield file;
        }
      }
      const code = await exited;
      if (signal?.aborted) return;
      if (processError && processError.code !== 'ENOENT') throw processError;
      if (processError) {
        unavailable = true;
        if (!warnedMissingRipgrep) {
          console.warn('[searchConversations] ripgrep unavailable; using transcript scan.');
          warnedMissingRipgrep = true;
        }
      } else if (code !== 0 && code !== 1) {
        console.warn(`[searchConversations] ripgrep exited with ${code}; scanning remaining candidates: ${stderr.trim()}`);
      } else {
        if (pending) throw new Error('Invalid ripgrep filename output');
        continue;
      }
      for (const file of batch) {
        if (signal?.aborted) return;
        if (!yielded.has(file)) yield file;
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      if (!closed) child.kill();
      await exited;
    }
  }
}
