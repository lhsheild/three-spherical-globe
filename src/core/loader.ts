/** 图片加载（带重试与超时）+ 全局并发池 */

let maxConcurrent = 24;
let active = 0;
const waiting: (() => void)[] = [];

export function setImageConcurrency(n: number): void {
  maxConcurrent = Math.max(2, Math.floor(n));
  while (active < maxConcurrent && waiting.length) {
    const next = waiting.shift()!;
    next();
  }
}

function acquire(): Promise<void> {
  if (active < maxConcurrent) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waiting.push(() => {
      active++;
      resolve();
    });
  });
}

function release(): void {
  active--;
  const next = waiting.shift();
  if (next) next();
}

const LOAD_TIMEOUT = 20000;

export function loadImage(url: string, timeoutMs = LOAD_TIMEOUT): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let timer = 0;
    const done = (fn: () => void) => {
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      fn();
    };
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => done(() => resolve(img));
    img.onerror = () => done(() => reject(new Error('tile load failed: ' + url)));
    timer = window.setTimeout(() => {
      done(() => reject(new Error('tile load timeout: ' + url)));
      img.src = '';
    }, timeoutMs);
    img.src = url;
  });
}

export async function loadImageRetry(url: string, retries = 1): Promise<HTMLImageElement> {
  await acquire();
  try {
    let lastErr: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        return await loadImage(url);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  } finally {
    release();
  }
}
