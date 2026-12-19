"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Paperclip, RotateCcw, Send, Sparkles, X } from "lucide-react";
import {
  buildMedicalAssetUrl,
  formatMedicalCaseSummary,
  formatMedicalVisitMetrics,
  type MedicalCaseManifest,
  type MedicalMeshLayer,
  type MedicalVisit,
} from "@/lib/medical/types";
import { useMedicalStore, type MedicalLayerOverride } from "@/lib/medical/medical-store";
import type { StudioSelectionPayload } from "@/lib/studio/studio-store";

export interface Medical3DViewportProps {
  manifest: MedicalCaseManifest;
  visit: MedicalVisit;
  compact?: boolean;
  active?: boolean;
  onFocus?: () => void;
  onToggleMaximize?: () => void;
  onSendSelectionToAgent?: (payload: StudioSelectionPayload) => void;
}

interface LoadedGroupEntry {
  url: string;
  group: THREE.Group;
  materials: THREE.MeshStandardMaterial[];
}

function resolveLayerState(layer: MedicalMeshLayer, overrides: Record<string, MedicalLayerOverride>) {
  const ov = overrides[layer.id];
  return {
    visible: ov?.visible ?? layer.visible,
    opacity: ov?.opacity ?? layer.opacity,
  };
}

function layerRenderOrder(role: string): number {
  if (role === "tumor_roi") return 1;
  if (role === "tumor_pred") return 2;
  if (role === "anatomy") return 3;
  return 0;
}

export function Medical3DViewport({
  manifest,
  visit,
  compact = false,
  active = false,
  onFocus,
  onToggleMaximize,
  onSendSelectionToAgent,
}: Medical3DViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const loaderRef = useRef<GLTFLoader | null>(null);
  const cacheRef = useRef<Map<string, Promise<THREE.Group>>>(new Map());
  const activeEntriesRef = useRef<Map<string, LoadedGroupEntry>>(new Map());
  const mountedRef = useRef(true);

  const layerOverrides = useMedicalStore((s) => s.layerOverrides);
  const selectedLayerId = useMedicalStore((s) => s.selectedLayerId);
  const setSelectedLayerId = useMedicalStore((s) => s.setSelectedLayerId);
  const cameraResetNonce = useMedicalStore((s) => s.cameraResetNonce);

  const [loadingCount, setLoadingCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [askPrompt, setAskPrompt] = useState("");
  const askInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setAskOpen(false);
    setAskPrompt("");
  }, [selectedLayerId]);

  useEffect(() => {
    if (askOpen) window.setTimeout(() => askInputRef.current?.focus(), 20);
  }, [askOpen]);

  const selectedLayer = useMemo(
    () => visit.meshes.find((m) => m.id === selectedLayerId) ?? null,
    [selectedLayerId, visit.meshes],
  );

  const resetCamera = useCallback(() => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    cam.position.set(2.35, 1.55, 2.55);
    ctrl.target.set(0, 0, 0);
    ctrl.update();
  }, []);

  // Initialize isolated Three.js canvas so physics scene & undo stack remain untouched
  useEffect(() => {
    mountedRef.current = true;
    const container = containerRef.current;
    if (!container) return;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.5;

    const hemi = new THREE.HemisphereLight(0xeef4ff, 0x1b2030, 0.85);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.65);
    key.position.set(3.4, 4.8, 3.6);
    scene.add(key);

    const rim = new THREE.DirectionalLight(0x7dd3fc, 0.9);
    rim.position.set(-3.2, 2.0, -3.5);
    scene.add(rim);

    const fill = new THREE.DirectionalLight(0xfde68a, 0.35);
    fill.position.set(1.2, -3.0, 2.2);
    scene.add(fill);

    const camera = new THREE.PerspectiveCamera(38, width / height, 0.05, 50);
    camera.position.set(2.35, 1.55, 2.55);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.9;
    controls.maxDistance = 8.0;
    controls.target.set(0, 0, 0);
    controls.update();

    rendererRef.current = renderer;
    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;
    loaderRef.current = new GLTFLoader();

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(1, Math.floor(entry.contentRect.width));
      const h = Math.max(1, Math.floor(entry.contentRect.height));
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    resizeObserver.observe(container);

    // Click selection (prefer tumor layers over translucent anatomy shell)
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);

      const pickables: THREE.Object3D[] = [];
      for (const [, entry] of activeEntriesRef.current) {
        if (entry.group.visible) pickables.push(entry.group);
      }
      const hits = raycaster.intersectObjects(pickables, true);
      if (hits.length === 0) {
        setSelectedLayerId(null);
        return;
      }
      const ranked = hits
        .map((h) => ({
          layerId: h.object.userData.medicalLayerId as string | undefined,
          role: h.object.userData.medicalLayerRole as string | undefined,
          dist: h.distance,
        }))
        .filter((h) => Boolean(h.layerId));
      const nonAnatomy = ranked.find((h) => h.role !== "anatomy");
      const chosen = nonAnatomy ?? ranked[0];
      setSelectedLayerId(chosen?.layerId ?? null);
    };
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const activeEntries = activeEntriesRef.current;
    const cache = cacheRef.current;
    return () => {
      mountedRef.current = false;
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      controls.dispose();
      for (const [, entry] of activeEntries) {
        scene.remove(entry.group);
        entry.materials.forEach((m) => m.dispose());
      }
      activeEntries.clear();
      cache.clear();
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
    };
  }, [setSelectedLayerId]);

  // Reset camera when requested globally
  useEffect(() => {
    if (cameraResetNonce > 0) resetCamera();
  }, [cameraResetNonce, resetCamera]);

  // Load and swap visit meshes while caching GLB geometries for snappy timeline scrubbing
  useEffect(() => {
    const scene = sceneRef.current;
    const loader = loaderRef.current;
    if (!scene || !loader) return;

    let cancelled = false;
    setLoadError(null);
    const active = activeEntriesRef.current;
    const desiredIds = new Set(visit.meshes.map((m) => m.id));

    for (const [id, entry] of Array.from(active.entries())) {
      if (!desiredIds.has(id)) {
        scene.remove(entry.group);
        entry.materials.forEach((m) => m.dispose());
        active.delete(id);
      }
    }

    const currentOverrides = useMedicalStore.getState().layerOverrides;
    const toLoad = visit.meshes.filter((layer) => {
      const url = buildMedicalAssetUrl(manifest.caseId, layer.url);
      const existing = active.get(layer.id);
      return !existing || existing.url !== url;
    });

    if (toLoad.length === 0) return;
    setLoadingCount((c) => c + toLoad.length);

    for (const layer of toLoad) {
      const assetUrl = buildMedicalAssetUrl(manifest.caseId, layer.url);
      let promise = cacheRef.current.get(assetUrl);
      if (!promise) {
        promise = loader.loadAsync(assetUrl).then((gltf) => gltf.scene);
        cacheRef.current.set(assetUrl, promise);
      }

      void promise
        .then((template) => {
          if (cancelled || !mountedRef.current || !sceneRef.current) return;
          const prev = active.get(layer.id);
          if (prev) {
            sceneRef.current.remove(prev.group);
            prev.materials.forEach((m) => m.dispose());
          }
          const clone = template.clone(true);
          const { visible, opacity } = resolveLayerState(layer, useMedicalStore.getState().layerOverrides ?? currentOverrides);
          const materials: THREE.MeshStandardMaterial[] = [];
          const isAnatomy = layer.role === "anatomy";
          const isPred = layer.role === "tumor_pred";
          const rOrder = layerRenderOrder(layer.role);

          clone.traverse((obj) => {
            if (!(obj instanceof THREE.Mesh)) return;
            obj.userData.medicalLayerId = layer.id;
            obj.userData.medicalLayerRole = layer.role;
            obj.renderOrder = rOrder;
            const mat = new THREE.MeshStandardMaterial({
              color: new THREE.Color(layer.color),
              roughness: isAnatomy ? 0.62 : isPred ? 0.36 : 0.3,
              metalness: isAnatomy ? 0.02 : 0.08,
              transparent: opacity < 0.99 || isAnatomy || isPred,
              opacity,
              depthWrite: !isAnatomy && opacity >= 0.65,
              side: isAnatomy ? THREE.FrontSide : THREE.DoubleSide,
              emissive: new THREE.Color(layer.color),
              emissiveIntensity: isAnatomy ? 0.08 : isPred ? 0.16 : 0.18,
            });
            obj.material = mat;
            materials.push(mat);
          });

          clone.visible = visible;
          sceneRef.current.add(clone);
          active.set(layer.id, { url: assetUrl, group: clone, materials });
        })
        .catch((err) => {
          if (!cancelled && mountedRef.current) {
            setLoadError(err instanceof Error ? err.message : `加载 ${layer.name} 失败`);
          }
        })
        .finally(() => {
          if (!cancelled && mountedRef.current) {
            setLoadingCount((c) => Math.max(0, c - 1));
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [manifest.caseId, visit.meshes]);

  // Apply visibility, opacity, and selection highlight changes synchronously
  useEffect(() => {
    for (const layer of visit.meshes) {
      const entry = activeEntriesRef.current.get(layer.id);
      if (!entry) continue;
      const { visible, opacity } = resolveLayerState(layer, layerOverrides);
      const isSelected = layer.id === selectedLayerId;
      const isAnatomy = layer.role === "anatomy";
      const isPred = layer.role === "tumor_pred";
      entry.group.visible = visible;
      for (const mat of entry.materials) {
        mat.opacity = opacity;
        mat.transparent = opacity < 0.99 || isAnatomy || isPred;
        mat.depthWrite = !isAnatomy && opacity >= 0.65;
        mat.emissiveIntensity = isSelected ? 0.42 : isAnatomy ? 0.08 : isPred ? 0.16 : 0.18;
        mat.needsUpdate = true;
      }
    }
  }, [layerOverrides, selectedLayerId, visit.meshes]);

  const handleSendToAgent = useCallback(async (sendMode: "draft" | "send") => {
    if (!onSendSelectionToAgent || !selectedLayer) return;
    const trimmed = askPrompt.trim();
    if (sendMode === "send" && !trimmed) return;
    let file: File | null = null;
    const renderer = rendererRef.current;
    if (renderer) {
      const blob = await new Promise<Blob | null>((res) =>
        renderer.domElement.toBlob((b) => res(b), "image/png"),
      );
      if (blob) {
        file = new File([blob], `${manifest.caseId}_${visit.visitId}_${selectedLayer.id}.png`, {
          type: "image/png",
        });
      }
    }
    const statsText = selectedLayer.stats
      ? `网格 ${selectedLayer.stats.vertices} 顶点 / ${selectedLayer.stats.faces} 面`
      : "";
    const visibleLayersText = visit.meshes
      .filter((layer) => resolveLayerState(layer, layerOverrides).visible)
      .map((layer) => layer.name)
      .join("、");
    onSendSelectionToAgent({
      prompt: trimmed,
      mode: sendMode,
      images: file ? [file] : undefined,
      chips: [
        {
          id: `medical_${manifest.caseId}_${visit.visitId}_${selectedLayer.id}`,
          // Intentionally omit nodeId so composeStudioMessage treats this as a read-only reference, not editable via pcagent_edit_scene
          domain: "medical",
          label: `${selectedLayer.name} · ${visit.label}`,
          kind: "object",
          objectName: selectedLayer.name,
          summary: `${manifest.caseId} Day ${visit.day}`,
          contextPrompt: [
            formatMedicalCaseSummary(manifest),
            formatMedicalVisitMetrics(manifest, visit),
            `选中 3D 等值面图层：${selectedLayer.name}（role=${selectedLayer.role}，颜色 ${selectedLayer.color}）`,
            statsText,
            visibleLayersText ? `当前可见 3D 图层：${visibleLayersText}` : "",
          ]
            .filter(Boolean)
            .join("。"),
        },
      ],
    });
    setAskOpen(false);
    setAskPrompt("");
  }, [askPrompt, layerOverrides, manifest, onSendSelectionToAgent, selectedLayer, visit]);

  return (
    <div
      onMouseDown={onFocus}
      onDoubleClick={onToggleMaximize}
      className={`relative h-full w-full overflow-hidden bg-[#121316] ${
        active ? "ring-1 ring-inset ring-white/25" : ""
      }`}
      data-medical-viewport="3d"
    >
      <div ref={containerRef} className="h-full w-full cursor-grab active:cursor-grabbing" />

      {/* Quiet borderless corner label */}
      <div className="pointer-events-none absolute left-2.5 top-2 flex items-baseline gap-1.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]">
        <span className={`text-[11px] font-medium tracking-wide ${active ? "text-[var(--text)]" : "text-[var(--text-muted)]"}`}>
          3D
        </span>
        {!compact && (
          <span className="text-[10.5px] tabular-nums text-[var(--text-dim)]">
            {visit.label} · Day {visit.day}
          </span>
        )}
      </div>

      {/* Subtle borderless camera reset */}
      <button
        type="button"
        onClick={resetCamera}
        title="重置 3D 视角"
        aria-label="重置 3D 视角"
        className="absolute right-2 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-dim)] transition-colors hover:bg-white/[0.08] hover:text-[var(--text)]"
      >
        <RotateCcw className="h-3 w-3" />
      </button>

      {/* Quiet borderless inline legend (hidden while selection bar is open to avoid overlap in narrow panes) */}
      {!(selectedLayer && onSendSelectionToAgent) && (
        <div className="pointer-events-none absolute bottom-2 left-2.5 flex flex-nowrap items-center gap-2.5 overflow-hidden [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
          {visit.meshes.map((layer) => {
            const { visible } = resolveLayerState(layer, layerOverrides);
            if (!visible) return null;
            const shortName = compact
              ? layer.role === "anatomy"
                ? "脑壳"
                : layer.role === "tumor_roi"
                  ? "病灶"
                  : layer.role === "tumor_pred"
                    ? "预测"
                    : layer.name
              : layer.name;
            return (
              <span
                key={layer.id}
                title={layer.name}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] text-[var(--text-muted)]"
              >
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: layer.color }} />
                <span>{shortName}</span>
              </span>
            );
          })}
        </div>
      )}

      {/* Loading / error indicators */}
      {loadingCount > 0 && (
        <div className="pointer-events-none absolute left-1/2 top-2 -translate-x-1/2 rounded-full bg-[#0b0d12]/85 px-2.5 py-0.5 text-[10px] text-zinc-300 ring-1 ring-white/10">
          载入 3D 网格中…
        </div>
      )}
      {loadError && (
        <div className="absolute bottom-8 left-1/2 -translate-x-1/2 rounded-md border border-rose-500/30 bg-rose-950/90 px-2.5 py-1 text-[10.5px] text-rose-200">
          {loadError}
        </div>
      )}

      {/* Selected layer floating bar matching physics mode (manual input or attach chip only) */}
      {selectedLayer && onSendSelectionToAgent && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute bottom-2 right-2 z-10 flex max-w-[calc(100%-16px)] flex-col items-end gap-1.5"
        >
          {askOpen && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSendToAgent("send");
              }}
              className="flex w-[250px] max-w-full items-center gap-1 rounded-xl border border-white/[0.14] bg-[#1e1e1f]/95 p-1 shadow-2xl backdrop-blur-md"
            >
              <input
                ref={askInputRef}
                type="text"
                value={askPrompt}
                onChange={(e) => setAskPrompt(e.target.value)}
                placeholder={`询问 ${selectedLayer.name}…`}
                className="min-w-0 flex-1 bg-transparent px-2 py-1 text-[11.5px] text-[var(--text)] placeholder-[var(--text-dim)] outline-none"
              />
              <button
                type="submit"
                disabled={!askPrompt.trim()}
                aria-label="发送给 Agent"
                className="inline-flex h-6 items-center gap-1 rounded-md bg-[#404043] px-2 text-[11px] text-white hover:bg-[#525256] disabled:pointer-events-none disabled:opacity-35"
              >
                <Send className="h-3 w-3" />
              </button>
            </form>
          )}
          <div className="studio-selection-actions">
            <span className="truncate text-[11px]">{selectedLayer.name}</span>
            <button
              type="button"
              onClick={() => void handleSendToAgent("draft")}
              title="将图层与截图填入对话框"
              aria-label="填入对话"
              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white"
            >
              <Paperclip className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => setAskOpen((v) => !v)}
              aria-label="问 Agent"
              className="flex h-6 items-center gap-1 rounded-md px-2 text-[11px]"
            >
              <Sparkles className="h-3 w-3" />
              <span>问 Agent</span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedLayerId(null)}
              aria-label="取消选中"
              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
