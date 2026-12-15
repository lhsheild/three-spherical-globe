import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import {
  R_EARTH,
  resolveTileUrl,
  tileFToLonLat,
  lonLatToTileF,
  tileBounds,
  metersPerTile,
  type Geo,
} from './geo';
import { loadImageRetry } from './loader';
import { DemLoader, sampleHeightGrid, type HeightGrid } from './dem';
import type { ModifyVertex, TileSource, TileStats } from './types';

/**
 * 球面四叉树瓦片金字塔：
 * - 所有影像（DOM）与地形（DEM）都贴在同一个半径 6371 km 的球面上；
 * - 从 z=2 的 16 张根瓦片出发，按「瓦片在屏幕上的像素边长」递归四分；
 * - 只加载视锥内（并做地平线剔除、雾剔除）的可见瓦片；
 * - 调度优先级：根瓦片 > 各级祖先（粗→细）> 叶子（按屏幕尺寸）；
 * - 叶子未就绪时渲染最近已就绪祖先，就绪后淡入覆盖；根瓦片常驻不淘汰，任何可见位置都有兜底；
 * - DOM / 注记超过源 maxZoom 时从祖先瓦片裁切放大；
 * - DEM 按 levelMap 分级共享，z > dem.maxZoom 的瓦片共用祖先高程网格；
 * - LRU 只淘汰不在渲染路径上的 ready 瓦片。
 */

interface TileNode {
  key: string;
  z: number;
  x: number;
  y: number;
  lonW: number;
  lonE: number;
  latN: number;
  latS: number;
  lonC: number;
  latC: number;
  dirX: number;
  dirY: number;
  dirZ: number;
  center: THREE.Vector3;
  radius: number;
  angRad: number;
  edge: number;
  state: 'idle' | 'queued' | 'loading' | 'ready' | 'failed';
  mesh: THREE.Mesh | null;
  tex: THREE.Texture | null;
  alpha: { value: number } | null;
  fade: number;
  priority: number;
  lastWanted: number;
  lastUsed: number;
  children: TileNode[] | null;
  parent: TileNode | null;
  retries: number;
  /** 建网参数（供地面碰撞查询复现同一张网格） */
  seg: number;
  grid: HeightGrid | null;
  tz: number;
  tx: number;
  ty: number;
}

export interface TileLayerConfig {
  dom: TileSource;
  label?: TileSource;
  dem?: DemLoader;
  modifyVertex?: ModifyVertex;
  splitPx?: number;
  maxJobs?: number;
  maxNodes?: number;
  segmentsForZ?: (z: number) => number;
  onProgress?: (info: { loaded: number; pending: number; label: string }) => void;
}

const ROOT_Z = 2;
const FADE_TIME = 0.22;
const STALE_TIME = 0.6;
const IDLE_CLEAN_TIME = 2.5;
const PRIO_ROOT = 2e6;
const PRIO_ANCESTOR = 1e6;
/** 允许分裂到的最高瓦片层级（DOM 超过 maxZoom 时靠祖先裁切放大，不再分裂） */
const HARD_MAX_Z = 18;

const _m4 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _s = new THREE.Sphere();

function defaultSegments(z: number): number {
  if (z <= 7) return 8;
  if (z <= 10) return 12;
  if (z <= 13) return 16;
  if (z === 14) return 24;
  if (z === 15) return 36;
  if (z === 16) return 48;
  return 64;
}

export class TileLayer {
  private nodes = new Map<string, TileNode>();
  private roots: TileNode[] = [];
  private queue: TileNode[] = [];
  private active = 0;
  private frame = 0;
  private time = 0;
  private focal = 1000;
  private camPos = new THREE.Vector3();
  private camDirX = 0;
  private camDirY = 1;
  private camDirZ = 0;
  private limbCos = 1;
  private limbSin = 0;
  private frustum = new THREE.Frustum();
  private leaves: TileNode[] = [];
  private renderSet = new Set<TileNode>();
  private shownSet = new Set<TileNode>();
  private loadedCount = 0;
  private evictTimer = 0;
  private maxPending = 8;
  private fogFar = 1e12;
  private readonly splitPx: number;
  private readonly maxJobs: number;
  private readonly maxNodes: number;
  private readonly maxTileZ: number;
  private readonly segmentsForZ: (z: number) => number;
  private readonly labelCache = new Map<string, Promise<HTMLImageElement | null>>();

  constructor(
    private scene: THREE.Scene,
    private geo: Geo,
    private cfg: TileLayerConfig,
  ) {
    this.splitPx = cfg.splitPx ?? 380;
    this.maxJobs = cfg.maxJobs ?? 16;
    this.maxNodes = cfg.maxNodes ?? 720;
    this.segmentsForZ = cfg.segmentsForZ ?? defaultSegments;
    const domMax = cfg.dom.maxZoom ?? 18;
    const domUpscaleLevels = Math.floor(Math.log2(Math.max(1, cfg.dom.maxUpscale ?? 8)));
    this.maxTileZ = Math.min(HARD_MAX_Z, domMax + domUpscaleLevels);
    for (let y = 0; y < 1 << ROOT_Z; y++) {
      for (let x = 0; x < 1 << ROOT_Z; x++) {
        this.roots.push(this.getNode(ROOT_Z, x, y, null));
      }
    }
  }

  setFogFar(far: number): void {
    this.fogFar = far;
  }

  pending(): number {
    return this.active + this.queue.reduce((a, n) => a + (n.state === 'queued' ? 1 : 0), 0);
  }

  isInitialReady(): boolean {
    if (this.leaves.length === 0) return false;
    if (this.pending() > 0) return false;
    for (const l of this.leaves) if (l.state !== 'ready' && l.state !== 'failed') return false;
    return true;
  }

  stats(): TileStats {
    let ready = 0;
    for (const n of this.nodes.values()) if (n.state === 'ready') ready++;
    let minZ = 99;
    let maxZ = 0;
    for (const l of this.leaves) {
      if (l.z < minZ) minZ = l.z;
      if (l.z > maxZ) maxZ = l.z;
    }
    const p = this.pending();
    if (p > this.maxPending) this.maxPending = p;
    return {
      nodes: this.nodes.size,
      ready,
      loading: this.active,
      queued: this.queue.length,
      leaves: this.leaves.length,
      rendered: this.renderSet.size,
      minZ: minZ === 99 ? 0 : minZ,
      maxZ,
      pending: p,
    };
  }

  progress(): number {
    const p = this.pending();
    if (p > this.maxPending) this.maxPending = p;
    return Math.min(1, Math.max(0, 1 - p / Math.max(8, this.maxPending)));
  }

  // -------------------------------------------------------------------------
  private getNode(z: number, x: number, y: number, parent: TileNode | null): TileNode {
    const key = `${z}/${x}/${y}`;
    const hit = this.nodes.get(key);
    if (hit) return hit;
    const b = tileBounds(z, x, y);
    const dir = this.geo.lonLatToDir(b.lonC, b.latC);
    const center = new THREE.Vector3(dir.x * R_EARTH, dir.y * R_EARTH - R_EARTH, dir.z * R_EARTH);
    const corner = this.geo.lonLatToDir(b.lonW, b.latN);
    _v.set(corner.x * R_EARTH, corner.y * R_EARTH - R_EARTH, corner.z * R_EARTH);
    const radius = _v.distanceTo(center) * 1.06 + 700;
    const node: TileNode = {
      key,
      z,
      x,
      y,
      ...b,
      dirX: dir.x,
      dirY: dir.y,
      dirZ: dir.z,
      center,
      radius,
      angRad: Math.min(1.45, radius / R_EARTH),
      edge: metersPerTile(z, b.latC),
      state: 'idle',
      mesh: null,
      tex: null,
      alpha: null,
      fade: 0,
      priority: 0,
      lastWanted: -999,
      lastUsed: 0,
      children: null,
      parent,
      retries: 0,
      seg: 1,
      grid: null,
      tz: 0,
      tx: 0,
      ty: 0,
    };
    this.nodes.set(key, node);
    return node;
  }

  private ensure(node: TileNode, priority: number): void {
    node.lastWanted = this.time;
    if (priority > node.priority) node.priority = priority;
    if (node.state === 'idle') {
      node.state = 'queued';
      this.queue.push(node);
    }
  }

  private visit(node: TileNode): boolean {
    // 球面地平线/背面剔除：相机到地心的距离决定可见球冠
    const cosC = node.dirX * this.camDirX + node.dirY * this.camDirY + node.dirZ * this.camDirZ;
    const ca = Math.cos(node.angRad);
    const sa = Math.sin(node.angRad);
    if (cosC < this.limbCos * ca - this.limbSin * sa) return false;

    _s.center.copy(node.center);
    _s.radius = node.radius;
    if (!this.frustum.intersectsSphere(_s)) return false;

    const d = Math.max(1, this.camPos.distanceTo(node.center));
    // 完全没入雾中的远瓦片：颜色与背景一致，直接剔除
    if (d - node.radius > this.fogFar + 300) return false;
    const edgePx = (node.edge / Math.max(1, d - node.radius * 0.25)) * this.focal;

    if (edgePx > this.splitPx && node.z < this.maxTileZ) {
      if (!node.children) {
        const x2 = node.x * 2;
        const y2 = node.y * 2;
        node.children = [
          this.getNode(node.z + 1, x2, y2, node),
          this.getNode(node.z + 1, x2 + 1, y2, node),
          this.getNode(node.z + 1, x2, y2 + 1, node),
          this.getNode(node.z + 1, x2 + 1, y2 + 1, node),
        ];
      }
      for (const c of node.children) if (c) this.visit(c);
      return true;
    }

    node.priority = Math.max(node.priority, edgePx);
    node.lastWanted = this.time;
    this.leaves.push(node);
    return true;
  }

  private nearestReadyAncestor(node: TileNode): TileNode | null {
    let a = node.parent;
    while (a && a.state !== 'ready') a = a.parent;
    return a;
  }

  /** 每帧调用：视锥遍历 → 请求瓦片 → 计算渲染集（含祖先兜底与淡入） */
  update(camera: THREE.PerspectiveCamera, heightPx: number, dt: number, time: number): void {
    this.frame++;
    this.time = time;
    this.camPos.copy(camera.position);
    const cx = this.camPos.x;
    const cy = this.camPos.y + R_EARTH;
    const cz = this.camPos.z;
    const D = Math.hypot(cx, cy, cz) || 1;
    this.camDirX = cx / D;
    this.camDirY = cy / D;
    this.camDirZ = cz / D;
    this.limbCos = Math.min(1, R_EARTH / D);
    this.limbSin = Math.sqrt(Math.max(0, 1 - this.limbCos * this.limbCos));
    this.focal = heightPx / (2 * Math.tan((camera.fov * Math.PI) / 360));
    _m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(_m4);

    for (const n of this.nodes.values()) n.priority = 0;
    this.leaves.length = 0;
    for (const r of this.roots) this.visit(r);

    // 1) 请求：叶子 + 祖先链。祖先（粗→细）绝对优先，保证任何时刻都有已就绪祖先兜底
    for (const leaf of this.leaves) {
      this.ensure(leaf, leaf.priority);
      let p = leaf.parent;
      while (p) {
        if (p.state !== 'ready') this.ensure(p, PRIO_ANCESTOR + (HARD_MAX_Z - p.z) * 1000);
        p = p.parent;
      }
    }
    // 根瓦片常驻
    for (const r of this.roots) if (r.state !== 'ready') this.ensure(r, PRIO_ROOT);

    // 2) 渲染集：叶子就绪则渲染叶子（淡入中再垫一层最近就绪祖先）；否则由最近就绪祖先兜底
    this.renderSet.clear();
    for (const leaf of this.leaves) {
      if (leaf.state === 'ready') {
        this.renderSet.add(leaf);
        if (leaf.fade < 1) {
          const a = this.nearestReadyAncestor(leaf);
          if (a) this.renderSet.add(a);
        }
      } else {
        const a = this.nearestReadyAncestor(leaf);
        if (a) this.renderSet.add(a);
      }
    }

    for (const n of this.shownSet) {
      if (!this.renderSet.has(n) && n.mesh) n.mesh.visible = false;
    }
    for (const n of this.renderSet) {
      if (!n.mesh) continue;
      if (n.state === 'ready') {
        n.fade = Math.min(1, n.fade + dt / FADE_TIME);
        n.lastUsed = this.time;
      }
      n.mesh.visible = true;
      n.mesh.renderOrder = 4 + n.z;
      if (n.alpha) n.alpha.value = n.fade;
    }
    this.shownSet.clear();
    for (const n of this.renderSet) this.shownSet.add(n);

    // 3) 请求队列：丢弃陈旧请求，按优先级（根 > 祖先 > 叶子）调度
    if (this.queue.length) {
      const keep: TileNode[] = [];
      for (const n of this.queue) {
        if (n.state !== 'queued') continue;
        if (this.time - n.lastWanted > STALE_TIME) {
          n.state = 'idle';
          continue;
        }
        keep.push(n);
      }
      this.queue = keep;
    }
    if (this.queue.length > 1) this.queue.sort((a, b) => b.priority - a.priority);
    while (this.active < this.maxJobs && this.queue.length) {
      const node = this.queue.shift()!;
      if (node.state !== 'queued') continue;
      this.startJob(node);
    }

    // 4) 定期淘汰离屏瓦片
    this.evictTimer += dt;
    if (this.evictTimer > 1.2) {
      this.evictTimer = 0;
      this.evict();
    }
  }

  // -------------------------------------------------------------------------
  private startJob(node: TileNode): void {
    node.state = 'loading';
    this.active++;
    this.loadTile(node)
      .catch((e) => {
        node.retries++;
        if (node.retries <= 3 || node.z <= ROOT_Z) {
          node.state = 'idle';
          node.lastWanted = this.time;
        } else {
          console.warn('[SphericalGlobe] tile load failed', node.key, e);
          node.state = 'failed';
        }
      })
      .finally(() => {
        this.active--;
      });
  }

  private getLabelTile(z: number, x: number, y: number): Promise<HTMLImageElement | null> {
    const key = `${z}/${x}/${y}`;
    let p = this.labelCache.get(key);
    if (!p) {
      p = loadImageRetry(resolveTileUrl(this.cfg.label!, x, y, z), 1).catch(() => null);
      this.labelCache.set(key, p);
      if (this.labelCache.size > 400) {
        const first = this.labelCache.keys().next().value;
        if (first !== undefined) this.labelCache.delete(first);
      }
    }
    return p;
  }

  private async loadTile(node: TileNode): Promise<void> {
    const { z, x, y } = node;
    const domMax = this.cfg.dom.maxZoom ?? 18;
    const domZ = Math.min(z, domMax);
    const domDz = z - domZ;
    const imgP = loadImageRetry(resolveTileUrl(this.cfg.dom, x >> domDz, y >> domDz, domZ), 2);

    // 注记：超过源 maxZoom 时从祖先裁切放大，放大倍数超过 maxUpscale 则不带注记
    let labP: Promise<HTMLImageElement | null> = Promise.resolve(null);
    let ldz = 0;
    if (this.cfg.label) {
      const labMax = this.cfg.label.maxZoom ?? 15;
      const lz = Math.min(z, labMax);
      ldz = z - lz;
      if (ldz <= 0 || 1 << ldz <= (this.cfg.label.maxUpscale ?? 2)) {
        labP = this.getLabelTile(lz, x >> ldz, y >> ldz);
      }
    }

    // 地形：按 DEM 层级映射加载（未配置 DEM 则平面）
    let gridP: Promise<HeightGrid | null>;
    let tx = 0;
    let ty = 0;
    let tz = 0;
    const dz = this.cfg.dem ? this.cfg.dem.levelFor(z) : 0;
    if (dz > 0 && this.cfg.dem) {
      tz = dz;
      const tdz = z - dz;
      tx = x >> tdz;
      ty = y >> tdz;
      gridP = this.cfg.dem.getTile(dz, tx, ty).catch((e) => {
        console.warn('[SphericalGlobe] DEM load failed, fallback to flat', `${dz}/${tx}/${ty}`, e);
        return null;
      });
    } else {
      gridP = Promise.resolve(null);
    }

    const [img, lab, grid] = await Promise.all([imgP, labP, gridP]);
    if (node.state !== 'loading') return;
    this.buildTile(node, img, lab, grid, tz, tx, ty, domDz, ldz);
  }

  private buildTile(
    node: TileNode,
    img: HTMLImageElement,
    lab: HTMLImageElement | null,
    grid: HeightGrid | null,
    tz: number,
    tx: number,
    ty: number,
    domDz: number,
    ldz: number,
  ): void {
    // 1) DOM + 注记合成 256² 纹理
    const cv = document.createElement('canvas');
    cv.width = 256;
    cv.height = 256;
    const ctx = cv.getContext('2d')!;
    if (domDz === 0) {
      ctx.drawImage(img, 0, 0, 256, 256);
    } else {
      // 超过源 maxZoom：从祖先瓦片裁切子区域放大
      const n = 1 << domDz;
      const sub = 256 / n;
      const sx = (node.x - ((node.x >> domDz) << domDz)) * sub;
      const sy = (node.y - ((node.y >> domDz) << domDz)) * sub;
      ctx.drawImage(img, sx, sy, sub, sub, 0, 0, 256, 256);
    }
    if (lab) {
      if (ldz === 0) {
        ctx.drawImage(lab, 0, 0, 256, 256);
      } else {
        const n = 1 << ldz;
        const sub = 256 / n;
        const sx = (node.x - ((node.x >> ldz) << ldz)) * sub;
        const sy = (node.y - ((node.y >> ldz) << ldz)) * sub;
        ctx.globalAlpha = 0.8;
        ctx.drawImage(lab, sx, sy, sub, sub, 0, 0, 256, 256);
        ctx.globalAlpha = 1;
      }
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;

    // 2) 球面网格
    const seg = this.segmentsForZ(node.z);
    const n = seg + 1;
    const pos = new Float32Array(n * n * 3);
    const uvs = new Float32Array(n * n * 2);
    const cols = new Float32Array(n * n * 3);
    const idx = new Uint32Array(seg * seg * 6);

    const lats = new Float32Array(n);
    for (let j = 0; j < n; j++) {
      lats[j] = tileFToLonLat(node.x + 0.5, node.y + j / seg, node.z).lat;
    }
    const { lonW, lonE } = node;
    for (let i = 0; i < n; i++) {
      const lon = lonW + (i / seg) * (lonE - lonW);
      for (let j = 0; j < n; j++) {
        const lat = lats[j];
        let h = 0;
        if (grid && tz > 0) {
          const tf = lonLatToTileF(lon, lat, tz);
          h = sampleHeightGrid(grid, tf.x - tx, tf.y - ty);
        }
        let r = 1;
        let g = 1;
        let b = 1;
        if (this.cfg.modifyVertex) {
          const loc = this.geo.lonLatToLocal(lon, lat);
          const mod = this.cfg.modifyVertex(lon, lat, h, node.z, loc);
          if (mod) {
            if (mod.h !== undefined) h = mod.h;
            if (mod.tint) {
              r = mod.tint[0];
              g = mod.tint[1];
              b = mod.tint[2];
            }
          }
        }
        const d = this.geo.lonLatToDir(lon, lat);
        const rr = R_EARTH + h;
        const k = j * n + i;
        pos[k * 3] = d.x * rr;
        pos[k * 3 + 1] = d.y * rr - R_EARTH;
        pos[k * 3 + 2] = d.z * rr;
        uvs[k * 2] = i / seg;
        uvs[k * 2 + 1] = 1 - j / seg;
        cols[k * 3] = r;
        cols[k * 3 + 1] = g;
        cols[k * 3 + 2] = b;
      }
    }
    let p = 0;
    for (let j = 0; j < seg; j++) {
      for (let i = 0; i < seg; i++) {
        const a = j * n + i;
        const b = a + 1;
        const c = a + n;
        const d = c + 1;
        idx[p++] = a;
        idx[p++] = c;
        idx[p++] = b;
        idx[p++] = b;
        idx[p++] = c;
        idx[p++] = d;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const alpha = uniform(1.0);
    const mat = new THREE.MeshStandardNodeMaterial({
      vertexColors: true,
      roughness: 0.95,
      metalness: 0,
      map: tex,
      transparent: true,
      depthWrite: false,
    });
    mat.opacityNode = alpha;

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `tile-${node.key}`;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.renderOrder = 4 + node.z;

    node.mesh = mesh;
    node.tex = tex;
    node.alpha = alpha;
    node.seg = seg;
    node.grid = grid;
    node.tz = tz;
    node.tx = tx;
    node.ty = ty;
    node.state = 'ready';
    node.fade = 0;
    node.lastUsed = this.time;
    this.scene.add(mesh);
    this.loadedCount++;
    this.cfg.onProgress?.({
      loaded: this.loadedCount,
      pending: this.pending(),
      label: `tile z${node.z} · ${this.loadedCount}`,
    });
  }

  private disposeNode(node: TileNode): void {
    if (node.mesh) {
      this.scene.remove(node.mesh);
      node.mesh.geometry.dispose();
      (node.mesh.material as THREE.Material).dispose();
      node.mesh = null;
    }
    if (node.tex) {
      node.tex.dispose();
      node.tex = null;
    }
    node.alpha = null;
    node.state = 'idle';
    node.fade = 0;
    this.shownSet.delete(node);
  }

  private dropNode(node: TileNode): void {
    this.disposeNode(node);
    this.nodes.delete(node.key);
    if (node.parent) node.parent.children = null;
  }

  private evict(): void {
    const keep = new Set<TileNode>();
    for (const n of this.renderSet) keep.add(n);
    for (const leaf of this.leaves) {
      let p: TileNode | null = leaf.parent;
      while (p) {
        keep.add(p);
        p = p.parent;
      }
    }
    for (const r of this.roots) keep.add(r);

    for (const n of [...this.nodes.values()]) {
      if ((n.state === 'idle' || n.state === 'failed') && !keep.has(n) && this.time - n.lastWanted > IDLE_CLEAN_TIME) {
        this.dropNode(n);
      }
    }

    let readyCount = 0;
    for (const n of this.nodes.values()) if (n.state === 'ready') readyCount++;
    if (readyCount <= this.maxNodes) return;
    const cands: TileNode[] = [];
    for (const n of this.nodes.values()) {
      if (n.state === 'ready' && !keep.has(n)) cands.push(n);
    }
    cands.sort((a, b) => a.lastUsed - b.lastUsed);
    let count = readyCount;
    for (const n of cands) {
      if (count <= this.maxNodes * 0.85) break;
      this.dropNode(n);
      count--;
    }
  }

  dispose(): void {
    for (const n of this.nodes.values()) this.disposeNode(n);
    this.nodes.clear();
    this.leaves.length = 0;
    this.renderSet.clear();
    this.shownSet.clear();
    this.queue.length = 0;
    this.labelCache.clear();
  }

  // -------------------------------------------------------------------------
  // 地面碰撞查询：返回当前实际渲染的瓦片网格在本地坐标 (x, z) 处的高度（米），
  // 与 GPU 上的三角剖分逐三角形一致（同一份 DEM + 同一 modifyVertex + 同一网格分段）。
  // -------------------------------------------------------------------------
  sampleSurfaceHeight(x: number, z: number): number | null {
    const ll = this.geo.localToLonLat(x, z);
    const n = 1 << ROOT_Z;
    const t2 = lonLatToTileF(ll.lon, ll.lat, ROOT_Z);
    const rx = Math.floor(t2.x);
    const ry = Math.floor(t2.y);
    if (rx < 0 || ry < 0 || rx >= n || ry >= n) return null;
    let cur: TileNode | undefined = this.nodes.get(`${ROOT_Z}/${rx}/${ry}`);
    if (!cur || !cur.mesh) return null;
    for (;;) {
      const node: TileNode = cur;
      if (!node.children) break;
      const tf = lonLatToTileF(ll.lon, ll.lat, node.z + 1);
      const dx = Math.floor(tf.x) - node.x * 2;
      const dy = Math.floor(tf.y) - node.y * 2;
      if (dx < 0 || dx > 1 || dy < 0 || dy > 1) break;
      const child: TileNode | null = node.children[dx + dy * 2] ?? null;
      if (!child || !child.mesh) break;
      cur = child;
    }
    let drawn: TileNode | null = cur;
    while (drawn && !(drawn.mesh && this.renderSet.has(drawn))) drawn = drawn.parent;
    if (!drawn) return null;
    return this.sampleNodeHeight(drawn, ll.lon, ll.lat);
  }

  /** 复现 buildTile 中某个网格顶点的高度 */
  private vertexHeight(node: TileNode, i: number, j: number): number {
    const seg = node.seg || 1;
    const lon = node.lonW + (i / seg) * (node.lonE - node.lonW);
    const lat = tileFToLonLat(node.x + 0.5, node.y + j / seg, node.z).lat;
    let h = 0;
    if (node.grid && node.tz > 0) {
      const tf = lonLatToTileF(lon, lat, node.tz);
      h = sampleHeightGrid(node.grid, tf.x - node.tx, tf.y - node.ty);
    }
    if (this.cfg.modifyVertex) {
      const loc = this.geo.lonLatToLocal(lon, lat);
      const mod = this.cfg.modifyVertex(lon, lat, h, node.z, loc);
      if (mod && mod.h !== undefined) h = mod.h;
    }
    return h;
  }

  /** 在瓦片网格上按三角剖分（对角线 b–c）取高度 */
  private sampleNodeHeight(node: TileNode, lon: number, lat: number): number {
    const seg = Math.max(1, node.seg);
    const tf = lonLatToTileF(lon, lat, node.z);
    const fx = Math.min(seg - 1e-6, Math.max(0, (tf.x - node.x) * seg));
    const fy = Math.min(seg - 1e-6, Math.max(0, (tf.y - node.y) * seg));
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const u = fx - i;
    const v = fy - j;
    const ha = this.vertexHeight(node, i, j);
    const hb = this.vertexHeight(node, i + 1, j);
    const hc = this.vertexHeight(node, i, j + 1);
    const hd = this.vertexHeight(node, i + 1, j + 1);
    if (u + v <= 1) return ha + (hb - ha) * u + (hc - ha) * v;
    return hd + (hc - hd) * (1 - u) + (hb - hd) * (1 - v);
  }
}
