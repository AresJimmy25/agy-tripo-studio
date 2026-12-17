import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { LightPreset, ViewportBg } from '../server/types.js';
import { PureJsMeshoptDecoder } from './meshoptPureJs.js';

export function inspectGlbExtensions(buffer: ArrayBuffer): { isGlb: boolean; hasMeshopt: boolean; hasDraco: boolean } {
  if (buffer.byteLength < 20) return { isGlb: false, hasMeshopt: false, hasDraco: false };
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2) {
    return { isGlb: false, hasMeshopt: false, hasDraco: false };
  }
  const jsonLen = view.getUint32(12, true);
  const jsonType = view.getUint32(16, true);
  if (jsonType !== 0x4e4f534a || 20 + jsonLen > buffer.byteLength) {
    return { isGlb: false, hasMeshopt: false, hasDraco: false };
  }
  try {
    const jsonText = new TextDecoder('utf-8').decode(new Uint8Array(buffer, 20, jsonLen));
    const json = JSON.parse(jsonText) as {
      extensionsUsed?: string[];
      extensionsRequired?: string[];
      bufferViews?: Array<{ extensions?: Record<string, unknown> }>;
      meshes?: Array<{ primitives?: Array<{ extensions?: Record<string, unknown> }> }>;
    };
    const used = new Set([...(json.extensionsUsed || []), ...(json.extensionsRequired || [])]);
    const hasMeshopt =
      used.has('EXT_meshopt_compression') ||
      Boolean(json.bufferViews?.some((bv) => Boolean(bv.extensions?.EXT_meshopt_compression)));
    const hasDraco =
      used.has('KHR_draco_mesh_compression') ||
      Boolean(json.meshes?.some((m) => m.primitives?.some((p) => Boolean(p.extensions?.KHR_draco_mesh_compression))));
    return { isGlb: true, hasMeshopt, hasDraco };
  } catch {
    return { isGlb: false, hasMeshopt: false, hasDraco: false };
  }
}

function sniffImageMimeType(buf: ArrayBuffer, fallback = 'image/png'): string {
  const bytes = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return fallback;
}

export type ShadingMode = 'pbr' | 'clay' | 'wire' | 'normals';
export type CameraPreset = 'iso' | 'front' | 'side' | 'top' | 'fit';

export interface MeshTelemetry {
  name: string;
  format: string;
  vertices: number;
  triangles: number;
  parts: number;
  materials: number;
  size: [number, number, number];
  clips: string[];
  isShowcase: boolean;
}

interface AnimationStateCallback {
  (state: {
    clips: string[];
    activeIndex: number;
    playing: boolean;
    currentTime: number;
    duration: number;
  }): void;
}

const BACKDROPS: Record<ViewportBg, { bg: number; gridMajor: number; gridMinor: number; fog: number }> = {
  obsidian: { bg: 0x090a0e, gridMajor: 0x242830, gridMinor: 0x14171d, fog: 0x090a0e },
  clay: { bg: 0x1e2026, gridMajor: 0x3b3f4a, gridMinor: 0x2a2d36, fog: 0x1e2026 },
  alabaster: { bg: 0xeceef2, gridMajor: 0xc2c8d4, gridMinor: 0xd9dde6, fog: 0xeceef2 },
  blueprint: { bg: 0x091426, gridMajor: 0x204775, gridMinor: 0x102542, fog: 0x091426 },
};

export class StudioViewport {
  private readonly host: HTMLElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private controls!: OrbitControls;
  private resizeObserver: ResizeObserver | null = null;
  private rafId = 0;
  private clock = new THREE.Clock();

  private keyLight!: THREE.DirectionalLight;
  private fillLight!: THREE.DirectionalLight;
  private rimLight!: THREE.DirectionalLight;
  private hemiLight!: THREE.HemisphereLight;
  private gridHelper!: THREE.GridHelper;
  private shadowPlane!: THREE.Mesh;
  private bboxHelper: THREE.BoxHelper | null = null;

  private activeRoot: THREE.Object3D | null = null;
  private showcaseGroup: THREE.Group | null = null;
  private originalMaterials = new WeakMap<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private wireOverlays: THREE.LineSegments[] = [];

  private clayMaterial = new THREE.MeshStandardMaterial({
    color: 0xd8d3cb,
    roughness: 0.72,
    metalness: 0.04,
  });
  private wireBaseMaterial = new THREE.MeshStandardMaterial({
    color: 0x111318,
    roughness: 0.88,
    metalness: 0.08,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  private normalMaterial = new THREE.MeshNormalMaterial({ flatShading: false });

  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;
  private activeClipIndex = 0;
  private animPlaying = true;

  private shading: ShadingMode = 'pbr';
  private showBounds = false;
  private autoRotate = false;
  private targetRadius = 1.6;
  private targetCenter = new THREE.Vector3(0, 0.85, 0);

  private onTelemetry?: (t: MeshTelemetry) => void;
  private onAnimUpdate?: AnimationStateCallback;

  constructor(
    host: HTMLElement,
    callbacks?: {
      onTelemetry?: (t: MeshTelemetry) => void;
      onAnimUpdate?: AnimationStateCallback;
    }
  ) {
    this.host = host;
    this.onTelemetry = callbacks?.onTelemetry;
    this.onAnimUpdate = callbacks?.onAnimUpdate;
    this.init();
  }

  private init(): void {
    const width = Math.max(this.host.clientWidth, 320);
    const height = Math.max(this.host.clientHeight, 240);

    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
    } catch {
      this.host.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#949ca8;font-family:sans-serif;padding:24px;text-align:center;">当前预览环境暂不支持 WebGL，创作、切号与对话同步仍可正常使用。</div>';
      return;
    }

    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
    });
    this.host.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BACKDROPS.obsidian.bg);
    this.scene.fog = new THREE.Fog(BACKDROPS.obsidian.fog, 14, 34);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = envTex;
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(38, width / height, 0.05, 120);
    this.camera.position.set(3.0, 2.05, 3.3);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.maxDistance = 28;
    this.controls.minDistance = 0.35;
    this.controls.autoRotateSpeed = 1.5;
    this.controls.target.copy(this.targetCenter);

    // Sculptural gallery 3-point rig with subtle Tripo electric-lime rim
    this.hemiLight = new THREE.HemisphereLight(0xf6f8fc, 0x16181f, 0.56);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xfffaf2, 2.15);
    this.keyLight.position.set(4.6, 6.8, 4.8);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 0.5;
    this.keyLight.shadow.camera.far = 22;
    const d = 3.2;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight(0xc2dcf5, 0.72);
    this.fillLight.position.set(-5.0, 3.4, 2.6);
    this.scene.add(this.fillLight);

    this.rimLight = new THREE.DirectionalLight(0xc8ff2e, 0.85);
    this.rimLight.position.set(-2.6, 4.4, -5.4);
    this.scene.add(this.rimLight);

    this.gridHelper = new THREE.GridHelper(16, 32, BACKDROPS.obsidian.gridMajor, BACKDROPS.obsidian.gridMinor);
    this.gridHelper.position.y = 0;
    this.scene.add(this.gridHelper);

    const planeGeo = new THREE.PlaneGeometry(16, 16);
    const planeMat = new THREE.ShadowMaterial({ opacity: 0.34 });
    this.shadowPlane = new THREE.Mesh(planeGeo, planeMat);
    this.shadowPlane.rotation.x = -Math.PI / 2;
    this.shadowPlane.position.y = 0.001;
    this.shadowPlane.receiveShadow = true;
    this.scene.add(this.shadowPlane);

    this.buildShowcaseSculpture();

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.host);

    this.animate();
  }

  private buildShowcaseSculpture(): void {
    const group = new THREE.Group();
    group.name = 'TripoAtelierShowcase';

    // Machined chamfered titanium gallery plinth
    const plinthGeo = new THREE.CylinderGeometry(1.16, 1.24, 0.075, 72);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0x151820,
      metalness: 0.78,
      roughness: 0.28,
    });
    const plinth = new THREE.Mesh(plinthGeo, plinthMat);
    plinth.position.y = 0.0375;
    plinth.receiveShadow = true;
    plinth.castShadow = true;
    group.add(plinth);

    // Signature Tripo electric-lime optical calibration ring
    const ringGeo = new THREE.TorusGeometry(1.19, 0.011, 16, 108);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xc8ff2e,
      emissive: 0xc8ff2e,
      emissiveIntensity: 0.65,
      metalness: 0.5,
      roughness: 0.22,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.078;
    group.add(ring);

    // Sculptural satin-ceramic faceted centerpiece (Tripo prism core)
    const coreGeo = new THREE.IcosahedronGeometry(0.64, 1);
    const coreMat = new THREE.MeshPhysicalMaterial({
      color: 0xe3e7ee,
      metalness: 0.18,
      roughness: 0.22,
      clearcoat: 0.72,
      clearcoatRoughness: 0.14,
      flatShading: true,
    });
    const core = new THREE.Mesh(coreGeo, coreMat);
    core.position.y = 1.08;
    core.castShadow = true;
    core.receiveShadow = true;
    group.add(core);

    // Precision dark-anodized outer gyro ring
    const gyroGeo = new THREE.TorusGeometry(0.92, 0.022, 20, 96);
    const gyroMat = new THREE.MeshStandardMaterial({
      color: 0x262b35,
      metalness: 0.85,
      roughness: 0.24,
    });
    const gyro = new THREE.Mesh(gyroGeo, gyroMat);
    gyro.position.y = 1.08;
    gyro.rotation.x = Math.PI * 0.34;
    gyro.rotation.y = Math.PI * 0.22;
    gyro.castShadow = true;
    group.add(gyro);

    // Hairline lime laser-wire orbit
    const wireRingGeo = new THREE.TorusGeometry(1.06, 0.0045, 12, 120);
    const wireRingMat = new THREE.MeshBasicMaterial({
      color: 0xc8ff2e,
      transparent: true,
      opacity: 0.52,
    });
    const wireRing = new THREE.Mesh(wireRingGeo, wireRingMat);
    wireRing.position.y = 1.08;
    wireRing.rotation.x = -Math.PI * 0.28;
    wireRing.rotation.y = Math.PI * 0.12;
    group.add(wireRing);

    this.showcaseGroup = group;
    this.mountObject(group, '雕塑画廊展台', '展台', [], true);
  }

  private clearActiveModel(): void {
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer = null;
    }
    this.clips = [];
    this.activeAction = null;
    this.activeClipIndex = 0;

    for (const wire of this.wireOverlays) {
      wire.parent?.remove(wire);
      wire.geometry.dispose();
    }
    this.wireOverlays = [];

    if (this.bboxHelper) {
      this.scene.remove(this.bboxHelper);
      this.bboxHelper.dispose();
      this.bboxHelper = null;
    }

    if (this.activeRoot) {
      const isShowcase = this.showcaseGroup !== null && this.activeRoot.children[0] === this.showcaseGroup;
      this.scene.remove(this.activeRoot);
      if (!isShowcase) {
        const sharedMats = new Set<THREE.Material>([
          this.clayMaterial,
          this.wireBaseMaterial,
          this.normalMaterial,
        ]);
        const disposedGeos = new Set<THREE.BufferGeometry>();
        const disposedMats = new Set<THREE.Material>();
        const disposedTex = new Set<THREE.Texture>();

        const disposeMat = (m: THREE.Material | undefined) => {
          if (!m || sharedMats.has(m) || disposedMats.has(m)) return;
          disposedMats.add(m);
          for (const val of Object.values(m as unknown as Record<string, unknown>)) {
            if (val && typeof val === 'object' && (val as THREE.Texture).isTexture) {
              const tex = val as THREE.Texture;
              if (!disposedTex.has(tex)) {
                disposedTex.add(tex);
                tex.dispose();
              }
            }
          }
          m.dispose();
        };

        this.activeRoot.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const mesh = obj as THREE.Mesh;
            if (mesh.geometry && !disposedGeos.has(mesh.geometry)) {
              disposedGeos.add(mesh.geometry);
              mesh.geometry.dispose();
            }
            const orig = this.originalMaterials.get(mesh);
            const allMats = [
              ...(Array.isArray(mesh.material) ? mesh.material : [mesh.material]),
              ...(Array.isArray(orig) ? orig : orig ? [orig] : []),
            ];
            for (const m of allMats) disposeMat(m);
          }
        });
      }
      this.activeRoot = null;
    }
  }

  private mountObject(
    root: THREE.Object3D,
    name: string,
    format: string,
    clips: THREE.AnimationClip[],
    isShowcase: boolean
  ): void {
    this.clearActiveModel();

    const rawBox = new THREE.Box3().setFromObject(root);
    const rawSize = new THREE.Vector3();
    if (!rawBox.isEmpty()) {
      rawBox.getSize(rawSize);
    }
    const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z, 0.0001);

    const wrapper = new THREE.Group();
    wrapper.add(root);

    if (!isShowcase && !rawBox.isEmpty()) {
      const targetScale = 2.0 / maxDim;
      root.scale.multiplyScalar(targetScale);
      root.updateMatrixWorld(true);

      const scaledBox = new THREE.Box3().setFromObject(root);
      const center = new THREE.Vector3();
      scaledBox.getCenter(center);
      root.position.x -= center.x;
      root.position.z -= center.z;
      root.position.y -= scaledBox.min.y;
      root.updateMatrixWorld(true);
    }

    let vertices = 0;
    let triangles = 0;
    let parts = 0;
    const matSet = new Set<THREE.Material>();

    wrapper.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        parts += 1;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.originalMaterials.set(mesh, mesh.material);

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          if (m) matSet.add(m);
        }

        const geo = mesh.geometry;
        if (geo && !geo.getAttribute('normal')) {
          geo.computeVertexNormals();
        }
        const pos = geo.getAttribute('position');
        if (pos) {
          vertices += pos.count;
          if (geo.index) {
            triangles += Math.floor(geo.index.count / 3);
          } else {
            triangles += Math.floor(pos.count / 3);
          }
        }

        for (const m of mats) {
          if (!m) continue;
          const std = m as THREE.MeshStandardMaterial;
          if (std.isMeshStandardMaterial) {
            const hasEmissive = std.emissive && std.emissive.r + std.emissive.g + std.emissive.b > 2.4;
            const darkBase = std.color && std.color.r + std.color.g + std.color.b < 0.15;
            if (hasEmissive && !std.emissiveMap && darkBase && !std.map) {
              std.emissive.setRGB(0, 0, 0);
              std.color.setHex(0xd4dae3);
              std.roughness = 0.55;
              std.metalness = 0.1;
              std.needsUpdate = true;
            }
          }
        }
      }
    });

    this.scene.add(wrapper);
    this.activeRoot = wrapper;

    const finalBox = new THREE.Box3().setFromObject(wrapper);
    const finalSize = new THREE.Vector3();
    const finalCenter = new THREE.Vector3();
    finalBox.getSize(finalSize);
    finalBox.getCenter(finalCenter);

    this.targetCenter.copy(finalCenter);
    this.targetRadius = Math.max(finalSize.length() * 0.5, 0.8);

    this.bboxHelper = new THREE.BoxHelper(wrapper, 0xc8ff2e);
    this.bboxHelper.visible = this.showBounds;
    this.scene.add(this.bboxHelper);

    this.setShadingMode(this.shading);

    this.clips = clips;
    if (clips.length > 0) {
      this.mixer = new THREE.AnimationMixer(root);
      this.selectAnimationClip(0, true);
    } else {
      this.emitAnimState();
    }

    this.setCameraPreset('iso');

    this.onTelemetry?.({
      name,
      format: format.toUpperCase(),
      vertices,
      triangles,
      parts,
      materials: matSet.size,
      size: [
        Number(rawSize.x.toFixed(2)),
        Number(rawSize.y.toFixed(2)),
        Number(rawSize.z.toFixed(2)),
      ],
      clips: clips.map((c, idx) => c.name || `Take ${idx + 1}`),
      isShowcase,
    });
  }

  async loadArrayBuffer(buffer: ArrayBuffer, filename: string, format: string): Promise<void> {
    if (!this.renderer) return;
    const ext = format.toLowerCase().replace(/^\./, '');

    if (ext === 'glb' || ext === 'gltf') {
      const loader = new GLTFLoader();
      // Pure-JS EXT_meshopt_compression decoder: decodes Tripo v3.5+ gltfpack GLBs under strict
      // Antigravity CSP (default-src 'none', where WebAssembly.instantiate and Worker(blob:) are blocked).
      loader.setMeshoptDecoder(PureJsMeshoptDecoder);
      // CSP-safe pure in-memory texture decoder (zero fetch(blob:...), 100% PBR fidelity under default-src 'none')
      loader.register((parser) => {
        const p = parser as unknown as {
          json: {
            images?: Array<{
              bufferView?: number;
              uri?: string;
              mimeType?: string;
              name?: string;
              extras?: Record<string, unknown>;
            }>;
          };
          sourceCache: Record<number, Promise<THREE.Texture>>;
          textureLoader: THREE.TextureLoader;
          options: { manager: THREE.LoadingManager; path: string };
          getDependency: (type: string, index: number) => Promise<ArrayBuffer>;
          loadImageSource: (sourceIndex: number, texLoader: unknown) => Promise<THREE.Texture>;
        };

        p.textureLoader = new THREE.TextureLoader(p.options.manager);
        const origLoadImageSource = p.loadImageSource.bind(p);

        p.loadImageSource = function (sourceIndex: number): Promise<THREE.Texture> {
          if (p.sourceCache[sourceIndex] !== undefined) {
            return p.sourceCache[sourceIndex].then((tex) => tex.clone());
          }
          const sourceDef = p.json.images?.[sourceIndex];
          if (!sourceDef || sourceDef.bufferView === undefined) {
            return origLoadImageSource(sourceIndex, p.textureLoader);
          }

          const promise = p
            .getDependency('bufferView', sourceDef.bufferView)
            .then(async (bufferView: ArrayBuffer) => {
              const mimeType = sourceDef.mimeType || sniffImageMimeType(bufferView);
              const blob = new Blob([bufferView], { type: mimeType });
              let imageSource: ImageBitmap | HTMLImageElement;

              try {
                imageSource = await createImageBitmap(blob, {
                  colorSpaceConversion: 'none',
                  premultiplyAlpha: 'none',
                });
              } catch {
                imageSource = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
                  const img = new Image();
                  const objUrl = URL.createObjectURL(blob);
                  img.onload = () => {
                    URL.revokeObjectURL(objUrl);
                    resolveImg(img);
                  };
                  img.onerror = (ev) => {
                    URL.revokeObjectURL(objUrl);
                    rejectImg(ev);
                  };
                  img.src = objUrl;
                });
              }

              const texture = new THREE.Texture(imageSource);
              texture.needsUpdate = true;
              texture.userData.mimeType = mimeType;
              if (sourceDef.extras !== undefined) {
                texture.userData = { ...texture.userData, ...sourceDef.extras };
              }
              return texture;
            });

          p.sourceCache[sourceIndex] = promise;
          return promise;
        };

        return { name: 'TRIPO_CSP_SAFE_TEXTURE' };
      });

      const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>(
        (resolve, reject) => {
          loader.parse(buffer, '', resolve, reject);
        }
      );
      this.mountObject(gltf.scene, filename, ext, gltf.animations ?? [], false);
      return;
    }

    if (ext === 'obj') {
      const text = new TextDecoder().decode(buffer);
      const loader = new OBJLoader();
      const group = loader.parse(text);
      group.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const m = obj as THREE.Mesh;
          if (!m.material) m.material = this.clayMaterial.clone();
        }
      });
      this.mountObject(group, filename, 'obj', [], false);
      return;
    }

    if (ext === 'stl') {
      const loader = new STLLoader();
      const geo = loader.parse(buffer);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({
          color: 0xd9dee6,
          roughness: 0.4,
          metalness: 0.16,
        })
      );
      const group = new THREE.Group();
      group.add(mesh);
      this.mountObject(group, filename, 'stl', [], false);
      return;
    }

    if (ext === 'fbx') {
      const loader = new FBXLoader();
      const group = loader.parse(buffer, '');
      const clips = (group as THREE.Group & { animations?: THREE.AnimationClip[] }).animations ?? [];
      this.mountObject(group, filename, 'fbx', clips, false);
      return;
    }

    throw new Error(`暂不支持预览该 3D 格式: ${ext}`);
  }

  setShadingMode(mode: ShadingMode): void {
    this.shading = mode;
    if (!this.activeRoot) return;

    for (const wire of this.wireOverlays) {
      wire.parent?.remove(wire);
      wire.geometry.dispose();
    }
    this.wireOverlays = [];

    this.activeRoot.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      const orig = this.originalMaterials.get(mesh);

      if (mode === 'pbr' && orig) {
        mesh.material = orig;
      } else if (mode === 'clay') {
        mesh.material = this.clayMaterial;
      } else if (mode === 'normals') {
        mesh.material = this.normalMaterial;
      } else if (mode === 'wire') {
        mesh.material = this.wireBaseMaterial;
        const wireGeo = new THREE.WireframeGeometry(mesh.geometry);
        const wireMat = new THREE.LineBasicMaterial({
          color: 0xc8ff2e,
          transparent: true,
          opacity: 0.48,
        });
        const lines = new THREE.LineSegments(wireGeo, wireMat);
        mesh.add(lines);
        this.wireOverlays.push(lines);
      }
    });
  }

  setLightPreset(preset: LightPreset): void {
    if (!this.renderer) return;
    if (preset === 'studio') {
      this.keyLight.color.setHex(0xfffaf2);
      this.keyLight.intensity = 2.15;
      this.keyLight.position.set(4.6, 6.8, 4.8);
      this.fillLight.color.setHex(0xc2dcf5);
      this.fillLight.intensity = 0.72;
      this.rimLight.color.setHex(0xc8ff2e);
      this.rimLight.intensity = 0.85;
      this.hemiLight.intensity = 0.56;
      this.renderer.toneMappingExposure = 1.08;
    } else if (preset === 'dramatic') {
      this.keyLight.color.setHex(0xf5f8ff);
      this.keyLight.intensity = 3.1;
      this.keyLight.position.set(5.4, 5.4, 2.2);
      this.fillLight.color.setHex(0x1b2b44);
      this.fillLight.intensity = 0.28;
      this.rimLight.color.setHex(0xc8ff2e);
      this.rimLight.intensity = 2.3;
      this.hemiLight.intensity = 0.2;
      this.renderer.toneMappingExposure = 1.14;
    } else if (preset === 'warm') {
      this.keyLight.color.setHex(0xffe1b5);
      this.keyLight.intensity = 2.4;
      this.keyLight.position.set(3.6, 5.6, 4.4);
      this.fillLight.color.setHex(0xffd0b0);
      this.fillLight.intensity = 0.85;
      this.rimLight.color.setHex(0xffa966);
      this.rimLight.intensity = 1.05;
      this.hemiLight.intensity = 0.62;
      this.renderer.toneMappingExposure = 1.05;
    } else {
      this.keyLight.color.setHex(0xffffff);
      this.keyLight.intensity = 2.35;
      this.keyLight.position.set(2.5, 8.0, 4.0);
      this.fillLight.color.setHex(0xdceeff);
      this.fillLight.intensity = 1.18;
      this.rimLight.color.setHex(0xffffff);
      this.rimLight.intensity = 0.65;
      this.hemiLight.intensity = 0.88;
      this.renderer.toneMappingExposure = 1.12;
    }
  }

  setBackdrop(bg: ViewportBg): void {
    if (!this.scene) return;
    const spec = BACKDROPS[bg] ?? BACKDROPS.obsidian;
    this.scene.background = new THREE.Color(spec.bg);
    this.scene.fog = new THREE.Fog(spec.fog, 14, 34);

    const visible = this.gridHelper.visible;
    this.scene.remove(this.gridHelper);
    this.gridHelper.geometry.dispose();
    this.gridHelper = new THREE.GridHelper(16, 32, spec.gridMajor, spec.gridMinor);
    this.gridHelper.visible = visible;
    this.scene.add(this.gridHelper);

    const shadowMat = this.shadowPlane.material as THREE.ShadowMaterial;
    shadowMat.opacity = bg === 'alabaster' ? 0.16 : 0.34;
  }

  setGridVisible(visible: boolean): void {
    if (!this.gridHelper) return;
    this.gridHelper.visible = visible;
  }

  setAutoRotate(enabled: boolean): void {
    this.autoRotate = enabled;
    if (this.controls) {
      this.controls.autoRotate = enabled;
    }
  }

  setBoundsVisible(visible: boolean): void {
    this.showBounds = visible;
    if (this.bboxHelper) {
      this.bboxHelper.visible = visible;
    }
  }

  setCameraPreset(preset: CameraPreset): void {
    if (!this.camera || !this.controls) return;
    const dist = Math.max(this.targetRadius * 2.6, 2.25);
    const c = this.targetCenter;

    if (preset === 'front') {
      this.camera.position.set(c.x, c.y + dist * 0.08, c.z + dist);
    } else if (preset === 'side') {
      this.camera.position.set(c.x + dist, c.y + dist * 0.08, c.z);
    } else if (preset === 'top') {
      this.camera.position.set(c.x, c.y + dist * 1.15, c.z + 0.01);
    } else {
      this.camera.position.set(c.x + dist * 0.72, c.y + dist * 0.44, c.z + dist * 0.78);
    }
    this.controls.target.copy(c);
    this.controls.update();
  }

  selectAnimationClip(index: number, autoPlay = true): void {
    if (!this.mixer || this.clips.length === 0) return;
    const safeIdx = Math.max(0, Math.min(index, this.clips.length - 1));
    this.activeClipIndex = safeIdx;
    this.mixer.stopAllAction();
    this.activeAction = this.mixer.clipAction(this.clips[safeIdx]);
    this.activeAction.reset();
    this.activeAction.play();
    this.animPlaying = autoPlay;
    this.activeAction.paused = !autoPlay;
    this.emitAnimState();
  }

  toggleAnimationPlay(): boolean {
    if (!this.activeAction) return false;
    this.animPlaying = !this.animPlaying;
    this.activeAction.paused = !this.animPlaying;
    this.emitAnimState();
    return this.animPlaying;
  }

  scrubAnimation(normalized01: number): void {
    if (!this.mixer || !this.activeAction) return;
    const dur = this.clips[this.activeClipIndex]?.duration || 0;
    if (dur <= 0) return;
    this.activeAction.time = Math.max(0, Math.min(1, normalized01)) * dur;
    this.mixer.update(0);
    this.emitAnimState();
  }

  private emitAnimState(): void {
    const clip = this.clips[this.activeClipIndex];
    this.onAnimUpdate?.({
      clips: this.clips.map((c, i) => c.name || `Clip ${i + 1}`),
      activeIndex: this.activeClipIndex,
      playing: this.animPlaying,
      currentTime: this.activeAction ? this.activeAction.time : 0,
      duration: clip ? clip.duration : 0,
    });
  }

  captureSnapshotDataUrl(): string | null {
    if (!this.renderer) return null;
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  private handleResize(): void {
    if (!this.renderer) return;
    const w = Math.max(this.host.clientWidth, 1);
    const h = Math.max(this.host.clientHeight, 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  private animate = (): void => {
    this.rafId = requestAnimationFrame(this.animate);
    if (!this.renderer) return;

    const dt = Math.min(this.clock.getDelta(), 0.08);

    if (this.showcaseGroup && this.activeRoot?.children[0] === this.showcaseGroup) {
      const core = this.showcaseGroup.children[2];
      const gyro = this.showcaseGroup.children[3];
      const wire = this.showcaseGroup.children[4];
      if (core) {
        core.rotation.y += dt * 0.26;
        core.rotation.x += dt * 0.09;
      }
      if (gyro) gyro.rotation.z -= dt * 0.14;
      if (wire) wire.rotation.y += dt * 0.18;
    }

    if (this.mixer && this.activeAction && this.animPlaying) {
      this.mixer.update(dt);
      this.emitAnimState();
    }

    this.controls.autoRotate = this.autoRotate;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.controls?.dispose();
    this.renderer?.dispose();
  }
}
