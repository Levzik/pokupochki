import { AppData, DailyItem, MainPurchase, SyncSettings } from '../types';
import { db } from './db';

export const DEFAULT_SYNC_REPO = 'Levzik/pokupochki-data';

export function syncRepo(value: string): string {
  const name = value.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  return name.toLowerCase() === 'levzik/pokupochki' ? DEFAULT_SYNC_REPO : name;
}

// High-performance, chunked Unicode-safe Base64 encoding/decoding
// Safely handles large JSON snapshots with base64 images without call stack limits
export function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const len = bytes.byteLength;
  const chunkSize = 0x8000; // 32KB chunks
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return window.btoa(binary);
}

export function base64ToUtf8(base64: string): string {
  const clean = base64.replace(/\s+/g, '');
  const binary = window.atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export interface SyncResult {
  success: boolean;
  message: string;
  lastSyncTime?: string;
  error?: string;
}

// Timeout wrapper for fetch requests (default 8 seconds)
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      cache: 'no-store',
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(id);
  }
}

function parseSnapshot(text: string): AppData {
  const data = JSON.parse(text);
  const validList = (items: unknown) => Array.isArray(items) &&
    items.every(i => typeof i?.id === 'string' && i.id && typeof i.title === 'string' &&
      typeof i.completed === 'boolean' && Number.isFinite(Date.parse(i.updatedAt || i.createdAt))) &&
    new Set(items.map(i => i.id)).size === items.length;
  const deleted = data?.deletedIds ?? {};
  if (data?.version !== 1 || !validList(data.dailyItems) || !validList(data.mainPurchases) ||
      typeof deleted !== 'object' || Array.isArray(deleted) ||
      Object.values(deleted).some(v => typeof v !== 'string' || !Number.isFinite(Date.parse(v)))) {
    throw new Error('Неверный формат файла покупок. Запись отменена.');
  }
  return data;
}

function hasSignificantChanges(a: AppData, b: AppData | null): boolean {
  if (!b) return true;
  // Compare all persisted fields, ignoring array order and export timestamps.
  const same = (left: (DailyItem | MainPurchase)[], right: (DailyItem | MainPurchase)[]) => {
    const byId = new Map(right.map(item => [item.id, item]));
    return left.length === right.length && left.every(item =>
      JSON.stringify(item) === JSON.stringify(byId.get(item.id)));
  };
  const deleted = b.deletedIds || {};
  return !same(a.dailyItems, b.dailyItems) || !same(a.mainPurchases, b.mainPurchases) ||
    Object.keys(a.deletedIds || {}).length !== Object.keys(deleted).length ||
    Object.entries(a.deletedIds || {}).some(([id, date]) => deleted[id] !== date);
}

export class GitHubSyncService {
  /**
   * Performs fast two-way synchronization between local IndexedDB and private GitHub repo.
   * Tracks tombstones to permanently delete removed items, and only pushes when real changes exist.
   */
  async sync(settings: SyncSettings, retries = 2): Promise<SyncResult> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        message: 'Офлайн (сохранено на устройстве)',
        error: 'Отсутствует подключение к интернету'
      };
    }

    if (!settings.githubToken.trim() || !settings.githubRepo.trim()) {
      return {
        success: false,
        message: 'Сохранено локально (GitHub не подключен)'
      };
    }

    const repo = syncRepo(settings.githubRepo);
    const path = (settings.githubFilePath.trim() || 'pokupochki-data.json').split('/').map(encodeURIComponent).join('/');
    const branch = settings.githubBranch.trim() || 'main';
    const token = settings.githubToken.trim();

    try {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || path.split('/').some(part => !part || part === '..' || part === '.')) {
        throw new Error('Проверьте имя репозитория и путь к файлу');
      }
      const access = await this.testConnection(token, repo);
      if (!access.success) return { ...access, error: access.message };
      const apiUrl = `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
      
      const getResponse = await fetchWithTimeout(apiUrl, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'Pokupochki-PWA'
        }
      }, 8000);

      let remoteData: AppData | null = null;
      let remoteSha: string | null = null;

      if (getResponse.status === 200) {
        const fileInfo = await getResponse.json();
        if (fileInfo.type !== 'file' || !/^[a-f0-9]{40}$/.test(fileInfo.sha)) {
          throw new Error('Не удалось определить версию файла покупок.');
        }
        remoteSha = fileInfo.sha;
        if (fileInfo.encoding === 'base64' && fileInfo.content) {
          remoteData = parseSnapshot(base64ToUtf8(fileInfo.content));
        } else {
          // Contents omits large payloads. Read exactly the blob used for the conditional PUT.
          const blob = await fetchWithTimeout(`https://api.github.com/repos/${repo}/git/blobs/${remoteSha}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json' }
          }, 30000);
          if (!blob.ok) throw new Error(`Не удалось скачать покупки (HTTP ${blob.status})`);
          remoteData = parseSnapshot(await blob.text());
        }
      } else if (getResponse.status === 404) {
        if (repo.toLowerCase() === DEFAULT_SYNC_REPO.toLowerCase() && path === 'pokupochki-data.json') {
          throw new Error('Нет доступа к файлу покупок. Проверьте права токена Contents.');
        }
        // Allow first use of a custom private file.
        remoteData = null;
      } else if (getResponse.status === 403 || getResponse.status === 429) {
        const remaining = getResponse.headers.get('x-ratelimit-remaining');
        const resetTime = getResponse.headers.get('x-ratelimit-reset');
        if (remaining === '0' && resetTime) {
          const resetDate = new Date(parseInt(resetTime, 10) * 1000);
          const timeStr = resetDate.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          return {
            success: false,
            message: `Лимит GitHub исчерпан (сброс в ${timeStr})`,
            error: `Превышен лимит запросов GitHub (5000/час). Лимит обновится в ${timeStr}. Локальные данные сохранены!`
          };
        }
        return {
          success: false,
          message: 'Ошибка доступа к GitHub (403)',
          error: `HTTP ${getResponse.status}: Недействительный токен или превышен лимит коммитов`
        };
      } else if (getResponse.status === 401) {
        return {
          success: false,
          message: 'Ошибка авторизации GitHub (проверьте токен)',
          error: `HTTP 401: Недействительный токен доступа`
        };
      } else {
        return {
          success: false,
          message: `Ошибка GitHub (${getResponse.status})`,
          error: `GitHub API вернул статус ${getResponse.status}`
        };
      }

      const mergedSnapshot = await db.mergeForSync(local => this.mergeSnapshots(local, remoteData));

      // Check if merged snapshot is identical to remote data
      // If no changes need to be pushed, skip PUT request to avoid hitting GitHub commit rate limits!
      if (!hasSignificantChanges(mergedSnapshot, remoteData)) {
        return {
          success: true,
          message: 'Синхронизировано',
          lastSyncTime: new Date().toISOString()
        };
      }

      // Push merged snapshot to GitHub
      const fileContent = JSON.stringify(mergedSnapshot, null, 2);
      const encodedContent = utf8ToBase64(fileContent);

      const putBody: Record<string, unknown> = {
        message: `Sync Pokupochki data [${new Date().toLocaleString('ru-RU')}]`,
        content: encodedContent,
        branch: branch
      };
      if (remoteSha) {
        putBody.sha = remoteSha;
      }

      const putResponse = await fetchWithTimeout(`https://api.github.com/repos/${repo}/contents/${path}`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github.v3+json',
          'Content-Type': 'application/json',
          'User-Agent': 'Pokupochki-PWA'
        },
        body: JSON.stringify(putBody)
      }, 30000);

      // Never reuse a stale payload with a new SHA.
      if (retries > 0 && (putResponse.status === 409 || (!remoteSha && putResponse.status === 422))) {
        return this.sync(settings, retries - 1);
      }

      if (!putResponse.ok) {
        const remaining = putResponse.headers.get('x-ratelimit-remaining');
        const resetTime = putResponse.headers.get('x-ratelimit-reset');
        if (remaining === '0' && resetTime) {
          const resetDate = new Date(parseInt(resetTime, 10) * 1000);
          const timeStr = resetDate.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          return {
            success: false,
            message: `Лимит GitHub исчерпан (сброс в ${timeStr})`,
            error: `Лимит запросов GitHub исчерпан. Сброс в ${timeStr}. Все данные сохранены на устройстве.`
          };
        }
        const errJson = await putResponse.json().catch(() => ({}));
        return {
          success: false,
          message: 'Ошибка сохранения на GitHub',
          error: errJson.message || `HTTP ${putResponse.status}`
        };
      }

      const syncTime = new Date().toISOString();
      return {
        success: true,
        message: 'Синхронизировано',
        lastSyncTime: syncTime
      };

    } catch (err: unknown) {

      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const msg = isAbort ? 'Таймаут синхронизации (проверьте интернет)' : (err instanceof Error ? err.message : String(err));
      return {
        success: false,
        message: 'Синхронизация не завершена',
        error: msg
      };
    }
  }

  /**
   * Conflict resolution: merges two datasets using per-item updatedAt timestamps and tombstones (deletedIds).
   */
  mergeSnapshots(local: AppData, remote: AppData | null): AppData {
    if (!remote) return local;

    // 1. Merge tombstones (deletedIds)
    const now = Date.now();
    const maxTombstoneAgeMs = 30 * 24 * 60 * 60 * 1000; // 30 days
    const mergedDeletedIds: Record<string, string> = {};

    const combineTombstones = (map?: Record<string, string>) => {
      if (!map) return;
      for (const [id, dateStr] of Object.entries(map)) {
        const time = new Date(dateStr).getTime();
        if (now - time < maxTombstoneAgeMs) {
          if (!mergedDeletedIds[id] || time > new Date(mergedDeletedIds[id]).getTime()) {
            mergedDeletedIds[id] = dateStr;
          }
        }
      }
    };

    combineTombstones(remote.deletedIds);
    combineTombstones(local.deletedIds);

    const isDeleted = (id: string, updatedAtStr?: string, createdAtStr?: string): boolean => {
      const delStr = mergedDeletedIds[id];
      if (!delStr) return false;
      const delTime = new Date(delStr).getTime();
      const itemTime = new Date(updatedAtStr || createdAtStr || 0).getTime();
      return delTime >= itemTime;
    };

    // 2. Merge Daily items
    const dailyMap = new Map<string, DailyItem>();
    for (const item of (remote.dailyItems || [])) {
      if (!isDeleted(item.id, item.updatedAt, item.createdAt)) {
        dailyMap.set(item.id, item);
      }
    }
    for (const item of (local.dailyItems || [])) {
      if (!isDeleted(item.id, item.updatedAt, item.createdAt)) {
        const existing = dailyMap.get(item.id);
        if (!existing || new Date(item.updatedAt || item.createdAt || 0).getTime() > new Date(existing.updatedAt || existing.createdAt || 0).getTime()) {
          dailyMap.set(item.id, item);
        }
      }
    }

    // 3. Merge Main purchases
    const mainMap = new Map<string, MainPurchase>();
    for (const item of (remote.mainPurchases || [])) {
      if (!isDeleted(item.id, item.updatedAt, item.createdAt)) {
        mainMap.set(item.id, item);
      }
    }
    for (const item of (local.mainPurchases || [])) {
      if (!isDeleted(item.id, item.updatedAt, item.createdAt)) {
        const existing = mainMap.get(item.id);
        if (!existing || new Date(item.updatedAt || item.createdAt || 0).getTime() > new Date(existing.updatedAt || existing.createdAt || 0).getTime()) {
          mainMap.set(item.id, item);
        }
      }
    }

    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      dailyItems: Array.from(dailyMap.values()),
      mainPurchases: Array.from(mainMap.values()),
      deletedIds: mergedDeletedIds,
      lastModified: new Date().toISOString()
    };
  }

  /**
   * Tests connection to GitHub repository
   */
  async testConnection(token: string, repo: string): Promise<{ success: boolean; message: string }> {
    const cleanRepo = repo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
    try {
      const res = await fetchWithTimeout(`https://api.github.com/repos/${cleanRepo}`, {
        headers: {
          'Authorization': `Bearer ${token.trim()}`,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'Pokupochki-PWA'
        }
      });
      if (res.status === 200) {
        const json = await res.json();
        if (json.private !== true || json.permissions?.push === false) {
          return { success: false, message: 'Нужен приватный репозиторий с правом записи' };
        }
        return {
          success: true, 
          message: `Подключено: ${json.full_name} (${json.private ? 'приватный' : 'публичный'})` 
        };
      }
      if (res.status === 404) {
        return { success: false, message: 'Репозиторий не найден (проверьте имя и права токена)' };
      }
      if (res.status === 401) {
        return { success: false, message: 'Неверный токен авторизации' };
      }
      if (res.status === 403 || res.status === 429) {
        const remaining = res.headers.get('x-ratelimit-remaining');
        const resetTime = res.headers.get('x-ratelimit-reset');
        if (remaining === '0' && resetTime) {
          const resetDate = new Date(parseInt(resetTime, 10) * 1000);
          const timeStr = resetDate.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          return { success: false, message: `Лимит запросов GitHub исчерпан (сброс в ${timeStr})` };
        }
        return { success: false, message: 'Нет прав доступа к репозиторию (403)' };
      }
      return { success: false, message: `Ошибка GitHub: HTTP ${res.status}` };
    } catch (e: unknown) {
      return { success: false, message: e instanceof Error ? e.message : 'Сетевая ошибка' };
    }
  }
}

export const githubSync = new GitHubSyncService();
