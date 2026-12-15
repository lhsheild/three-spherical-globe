import * as THREE from 'three/webgpu';
import { clamp, mix, positionWorld, vec3 } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Geo, R_EARTH, type LonLat } from './geo';
import { DemLoader } from './dem';
import { setImageConcurrency } from './loader';
import { TileLayer } from './tileLayer';
import type { FlyToOptions, GlobeOptions, GlobeView, TileStats } from './types';

export interface SphericalGlobe {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGPURenderer;
  readonly controls: OrbitControls;
  readonly layer: TileLayer;
  readonly geo: Geo;
  /** 当前渲染后端 */
  readonly backend: 'WebGPU' | 'WebGL2';
  /** 是否已初始化（首屏瓦片就绪或超时） */
  readonly ready: boolean;

  /** 平滑飞到指定经纬度上方，相机距目标 distance 米 */
  flyTo(opts: FlyToOptions): void;
  /** 立即跳到指定视角 */
  setView(opts: { lon: number; lat: number; distance: number }): void;
  /** 当前视角：看向的经纬度与相机距离 */
  getView(): GlobeView;
  /** 当前实际渲染地表在本地坐标 (x, z) 处的高度（米，相对锚点球面），用于贴地物体；无数据返回 null */
  sampleSurfaceHeight(x: number, z: number): number | null;
  /** 经纬度 → 本地坐标（X 东、Z 南，单位米，原点 = 锚点） */
  lonLatToLocal(lon: number, lat: number): { x: number; z: number };
  /** 本地坐标 → 经纬度 */
  localToLonLat(x: number, z: number): LonLat;
  /** 瓦片统计 */
  stats(): TileStats;
  /** 等待当前视口瓦片全部加载完成 */
  whenIdle(timeoutMs?: number): Promise<void>;
  /** 重新测量容器尺寸 */
  resize(): void;
  dispose(): void;
}

const SPACE_COLOR = new THREE.Color(0x05070d);

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth01 = (t: number) => t * t * (3 - 2 * t);
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** 竖屏时按目标水平视场（约 62°）反推垂直 FOV，避免窄屏视野过窄；上限 78° */
function fovForAspect(aspect: number, baseFov: number): number {
  if (aspect >= 1) return baseFov;
  const hHalf = Math.tan((31 * Math.PI) / 180);
  const v = (2 * Math.atan(hHalf / Math.max(0.3, aspect)) * 180) / Math.PI;
  return Math.min(78, Math.max(baseFov, v));
}

interface Flight {
  t: number;
  dur: number;
  fromCamDir: THREE.Vector3;
  toCamDir: THREE.Vector3;
  qCam: THREE.Quaternion;
  r0: number;
  r1: number;
  fromTgtDir: THREE.Vector3;
  toTgtDir: THREE.Vector3;
  qTgt: THREE.Quaternion;
  tr0: number;
  tr1: number;
}

const CENTER = new THREE.Vector3(0, -R_EARTH, 0);

/**
 * 创建球面地球组件：把 DOM（影像）与 DEM（高程）瓦片地址传进来即可，
 * 返回一个挂在 container 上的可交互三维地球（Three.js WebGPURenderer，WebGPU 优先、自动回退 WebGL2）。
 */
export async function createSphericalGlobe(container: HTMLElement, options: GlobeOptions): Promise<SphericalGlobe> {
  const center = options.center ?? { lon: 107.62, lat: 23.36 };
  const geo = new Geo(center);
  const bgColor = new THREE.Color(options.background ?? 0x7ea2c2);
  const skyColor = bgColor.clone();
  const baseFov = options.fov ?? 46;
  const fogBase = options.fogBase ?? 2400;
  const maxPixelRatio = options.maxPixelRatio ?? 1.75;

  const renderer = new THREE.WebGPURenderer({
    antialias: true,
    powerPreference: 'high-performance',
    forceWebGL: options.webgpu === false,
  });
  await renderer.init();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
  renderer.setSize(Math.max(1, container.clientWidth), Math.max(1, container.clientHeight));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.shadowMap.enabled = !!options.shadows;
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.touchAction = 'none';
  renderer.domElement.style.outline = 'none';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(bgColor);
  const fog = new THREE.Fog(bgColor.getHex(), fogBase, fogBase * 3.5);
  scene.fog = fog;

  // 天穹（随高度渐变）
  const skyMat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  const skyTop = options.skyTop ?? [0.1, 0.28, 0.6];
  const skyHor = options.skyHorizon ?? [0.5, 0.66, 0.84];
  const tSky = clamp(positionWorld.y.div(2600), 0, 1);
  skyMat.colorNode = mix(vec3(skyHor[0], skyHor[1], skyHor[2]), vec3(skyTop[0], skyTop[1], skyTop[2]), tSky);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(6500, 32, 16), skyMat);
  sky.frustumCulled = false;
  sky.name = 'sky';
  scene.add(sky);

  // 光照
  const hemi = new THREE.HemisphereLight(0xdceaf7, 0x6b5f4c, 0.8);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff0d8, 2.7);
  sun.position.set(760, 980, 420);
  sun.castShadow = !!options.shadows;
  if (options.shadows) {
    sun.shadow.mapSize.set(2048, 2048);
    const cam = sun.shadow.camera;
    cam.left = -1300;
    cam.right = 1300;
    cam.top = 1300;
    cam.bottom = -1300;
    cam.near = 100;
    cam.far = 3200;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 1.5;
  }
  scene.add(sun);
  scene.add(sun.target);

  // 相机与控制器
  const initAspect = Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight);
  const camera = new THREE.PerspectiveCamera(fovForAspect(initAspect, baseFov), initAspect, 4, 40000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.zoomSpeed = 1.3;
  controls.rotateSpeed = 0.8;
  controls.minDistance = options.minDistance ?? 90;
  controls.maxDistance = options.maxDistance ?? 6e7;
  controls.maxPolarAngle = Math.PI;
  controls.autoRotate = !!options.autoRotate;
  controls.autoRotateSpeed = 0.35;
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

  // 瓦片金字塔
  setImageConcurrency(options.maxImageConcurrency ?? 24);
  const dem = options.dem ? new DemLoader(options.dem) : undefined;
  let readyCb = false;
  const layer = new TileLayer(scene, geo, {
    dom: options.dom,
    label: options.label,
    dem,
    modifyVertex: options.modifyVertex,
    splitPx: options.splitPx,
    maxJobs: options.maxJobs,
    maxNodes: options.maxNodes,
    segmentsForZ: options.segmentsForZ,
    onProgress: (info) => {
      options.onProgress?.(info);
      if (!readyCb && layer.isInitialReady()) {
        readyCb = true;
        options.onReady?.();
      }
    },
  });

  // 初始视角：看向锚点，相机在锚点正上方 distance 处
  const initTarget = new THREE.Vector3(0, 0, 0);
  const initDistance = options.distance ?? 1500;
  camera.position.set(0, initDistance, 0);
  controls.target.copy(initTarget);
  controls.update();

  // 飞行
  let flight: Flight | null = null;
  const idQ = new THREE.Quaternion();
  const tmpQ = new THREE.Quaternion();
  const tmpDir = new THREE.Vector3();
  const tmpTgt = new THREE.Vector3();

  const startFlight = (toPos: THREE.Vector3, toTarget: THREE.Vector3, dur: number) => {
    const p0 = camera.position.clone().sub(CENTER);
    const p1 = toPos.clone().sub(CENTER);
    const t0 = controls.target.clone().sub(CENTER);
    const t1 = toTarget.clone().sub(CENTER);
    const r0 = Math.max(1, p0.length());
    const r1 = Math.max(1, p1.length());
    const tr0 = Math.max(1, t0.length());
    const tr1 = Math.max(1, t1.length());
    const fromCamDir = p0.clone().normalize();
    const toCamDir = p1.clone().normalize();
    const fromTgtDir = t0.clone().normalize();
    const toTgtDir = t1.clone().normalize();
    flight = {
      t: 0,
      dur,
      fromCamDir,
      toCamDir,
      qCam: new THREE.Quaternion().setFromUnitVectors(fromCamDir, toCamDir),
      r0,
      r1,
      fromTgtDir,
      toTgtDir,
      qTgt: new THREE.Quaternion().setFromUnitVectors(fromTgtDir, toTgtDir),
      tr0,
      tr1,
    };
  };

  const stepFlight = (dt: number) => {
    if (!flight) return;
    flight.t = Math.min(1, flight.t + dt / flight.dur);
    const u = easeInOut(flight.t);
    tmpQ.slerpQuaternions(idQ, flight.qCam, u);
    tmpDir.copy(flight.fromCamDir).applyQuaternion(tmpQ).normalize();
    const r = Math.exp(Math.log(flight.r0) + (Math.log(flight.r1) - Math.log(flight.r0)) * u);
    camera.position.copy(CENTER).addScaledVector(tmpDir, r);
    tmpQ.slerpQuaternions(idQ, flight.qTgt, u);
    tmpTgt.copy(flight.fromTgtDir).applyQuaternion(tmpQ).normalize();
    const tr = flight.tr0 + (flight.tr1 - flight.tr0) * u;
    controls.target.copy(CENTER).addScaledVector(tmpTgt, tr);
    camera.lookAt(controls.target);
    if (flight.t >= 1) flight = null;
  };

  controls.addEventListener('start', () => {
    flight = null;
  });

  const targetFor = (lon: number, lat: number): THREE.Vector3 => {
    const w = geo.lonLatToWorld(lon, lat, 0);
    return new THREE.Vector3(w.x, w.y, w.z);
  };

  const flyTo = (opts: FlyToOptions) => {
    const target = targetFor(opts.lon, opts.lat);
    const up = target.clone().sub(CENTER).normalize();
    const pos = target.clone().addScaledVector(up, opts.distance);
    const d0 = Math.max(1, camera.position.distanceTo(controls.target));
    const dur = opts.duration ?? THREE.MathUtils.clamp(0.9 + 0.3 * Math.abs(Math.log(opts.distance / d0)), 0.9, 2.8);
    startFlight(pos, target, dur);
  };

  const setView = (opts: { lon: number; lat: number; distance: number }) => {
    flight = null;
    const target = targetFor(opts.lon, opts.lat);
    const up = target.clone().sub(CENTER).normalize();
    controls.target.copy(target);
    camera.position.copy(target).addScaledVector(up, opts.distance);
    camera.lookAt(target);
    controls.update();
  };

  // 主循环
  let time = 0;
  let last = performance.now();
  let elapsed = 0;
  let initialDone = false;
  let disposed = false;
  const space = SPACE_COLOR;

  renderer.setAnimationLoop(() => {
    if (disposed) return;
    const now = performance.now();
    const rawDt = Math.max(0.001, (now - last) / 1000);
    const dt = Math.min(0.1, rawDt);
    last = now;
    time += dt;
    elapsed += rawDt;

    stepFlight(dt);
    if (!flight) controls.update();

    const d = camera.position.distanceTo(controls.target);
    controls.zoomSpeed = d > 3e6 ? 3.2 : d > 3e5 ? 2.4 : 1.3;

    layer.setFogFar(fog.far);
    layer.update(camera, container.clientHeight, dt, time);

    // 动态近/远裁剪面：全程保持固定 near/far 比，保证任意缩放级别的深度精度
    const near = Math.max(0.5, d * 0.0015);
    const far = near * 40000;
    if (Math.abs(camera.near - near) > near * 0.02 || Math.abs(camera.far - far) > far * 0.02) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }

    sky.visible = d < 6300;
    const k = smooth01(clamp01((d - 15000) / 235000));
    bgColor.copy(skyColor).lerp(space, k);
    (scene.background as THREE.Color).copy(bgColor);
    fog.color.copy(bgColor);
    fog.near = Math.max(fogBase, d * 1.5);
    fog.far = Math.max(fogBase * 3.5, d * 9);

    renderer.render(scene, camera);

    if (!initialDone) {
      if (layer.isInitialReady() || elapsed > 30) {
        initialDone = true;
        if (!readyCb) {
          readyCb = true;
          options.onReady?.();
        }
      }
    }
  });

  const resize = () => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;
    const aspect = w / h;
    camera.aspect = aspect;
    camera.fov = fovForAspect(aspect, baseFov);
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);
  window.addEventListener('resize', resize);

  const api: SphericalGlobe = {
    scene,
    camera,
    renderer,
    controls,
    layer,
    geo,
    get backend() {
      return (renderer.backend as { isWebGPUBackend?: boolean })?.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
    },
    get ready() {
      return initialDone;
    },
    flyTo,
    setView,
    getView(): GlobeView {
      const ll = geo.worldToLonLat({ x: controls.target.x, y: controls.target.y, z: controls.target.z });
      return { lon: ll.lon, lat: ll.lat, distance: camera.position.distanceTo(controls.target) };
    },
    sampleSurfaceHeight: (x, z) => layer.sampleSurfaceHeight(x, z),
    lonLatToLocal: (lon, lat) => geo.lonLatToLocal(lon, lat),
    localToLonLat: (x, z) => geo.localToLonLat(x, z),
    stats: () => layer.stats(),
    whenIdle(timeoutMs = 30000): Promise<void> {
      return new Promise((resolve) => {
        const t0 = performance.now();
        const tick = () => {
          if (disposed || layer.isInitialReady() || performance.now() - t0 > timeoutMs) {
            resolve();
            return;
          }
          window.setTimeout(tick, 100);
        };
        tick();
      });
    },
    resize,
    dispose() {
      disposed = true;
      ro.disconnect();
      window.removeEventListener('resize', resize);
      renderer.setAnimationLoop(null);
      controls.dispose();
      layer.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
  return api;
}
