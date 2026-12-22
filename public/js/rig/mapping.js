// Finds which nodes of an arbitrary rig are the humanoid bones.
//  1. VRM files declare their humanoid bones explicitly.
//  2. Otherwise bone names (Mixamo, Unreal, Rigify, Biped, Daz, VRoid, ...).
//  3. Anything still missing is inferred from the shape of the skeleton.

import { FINGERS, REQUIRED_BONES, SIDES } from './bones.js';

const EXCLUDE = new Set(['twist', 'roll', 'end', 'nub', 'top', 'ik', 'pole', 'target', 'ctrl', 'ctl',
  'control', 'helper', 'jiggle', 'skirt', 'hair', 'breast', 'boob', 'eye', 'eyes', 'jaw', 'tongue', 'teeth',
  'tail', 'wing', 'ear', 'dummy', 'socket', 'weapon', 'prop', 'attach', 'offset', 'phys', 'spring', 'tip',
  'effector', 'aim', 'pad', 'fat', 'muscle', 'adj', 'face', 'cloth', 'coat', 'sleeve', 'ribbon']);

/** Splits a bone name into side, body part and number. */
export function parseBoneName(raw) {
  let s = String(raw || '');
  if (/^j_sec_/i.test(s)) return { side: null, part: null, excluded: true };
  s = s.slice(Math.max(s.lastIndexOf(':'), s.lastIndexOf('|')) + 1);
  s = s.replace(/^mixamorig\d*_?/i, '')
    .replace(/^cc_base_/i, '')
    .replace(/^j_(bip|adj)_/i, '')
    .replace(/^(bip001|bip01|biped\d*|bip\d+)[ _.-]*/i, '')
    .replace(/^(def|org|mch|jnt|bn|sk|b)[-_.]/i, '')
    .replace(/^(character\d+_|armature_|rig_|skel_|skeleton_)/i, '')
    .replace(/[_.-]?(jnt|joint|bone|bn)$/i, '');
  const tokens = s.replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());

  let side = null;
  let index = null;
  const words = [];
  for (let t of tokens) {
    const glued = t.match(/^(left|right)(.{2,})$/)
      || t.match(/^([lr])(hand|wrist|foot|ankle|arm|forearm|uparm|upperarm|shoulder|clavicle|collar|leg|upleg|thigh|shin|calf|knee|elbow|hip|toe|toebase)$/);
    if (glued) {
      side = glued[1].startsWith('l') ? 'left' : 'right';
      t = glued[2];
    }
    if (t === 'left' || t === 'l' || t === 'lft') side = 'left';
    else if (t === 'right' || t === 'r' || t === 'rgt' || t === 'rt') side = 'right';
    else if (/^\d+$/.test(t)) index = Number(t);
    else if (t !== 'c' && t !== 'center') words.push(t);
  }
  const excluded = words.some((w) => EXCLUDE.has(w));
  const key = words.join('');
  return { side, index, key, excluded, part: classify(key, side) };
}

function classify(key, side) {
  if (!key) return null;
  const spineLike = /spine|chest|abdomen/.test(key);
  if (!spineLike && !/^foot/.test(key)) {
    const f = key.match(/thumb|index|middle|^mid|ring|pinky|pinkie|little/);
    if (f) {
      return { thumb: 'Thumb', index: 'Index', middle: 'Middle', mid: 'Middle', ring: 'Ring' }[f[0]] ?? 'Little';
    }
  }
  if (/toe|ball/.test(key)) return 'toes';
  if (/^(hand|wrist)/.test(key)) return 'hand';
  if (/forearm|lowerarm|loarm|lowarm|armlower|elbow|radius/.test(key)) return 'lowerArm';
  if (/upperarm|uparm|armupper|shldr|humerus|^armbend$/.test(key)) return 'upperArm';
  if (/clavicle|collar/.test(key)) return 'clavicle';
  if (key === 'shoulder') return 'shoulder';
  if (key === 'arm') return 'arm';
  if (/^(foot|ankle)/.test(key)) return 'foot';
  if (/lowerleg|loleg|lowleg|leglower|shin|calf|knee|shank|^legbend$/.test(key)) return 'lowerLeg';
  if (/upperleg|upleg|legupper|thigh|femur/.test(key)) return 'upperLeg';
  if (key === 'leg') return 'leg';
  if (/^(hips?|hipjoint|pelvis)$/.test(key)) return side ? 'sidedHip' : 'hips';
  if (/spine|abdomen|chest|torso|waist|ribcage/.test(key)) return 'spine';
  if (/neck/.test(key)) return 'neck';
  if (/^head(bend|base)?$/.test(key)) return 'head';
  return null;
}

/** VRM 0.x and 1.0 humanoid bone tables -> canonical map of glTF node index. */
export function vrmHumanoid(json) {
  const v1 = json?.extensions?.VRMC_vrm?.humanoid?.humanBones;
  const v0 = json?.extensions?.VRM?.humanoid?.humanBones;
  const entries = v1
    ? Object.entries(v1).map(([bone, v]) => [bone, v.node])
    : v0 ? v0.map((b) => [b.bone, b.node]) : null;
  if (!entries) return null;
  const rename = {};
  for (const side of SIDES) {
    for (const f of FINGERS) {
      const names = f === 'Thumb'
        ? (v1 ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal'])
        : ['Proximal', 'Intermediate', 'Distal'];
      names.forEach((n, i) => { rename[`${side}${f}${n}`] = `${side}${f}${i + 1}`; });
    }
  }
  const map = {};
  for (const [bone, node] of entries) if (Number.isInteger(node) && node >= 0) map[rename[bone] ?? bone] = node;
  return { map, version: v1 ? '1.0' : '0.x' };
}

function buildTree(nodes) {
  const anyJoint = nodes.some((n) => n.isJoint);
  const anyBone = nodes.some((n) => n.isBone);
  const isCandidate = (n, i) => (anyJoint ? n.isJoint || (n.isBone && !n.isMesh)
    : anyBone ? n.isBone : i > 0 && !n.isMesh);
  const cand = nodes.map(isCandidate);
  const parent = nodes.map(() => -1);
  const children = nodes.map(() => []);
  const depth = nodes.map(() => 0);
  nodes.forEach((n, i) => {
    let p = n.parent;
    while (p >= 0 && !cand[p]) p = nodes[p].parent;
    parent[i] = p;
    if (cand[i] && p >= 0) children[p].push(i);
    depth[i] = n.parent >= 0 ? depth[n.parent] + 1 : 0;
  });
  const isAncestor = (a, d) => {
    for (let p = nodes[d].parent; p >= 0; p = nodes[p].parent) if (p === a) return true;
    return false;
  };
  const lca = (a, b) => {
    for (let p = a; p >= 0; p = nodes[p].parent) if (p === b || isAncestor(p, b)) return p;
    return -1;
  };
  return { cand, parent, children, depth, isAncestor, lca };
}

function mapByName(nodes, tree) {
  const { cand, depth, isAncestor, lca } = tree;
  const parsed = nodes.map((n, i) => (cand[i] ? { ...parseBoneName(n.name), i } : null));
  const list = parsed.filter((p) => p && p.part && !p.excluded);
  const rank = (a, b) => (nodes[b.i].weight > 0) - (nodes[a.i].weight > 0)
    || depth[a.i] - depth[b.i] || (a.index ?? 0) - (b.index ?? 0) || a.i - b.i;
  const find = (part, side = null) => list.filter((p) => p.part === part && p.side === side).sort(rank).map((p) => p.i);
  const map = {};

  const chain = (tops, mids, ends) => {
    let best = [];
    for (const top of tops) {
      const mid = mids.find((m) => isAncestor(top, m));
      const end = mid === undefined ? undefined : ends.find((e) => isAncestor(mid, e));
      const found = [top, mid, end];
      if (found.filter((x) => x !== undefined).length > best.filter((x) => x !== undefined).length) best = found;
      if (mid !== undefined && end !== undefined) break;
    }
    return best;
  };

  for (const side of SIDES) {
    // Arms. "Shoulder" means the clavicle when a separate upper arm exists,
    // and the upper arm itself in joint-style rigs (shoulder/elbow/wrist).
    let upperArms = [...find('upperArm', side), ...find('arm', side)];
    let clavicles = find('clavicle', side);
    if (upperArms.length) clavicles = [...clavicles, ...find('shoulder', side)];
    else upperArms = find('shoulder', side);
    const [ua, la, hand] = chain(upperArms, find('lowerArm', side), find('hand', side));
    if (ua !== undefined) map[`${side}UpperArm`] = ua;
    if (la !== undefined) map[`${side}LowerArm`] = la;
    if (hand !== undefined) map[`${side}Hand`] = hand;
    else if (la === undefined) {
      const h = find('hand', side)[0];
      if (h !== undefined) map[`${side}Hand`] = h;
    }
    const clav = clavicles.find((c) => ua === undefined || isAncestor(c, ua));
    if (clav !== undefined) map[`${side}Shoulder`] = clav;

    // Legs. "Leg" means shin next to "UpLeg/Thigh", thigh next to "Shin/Knee".
    let upperLegs = find('upperLeg', side);
    let lowerLegs = find('lowerLeg', side);
    const plain = find('leg', side);
    if (upperLegs.length) lowerLegs = [...lowerLegs, ...plain];
    else upperLegs = [...find('sidedHip', side), ...plain];
    const [ul, ll, foot] = chain(upperLegs, lowerLegs, find('foot', side));
    if (ul !== undefined) map[`${side}UpperLeg`] = ul;
    if (ll !== undefined) map[`${side}LowerLeg`] = ll;
    const f = foot ?? find('foot', side)[0]; // feet may be detached IK bones
    if (f !== undefined) map[`${side}Foot`] = f;
    if (f !== undefined) {
      const toe = find('toes', side).find((t) => isAncestor(f, t));
      if (toe !== undefined) map[`${side}Toes`] = toe;
    }

    // Fingers, ordered by depth below the hand.
    const h = map[`${side}Hand`];
    if (h !== undefined) {
      for (const finger of FINGERS) {
        let joints = list.filter((p) => p.part === finger && p.side === side && isAncestor(h, p.i));
        if (finger !== 'Thumb') joints = joints.filter((p) => !/metacarpal|carpal|meta$/.test(p.key));
        joints.sort((a, b) => depth[a.i] - depth[b.i] || (a.index ?? 0) - (b.index ?? 0));
        joints.slice(0, 3).forEach((p, k) => { map[`${side}${finger}${k + 1}`] = p.i; });
      }
    }
  }

  const namedHips = list.filter((p) => p.part === 'hips').sort(rank).map((p) => p.i);
  const spineNamed = list.filter((p) => p.part === 'spine').sort(rank).map((p) => p.i);
  const heads = list.filter((p) => p.part === 'head').sort(rank).map((p) => p.i);
  const necks = list.filter((p) => p.part === 'neck').sort(rank).map((p) => p.i);
  const legL = map.leftUpperLeg;
  const legR = map.rightUpperLeg;
  let hips;
  if (legL !== undefined && legR !== undefined) {
    let joint = lca(legL, legR);
    const upper = spineNamed[0] ?? heads[0];
    if (upper !== undefined) joint = lca(joint, upper);
    while (joint >= 0 && !cand[joint]) joint = nodes[joint].parent;
    hips = namedHips.find((h) => h === joint || (isAncestor(h, joint) && depth[joint] - depth[h] <= 2)) ?? joint;
  } else {
    hips = namedHips[0];
  }
  if (hips !== undefined && hips >= 0) map.hips = hips;
  if (heads.length) map.head = heads[0];
  assignTorso(nodes, tree, map, spineNamed, necks);
  return map;
}

/** Spine and neck follow from the path between hips, arms and head. */
function assignTorso(nodes, tree, map, spineNamed = [], necks = []) {
  const { cand, lca, isAncestor } = tree;
  const { hips, leftUpperArm: la, rightUpperArm: ra, head } = map;
  if (hips === undefined) return;
  let top = -1;
  if (la !== undefined && ra !== undefined) top = lca(la, ra);
  if (head !== undefined) top = top >= 0 ? lca(top, head) : nodes[head].parent;
  if (top < 0 && spineNamed.length) top = spineNamed[spineNamed.length - 1];
  if (top < 0 || !isAncestor(hips, top)) return;
  const path = [];
  for (let n = top; n >= 0 && n !== hips; n = nodes[n].parent) {
    if (cand[n] && n !== head && !necks.includes(n)) path.unshift(n);
  }
  if (path.length) {
    map.spine = path[0];
    if (path.length === 2) map.chest = path[1];
    if (path.length >= 3) {
      map.chest = path[Math.floor(path.length / 2)];
      map.upperChest = path[path.length - 1];
    }
  }
  if (head !== undefined) {
    const between = [];
    for (let n = nodes[head].parent; n >= 0 && n !== top; n = nodes[n].parent) if (cand[n]) between.unshift(n);
    const neck = necks.find((n) => isAncestor(n, head)) ?? between[0];
    if (neck !== undefined && neck !== top) map.neck = neck;
  }
}

/** Infers bones from the geometry of the skeleton (assumes Y is up). */
function mapByShape(nodes, tree) {
  const { cand, children } = tree;
  const roots = nodes.map((_, i) => i).filter((i) => cand[i]);
  if (roots.length < 8) return {};
  const pos = (i) => nodes[i].worldPosition;
  const ys = roots.map((i) => pos(i).y);
  const height = Math.max(...ys) - Math.min(...ys);
  if (!(height > 0)) return {};

  const reach = new Map();
  const visit = (i) => {
    const r = { min: pos(i).y, max: pos(i).y, count: 1, far: i };
    for (const c of children[i]) {
      const cr = visit(c);
      r.min = Math.min(r.min, cr.min);
      r.max = Math.max(r.max, cr.max);
      r.count += cr.count;
    }
    reach.set(i, r);
    return r;
  };
  roots.filter((i) => tree.parent[i] < 0 || !cand[tree.parent[i]]).forEach(visit);

  // Hips: has two branches going far down and one going up.
  let hips = -1;
  let best = -Infinity;
  for (const i of roots) {
    const kids = children[i];
    const down = kids.filter((c) => pos(i).y - reach.get(c).min > 0.3 * height).sort((a, b) => reach.get(a).min - reach.get(b).min);
    const up = kids.filter((c) => reach.get(c).max - pos(i).y > 0.2 * height);
    if (down.length >= 2 && up.length >= 1) {
      const score = reach.get(i).count - Math.abs(pos(i).y - (Math.min(...ys) + 0.5 * height)) / height * 100;
      if (score > best) { best = score; hips = i; }
    }
  }
  if (hips < 0) return {};
  const map = { hips };

  const follow = (start, score) => {
    const chain = [start];
    let n = start;
    while (children[n].length) {
      n = children[n].reduce((a, b) => (score(b) > score(a) ? b : a));
      chain.push(n);
      if (chain.length > 12) break;
    }
    return chain;
  };

  const legs = children[hips].filter((c) => pos(hips).y - reach.get(c).min > 0.3 * height)
    .sort((a, b) => reach.get(a).min - reach.get(b).min).slice(0, 2);
  const spineStart = children[hips].filter((c) => !legs.includes(c))
    .sort((a, b) => reach.get(b).max - reach.get(a).max)[0];

  // Facing direction from the toes (or feet); +Z if unknown.
  const legChains = legs.map((l) => follow(l, (c) => -reach.get(c).min));
  const limbsOf = (chain) => {
    const lengths = chain.slice(1).map((c, k) => ({ k, len: pos(c).distanceTo(pos(chain[k])) }));
    const two = lengths.sort((a, b) => b.len - a.len).slice(0, 2).map((x) => x.k).sort((a, b) => a - b);
    if (two.length < 2) return null;
    return [chain[two[0]], chain[two[1]], chain[two[1] + 1], chain[two[1] + 2]];
  };
  const legLimbs = legChains.map(limbsOf).filter(Boolean);
  let forward = 0;
  for (const [, , foot, toe] of legLimbs) if (toe !== undefined) forward += pos(toe).z - pos(foot).z;
  const facing = forward < 0 ? -1 : 1;
  const isLeft = (i) => (pos(i).x - pos(hips).x) * facing > 0;

  for (const [ul, ll, foot, toe] of legLimbs) {
    const side = isLeft(foot) ? 'left' : 'right';
    map[`${side}UpperLeg`] = ul;
    map[`${side}LowerLeg`] = ll;
    map[`${side}Foot`] = foot;
    if (toe !== undefined) map[`${side}Toes`] = toe;
  }

  if (spineStart === undefined) return map;
  // Climb until the arms branch off.
  let chest = spineStart;
  const lateral = (c) => {
    let m = 0;
    const walk = (i) => { m = Math.max(m, Math.abs(pos(i).x - pos(hips).x)); children[i].forEach(walk); };
    walk(c);
    return m;
  };
  for (let guard = 0; guard < 10; guard++) {
    const branches = children[chest].filter((c) => reach.get(c).count > 1 || lateral(c) > 0.15 * height);
    if (branches.filter((c) => lateral(c) > 0.2 * height).length >= 2) break;
    const next = children[chest].sort((a, b) => reach.get(b).count - reach.get(a).count)[0];
    if (next === undefined) return map;
    chest = next;
  }
  const arms = children[chest].filter((c) => lateral(c) > 0.2 * height).sort((a, b) => lateral(b) - lateral(a)).slice(0, 2);
  const up = children[chest].filter((c) => !arms.includes(c)).sort((a, b) => reach.get(b).max - reach.get(a).max)[0];

  for (const arm of arms) {
    const chain = [arm];
    let n = arm;
    while (children[n].length && children[n].length < 3 && chain.length < 8) {
      n = children[n].reduce((a, b) => (lateral(b) > lateral(a) ? b : a));
      chain.push(n);
    }
    let parts;
    if (children[n].length >= 3 && chain.length >= 3) {
      parts = { hand: n, lower: chain[chain.length - 2], upper: chain[chain.length - 3], clav: chain[chain.length - 4] };
    } else {
      const limbs = limbsOf(chain);
      if (!limbs) continue;
      const [ua, la, hand] = limbs;
      parts = { upper: ua, lower: la, hand, clav: chain[chain.indexOf(ua) - 1] };
    }
    const side = isLeft(parts.hand ?? parts.lower) ? 'left' : 'right';
    map[`${side}UpperArm`] = parts.upper;
    map[`${side}LowerArm`] = parts.lower;
    if (parts.hand !== undefined) map[`${side}Hand`] = parts.hand;
    if (parts.clav !== undefined) map[`${side}Shoulder`] = parts.clav;
    if (parts.hand !== undefined) mapFingersByShape(nodes, tree, map, side, parts.hand, facing);
  }

  if (up !== undefined) {
    const chain = follow(up, (c) => reach.get(c).max);
    map.neck = chain[0];
    map.head = chain[Math.min(1, chain.length - 1)];
    if (map.head === map.neck) delete map.neck;
  }
  assignTorso(nodes, tree, map);
  return map;
}

function mapFingersByShape(nodes, tree, map, side, hand, facing) {
  const { children } = tree;
  const roots = children[hand].filter((c) => children[c].length >= 1);
  if (roots.length < 4) return;
  const offset = (i) => nodes[i].worldPosition.distanceTo(nodes[hand].worldPosition);
  const thumb = roots.reduce((a, b) => (offset(b) < offset(a) ? b : a));
  const others = roots.filter((r) => r !== thumb)
    .sort((a, b) => (nodes[b].worldPosition.z - nodes[a].worldPosition.z) * facing);
  const assign = (finger, start) => {
    let n = start;
    for (let k = 1; k <= 3 && n !== undefined; k++) {
      map[`${side}${finger}${k}`] = n;
      n = children[n][0];
    }
  };
  assign('Thumb', thumb);
  ['Index', 'Middle', 'Ring', 'Little'].forEach((f, k) => others[k] !== undefined && assign(f, others[k]));
}

/**
 * @param nodes rest-pose snapshot from describeSkeleton()
 * @param explicit optional {bone: nodeIndex} (VRM or a user override)
 */
export function mapSkeleton(nodes, explicit = null) {
  const tree = buildTree(nodes);
  const named = mapByName(nodes, tree);
  const sources = [];
  let map = named;
  if (explicit && Object.keys(explicit).length) {
    map = { ...named, ...explicit };
    sources.push('VRM humanoid');
  } else if (Object.keys(named).length) {
    sources.push('bone names');
  }
  const missing = REQUIRED_BONES.filter((b) => map[b] === undefined);
  if (missing.length) {
    const shaped = mapByShape(nodes, tree);
    const core = REQUIRED_BONES.filter((b) => named[b] !== undefined).length;
    let merged;
    if (core < 4) {
      merged = { ...shaped, ...(explicit ?? {}) };
      sources.splice(0, sources.length, ...(explicit ? ['VRM humanoid'] : []), 'skeleton shape');
    } else {
      const used = new Set(Object.values(map));
      merged = { ...map };
      for (const [bone, node] of Object.entries(shaped)) {
        if (merged[bone] === undefined && !used.has(node)) { merged[bone] = node; used.add(node); }
      }
      if (Object.keys(merged).length > Object.keys(map).length) sources.push('skeleton shape');
    }
    map = merged;
  }
  return {
    map,
    source: sources.join(' + ') || 'none',
    missing: REQUIRED_BONES.filter((b) => map[b] === undefined),
  };
}
