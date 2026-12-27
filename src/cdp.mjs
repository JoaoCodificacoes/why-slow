/**
 * Minimal Chrome DevTools Protocol (CDP) client built directly on Node 22's native WebSocket.
 * Supports browser-level commands and flat-mode multiplexed target sessions.
 */
export async function connectCDP(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (event) => reject(new Error(`CDP WebSocket error: ${event.message ?? 'connection failed'}`)), {
      once: true,
    });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  function sessionBucket(sessionId) {
    const key = sessionId ?? '';
    let bucket = listeners.get(key);
    if (!bucket) {
      bucket = new Map();
      listeners.set(key, bucket);
    }
    return bucket;
  }

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message} (${msg.error.code})`));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      const bucket = listeners.get(msg.sessionId ?? '');
      const set = bucket?.get(msg.method);
      if (!set) return;
      for (const fn of [...set]) fn(msg.params ?? {});
    }
  });

  ws.addEventListener('close', () => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`CDP connection closed while waiting for ${entry.method}`));
    }
    pending.clear();
  });

  function send(method, params = {}, sessionId) {
    const id = nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify(payload));
    });
  }

  function on(method, fn, sessionId) {
    const bucket = sessionBucket(sessionId);
    let set = bucket.get(method);
    if (!set) {
      set = new Set();
      bucket.set(method, set);
    }
    set.add(fn);
    return () => off(method, fn, sessionId);
  }

  function off(method, fn, sessionId) {
    listeners.get(sessionId ?? '')?.get(method)?.delete(fn);
  }

  function once(method, fn, sessionId) {
    const wrapped = (params) => {
      off(method, wrapped, sessionId);
      fn(params);
    };
    return on(method, wrapped, sessionId);
  }

  function session(sessionId) {
    return {
      id: sessionId,
      send: (method, params) => send(method, params, sessionId),
      on: (method, fn) => on(method, fn, sessionId),
      off: (method, fn) => off(method, fn, sessionId),
      once: (method, fn) => once(method, fn, sessionId),
    };
  }

  /** Create a fresh incognito BrowserContext + Page target and attach in flat session mode. */
  async function openIsolatedPage() {
    const { browserContextId } = await send('Target.createBrowserContext', {
      disposeOnDetach: true,
    });
    const { targetId } = await send('Target.createTarget', {
      url: 'about:blank',
      browserContextId,
    });
    const { sessionId } = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const page = session(sessionId);
    async function close() {
      listeners.delete(sessionId);
      await send('Target.closeTarget', { targetId }).catch(() => {});
      await send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
    return { page, targetId, browserContextId, close };
  }

  async function close() {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      const closed = new Promise((done) => ws.addEventListener('close', done, { once: true }));
      ws.close();
      await closed;
    }
  }

  return { send, on, off, once, session, openIsolatedPage, close };
}
