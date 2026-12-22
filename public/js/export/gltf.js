// Saves the model with its new animation as a binary glTF (.glb).
import * as THREE from '../../vendor/three/core/three.module.js';
import { GLTFExporter } from '../../vendor/three/addons/exporters/GLTFExporter.js';
import * as textureUtils from '../../vendor/three/addons/utils/WebGLTextureUtils.js';
import { applyRestPose } from '../rig/skeleton.js';

/** glTF only knows PBR and unlit materials; convert the classic FBX/OBJ ones. */
function toStandard(material) {
  if (material.isMeshStandardMaterial || material.isMeshBasicMaterial) return material;
  const out = new THREE.MeshStandardMaterial({ name: material.name, metalness: 0, roughness: 0.8 });
  for (const key of ['map', 'normalMap', 'aoMap', 'emissiveMap', 'alphaMap']) if (material[key]) out[key] = material[key];
  if (material.color) out.color.copy(material.color);
  if (material.emissive) out.emissive.copy(material.emissive);
  if (material.shininess !== undefined) out.roughness = THREE.MathUtils.clamp(1 - Math.sqrt(material.shininess) / 12, 0.3, 1);
  for (const key of ['transparent', 'opacity', 'alphaTest', 'side', 'vertexColors']) out[key] = material[key];
  return out;
}

export async function exportGlb(model, clip) {
  // The file's default pose is the rest pose; the animation does the rest.
  applyRestPose(model.skeleton.nodes);
  const restore = [];
  model.root.traverse((o) => {
    if (!o.isMesh) return;
    const { material } = o;
    const influences = o.morphTargetInfluences?.slice();
    restore.push(() => {
      o.material = material;
      if (influences) influences.forEach((v, i) => { o.morphTargetInfluences[i] = v; });
    });
    o.material = Array.isArray(material) ? material.map(toStandard) : toStandard(material);
    o.morphTargetInfluences?.fill(0);
  });
  model.root.updateMatrixWorld(true);
  try {
    const exporter = new GLTFExporter().setTextureUtils(textureUtils);
    const data = await exporter.parseAsync(model.root, { binary: true, animations: [clip], maxTextureSize: 4096 });
    return new Blob([data], { type: 'model/gltf-binary' });
  } finally {
    restore.forEach((fn) => fn());
  }
}
