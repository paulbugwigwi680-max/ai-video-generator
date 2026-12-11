// Browser helpers: fetch AI narration (Gemini TTS) and decode it for the Web Audio API.
// Every narration is saved on this device (IndexedDB), so the same text + voice is requested from the
// server only ONCE, even after the page is reloaded. That protects the free daily limit of the TTS service.
const cache = new Map<string, ArrayBuffer>();

// Thrown when the TTS service says the free limit is used up. Asking again will not help, so callers stop.
export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

export function newAudioContext(): AudioContext {
  const AC =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  return new AC();
}

const DB_NAME = "bugwigwi-tts";
const STORE = "wav";
const MAX_SAVED = 60;

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function saved(key: string): Promise<ArrayBuffer | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const r = db.transaction(STORE).objectStore(STORE).get(key);
      r.onsuccess = () => resolve((r.result as { data: ArrayBuffer } | undefined)?.data);
      r.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

async function save(key: string, data: ArrayBuffer) {
  const db = await openDb();
  if (!db) return;
  try {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    store.put({ data, t: Date.now() }, key);
    // keep the newest narrations only
    const all = store.openCursor();
    const items: { k: IDBValidKey; t: number }[] = [];
    all.onsuccess = () => {
      const c = all.result;
      if (c) {
        items.push({ k: c.key, t: (c.value as { t: number }).t });
        c.continue();
      } else if (items.length > MAX_SAVED) {
        items.sort((a, b) => a.t - b.t);
        for (const it of items.slice(0, items.length - MAX_SAVED)) store.delete(it.k);
      }
    };
  } catch {
    /* saving is only a bonus */
  }
}

export async function fetchNarration(
  ctx: BaseAudioContext,
  text: string,
  voice: string,
  style = ""
): Promise<AudioBuffer> {
  const key = `${voice}|${style}|${text}`;
  let data = cache.get(key) ?? (await saved(key));
  if (data) cache.set(key, data);
  if (!data) {
    const res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice, style }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      const message =
        j.error ??
        (res.status === 504
          ? "Seva ilichukua muda mrefu kutengeneza sauti (504). Jaribu tena."
          : `Sauti ya AI imeshindikana (${res.status}).`);
      if (res.status === 429) throw new RateLimitError(message);
      throw new Error(message);
    }
    data = await res.arrayBuffer();
    cache.set(key, data);
    void save(key, data);
  }
  return ctx.decodeAudioData(data.slice(0));
}
