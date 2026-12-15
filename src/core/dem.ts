import { resolveTileUrl } from './geo';
import { loadImageRetry } from './loader';
import type { DemEncoding, DemSource } from './types';

export type HeightGrid = Float32Array; // 256 * 256

const CACHE_MAX = 160;

function decodeTerrarium(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

function decodeMapbox(r: number, g: number, b: number): number {
  return (r * 65536 + g * 256 + b) * 0.1 - 10000;
}

function canvasToGrid(img: HTMLImageElement, encoding: DemEncoding): HeightGrid {
  const cv = document.createElement('canvas');
  cv.width = 256;
  cv.height = 256;
  const ctx = cv.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, 256, 256);
  const d = ctx.getImageData(0, 0, 256, 256).data;
  const out = new Float32Array(256 * 256);
  const decode = encoding === 'mapbox' ? decodeMapbox : decodeTerrarium;
  for (let i = 0, n = 256 * 256; i < n; i++) {
    out[i] = decode(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
  }
  return out;
}

/** 在 256×256 高程网格上做双线性采样，fx/fy 为瓦片内归一化坐标（0..1，fy 向南） */
export function sampleHeightGrid(grid: HeightGrid, fx: number, fy: number): number {
  const px = Math.min(255, Math.max(0, fx * 256 - 0.5));
  const py = Math.min(255, Math.max(0, fy * 256 - 0.5));
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const ix1 = Math.min(255, ix + 1);
  const iy1 = Math.min(255, iy + 1);
  const tx = px - ix;
  const ty = py - iy;
  const o = iy * 256 + ix;
  const h00 = grid[o];
  const h10 = grid[iy * 256 + ix1];
  const h01 = grid[iy1 * 256 + ix];
  const h11 = grid[iy1 * 256 + ix1];
  return (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
}

/** DEM 瓦片加载器：按配置的 URL 模板/编码/层级映射按需加载，带 LRU 缓存 */
export class DemLoader {
  private cache = new Map<string, { promise: Promise<HeightGrid>; grid?: HeightGrid }>();
  private order: string[] = [];
  private readonly encoding: DemEncoding;
  private readonly maxZoom: number;
  private readonly levelMap?: Record<number, number>;
  private readonly skipBelowZ: number;

  constructor(private readonly src: DemSource) {
    this.encoding = src.encoding ?? 'terrarium';
    this.maxZoom = src.maxZoom ?? 14;
    this.levelMap = src.levelMap;
    this.skipBelowZ = src.skipBelowZ ?? 0;
  }

  /** 某瓦片层级实际使用的 DEM 层级；返回 0 表示该层级不使用 DEM（平面） */
  levelFor(z: number): number {
    if (z < this.skipBelowZ) return 0;
    const mapped = this.levelMap?.[z];
    if (mapped !== undefined) return Math.max(0, Math.min(mapped, this.maxZoom));
    return Math.max(0, Math.min(z, this.maxZoom));
  }

  getTile(level: number, x: number, y: number): Promise<HeightGrid> {
    const key = `${level}/${x}/${y}`;
    const hit = this.cache.get(key);
    if (hit) return hit.promise;

    const url = resolveTileUrl(this.src, x, y, level);
    const entry: { promise: Promise<HeightGrid>; grid?: HeightGrid } = {
      promise: loadImageRetry(url, 2)
        .then((img) => {
          const grid = canvasToGrid(img, this.encoding);
          entry.grid = grid;
          return grid;
        })
        .catch((e) => {
          // 失败不缓存，交给瓦片任务重试
          this.cache.delete(key);
          throw e;
        }),
    };
    this.cache.set(key, entry);
    this.order.push(key);
    while (this.order.length > CACHE_MAX) {
      const oldKey = this.order[0];
      const old = this.cache.get(oldKey);
      if (old && old.grid === undefined) break; // 仍在加载，跳过
      this.order.shift();
      this.cache.delete(oldKey);
    }
    return entry.promise;
  }

  clear(): void {
    this.cache.clear();
    this.order.length = 0;
  }
}
