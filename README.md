# three-spherical-globe

[![Three.js](https://img.shields.io/badge/Three.js-0.187-000?logo=three.js&logoColor=white)](https://threejs.org/)
[![WebGPU](https://img.shields.io/badge/WebGPU-WebGL2%20fallback-5a4fcf)](#)
[![Vue 3](https://img.shields.io/badge/Vue-3-42b883?logo=vue.js&logoColor=white)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A reusable Three.js WebGPU spherical quadtree globe component.** Plug in your own **DOM** (imagery) and **DEM** (terrain) tile URL templates and you get a Cesium-style on-demand 3D globe: one 6371 km sphere, quadtree tiles that split by on-screen pixel size, frustum / horizon / fog culling, ancestor fallback with fade-in, LRU eviction — from a few hundred metres above ground out to a 24 000 km globe view, with no mode switching.

**一个可复用的 Three.js（WebGPURenderer + TSL）球面四叉树地球组件。** 其他项目只需要改 **DOM 影像地址** 和 **DEM 高程地址**（外加锚点经纬度）就能直接得到一个类 Cesium 的按需加载三维地球。

| 实景（真实 DOM + DEM 地形） | 地球视图 |
|---|---|
| ![site](docs/images/site.jpg) | ![globe](docs/images/globe.jpg) |

> 截图来自 `demo/`：同一套代码，只配置了 DOM 影像地址 + DEM 高程地址，没有任何业务代码。

## 特性

- **单球面四叉树瓦片金字塔**：从 z=2 的 16 张根瓦片出发，按「瓦片在屏幕上的像素边长」递归四分；近景自动到 z15–z18，远景收敛到 z2–z6，全程一套相机、不切场景。
- **按需加载**：每帧做视锥剔除、球面地平线角剔除、雾距剔除，只请求可见瓦片；根瓦片 > 祖先链 > 叶子的优先级调度，根瓦片常驻不淘汰。
- **不出现空洞**：叶子未就绪时渲染最近已就绪祖先，就绪后 0.22 s 内淡入覆盖；LRU 只淘汰不在渲染路径上的瓦片。
- **DOM / 注记**：任意 Web 墨卡托 XYZ 瓦片源，支持 `{z}/{x}/{y}/{s}/{-y}` 占位符；超过源 `maxZoom` 时自动从祖先瓦片裁切放大（注记可设最大放大倍数）。
- **DEM 高程**：支持 Terrarium（AWS Terrain Tiles 等）与 Mapbox Terrain-RGB 两种编码；`maxZoom` 封顶、`levelMap` 分级共享（中间层级共用粗 DEM，把请求数从几百降到几张）、`skipBelowZ` 低层级不加载。
- **地面碰撞查询**：`sampleSurfaceHeight(x, z)` 返回当前**实际渲染网格**（与 GPU 三角剖分逐三角形一致）在本地坐标处的高度，可直接用来放贴地物体（车辆、建筑、标注）。
- **WebGPU 优先，自动回退 WebGL2**：`three@0.187` 的 `WebGPURenderer` + TSL 节点材质（`MeshStandardNodeMaterial` + `opacityNode` 淡入），一套代码双后端。
- **相机控制**：`OrbitControls`（触屏单指旋转 / 双指缩放平移）、动态近/远裁剪面、随高度变化的雾与天空/深空背景、`flyTo` 球面插值飞行、`setView`、`getView`。
- **Vue 3 封装**：`three-spherical-globe/vue` 提供 `<SphericalGlobe dom-url dem-url ... />`，改 URL 自动重建。
- **自定义地形钩子**：`modifyVertex(lon, lat, h, z, local)` 可叠加自定义地形与色调（例如矿区采场、工程整平），不传就是纯 DOM + DEM。

## 快速开始

组件以 **ESM npm 包** 形式发布（`dist/index.js` + 类型声明 `dist/index.d.ts`，`three` / `vue` 作为 peer 依赖不打进包；纯 ESM，与 three 本身一致）。

```bash
npm install three-spherical-globe three        # 或 pnpm add / yarn add
# 用 Vue 封装时再装 vue（>= 3）
npm install three-spherical-globe three vue
```

- 入口：`three-spherical-globe` → `dist/index.js`（类型 `dist/index.d.ts`）
- Vue 入口：`three-spherical-globe/vue` → `dist/vue.js`（类型 `dist/vue/SphericalGlobe.d.ts`）
- 包内同时附带 `src/` 源码，想直接拷源码改也行；`package.json` 已声明 `exports` / `types` / `sideEffects: false`。
- 尚未发布到 npm 时，也可以直接从 GitHub 或本地 tarball 安装：`pnpm add github:lhsheild/three-spherical-globe` 或 `pnpm add ./three-spherical-globe-0.1.0.tgz`。

维护者发布流程（在本仓库）：

```bash
pnpm install
pnpm run build          # 构建 dist/index.js、dist/vue.js、dist/chunks/* 与 .d.ts
pnpm pack               # 生成 three-spherical-globe-0.1.0.tgz，可先本地验证
npm publish --access public
```

`pnpm run dev` 起 demo（5174）；`pnpm run build:demo` 构建 demo 静态站到 `dist-demo/`。

### 原生用法（任何框架）

```ts
import { createSphericalGlobe } from 'three-spherical-globe';

const globe = await createSphericalGlobe(document.getElementById('app')!, {
  // 本地坐标原点 = 这个经纬度的球面正上方；换任何地方都行
  center: { lon: 107.62, lat: 23.36 },

  // ① DOM 影像瓦片地址（支持 {z} {x} {y} {s}）
  dom: {
    url: 'https://{s}.tianditu.gov.cn/DataServer?T=img_w&x={x}&y={y}&l={z}&tk=YOUR_KEY',
    subdomains: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'],
    maxZoom: 18,
  },

  // ② 注记（可选，透明 PNG 叠加在影像上）
  label: {
    url: 'https://{s}.tianditu.gov.cn/DataServer?T=cia_w&x={x}&y={y}&l={z}&tk=YOUR_KEY',
    subdomains: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'],
    maxZoom: 15,
    maxUpscale: 2, // 注记最多从 z15 放大 2 倍（z16），更高层级不带注记
  },

  // ③ DEM 高程瓦片地址（可选；不传就是光滑球面）
  dem: {
    url: '/dem/{z}/{x}/{y}.png', // 任意 Terrarium 编码 XYZ 源；跨域需 CORS 或同源代理
    encoding: 'terrarium',
    maxZoom: 14,
  },

  distance: 1500, // 初始相机距目标点（米）
});

// 飞到全球视角
globe.flyTo({ lon: 107.62, lat: 23.36, distance: 2.4e7 });

// 当前实际渲染地表高度（本地坐标，米）——放贴地物体用
const h = globe.sampleSurfaceHeight(120, -80);
```

> 占位符：`{z}` 层级、`{x}`、`{y}` 列/行、`{s}` 子域（按 `(x + y) % subdomains.length` 轮询）、`{-y}` TMS 反向 y。
> 地址里的图片请求走 `crossOrigin = 'anonymous'`，所以瓦片源需要带 CORS 响应头（天地图、多数商业地图服务自带），或者经你自己的同源代理 / 静态目录提供。

### Vue 3 用法

```vue
<template>
  <SphericalGlobe
    dom-url="https://{s}.tianditu.gov.cn/DataServer?T=img_w&x={x}&y={y}&l={z}&tk=YOUR_KEY"
    label-url="https://{s}.tianditu.gov.cn/DataServer?T=cia_w&x={x}&y={y}&l={z}&tk=YOUR_KEY"
    dem-url="/dem/{z}/{x}/{y}.png"
    :lon="107.62"
    :lat="23.36"
    :distance="1500"
    @ready="onReady"
    @globe="(g) => (globe = g)"
  />
</template>

<script setup lang="ts">
import { ref } from 'vue';
import SphericalGlobe from 'three-spherical-globe/vue';
import type { SphericalGlobe as Globe } from 'three-spherical-globe';

const globe = ref<Globe | null>(null);
const onReady = () => console.log('ready', globe.value?.stats());
</script>
```

## 配置项（`GlobeOptions`）

| 选项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `center` | `{ lon, lat }` | `{107.62, 23.36}` | 锚点经纬度：本地坐标原点 = 该点球面正上方，换站点只改这里 |
| `dom` | `TileSource` | 必填 | DOM 影像瓦片源 |
| `label` | `TileSource` | — | 注记/路网叠加瓦片源（透明 PNG） |
| `dem` | `DemSource` | — | DEM 高程瓦片源；不传则地形为光滑球面 |
| `distance` | `number` | `1500` | 初始相机到目标点距离（米） |
| `minDistance` / `maxDistance` | `number` | `90` / `6e7` | 缩放范围（米） |
| `fov` | `number` | `46` | 垂直视场角（竖屏自动加宽，上限 78°） |
| `splitPx` | `number` | `380` | 瓦片屏幕像素边长超过该值就四分（调小更精细但瓦片更多） |
| `maxJobs` | `number` | `16` | 同时进行的瓦片任务数（每个任务 = DOM + 注记 + DEM） |
| `maxNodes` | `number` | `720` | 常驻 ready 瓦片上限（超限按 LRU 淘汰离屏瓦片） |
| `maxImageConcurrency` | `number` | `24` | 全局图片请求并发 |
| `segmentsForZ` | `(z) => number` | 8/12/16/24/36/48/64 | 各层级网格分段数（顶点间距） |
| `background` | `number` | `0x7ea2c2` | 背景/雾颜色（远景自动过渡到深空色 `0x05070d`） |
| `fogBase` | `number` | `2400` | 雾起始距离基数（随视距自动放大） |
| `shadows` | `boolean` | `false` | 是否开启平行光阴影 |
| `autoRotate` | `boolean` | `false` | 自动旋转 |
| `webgpu` | `boolean` | `true` | `false` 强制走 WebGL2 回退 |
| `maxPixelRatio` | `number` | `1.75` | 设备像素比上限 |
| `modifyVertex` | `(lon, lat, h, z, local) => { h?, tint? }` | — | 自定义地形/色调钩子（叠加工程地形等） |
| `onProgress` | `(info) => void` | — | 瓦片加载进度 |
| `onReady` | `() => void` | — | 当前视口瓦片全部就绪 |

### `TileSource`（`dom` / `label`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `url` | — | 瓦片 URL 模板，支持 `{z}` `{x}` `{y}` `{s}` `{-y}` |
| `subdomains` | — | 子域列表，对应 `{s}` |
| `maxZoom` | `18` | 源最大层级；瓦片层级更高时从该层级祖先裁切放大 |
| `maxUpscale` | `8`（注记 `2`） | 允许从祖先裁切放大的最大倍数（1 = 不允许放大） |
| `tileSize` | `256` | 瓦片像素尺寸 |

### `DemSource`

| 字段 | 默认 | 说明 |
|---|---|---|
| `url` | — | 高程瓦片 URL 模板（XYZ） |
| `encoding` | `'terrarium'` | `terrarium`：`r*256 + g + b/256 - 32768`；`mapbox`：`(r*65536 + g*256 + b)*0.1 - 10000` |
| `maxZoom` | `14` | DEM 最大层级；更高层级的瓦片共用该层级高程网格 |
| `levelMap` | — | 各层级共享哪一级 DEM，如 `{ 11: 9, 12: 9, 13: 10 }`（默认 `min(z, maxZoom)`） |
| `skipBelowZ` | `0` | 低于该层级不加载 DEM（用球面平面代替），例如 `11` 可省掉 z≤10 的高程请求 |

## 返回对象 `SphericalGlobe`

| 成员 | 说明 |
|---|---|
| `flyTo({ lon, lat, distance, duration? })` | 平滑飞行到指定经纬度上方（球面方向插值 + 对数距离插值；用户拖动即中断） |
| `setView({ lon, lat, distance })` | 立即切换视角 |
| `getView()` | 当前看向的 `{ lon, lat, distance }` |
| `sampleSurfaceHeight(x, z)` | 当前实际渲染地表在本地坐标处的高度（米，相对锚点球面），`null` 表示尚无数据 |
| `lonLatToLocal(lon, lat)` / `localToLonLat(x, z)` | 经纬度 ↔ 本地坐标（X 东、Z 南，单位米，原点 = 锚点） |
| `stats()` | `{ nodes, ready, loading, queued, leaves, rendered, minZ, maxZ, pending }` |
| `whenIdle(timeoutMs?)` | `Promise`，等待当前视口瓦片加载完成 |
| `resize()` | 重新测量容器尺寸（已内置 `ResizeObserver`，一般不用手动调） |
| `dispose()` | 释放渲染器、瓦片、事件 |
| `scene` / `camera` / `renderer` / `controls` / `layer` / `geo` | Three.js 原始对象，便于继续叠加自己的 3D 内容 |
| `backend` / `ready` | 当前后端（`'WebGPU'` / `'WebGL2'`）与是否首屏就绪 |

## 工作原理（简版）

1. **球面**：世界系球心 `(0, -6371 km, 0)`，锚点在原点；瓦片顶点 `= lonLatToDir(lon, lat) * (R + h) + (0, -R, 0)`，所有瓦片网格都在世界原点。
2. **分裂**：从 z=2 的 16 张根瓦片开始，瓦片在屏幕上的像素边长 `edge / (d - radius*0.25) * focal > splitPx` 且未到上限就四分；否则作为叶子渲染。
3. **剔除**：视锥球测试、球面可见球冠（`cosC < limbCos*cos(angRad) - limbSin*sin(angRad)`）、雾距（`d - radius > fogFar + 300`）。
4. **调度**：每帧收集叶子及其祖先链，根瓦片 > 祖先（粗→细）> 叶子；队列里 0.6 s 内不再被需要的请求直接丢弃；失败重试 3 次（根瓦片无限重试）。
5. **渲染**：叶子就绪则渲染叶子（淡入中垫最近就绪祖先）；否则渲染最近就绪祖先；透明材质 `depthWrite=false`、`renderOrder = 4 + z`，高 z 压在低 z 之上。
6. **内存**：ready 瓦片超过 `maxNodes` 时只淘汰「不在渲染集且不是任何叶子祖先」的瓦片，根瓦片与当前路径永不淘汰。

更多踩坑记录（父节点回退渲染巨块、地平线角剔除、根瓦片常驻、DEM 批量代理、贴地碰撞等）见姊妹项目 [MineTwin](https://github.com/lhsheild/mine-twin) 的 `docs/00-concept.md`。

## 本地运行 demo

```bash
pnpm install
cp .env.example .env.local   # 填入天地图浏览器端 key：VITE_TDT_KEY=...
pnpm run dev                 # http://127.0.0.1:5174
```

demo 页左侧可以直接改 DOM / 注记 / DEM 地址与中心经纬度，点「应用」即可验证换成你自己的数据源。demo 的 `/dem/{z}/{x}/{y}.png` 由 `vite.config.ts` 代理到 AWS Terrain Tiles（Terrarium），换成你自己的 DEM 地址后不需要这个代理。

## 换数据源时要注意

- **DOM / 注记**：任意 Web 墨卡托 XYZ 瓦片源都可以；需要 CORS（`Access-Control-Allow-Origin`）或同源代理。层级不够时把 `maxZoom` 设成源的真实上限，组件会自动从祖先裁切放大。
- **DEM**：Terrarium（如 AWS `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`、Mapzen 等）或 Mapbox Terrain-RGB；S3 默认无 CORS，需要同源代理/自建静态目录。自建离线部署时把瓦片下到服务器静态目录，直接写 `dem.url = '/dem/{z}/{x}/{y}.png'` 即可。
- **锚点**：`center` 决定本地坐标原点，换到任何经纬度都行；不传则默认广西平果附近。
- **比例**：坐标单位是米（地球半径 6371 km），叠加自己的物体时用 `lonLatToLocal` 换算或直接用 `geo.lonLatToWorld`。

## 许可

代码以 [MIT License](LICENSE) 开源。地图影像、高程瓦片与 Three.js 等第三方资源遵循各自许可；本仓库不包含任何瓦片数据与 key。
