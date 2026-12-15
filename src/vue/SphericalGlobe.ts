import { defineComponent, h, onBeforeUnmount, onMounted, ref, watch, type PropType } from 'vue';
import {
  createSphericalGlobe,
  type DemEncoding,
  type GlobeOptions,
  type SphericalGlobe,
} from '../index';

const DEFAULT_SUBS = ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'];

/**
 * Vue 3 封装：`<SphericalGlobe dom-url="..." dem-url="..." />`
 * 只改 DOM / DEM 地址即可；事件 @ready、@globe（拿到原始 SphericalGlobe 实例）。
 */
export const SphericalGlobeView = defineComponent({
  name: 'SphericalGlobe',
  props: {
    /** DOM（影像）瓦片地址模板，支持 {z} {x} {y} {s} */
    domUrl: { type: String, required: true },
    /** 注记 / 路网叠加瓦片地址模板（可选，透明 PNG） */
    labelUrl: { type: String, default: '' },
    /** DEM 高程瓦片地址模板（可选） */
    demUrl: { type: String, default: '' },
    /** 影像源子域列表，对应模板里的 {s} */
    subdomains: { type: Array as PropType<string[]>, default: () => DEFAULT_SUBS },
    /** 影像最大层级 */
    domMaxZoom: { type: Number, default: 18 },
    /** 注记最大层级（超过则从祖先裁切放大，最多 2 倍） */
    labelMaxZoom: { type: Number, default: 15 },
    /** DEM 最大层级 */
    demMaxZoom: { type: Number, default: 14 },
    /** DEM 编码：terrarium | mapbox */
    demEncoding: { type: String as PropType<DemEncoding>, default: 'terrarium' },
    /** 锚点经度 */
    lon: { type: Number, default: 107.62 },
    /** 锚点纬度 */
    lat: { type: Number, default: 23.36 },
    /** 初始相机到锚点的距离（米） */
    distance: { type: Number, default: 1500 },
    /** 其余透传给 createSphericalGlobe 的选项 */
    options: { type: Object as PropType<Partial<GlobeOptions>>, default: () => ({}) },
  },
  emits: ['ready', 'globe'],
  setup(props, { emit, expose }) {
    const el = ref<HTMLDivElement>();
    let globe: SphericalGlobe | null = null;
    let token = 0;

    const create = async () => {
      if (!el.value) return;
      const my = ++token;
      globe?.dispose();
      globe = null;
      const opts: GlobeOptions = {
        ...props.options,
        center: { lon: props.lon, lat: props.lat },
        distance: props.distance,
        dom: { url: props.domUrl, subdomains: props.subdomains, maxZoom: props.domMaxZoom },
        label: props.labelUrl
          ? { url: props.labelUrl, subdomains: props.subdomains, maxZoom: props.labelMaxZoom, maxUpscale: 2 }
          : undefined,
        dem: props.demUrl
          ? { url: props.demUrl, maxZoom: props.demMaxZoom, encoding: props.demEncoding }
          : undefined,
        onReady: () => {
          emit('ready');
          props.options?.onReady?.();
        },
        onProgress: (info) => props.options?.onProgress?.(info),
      };
      const g = await createSphericalGlobe(el.value, opts);
      if (my !== token) {
        g.dispose();
        return;
      }
      globe = g;
      emit('globe', g);
    };

    onMounted(create);
    watch(
      () => [props.domUrl, props.labelUrl, props.demUrl, props.subdomains, props.domMaxZoom, props.demMaxZoom, props.demEncoding],
      create,
    );
    watch(
      () => [props.lon, props.lat, props.distance],
      () => {
        globe?.setView({ lon: props.lon, lat: props.lat, distance: props.distance });
      },
    );
    onBeforeUnmount(() => {
      token++;
      globe?.dispose();
      globe = null;
    });

    expose({ getGlobe: () => globe });
    return () => h('div', { ref: el, style: 'width:100%;height:100%;position:relative' });
  },
});

export default SphericalGlobeView;
