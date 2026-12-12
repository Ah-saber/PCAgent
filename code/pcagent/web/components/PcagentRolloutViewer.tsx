"use client";

import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

export interface RolloutPlaybackData {
  totalFrames: number;
  returnedFrames: number;
  frameStride: number;
  downsampled: boolean;
  warning?: string;
  dt: number;
  vertexCount: number;
  bodyVertexCount: number;
  faces: number[];
  bodyFaces: number[];
  componentId: number[];
  faceComponentId?: number[];
  positions: number[];
  bodyPositions: number[];
}

const PALETTE = [
  0xdda849, 0x277da8, 0xa061a8, 0x409c7d, 0xda715e, 0x758abd, 0xbfad78,
  0xc58d68, 0x639cad, 0xb98095, 0x8da36a, 0xbe8752,
];

interface Props {
  runId: string;
}

export function PcagentRolloutViewer({ runId }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [data, setData] = useState<RolloutPlaybackData | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [wireframe, setWireframe] = useState(false);
  const [speed, setSpeed] = useState(1);

  const frameRef = useRef(0);
  const playingRef = useRef(true);
  const speedRef = useRef(1);
  const wireframeRef = useRef(false);

  playingRef.current = playing;
  speedRef.current = speed;
  wireframeRef.current = wireframe;

  const sceneRefs = useRef<{
    clothGeo?: THREE.BufferGeometry;
    bodyGeo?: THREE.BufferGeometry;
    clothMat?: THREE.MeshStandardMaterial;
    updateFrame?: (idx: number) => void;
  }>({});

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setWarning(null);
    setData(null);
    setFrame(0);
    frameRef.current = 0;

    fetch(`/api/pcagent/runs/${encodeURIComponent(runId)}/rollout`)
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        return json;
      })
      .then((json) => {
        if (cancelled) return;
        setData(json.payload as RolloutPlaybackData);
        setWarning(json.sizeWarning ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [runId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !data || data.returnedFrames === 0) return;

    const width = container.clientWidth || 640;
    const height = container.clientHeight || 400;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f172a);

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;

    scene.add(new THREE.AmbientLight(0xffffff, 0.7));
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.1);
    dirLight.position.set(3, 6, 4);
    scene.add(dirLight);
    const backLight = new THREE.DirectionalLight(0x94a3b8, 0.5);
    backLight.position.set(-3, 2, -4);
    scene.add(backLight);

    const grid = new THREE.GridHelper(4, 20, 0x334155, 0x1e293b);
    scene.add(grid);

    // Cloth / deformable mesh geometry with per-vertex component colors
    const clothGeo = new THREE.BufferGeometry();
    const initialPos = new Float32Array(data.vertexCount * 3);
    for (let i = 0; i < initialPos.length; i += 1) initialPos[i] = data.positions[i] ?? 0;
    clothGeo.setAttribute("position", new THREE.BufferAttribute(initialPos, 3));
    clothGeo.setIndex(data.faces);

    const colors = new Float32Array(data.vertexCount * 3);
    const tmpColor = new THREE.Color();
    for (let v = 0; v < data.vertexCount; v += 1) {
      const comp = data.componentId[v] ?? 0;
      tmpColor.setHex(PALETTE[Math.abs(comp) % PALETTE.length]);
      colors[v * 3] = tmpColor.r;
      colors[v * 3 + 1] = tmpColor.g;
      colors[v * 3 + 2] = tmpColor.b;
    }
    clothGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    clothGeo.computeVertexNormals();

    const clothMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.55,
      metalness: 0.08,
      side: THREE.DoubleSide,
      wireframe: wireframeRef.current,
    });
    const clothMesh = new THREE.Mesh(clothGeo, clothMat);
    scene.add(clothMesh);

    // Optional collider body mesh
    let bodyGeo: THREE.BufferGeometry | undefined;
    if (data.bodyVertexCount > 0 && data.bodyFaces.length > 0) {
      bodyGeo = new THREE.BufferGeometry();
      const bodyInit = new Float32Array(data.bodyVertexCount * 3);
      for (let i = 0; i < bodyInit.length; i += 1) bodyInit[i] = data.bodyPositions[i] ?? 0;
      bodyGeo.setAttribute("position", new THREE.BufferAttribute(bodyInit, 3));
      bodyGeo.setIndex(data.bodyFaces);
      bodyGeo.computeVertexNormals();
      const bodyMat = new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.7,
        metalness: 0.1,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
      });
      scene.add(new THREE.Mesh(bodyGeo, bodyMat));
    }

    // Auto-frame camera to bounding sphere of frame 0
    clothGeo.computeBoundingBox();
    const box = clothGeo.boundingBox ?? new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    const radius = Math.max(size.length() * 0.6, 0.5);
    camera.position.set(center.x + radius * 1.4, center.y + radius * 0.9, center.z + radius * 1.8);
    controls.target.copy(center);
    controls.update();

    const updateFrame = (idx: number) => {
      const clamped = Math.max(0, Math.min(data.returnedFrames - 1, idx));
      frameRef.current = clamped;
      const posAttr = clothGeo.getAttribute("position") as THREE.BufferAttribute;
      const arr = posAttr.array as Float32Array;
      const base = clamped * data.vertexCount * 3;
      for (let i = 0; i < arr.length; i += 1) {
        arr[i] = data.positions[base + i] ?? 0;
      }
      posAttr.needsUpdate = true;
      clothGeo.computeVertexNormals();

      if (bodyGeo && data.bodyVertexCount > 0) {
        const bAttr = bodyGeo.getAttribute("position") as THREE.BufferAttribute;
        const bArr = bAttr.array as Float32Array;
        const bBase = clamped * data.bodyVertexCount * 3;
        for (let i = 0; i < bArr.length; i += 1) {
          bArr[i] = data.bodyPositions[bBase + i] ?? 0;
        }
        bAttr.needsUpdate = true;
        bodyGeo.computeVertexNormals();
      }
    };

    sceneRefs.current = { clothGeo, bodyGeo, clothMat, updateFrame };

    let rafId = 0;
    let lastTime = performance.now();
    let accum = 0;
    const frameIntervalMs = Math.max(16, (data.dt || 1 / 30) * 1000);

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      const delta = now - lastTime;
      lastTime = now;
      if (playingRef.current && data.returnedFrames > 1) {
        accum += delta * speedRef.current;
        if (accum >= frameIntervalMs) {
          const steps = Math.floor(accum / frameIntervalMs);
          accum %= frameIntervalMs;
          const next = (frameRef.current + steps) % data.returnedFrames;
          updateFrame(next);
          setFrame(next);
        }
      }
      controls.update();
      renderer.render(scene, camera);
    };
    rafId = requestAnimationFrame(tick);

    const onResize = () => {
      if (!container) return;
      const w = container.clientWidth || 640;
      const h = container.clientHeight || 400;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    window.addEventListener("resize", onResize);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      controls.dispose();
      clothGeo.dispose();
      clothMat.dispose();
      bodyGeo?.dispose();
      renderer.dispose();
    };
  }, [data]);

  useEffect(() => {
    if (sceneRefs.current.clothMat) {
      sceneRefs.current.clothMat.wireframe = wireframe;
    }
  }, [wireframe]);

  const handleScrub = (next: number) => {
    setPlaying(false);
    setFrame(next);
    sceneRefs.current.updateFrame?.(next);
  };

  if (loading) {
    return (
      <div className="flex h-80 items-center justify-center rounded-lg border border-slate-700 bg-slate-950 text-sm text-slate-300">
        正在按需拉取并解析 rollout.npz 3D 网格帧...
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-200">
        无法加载 3D 回放：{error}
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="flex flex-col gap-2">
      {warning && (
        <div className="rounded border border-amber-500/40 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200">
          {warning}
        </div>
      )}
      <div
        ref={containerRef}
        className="h-80 w-full overflow-hidden rounded-lg border border-slate-700 bg-slate-950"
      />
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-900/90 px-3 py-2 text-xs text-slate-200">
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          className="rounded bg-blue-600 px-2.5 py-1 font-medium text-white hover:bg-blue-500"
        >
          {playing ? "暂停" : "播放"}
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(0, data.returnedFrames - 1)}
          value={frame}
          onChange={(e) => handleScrub(Number(e.target.value))}
          className="flex-1 accent-blue-500"
        />
        <span className="font-mono text-[11px] text-slate-300">
          帧 {frame + 1}/{data.returnedFrames}
          {data.downsampled ? ` (原 ${data.totalFrames}, 步长 ${data.frameStride})` : ""}
        </span>
        <select
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
          className="rounded border border-slate-600 bg-slate-800 px-1.5 py-0.5 text-xs"
        >
          <option value={0.25}>0.25x</option>
          <option value={0.5}>0.5x</option>
          <option value={1}>1x</option>
          <option value={2}>2x</option>
        </select>
        <label className="flex cursor-pointer items-center gap-1 text-[11px]">
          <input
            type="checkbox"
            checked={wireframe}
            onChange={(e) => setWireframe(e.target.checked)}
          />
          线框
        </label>
        <span className="text-[11px] text-slate-400">
          {data.vertexCount} 顶点 · {Math.round(data.faces.length / 3)} 面片（左键旋转 / 滚轮缩放 / 右键平移）
        </span>
      </div>
    </div>
  );
}
