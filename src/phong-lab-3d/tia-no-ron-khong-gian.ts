/**
 * OPENLAB 3D — 3D SPATIAL CAUSAL SYNAPSE BEAMS (ZERO-GC, LOW-RAM)
 *
 * Dựng các đường liên kết nhân quả 3D (đường cong Bezier + hạt tín hiệu phát sáng nhẹ)
 * nối trực tiếp thiết bị trọng tâm với các thiết bị liên kết đang có mặt trên bàn thí nghiệm 3D.
 * - Dùng chung hình học hạt photon (shared SphereGeometry), không dùng TubeGeometry nặng hay shader đắt.
 * - Dọn sạch tài nguyên GPU ngay lập tức khi đóng chế độ mạng nhân quả.
 */

import * as THREE from 'three';
import {
  CAUSAL_DIRECTION_META,
  type CausalEgoGraph,
} from '../nghiep-vu/do-thi-nhan-qua-no-ron';

const _photonPosScratch = new THREE.Vector3();
const _srcTopScratch = new THREE.Vector3();
const _tgtTopScratch = new THREE.Vector3();
const _midArcScratch = new THREE.Vector3();

let sharedPhotonGeometry: THREE.SphereGeometry | null = null;
function getSharedPhotonGeometry(): THREE.SphereGeometry {
  if (!sharedPhotonGeometry) {
    sharedPhotonGeometry = new THREE.SphereGeometry(0.011, 8, 8);
    sharedPhotonGeometry.userData.__sharedCache = true;
  }
  return sharedPhotonGeometry;
}

export interface BuildSpatialBeamsOptions {
  targetGroup: THREE.Group;
  egoGraph: CausalEgoGraph;
  instanceObjects: ReadonlyMap<string, THREE.Group>;
  benchSurfaceY: number;
  maxBeams?: number;
}

/**
 * Dựng lại các tia liên kết nhân quả 3D trong không gian mô phỏng.
 * Trả về số lượng tia 3D đã nối giữa các thiết bị đang có mặt trên bàn.
 */
export function rebuildSpatialCausalBeams3D(options: BuildSpatialBeamsOptions): number {
  const { targetGroup, egoGraph, instanceObjects, benchSurfaceY, maxBeams = 10 } = options;

  // Dọn sạch tia cũ (giữ nguyên sharedPhotonGeometry vì có cờ __sharedCache)
  while (targetGroup.children.length > 0) {
    const child = targetGroup.children[0];
    targetGroup.remove(child);
    child.traverse((node) => {
      const meshLike = node as THREE.Object3D & {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      if (
        meshLike.geometry &&
        (meshLike.geometry.userData as Record<string, unknown> | undefined)?.__sharedCache !== true
      ) {
        meshLike.geometry.dispose();
      }
      if (meshLike.material) {
        const mats = Array.isArray(meshLike.material) ? meshLike.material : [meshLike.material];
        for (let i = 0; i < mats.length; i++) {
          mats[i]?.dispose();
        }
      }
    });
  }

  if (!egoGraph.focalBenchInstanceId) return 0;
  const focalObj = instanceObjects.get(egoGraph.focalBenchInstanceId);
  if (!focalObj || !focalObj.visible) return 0;

  const focalH = Number(focalObj.userData.bboxHeight) || 0.14;
  _srcTopScratch.set(
    focalObj.position.x,
    Math.max(benchSurfaceY + 0.08, focalObj.position.y + focalH * 0.72),
    focalObj.position.z,
  );

  // Vòng hào quang mỏng dưới chân thiết bị trọng tâm
  const haloGeo = new THREE.RingGeometry(0.075, 0.095, 32);
  haloGeo.rotateX(-Math.PI / 2);
  const haloMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.78,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const haloMesh = new THREE.Mesh(haloGeo, haloMat);
  haloMesh.name = 'neural_focal_halo';
  haloMesh.position.set(focalObj.position.x, benchSurfaceY + 0.005, focalObj.position.z);
  haloMesh.renderOrder = 5;
  targetGroup.add(haloMesh);

  let beamCount = 0;
  const photonGeo = getSharedPhotonGeometry();

  for (let i = 0; i < egoGraph.allLinks.length && beamCount < maxBeams; i++) {
    const link = egoGraph.allLinks[i];
    if (!link.isOnBench || !link.benchInstanceId) continue;
    const neighborObj = instanceObjects.get(link.benchInstanceId);
    if (!neighborObj || !neighborObj.visible || neighborObj === focalObj) continue;

    const neighborH = Number(neighborObj.userData.bboxHeight) || 0.14;
    _tgtTopScratch.set(
      neighborObj.position.x,
      Math.max(benchSurfaceY + 0.08, neighborObj.position.y + neighborH * 0.72),
      neighborObj.position.z,
    );

    const dist = _srcTopScratch.distanceTo(_tgtTopScratch);
    const arcLift = Math.min(0.42, Math.max(0.14, dist * 0.34));
    _midArcScratch
      .addVectors(_srcTopScratch, _tgtTopScratch)
      .multiplyScalar(0.5);
    _midArcScratch.y += arcLift;

    // Hướng xung chảy: cause chảy từ neighbor -> focal; effect chảy từ focal -> neighbor
    const startPt = link.direction === 'cause' ? _tgtTopScratch.clone() : _srcTopScratch.clone();
    const endPt = link.direction === 'cause' ? _srcTopScratch.clone() : _tgtTopScratch.clone();
    const curve = new THREE.QuadraticBezierCurve3(startPt, _midArcScratch.clone(), endPt);

    const dirColor = CAUSAL_DIRECTION_META[link.direction].threeHex;
    const points = curve.getPoints(24);
    const lineGeo = new THREE.BufferGeometry().setFromPoints(points);
    const lineMat = new THREE.LineBasicMaterial({
      color: dirColor,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    const line = new THREE.Line(lineGeo, lineMat);
    line.name = 'neural_synapse_beams';
    line.renderOrder = 6;
    targetGroup.add(line);

    // 2 hạt photon nhẹ chạy dọc theo đường cong (tốc độ vừa phải, không tốn GPU)
    const beadsPerBeam = 2;
    for (let b = 0; b < beadsPerBeam; b++) {
      const beadMat = new THREE.MeshBasicMaterial({
        color: dirColor,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      });
      const bead = new THREE.Mesh(photonGeo, beadMat);
      bead.name = 'neural_photon_particle';
      bead.renderOrder = 7;
      bead.userData = {
        curve,
        progress: b / beadsPerBeam,
        speed: 0.42 * (link.primaryEdge.signalSpeed || 1),
        bidirectional: link.direction === 'bidirectional',
      };
      curve.getPoint(b / beadsPerBeam, _photonPosScratch);
      bead.position.copy(_photonPosScratch);
      targetGroup.add(bead);
    }

    beamCount += 1;
  }

  targetGroup.visible = true;
  return beamCount;
}

/**
 * Cập nhật vị trí hạt photon chạy dọc tia 3D (Zero-GC, gọi trong vòng render chỉ khi group có con).
 */
export function stepSpatialCausalPhotons(targetGroup: THREE.Group, dtSec: number): void {
  const clampedDt = Math.min(0.05, Math.max(0.001, dtSec));
  for (let i = 0; i < targetGroup.children.length; i++) {
    const ch = targetGroup.children[i];
    if (ch.name === 'neural_photon_particle' && ch.userData?.curve) {
      const curve = ch.userData.curve as THREE.QuadraticBezierCurve3;
      const speed = (ch.userData.speed as number) || 0.45;
      let progress = ((ch.userData.progress as number) || 0) + clampedDt * speed;
      if (progress >= 1) progress -= 1;
      ch.userData.progress = progress;
      const t = ch.userData.bidirectional
        ? 0.5 + 0.48 * Math.sin(progress * Math.PI * 2)
        : progress;
      curve.getPoint(t, _photonPosScratch);
      ch.position.copy(_photonPosScratch);
    }
  }
}
