/** 公开类型定义 */

export interface TileSource {
  /** 瓦片 URL 模板，支持占位符 {z} {x} {y} {s}（子域）与 {-y}（TMS 反向 y） */
  url: string;
  /** 子域列表，对应 URL 模板里的 {s}，按 (x + y) % n 轮询 */
  subdomains?: string[];
  /** 最大可用层级（默认 18）。瓦片层级更高时从该层级的祖先瓦片裁切放大 */
  maxZoom?: number;
  /** 允许的最大放大倍数（z 超过 maxZoom 多少层仍从祖先裁切），默认 8 */
  maxUpscale?: number;
  /** 瓦片尺寸（默认 256） */
  tileSize?: number;
}

export type DemEncoding = 'terrarium' | 'mapbox';

export interface DemSource extends TileSource {
  /** 高程编码：terrarium（默认，AWS Terrain Tiles）或 mapbox（Mapbox Terrain-RGB） */
  encoding?: DemEncoding;
  /** DEM 最大层级（默认 14）。更高层级的瓦片共用该层级的高程网格 */
  maxZoom?: number;
  /**
   * 各层级共享哪一级 DEM，例如 { 11: 9, 12: 9, 13: 10 }（默认 min(z, maxZoom)）。
   * 中间层级共用粗 DEM 可把请求数从几百降到几张。
   */
  levelMap?: Record<number, number>;
  /** 低于该层级不加载 DEM（用球面平面代替），默认 0（即 z=0 以上都加载） */
  skipBelowZ?: number;
}

export interface VertexModifyResult {
  /** 覆盖后的高程（米） */
  h?: number;
  /** 顶点乘性色调（RGB，默认 [1,1,1]），用于在影像上叠加自定义区域色调 */
  tint?: [number, number, number];
}

/**
 * 自定义顶点钩子：每个地形顶点采样完 DEM 后调用，可叠加自定义地形/色调（如矿区采场、工程整平）。
 * 不传则只使用 DOM + DEM 原始数据。
 */
export type ModifyVertex = (
  lon: number,
  lat: number,
  h: number,
  z: number,
  local: { x: number; z: number },
) => VertexModifyResult | void;

export interface GlobeOptions {
  /** 锚点经纬度（本地坐标原点 = 该点球面正上方）。默认 { lon: 107.62, lat: 23.36 } */
  center?: { lon: number; lat: number };
  /** DOM 影像瓦片源（必需） */
  dom: TileSource;
  /** 注记 / 路网叠加瓦片源（可选，透明 PNG，叠加在 DOM 之上） */
  label?: TileSource;
  /** DEM 高程瓦片源（可选；不传则地形为光滑球面） */
  dem?: DemSource;

  /** 初始相机到目标点的距离（米，默认 1500） */
  distance?: number;
  minDistance?: number;
  maxDistance?: number;
  /** 垂直视场角（度，默认 46） */
  fov?: number;

  /** 瓦片分裂阈值：瓦片在屏幕上的像素边长超过该值就四分（默认 380） */
  splitPx?: number;
  /** 同时加载的瓦片任务数（默认 16） */
  maxJobs?: number;
  /** 常驻 ready 瓦片上限（默认 720） */
  maxNodes?: number;
  /** 全局图片并发上限（默认 24） */
  maxImageConcurrency?: number;
  /** 各层级网格分段数（默认按层级 8/12/16/24/36/48/64） */
  segmentsForZ?: (z: number) => number;

  /** 背景 / 雾颜色（默认 0x7ea2c2） */
  background?: number;
  /** 雾起始距离基数（默认 2400 m，随视距自动放大） */
  fogBase?: number;
  /** 天穹颜色渐变（顶部 / 地平线，默认 [0.1,0.28,0.6] / [0.5,0.66,0.84]） */
  skyTop?: [number, number, number];
  skyHorizon?: [number, number, number];

  /** 是否开启平行光阴影（默认 false） */
  shadows?: boolean;
  /** 自动旋转（默认 false） */
  autoRotate?: boolean;
  /** 是否使用 WebGPU（false 强制 WebGL2 回退，默认 true 自动） */
  webgpu?: boolean;
  /** 像素比上限（默认 1.75） */
  maxPixelRatio?: number;

  /** 自定义顶点钩子（可选） */
  modifyVertex?: ModifyVertex;

  /** 加载进度回调 */
  onProgress?: (info: { loaded: number; pending: number; label: string }) => void;
  /** 首屏（当前视口所有可见瓦片）就绪回调 */
  onReady?: () => void;
}

export interface TileStats {
  nodes: number;
  ready: number;
  loading: number;
  queued: number;
  leaves: number;
  rendered: number;
  minZ: number;
  maxZ: number;
  pending: number;
}

export interface FlyToOptions {
  lon: number;
  lat: number;
  /** 相机到目标点的距离（米） */
  distance: number;
  /** 飞行时长（秒）；不传按距离自动计算 */
  duration?: number;
}

export interface GlobeView {
  lon: number;
  lat: number;
  distance: number;
}
