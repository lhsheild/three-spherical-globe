/**
 * 瓦片数学 + 球面映射。
 * 本地世界系：球心 C = (0, -R, 0)，锚点（anchor 经纬度）位于原点 (0, 0, 0)；
 * 锚点处 +X 东、+Y 天顶、-Z 北；单位：米。
 */

export const R_WORLD = 40075016.686;
export const R_EARTH = 6371000;
const M_PER_DEG_LAT = 110540;

export interface LonLat {
  lon: number;
  lat: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export function lonLatToTileF(lon: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return { x, y };
}

export function tileFToLonLat(x: number, y: number, z: number): LonLat {
  const n = 2 ** z;
  const lon = (x / n) * 360 - 180;
  const mercN = y / n;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * mercN))) * 180) / Math.PI;
  return { lon, lat };
}

export function metersPerTile(z: number, lat: number): number {
  return (R_WORLD * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
}

/** 某瓦片在球面上的经纬度范围 */
export interface TileBounds {
  lonW: number;
  lonE: number;
  latN: number;
  latS: number;
  lonC: number;
  latC: number;
}

export function tileBounds(z: number, x: number, y: number): TileBounds {
  const nw = tileFToLonLat(x, y, z);
  const se = tileFToLonLat(x + 1, y + 1, z);
  return {
    lonW: nw.lon,
    lonE: se.lon,
    latN: nw.lat,
    latS: se.lat,
    lonC: (nw.lon + se.lon) / 2,
    latC: (nw.lat + se.lat) / 2,
  };
}

/** 由 z/x/y 瓦片求其中心经纬度（可用作锚点） */
export function anchorFromTile(z: number, x: number, y: number): LonLat {
  return tileFToLonLat(x + 0.5, y + 0.5, z);
}

/**
 * 锚点相关的几何工具：经纬度 ↔ 本地切平面坐标、经纬度 → 球面世界方向（把锚点转到 +Y）。
 */
export class Geo {
  readonly anchor: LonLat;
  private readonly k: Vec3;
  private readonly cos: number;
  private readonly sin: number;
  private readonly mPerDegLon: number;

  constructor(anchor: LonLat) {
    this.anchor = anchor;
    this.mPerDegLon = 111320 * Math.cos((anchor.lat * Math.PI) / 180);
    // p0：锚点在地心坐标系下的单位方向
    const lon = (anchor.lon * Math.PI) / 180;
    const lat = (anchor.lat * Math.PI) / 180;
    const p0 = { x: Math.cos(lat) * Math.cos(lon), y: Math.sin(lat), z: -Math.cos(lat) * Math.sin(lon) };
    // 旋转轴 k = normalize(p0 × up)，cosθ = p0·up，把 p0 转到 +Y
    const kx = -p0.z;
    const kz = p0.x;
    const len = Math.hypot(kx, kz) || 1;
    this.k = { x: kx / len, y: 0, z: kz / len };
    this.cos = p0.y;
    this.sin = Math.sqrt(Math.max(0, 1 - this.cos * this.cos));
  }

  localToLonLat(x: number, z: number): LonLat {
    return { lon: this.anchor.lon + x / this.mPerDegLon, lat: this.anchor.lat - z / M_PER_DEG_LAT };
  }

  lonLatToLocal(lon: number, lat: number): { x: number; z: number } {
    return { x: (lon - this.anchor.lon) * this.mPerDegLon, z: -(lat - this.anchor.lat) * M_PER_DEG_LAT };
  }

  /** 经纬度 → 世界系单位方向（锚点处为 +Y） */
  lonLatToDir(lon: number, lat: number): Vec3 {
    const lo = (lon * Math.PI) / 180;
    const la = (lat * Math.PI) / 180;
    const vx = Math.cos(la) * Math.cos(lo);
    const vy = Math.sin(la);
    const vz = -Math.cos(la) * Math.sin(lo);
    return this.rotate(vx, vy, vz);
  }

  /** lonLatToDir 的逆变换：世界系方向 → 经纬度 */
  dirToLonLat(d: Vec3): LonLat {
    // 逆旋转：角度取反（轴相同）
    const { x: vx, y: vy, z: vz } = this.rotate(d.x, d.y, d.z, -1);
    const lat = (Math.asin(Math.max(-1, Math.min(1, vy))) * 180) / Math.PI;
    const lon = (Math.atan2(-vz, vx) * 180) / Math.PI;
    return { lon, lat };
  }

  /** 经纬度 + 高程 → 世界坐标 */
  lonLatToWorld(lon: number, lat: number, h = 0): Vec3 {
    const d = this.lonLatToDir(lon, lat);
    const r = R_EARTH + h;
    return { x: d.x * r, y: d.y * r - R_EARTH, z: d.z * r };
  }

  /** 世界坐标 → 经纬度 + 相对球面的高程 */
  worldToLonLat(p: Vec3): LonLat & { height: number } {
    const vx = p.x;
    const vy = p.y + R_EARTH;
    const vz = p.z;
    const len = Math.hypot(vx, vy, vz) || 1;
    const ll = this.dirToLonLat({ x: vx / len, y: vy / len, z: vz / len });
    return { ...ll, height: len - R_EARTH };
  }

  private rotate(vx: number, vy: number, vz: number, sign = 1): Vec3 {
    const k = this.k;
    const c = this.cos;
    const s = this.sin * sign;
    // Rodrigues：v' = v cosθ + (k×v) sinθ + k (k·v)(1-cosθ)
    const kxv = { x: k.y * vz - k.z * vy, y: k.z * vx - k.x * vz, z: k.x * vy - k.y * vx };
    const kdv = k.x * vx + k.y * vy + k.z * vz;
    const c1 = 1 - c;
    return {
      x: vx * c + kxv.x * s + k.x * kdv * c1,
      y: vy * c + kxv.y * s + k.y * kdv * c1,
      z: vz * c + kxv.z * s + k.z * kdv * c1,
    };
  }
}

/** 按 URL 模板生成瓦片地址：支持 {z} {x} {y} {s} {-y} */
export function resolveTileUrl(
  src: { url: string; subdomains?: string[] },
  x: number,
  y: number,
  z: number,
): string {
  const subs = src.subdomains;
  const s = subs && subs.length ? subs[(x + y) % subs.length] : '';
  return src.url
    .replace(/\{z\}/g, String(z))
    .replace(/\{x\}/g, String(x))
    .replace(/\{y\}/g, String(y))
    .replace(/\{s\}/g, s)
    .replace(/\{-y\}/g, String((1 << z) - 1 - y));
}
