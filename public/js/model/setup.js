// Takes a loaded (or generated) model and makes it ready for retargeting.
import { mapSkeleton } from '../rig/mapping.js';
import { prepareRig } from '../rig/retarget.js';
import { applyRestPose, describeSkeleton } from '../rig/skeleton.js';
import { autoRig } from './autorig.js';
import { faceChannels } from './expressions.js';

function countTriangles(root) {
  let triangles = 0;
  root.traverse((o) => {
    if (o.isMesh) triangles += (o.geometry.index ?? o.geometry.attributes.position).count / 3;
  });
  return Math.round(triangles);
}

/**
 * @param loaded {root, name, vrm?}
 * @param options.overrides {bone: nodeIndex | -1} manual bone mapping
 * @param options.rotation extra Quaternion for auto-rigged static models
 */
export function setupModel(loaded, { overrides = null, rotation = null } = {}) {
  let root = loaded.root;
  let skinned = false;
  root.traverse((o) => { skinned ||= !!o.isSkinnedMesh; });

  // loaded.rest remembers the pristine pose so this can safely run again
  if (loaded.skeleton) applyRestPose(loaded.skeleton.nodes);
  let skeleton = loaded.skeleton ?? describeSkeleton(root);
  let explicit = null;
  if (loaded.vrm) {
    explicit = {};
    for (const [bone, object] of Object.entries(loaded.vrm.bones)) {
      const index = skeleton.indexOf.get(object);
      if (index !== undefined) explicit[bone] = index;
    }
  }
  let mapping = mapSkeleton(skeleton.nodes, explicit);
  let autoRigged = false;
  let headOnly = false;
  let unlikely = false;
  if (!skinned && mapping.missing.length) {
    const rigged = autoRig(root, { rotation });
    ({ headOnly, unlikely } = rigged);
    root = rigged.group;
    skeleton = describeSkeleton(root);
    mapping = { ...mapSkeleton(skeleton.nodes), source: 'auto-rig' };
    autoRigged = true;
  } else {
    loaded.skeleton = skeleton;
  }
  if (overrides && Object.keys(overrides).length) {
    const map = { ...mapping.map };
    for (const [bone, index] of Object.entries(overrides)) {
      if (index < 0) delete map[bone];
      else map[bone] = index;
    }
    mapping = { ...mapping, map, source: `${mapping.source} + manual` };
  }

  applyRestPose(skeleton.nodes);
  let rig = null;
  let error = null;
  try {
    rig = prepareRig(skeleton.nodes, mapping.map);
    rig.headOnly = headOnly;
  } catch (e) {
    error = e.message;
  }
  const channels = faceChannels(root, autoRigged ? null : loaded.vrm);
  const constraints = (autoRigged ? [] : loaded.vrm?.constraints ?? [])
    .map((c) => ({ ...c, node: skeleton.indexOf.get(c.node), source: skeleton.indexOf.get(c.source) }))
    .filter((c) => c.node !== undefined && c.source !== undefined);
  return {
    name: loaded.name,
    root,
    skeleton,
    mapping,
    rig,
    error,
    autoRigged,
    headOnly,
    unlikely,
    faceChannels: channels,
    constraints,
    stats: {
      triangles: countTriangles(root),
      bones: skeleton.nodes.filter((n) => n.isJoint || n.isBone).length,
      fingers: Object.keys(mapping.map).filter((b) => /(Thumb|Index|Middle|Ring|Little)\d$/.test(b)).length,
      faceTargets: new Set(channels.map((c) => c.name)).size,
    },
  };
}
