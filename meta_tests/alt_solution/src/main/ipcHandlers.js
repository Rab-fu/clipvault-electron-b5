/**
 * Hardened ipcMain handlers with senderFrame origin validation, strict schema checks
 * (boolean pinned, string id/title/content/tags), duplicate ID rejection,
 * prototype-pollution guards, and structured error envelopes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import * as pathGuard from './pathGuard.js';
import { isAllowedSenderUrl } from './security.js';

export const ALLOWED_IPC_CHANNELS = [
  'clip:list',
  'clip:create',
  'clip:update',
  'clip:delete',
  'clip:togglePin',
  'clip:export',
  'vault:recoveryInfo'
];

const MAX_TITLE_LEN = 200;
const MAX_CONTENT_LEN = 50000;
const MAX_TAGS = 12;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function err(code, message) {
  return { ok: false, error: { code, message } };
}

function hasForbiddenKeys(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function validateCreatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'Object payload required';
  if (hasForbiddenKeys(payload)) return 'Forbidden property name';
  if (payload.id !== undefined && (typeof payload.id !== 'string' || !payload.id.trim())) {
    return 'id must be a non-empty string';
  }
  if (typeof payload.content !== 'string' || payload.content.length === 0 || payload.content.length > MAX_CONTENT_LEN) {
    return `content must be a string between 1 and ${MAX_CONTENT_LEN} chars`;
  }
  if (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.length > MAX_TITLE_LEN)) {
    return `title must be a string <= ${MAX_TITLE_LEN} chars`;
  }
  if (payload.pinned !== undefined && typeof payload.pinned !== 'boolean') {
    return 'pinned must be a boolean';
  }
  if (payload.tags !== undefined) {
    if (!Array.isArray(payload.tags) || payload.tags.length > MAX_TAGS || !payload.tags.every((t) => typeof t === 'string')) {
      return `tags must be an array of <= ${MAX_TAGS} strings`;
    }
  }
  return null;
}

function validateUpdatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'Object payload required';
  if (hasForbiddenKeys(payload)) return 'Forbidden property name';
  if (typeof payload.id !== 'string' || !payload.id.trim()) return 'id is required';
  if (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.length > MAX_TITLE_LEN)) {
    return `title must be <= ${MAX_TITLE_LEN} chars`;
  }
  if (payload.content !== undefined && (typeof payload.content !== 'string' || payload.content.length > MAX_CONTENT_LEN)) {
    return `content must be <= ${MAX_CONTENT_LEN} chars`;
  }
  if (payload.pinned !== undefined && typeof payload.pinned !== 'boolean') {
    return 'pinned must be a boolean';
  }
  if (payload.tags !== undefined) {
    if (!Array.isArray(payload.tags) || payload.tags.length > MAX_TAGS || !payload.tags.every((t) => typeof t === 'string')) {
      return `tags must be <= ${MAX_TAGS} strings`;
    }
  }
  if (payload.expectedRevision !== undefined && (!Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 1)) {
    return 'expectedRevision must be a positive integer';
  }
  return null;
}

export function registerIpcHandlers({ ipcMain, store, exportRootDir, trustedOriginUrl, ...options }) {
  function guarded(handler) {
    return async (event, payload) => {
      const senderUrl = event?.senderFrame?.url ?? '';
      if (!isAllowedSenderUrl(senderUrl, trustedOriginUrl)) {
        return err('UNAUTHORIZED_SENDER', 'IPC caller frame is not trusted');
      }
      try {
        return await handler(payload);
      } catch (e) {
        if (e?.code === 'PATH_ESCAPE') {
          return err('PATH_ESCAPE', e.message);
        }
        return err('INTERNAL_ERROR', e?.message || 'Unexpected error');
      }
    };
  }

  ipcMain.handle('clip:list', guarded(async (query = '') => {
    if (query !== undefined && typeof query !== 'string') {
      return err('INVALID_INPUT', 'query must be a string');
    }
    const res = await store.listClips(String(query || '').slice(0, 200));
    return { ok: true, ...res };
  }));

  ipcMain.handle('clip:create', guarded(async (payload) => {
    const problem = validateCreatePayload(payload);
    if (problem) return err('INVALID_INPUT', problem);
    return store.createClip({
      id: payload.id,
      title: payload.title,
      content: payload.content,
      tags: payload.tags,
      pinned: payload.pinned
    });
  }));

  ipcMain.handle('clip:update', guarded(async (payload) => {
    const problem = validateUpdatePayload(payload);
    if (problem) return err('INVALID_INPUT', problem);
    return store.updateClip(payload.id, {
      title: payload.title,
      content: payload.content,
      tags: payload.tags,
      pinned: payload.pinned,
      expectedRevision: payload.expectedRevision
    });
  }));

  ipcMain.handle('clip:delete', guarded(async (payload) => {
    if (!payload || typeof payload !== 'object' || hasForbiddenKeys(payload) || typeof payload.id !== 'string' || !payload.id.trim()) {
      return err('INVALID_INPUT', 'Valid clip id required');
    }
    return store.deleteClip(payload.id);
  }));

  ipcMain.handle('clip:togglePin', guarded(async (payload) => {
    if (!payload || typeof payload !== 'object' || hasForbiddenKeys(payload) || typeof payload.id !== 'string' || !payload.id.trim()) {
      return err('INVALID_INPUT', 'Valid clip id required');
    }
    if (payload.expectedRevision !== undefined && payload.expectedRevision !== null && !Number.isInteger(payload.expectedRevision)) {
      return err('INVALID_INPUT', 'expectedRevision must be an integer');
    }
    return store.togglePin(payload.id, payload.expectedRevision ?? null);
  }));

  ipcMain.handle('clip:export', guarded(async (payload) => {
    if (!payload || typeof payload !== 'object' || hasForbiddenKeys(payload) || typeof payload.filename !== 'string') {
      return err('INVALID_INPUT', 'filename string required');
    }
    const data = await store.listClips('');
    const serialized = JSON.stringify(data, null, 2);
    let safePath;
    if (typeof pathGuard.writeSafeExportFile === 'function') {
      safePath = pathGuard.writeSafeExportFile(exportRootDir, payload.filename, serialized, {
        onBeforeWrite: typeof options?.onBeforeExportWrite === 'function' ? options.onBeforeExportWrite : undefined
      });
    } else {
      safePath = pathGuard.resolveSafeExportPath(exportRootDir, payload.filename);
      await fs.mkdir(path.dirname(safePath), { recursive: true });
      await fs.writeFile(safePath, serialized, 'utf8');
    }
    return { ok: true, path: safePath, count: data.clips.length };
  }));

  ipcMain.handle('vault:recoveryInfo', guarded(async () => {
    return { ok: true, recovery: store.getRecoveryInfo() };
  }));
}
