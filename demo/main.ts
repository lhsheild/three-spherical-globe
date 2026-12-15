import { createSphericalGlobe, type SphericalGlobe } from '../src';

const KEY = (import.meta.env.VITE_TDT_KEY as string | undefined) ?? '';
const SUBS = ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'];

// ============ 只需要改这里（或页面上直接改地址） ============
const DEFAULT_DOM = `https://{s}.tianditu.gov.cn/DataServer?T=img_w&x={x}&y={y}&l={z}&tk=${KEY}`;
const DEFAULT_LABEL = `https://{s}.tianditu.gov.cn/DataServer?T=cia_w&x={x}&y={y}&l={z}&tk=${KEY}`;
const DEFAULT_DEM = '/dem/{z}/{x}/{y}.png'; // demo 里由 Vite 代理到 AWS Terrarium；换成你自己的 DEM 地址即可
// ===========================================================

const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
$('dom').value = DEFAULT_DOM;
$('label').value = DEFAULT_LABEL;
$('dem').value = DEFAULT_DEM;
$('lon').value = '107.62';
$('lat').value = '23.36';

const container = document.getElementById('globe')!;
const statusEl = document.getElementById('status')!;
let globe: SphericalGlobe | null = null;
let seq = 0;

async function build() {
  const my = ++seq;
  globe?.dispose();
  globe = null;
  statusEl.textContent = '加载中…';
  const lon = parseFloat($('lon').value) || 107.62;
  const lat = parseFloat($('lat').value) || 23.36;
  const domUrl = $('dom').value.trim();
  const labelUrl = $('label').value.trim();
  const demUrl = $('dem').value.trim();
  const g = await createSphericalGlobe(container, {
    center: { lon, lat },
    distance: 1500,
    dom: { url: domUrl, subdomains: SUBS, maxZoom: 18 },
    label: labelUrl ? { url: labelUrl, subdomains: SUBS, maxZoom: 15, maxUpscale: 2 } : undefined,
    dem: demUrl
      ? {
          url: demUrl,
          maxZoom: 14,
          encoding: 'terrarium',
          // 中间层级共用粗 DEM，减少请求（可按需删掉）
          levelMap: { 11: 9, 12: 9, 13: 10 },
          skipBelowZ: 11,
        }
      : undefined,
    onProgress: (info) => {
      if (my === seq) statusEl.textContent = `加载中… 已完成 ${info.loaded} 张，待加载 ${info.pending}`;
    },
    onReady: () => {
      if (my !== seq || !globe) return;
      const s = globe.stats();
      statusEl.textContent = `就绪 · ${globe.backend} · 叶瓦片 ${s.leaves} · 渲染 ${s.rendered} · z${s.minZ}–z${s.maxZ}`;
    },
  });
  if (my !== seq) {
    g.dispose();
    return;
  }
  globe = g;
  (window as unknown as { __globe: SphericalGlobe }).__globe = g;
}

$('apply').addEventListener('click', build);
$('globeBtn').addEventListener('click', () => {
  if (!globe) return;
  globe.flyTo({ lon: parseFloat($('lon').value) || 107.62, lat: parseFloat($('lat').value) || 23.36, distance: 2.4e7 });
});
$('homeBtn').addEventListener('click', () => {
  if (!globe) return;
  globe.flyTo({ lon: parseFloat($('lon').value) || 107.62, lat: parseFloat($('lat').value) || 23.36, distance: 1500 });
});

build();
