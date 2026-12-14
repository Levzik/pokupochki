import { useState, useEffect, useCallback, useRef } from 'react';
import { DailyItem, MainPurchase, SyncSettings } from '../types';
import { db } from '../services/db';
import { githubSync, base64ToUtf8, DEFAULT_SYNC_REPO, syncRepo } from '../services/githubSync';
import { matchProduct } from '../data/productCatalog';

const sortByOrder = <T extends { order?: number; createdAt?: string }>(items: T[]): T[] => {
  return [...items].sort((a, b) => {
    if (a.order !== undefined && b.order !== undefined) {
      return a.order - b.order;
    }
    if (a.order !== undefined) return -1;
    if (b.order !== undefined) return 1;
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
  });
};

export function usePokupochki() {
  const [dailyItems, setDailyItems] = useState<DailyItem[]>([]);
  const [mainPurchases, setMainPurchases] = useState<MainPurchase[]>([]);
  const [settings, setSettings] = useState<SyncSettings>({
    githubToken: '',
    githubRepo: DEFAULT_SYNC_REPO,
    githubBranch: 'main',
    githubFilePath: 'pokupochki-data.json',
    autoSync: true,
    syncStatus: 'idle',
  });
  const [isLoading, setIsLoading] = useState(true);

  // Mutable refs to prevent infinite render loops and throttle sync requests
  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const isSyncingRef = useRef(false);
  const pendingSyncRef = useRef(false);
  const lastSyncTimestampRef = useRef(0);
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Helper to notify native Android widget bridge if running inside native Android App
  const syncToAndroidBridge = (items: DailyItem[]) => {
    if (typeof window !== 'undefined' && (window as any).AndroidBridge?.syncDailyItemsToWidget) {
      try {
        (window as any).AndroidBridge.syncDailyItemsToWidget(JSON.stringify(items));
      } catch (e) {
        console.warn('AndroidBridge sync error:', e);
      }
    }
  };

  // Manual or Automated Trigger Sync with Mutex Lock and Queue
  const triggerSync = useCallback(async (force = false) => {
    const current = settingsRef.current;
    if (!current.githubToken || !current.githubRepo) {
      return { success: false, message: 'Синхронизация не настроена' };
    }

    if (isSyncingRef.current) {
      pendingSyncRef.current = true;
      return { success: true, message: 'Синхронизация уже выполняется...' };
    }

    isSyncingRef.current = true;
    lastSyncTimestampRef.current = Date.now();

    setSettings(prev => ({ ...prev, syncStatus: 'syncing', lastError: undefined }));

    try {
      const result = await githubSync.sync(current);
      if (result.success) {
        const updatedDaily = await db.getAllDailyItems();
        const updatedMain = await db.getAllMainPurchases();
        setDailyItems(sortByOrder(updatedDaily));
        setMainPurchases(sortByOrder(updatedMain));
        syncToAndroidBridge(updatedDaily);
      }

      setSettings(prev => {
        const next: SyncSettings = {
          ...prev,
          syncStatus: result.success ? 'synced' : (typeof navigator !== 'undefined' && navigator.onLine ? 'error' : 'offline'),
          lastSyncTime: result.lastSyncTime || prev.lastSyncTime,
          lastError: result.error
        };
        db.saveSettings(next);
        return next;
      });
      return result;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      setSettings(prev => {
        const next: SyncSettings = {
          ...prev,
          syncStatus: 'error',
          lastError: errorMsg
        };
        db.saveSettings(next);
        return next;
      });
      return { success: false, message: 'Ошибка сети', error: errorMsg };
    } finally {
      isSyncingRef.current = false;
      if (pendingSyncRef.current) {
        pendingSyncRef.current = false;
        setTimeout(() => {
          triggerSync(false);
        }, 300);
      }
    }
  }, []);

  // Schedule auto sync debounced (800ms after user action for near-instant responsiveness)
  const scheduleSync = useCallback(() => {
    const current = settingsRef.current;
    if (!current.autoSync || !current.githubToken || !current.githubRepo) {
      return;
    }
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
    }
    syncTimeoutRef.current = setTimeout(() => {
      triggerSync(false);
    }, 800);
  }, [triggerSync]);

  // Load from IndexedDB on startup
  const loadData = useCallback(async () => {
    try {
      let daily = await db.getAllDailyItems();
      let main = await db.getAllMainPurchases();
      let loadedSettings = await db.getSettings();
      const deletedIds = await db.getDeletedIds();

      // Check URL hash for pairing link (#sync=<base64-payload>)
      if (typeof window !== 'undefined' && window.location.hash.includes('sync=')) {
        try {
          const match = window.location.hash.match(/sync=([^&]+)/);
          if (match && match[1]) {
            const rawJson = base64ToUtf8(decodeURIComponent(match[1]));
            const parsed = JSON.parse(rawJson);
            if (typeof parsed.githubToken === 'string' && parsed.githubToken &&
                typeof parsed.githubRepo === 'string' && parsed.githubRepo &&
                window.confirm(`Подключить синхронизацию с ${syncRepo(parsed.githubRepo)}? Ваши покупки будут отправлены в этот репозиторий. Используйте только свою ссылку.`)) {
              loadedSettings = {
                ...loadedSettings,
                githubRepo: syncRepo(parsed.githubRepo),
                githubToken: parsed.githubToken,
                githubFilePath: parsed.githubFilePath || 'pokupochki-data.json',
                githubBranch: parsed.githubBranch || 'main',
                autoSync: true,
              };
              await db.saveSettings(loadedSettings);
              // Clean hash without reload
              window.history.replaceState(null, '', window.location.pathname + window.location.search);
            }
          }
        } catch (e) {
          console.warn('Failed to parse sync hash:', e);
        }
      }

      const destination = syncRepo(loadedSettings.githubRepo || DEFAULT_SYNC_REPO);
      if (destination !== loadedSettings.githubRepo) {
        loadedSettings = { ...loadedSettings, githubRepo: destination, syncStatus: 'idle', lastSyncTime: undefined };
        await db.saveSettings(loadedSettings);
      }

      // Purge any local items that are in deletedIds
      if (deletedIds && Object.keys(deletedIds).length > 0) {
        daily = daily.filter(i => !deletedIds[i.id]);
        main = main.filter(i => !deletedIds[i.id]);
      }

      // Check if native Android widget bridge has items (e.g. added or deleted from home screen)
      if (typeof window !== 'undefined' && (window as any).AndroidBridge?.getDailyItemsFromWidget) {
        try {
          const raw = (window as any).AndroidBridge.getDailyItemsFromWidget();
          const widgetItems: DailyItem[] = JSON.parse(raw);
          if (Array.isArray(widgetItems) && widgetItems.length > 0) {
            const map = new Map<string, DailyItem>();
            daily.forEach(i => map.set(i.id, i));
            widgetItems.forEach(w => {
              if (deletedIds[w.id]) return;
              const matched = matchProduct(w.title);
              const fullItem: DailyItem = {
                ...w,
                imageUrl: w.imageUrl || matched?.image,
                category: w.category || matched?.category,
              };
              const ex = map.get(w.id);
              if (!ex || new Date(w.updatedAt || 0) >= new Date(ex.updatedAt || 0)) {
                map.set(w.id, fullItem);
              }
            });
            daily = Array.from(map.values());
            await db.setAllDailyItems(daily);
          }
        } catch (e) {
          console.warn('Failed to merge widget items:', e);
        }
      }

      setDailyItems(sortByOrder(daily));
      setMainPurchases(sortByOrder(main));
      setSettings(loadedSettings);
      settingsRef.current = loadedSettings;
      syncToAndroidBridge(daily);

      // Automatic background sync on app launch if configured
      if (loadedSettings.autoSync && loadedSettings.githubToken && loadedSettings.githubRepo && navigator.onLine) {
        setTimeout(() => {
          triggerSync(false);
        }, 1000);
      }
    } catch (err) {
      console.error('Failed to load from IndexedDB:', err);
    } finally {
      setIsLoading(false);
    }
  }, [triggerSync]);

  // Mount effect: load local data once
  useEffect(() => {
    loadData();
  }, [loadData]);

  // Periodic automatic background sync (every 30s) and on tab visibility restore
  useEffect(() => {
    const handleVisibility = () => {
      if (!document.hidden && navigator.onLine && settingsRef.current.autoSync) {
        const elapsed = Date.now() - lastSyncTimestampRef.current;
        if (elapsed >= 20000) {
          triggerSync(false);
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    const interval = setInterval(() => {
      if (!document.hidden && navigator.onLine && settingsRef.current.autoSync) {
        const elapsed = Date.now() - lastSyncTimestampRef.current;
        if (elapsed >= 25000) {
          triggerSync(false);
        }
      }
    }, 30000);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      clearInterval(interval);
    };
  }, [triggerSync]);

  // Save Settings
  const updateSettings = useCallback(async (newSettings: Partial<SyncSettings>) => {
    const updated: SyncSettings = { ...settings, ...newSettings };
    settingsRef.current = updated;
    setSettings(updated);
    await db.saveSettings(updated);
    if (updated.autoSync) scheduleSync();
  }, [settings, scheduleSync]);

  // --- Daily Items Actions ---
  const addDailyItem = useCallback(async (title: string, price?: number) => {
    if (!title.trim()) return;
    const now = new Date().toISOString();
    const matched = matchProduct(title);
    const newItem: DailyItem = {
      id: 'd_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      title: title.trim(),
      price: price !== undefined && !isNaN(price) ? Math.max(0, price) : undefined,
      imageUrl: matched?.image,
      category: matched?.category,
      completed: false,
      createdAt: now,
      updatedAt: now,
    };

    setDailyItems(prev => {
      const next = [newItem, ...prev];
      syncToAndroidBridge(next);
      return next;
    });
    await db.saveDailyItem(newItem);
    scheduleSync();
  }, [scheduleSync]);

  const toggleDailyItem = useCallback(async (id: string) => {
    const now = new Date().toISOString();
    setDailyItems(prev => {
      const next = prev.map(item => {
        if (item.id === id) {
          const updated = {
            ...item,
            completed: !item.completed,
            completedAt: !item.completed ? now : undefined,
            updatedAt: now
          };
          db.saveDailyItem(updated);
          return updated;
        }
        return item;
      });
      syncToAndroidBridge(next);
      return next;
    });
    scheduleSync();
  }, [scheduleSync]);

  const updateDailyItem = useCallback(async (id: string, updates: Partial<DailyItem>) => {
    const now = new Date().toISOString();
    setDailyItems(prev => {
      const next = prev.map(item => {
        if (item.id === id) {
          const newTitle = updates.title !== undefined ? updates.title : item.title;
          const matched = updates.title ? matchProduct(updates.title) : null;
          const updated = {
            ...item,
            ...updates,
            imageUrl: updates.imageUrl !== undefined ? updates.imageUrl : (matched?.image || item.imageUrl),
            category: updates.category !== undefined ? updates.category : (matched?.category || item.category),
            updatedAt: now
          };
          db.saveDailyItem(updated);
          return updated;
        }
        return item;
      });
      syncToAndroidBridge(next);
      return next;
    });
    scheduleSync();
  }, [scheduleSync]);

  const deleteDailyItem = useCallback(async (id: string) => {
    setDailyItems(prev => {
      const next = prev.filter(item => item.id !== id);
      syncToAndroidBridge(next);
      return next;
    });
    await db.removeItems('daily_items', [id]);
    scheduleSync();
  }, [scheduleSync]);

  const clearCompletedDaily = useCallback(async () => {
    const active = dailyItems.filter(item => !item.completed);
    const completedIds = dailyItems.filter(item => item.completed).map(i => i.id);
    setDailyItems(active);
    syncToAndroidBridge(active);
    await db.removeItems('daily_items', completedIds);
    scheduleSync();
  }, [dailyItems, scheduleSync]);

  // --- Main Purchases Actions ---
  const addMainPurchase = useCallback(async (purchase: Omit<MainPurchase, 'id' | 'createdAt' | 'updatedAt' | 'completed'>) => {
    const now = new Date().toISOString();
    const newItem: MainPurchase = {
      id: 'm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      ...purchase,
      completed: false,
      createdAt: now,
      updatedAt: now
    };

    setMainPurchases(prev => [newItem, ...prev]);
    await db.saveMainPurchase(newItem);
    scheduleSync();
    return newItem;
  }, [scheduleSync]);

  const updateMainPurchase = useCallback(async (id: string, updates: Partial<MainPurchase>) => {
    const now = new Date().toISOString();
    setMainPurchases(prev => prev.map(item => {
      if (item.id === id) {
        const updated = {
          ...item,
          ...updates,
          updatedAt: now
        };
        db.saveMainPurchase(updated);
        return updated;
      }
      return item;
    }));
    scheduleSync();
  }, [scheduleSync]);

  const toggleCompleteMainPurchase = useCallback(async (id: string) => {
    const now = new Date().toISOString();
    setMainPurchases(prev => prev.map(item => {
      if (item.id === id) {
        const willBeCompleted = !item.completed;
        const updated = {
          ...item,
          completed: willBeCompleted,
          completedAt: willBeCompleted ? now : undefined,
          updatedAt: now
        };
        db.saveMainPurchase(updated);
        return updated;
      }
      return item;
    }));
    scheduleSync();
  }, [scheduleSync]);

  const deleteMainPurchase = useCallback(async (id: string) => {
    setMainPurchases(prev => prev.filter(item => item.id !== id));
    await db.removeItems('main_purchases', [id]);
    scheduleSync();
  }, [scheduleSync]);

  const reorderDailyItems = useCallback(async (newItems: DailyItem[]) => {
    const ordered = newItems.map((item, idx) => ({ ...item, order: idx, updatedAt: new Date().toISOString() }));
    setDailyItems(ordered);
    syncToAndroidBridge(ordered);
    await db.setAllDailyItems(ordered);
    scheduleSync();
  }, [scheduleSync]);

  const reorderMainPurchases = useCallback(async (newPurchases: MainPurchase[]) => {
    const ordered = newPurchases.map((item, idx) => ({ ...item, order: idx, updatedAt: new Date().toISOString() }));
    setMainPurchases(ordered);
    await db.setAllMainPurchases(ordered);
    scheduleSync();
  }, [scheduleSync]);

  // Listen for online / offline events
  useEffect(() => {
    const handleOnline = () => {
      setSettings(prev => ({ ...prev, syncStatus: 'idle' }));
      if (settingsRef.current.autoSync) {
        triggerSync(false);
      }
    };
    const handleOffline = () => {
      setSettings(prev => ({ ...prev, syncStatus: 'offline' }));
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [triggerSync]);

  return {
    dailyItems,
    mainPurchases,
    settings,
    isLoading,
    // Daily actions
    addDailyItem,
    toggleDailyItem,
    updateDailyItem,
    deleteDailyItem,
    clearCompletedDaily,
    reorderDailyItems,
    // Main actions
    addMainPurchase,
    updateMainPurchase,
    toggleCompleteMainPurchase,
    deleteMainPurchase,
    reorderMainPurchases,
    // Settings & Sync actions
    updateSettings,
    triggerSync,
    reloadFromDB: loadData
  };
}
