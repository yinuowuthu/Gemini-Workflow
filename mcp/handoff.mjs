// Portable, credential-free handoff bundle packer/unpacker for gemini-workflow.
// Uses Node.js stdlib only (node:zlib + node:crypto + node:fs/promises).

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { inside, normalizeRelPath } from './core.mjs';

export const HANDOFF_VERSION = 1;
export const MAX_BUNDLE_RAW_BYTES = 32 * 1024 * 1024; // 32 MiB decompressed cap
export const MAX_BUNDLE_FILES = 600;

const DEFAULT_SKIP_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.matplotlib',
  'fontconfig',
  '.cache',
  'lock',
  '.operation',
]);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export async function collectTreeFiles(rootDir, {
  skipNames = DEFAULT_SKIP_NAMES,
  maxFiles = MAX_BUNDLE_FILES,
  maxTotalBytes = MAX_BUNDLE_RAW_BYTES / 2,
} = {}) {
  const st = await fs.lstat(rootDir).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  const rootReal = await fs.realpath(rootDir);
  const out = [];
  let totalBytes = 0;

  async function walk(absDir, relPrefix, depth) {
    if (depth > 12) return;
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (skipNames.has(entry.name.toLowerCase())) continue;
      if (entry.isSymbolicLink()) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(absChild, relChild, depth + 1);
      } else if (entry.isFile()) {
        const realChild = await fs.realpath(absChild);
        if (!inside(rootReal, realChild)) continue;
        const fstat = await fs.stat(realChild);
        if (out.length >= maxFiles) {
          throw new Error(`Handoff bundle exceeds maximum file count (${maxFiles})`);
        }
        if (totalBytes + fstat.size > maxTotalBytes) {
          throw new Error(`Handoff bundle exceeds maximum payload size (${maxTotalBytes} bytes)`);
        }
        const buf = await fs.readFile(realChild);
        totalBytes += buf.length;
        out.push({
          path: normalizeRelPath(relChild, 'handoff file path'),
          bytes: buf.length,
          sha256: sha256(buf),
          data: buf.toString('base64'),
        });
      }
    }
  }

  await walk(rootReal, '', 0);
  return out;
}

export function packHandoffBundle(payload) {
  const body = {
    version: HANDOFF_VERSION,
    meta: payload.meta,
    plan: payload.plan,
    manifest: payload.manifest,
    state: payload.state ?? null,
    reviewGate: payload.reviewGate ?? null,
    ...(typeof payload.reviewGateRaw === 'string' && { reviewGateRaw: payload.reviewGateRaw }),
    taskFiles: Array.isArray(payload.taskFiles) ? payload.taskFiles : [],
    sandboxFiles: Array.isArray(payload.sandboxFiles) ? payload.sandboxFiles : [],
    ...(Array.isArray(payload.seedFiles) && payload.seedFiles.length && { seedFiles: payload.seedFiles }),
    ...(Array.isArray(payload.presentationFiles) && { presentationFiles: payload.presentationFiles }),
    workspaceInputs: Array.isArray(payload.workspaceInputs) ? payload.workspaceInputs : [],
  };
  const canonical = JSON.stringify(body);
  const bundleSha256 = sha256(canonical);
  const envelope = JSON.stringify({ ...body, bundleSha256 });
  if (Buffer.byteLength(envelope, 'utf8') > MAX_BUNDLE_RAW_BYTES) {
    throw new Error(`Handoff bundle exceeds ${MAX_BUNDLE_RAW_BYTES} bytes uncompressed`);
  }
  const gz = gzipSync(Buffer.from(envelope, 'utf8'), { level: 6 });
  return { gz, bundleSha256, rawBytes: Buffer.byteLength(envelope, 'utf8') };
}

function validateFileEntries(list, label) {
  if (!Array.isArray(list)) throw new Error(`Invalid handoff bundle: ${label} must be an array`);
  if (list.length > MAX_BUNDLE_FILES) throw new Error(`Handoff bundle ${label} exceeds max file count`);
  const seen = new Set();
  return list.map((item) => {
    if (!item || typeof item !== 'object') throw new Error(`Invalid entry in ${label}`);
    const rel = normalizeRelPath(item.path, `${label} path`);
    const key = rel.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate path in ${label}: ${rel}`);
    if ([...seen].some((other) => key.startsWith(other + '/') || other.startsWith(key + '/'))) {
      throw new Error(`File/directory conflict in ${label}: ${rel}`);
    }
    seen.add(key);
    if (typeof item.data !== 'string' || typeof item.sha256 !== 'string') {
      throw new Error(`Malformed file payload in ${label}: ${rel}`);
    }
    const buf = Buffer.from(item.data, 'base64');
    if (sha256(buf) !== item.sha256) {
      throw new Error(`Corrupted file hash in ${label}: ${rel}`);
    }
    return { path: rel, bytes: buf.length, sha256: item.sha256, buffer: buf };
  });
}

export function unpackHandoffBundle(gzBuffer) {
  let rawBuf;
  try {
    rawBuf = gunzipSync(gzBuffer, { maxOutputLength: MAX_BUNDLE_RAW_BYTES });
  } catch (e) {
    throw new Error(`Failed to decompress handoff bundle: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch (e) {
    throw new Error(`Failed to parse handoff bundle JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== HANDOFF_VERSION) {
    throw new Error(`Unsupported handoff bundle version: ${parsed?.version}`);
  }
  const { bundleSha256, ...body } = parsed;
  if (typeof bundleSha256 !== 'string' || sha256(JSON.stringify(body)) !== bundleSha256) {
    throw new Error('Handoff bundle integrity check failed (bundleSha256 mismatch)');
  }
  if (!body.plan || typeof body.plan !== 'object' || !body.manifest || typeof body.manifest !== 'object') {
    throw new Error('Handoff bundle is missing plan or manifest');
  }
  if (body.reviewGateRaw !== undefined &&
      (typeof body.reviewGateRaw !== 'string' || JSON.stringify(JSON.parse(body.reviewGateRaw)) !== JSON.stringify(body.reviewGate))) {
    throw new Error('Handoff review gate does not match its serialized record');
  }
  return {
    version: body.version,
    bundleSha256,
    meta: body.meta || {},
    plan: body.plan,
    manifest: body.manifest,
    state: body.state || null,
    reviewGate: body.reviewGate || null,
    reviewGateRaw: body.reviewGateRaw,
    taskFiles: validateFileEntries(body.taskFiles || [], 'taskFiles'),
    sandboxFiles: validateFileEntries(body.sandboxFiles || [], 'sandboxFiles'),
    ...(body.seedFiles !== undefined && { seedFiles: validateFileEntries(body.seedFiles, 'seedFiles') }),
    presentationFiles: body.presentationFiles === undefined ? undefined : validateFileEntries(body.presentationFiles, 'presentationFiles'),
    workspaceInputs: validateFileEntries(body.workspaceInputs || [], 'workspaceInputs'),
  };
}
