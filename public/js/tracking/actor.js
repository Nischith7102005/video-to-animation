// Chooses and follows one person when several are visible.
// Landmarks are flat arrays [x, y, z, visibility] * 33 in normalised image space.

export function boxOf(landmarks) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, vis = 0, n = 0;
  for (let i = 0; i < landmarks.length; i += 4) {
    vis += landmarks[i + 3];
    if (landmarks[i + 3] < 0.3) continue;
    n++;
    x0 = Math.min(x0, landmarks[i]);
    x1 = Math.max(x1, landmarks[i]);
    y0 = Math.min(y0, landmarks[i + 1]);
    y1 = Math.max(y1, landmarks[i + 1]);
  }
  if (n < 4) {
    for (let i = 0; i < landmarks.length; i += 4) {
      x0 = Math.min(x0, landmarks[i]);
      x1 = Math.max(x1, landmarks[i]);
      y0 = Math.min(y0, landmarks[i + 1]);
      y1 = Math.max(y1, landmarks[i + 1]);
    }
  }
  return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0, score: vis / (landmarks.length / 4) };
}

/**
 * A close-up of a hand can look like a whole, tiny person to the pose model,
 * with high visibility for head and hips. Such a detection is small, unsure
 * about some joints, and lies within a detected hand, which no real person does.
 * @param hands boxes {x0, y0, x1, y1} of hands seen in the full frame
 */
export function isHandIllusion(norm, hands) {
  const p = boxOf(norm);
  return isDoubtful(norm) && hands.some((h) => {
    const pad = 0.1 * Math.max(h.x1 - h.x0, h.y1 - h.y0);
    const w = Math.min(p.x1, h.x1 + pad) - Math.max(p.x0, h.x0 - pad);
    const t = Math.min(p.y1, h.y1 + pad) - Math.max(p.y0, h.y0 - pad);
    return w > 0 && t > 0 && w * t > 0.7 * p.w * p.h;
  });
}

/** Small in the picture and not confident about every joint that is in it. */
export function isDoubtful(norm) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < norm.length; i += 4) {
    if (norm[i] < 0 || norm[i] > 1 || norm[i + 1] < 0 || norm[i + 1] > 1) continue;
    sum += norm[i + 3];
    count++;
  }
  return boxOf(norm).h < 0.5 && sum < 0.85 * count;
}

function toLab(r, g, b) {
  const R = (r / 255) ** 2.2;
  const G = (g / 255) ** 2.2;
  const B = (b / 255) ** 2.2;
  const x = Math.cbrt((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95);
  const y = Math.cbrt(0.2126 * R + 0.7152 * G + 0.0722 * B);
  const z = Math.cbrt((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.089);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/**
 * How a person is coloured: the median colour (CIELAB) of the torso and of the
 * legs, sampled along the skeleton so it works in any posture.
 * @param pixels ImageData of `region`
 * @param region the part of the frame it shows, {x, y, w, h} normalised
 */
export function lookOf({ data, width, height }, norm, region) {
  const seen = (i) => norm[i * 4 + 3] > 0.5;
  const at = (i) => ({ x: norm[i * 4], y: norm[i * 4 + 1] });
  const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const median = (points) => {
    const samples = [];
    for (const p of points) {
      const x = Math.floor(((p.x - region.x) / region.w) * width);
      const y = Math.floor(((p.y - region.y) / region.h) * height);
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const o = (y * width + x) * 4;
      samples.push(toLab(data[o], data[o + 1], data[o + 2]));
    }
    if (samples.length < 4) return null;
    return [0, 1, 2].map((c) => samples.map((v) => v[c]).sort((a, b) => a - b)[samples.length >> 1]);
  };
  const torso = [];
  if ([11, 12, 23, 24].every(seen)) {
    for (const u of [0.25, 0.4, 0.5, 0.6, 0.75]) {
      for (const v of [0.2, 0.35, 0.5, 0.65, 0.8]) torso.push(mix(mix(at(11), at(12), u), mix(at(23), at(24), u), v));
    }
  }
  const legs = [];
  for (const [a, b] of [[23, 25], [24, 26], [25, 27], [26, 28]]) {
    if (seen(a) && seen(b)) for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) legs.push(mix(at(a), at(b), t));
  }
  return { torso: median(torso), legs: median(legs) };
}

/** 0 (same colouring) .. 1, or null when there is nothing to compare. */
export function lookDistance(a, b) {
  let total = 0;
  let weights = 0;
  for (const [part, weight] of [['torso', 2], ['legs', 1]]) {
    const p = a?.[part];
    const q = b?.[part];
    if (!p || !q) continue;
    // lightness changes with the light, so it counts for little
    total += weight * Math.hypot((p[0] - q[0]) * 0.25, p[1] - q[1], p[2] - q[2]);
    weights += weight;
  }
  return weights ? Math.min(1, total / weights / 20) : null;
}

const blend = (old, look, t) => {
  if (!old) return look && { ...look };
  const out = { ...old };
  for (const part of ['torso', 'legs']) {
    if (look?.[part]) out[part] = old[part]?.map((v, i) => v + (look[part][i] - v) * t) ?? look[part];
  }
  return out;
};

/**
 * The detector sometimes reports one person twice, a fragment of them as
 * somebody else, or one box spanning two people. Returns the detections worth
 * keeping, the confident and complete ones first.
 * @param people [{norm}] as detected
 */
export function withoutDuplicates(people) {
  const boxes = new Map(people.map((person) => [person, boxOf(person.norm)]));
  const rank = (person) => boxes.get(person).score * Math.sqrt(boxes.get(person).w * boxes.get(person).h);
  const kept = [];
  for (const person of [...people].sort((a, b) => rank(b) - rank(a))) {
    const q = boxes.get(person);
    const twin = kept.some((other) => {
      const p = boxes.get(other);
      const w = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0);
      const h = Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0);
      const small = Math.min(p.w * p.h, q.w * q.h);
      if (w <= 0 || h <= 0 || w * h < 0.6 * small) return false;
      // one inside a much bigger one, or two boxes around the same spot
      return small < 0.6 * Math.max(p.w * p.h, q.w * q.h) || Math.hypot(p.cx - q.cx, p.cy - q.cy) < 0.3 * Math.max(p.h, q.h);
    });
    if (!twin) kept.push(person);
  }
  return kept;
}

/**
 * Follows the chosen person. Everyone else is followed too, so that when the
 * actor is briefly undetected (a fast flip, someone in front) a passer-by is
 * recognised as the passer-by and not mistaken for the actor.
 */
export class ActorTracker {
  /**
   * @param aspect image width / height
   * @param hint optional {x, y} (normalised) picked by the user
   * @param options.several other people appear in this video
   * @param options.look colouring of the actor, if already known
   */
  constructor(aspect = 1, hint = null, { several = false, look = null } = {}) {
    this.aspect = aspect;
    this.hint = hint;
    this.several = several;
    this.look = look;
    this.box = null;
    this.size = 0; // typical apparent height
    this.velocity = { x: 0, y: 0 };
    this.lost = 0;
    this.others = [];
  }

  /** Where the actor (or another tracked person) is expected in the next frame. */
  predicted(track = this) {
    if (!track.box) return null;
    const k = track.lost > 3 ? 0 : 1 + track.lost;
    return { ...track.box, cx: track.box.cx + track.velocity.x * k, cy: track.box.cy + track.velocity.y * k };
  }

  #initial(boxes) {
    if (this.hint) {
      const { x, y } = this.hint;
      const inside = boxes.map((b, i) => ({ b, i }))
        .filter(({ b }) => x >= b.x0 - 0.02 && x <= b.x1 + 0.02 && y >= b.y0 - 0.05 && y <= b.y1 + 0.02)
        .sort((a, b) => a.b.w * a.b.h - b.b.w * b.b.h);
      if (inside.length) return inside[0].i;
      const d = (b) => Math.hypot((b.cx - x) * this.aspect, b.cy - y);
      return boxes.reduce((best, b, i) => (d(b) < d(boxes[best]) ? i : best), 0);
    }
    // Most prominent: big, well visible, near the middle.
    const rank = (b) => b.h * (0.4 + b.score) * (1.3 - Math.abs(b.cx - 0.5));
    return boxes.reduce((best, b, i) => (rank(b) > rank(boxes[best]) ? i : best), 0);
  }

  /**
   * People don't abruptly grow or shrink much (crouching halves them at most).
   * A box that does is a misdetection, e.g. one spanning two people.
   */
  #plausible(track, box) {
    return !this.several || (box.h < track.size * 1.7 && box.h > track.size / 2.2);
  }

  /** How badly detection `box` fits `track`, or null if it can't be them. */
  #cost(track, box, look) {
    if (!this.#plausible(track, box)) return null;
    const p = this.predicted(track);
    const size = Math.max(track.size, 0.08);
    const distance = Math.hypot((box.cx - p.cx) * this.aspect, box.cy - p.cy) / size;
    const spatial = distance + 0.6 * Math.abs(Math.log(Math.max(box.h, 1e-3) / size));
    // The longer someone has been gone, the less we trust the last position.
    // With company there is a limit, so that not just anybody will do.
    const reach = 1.1 + Math.min(track.lost, this.several ? 8 : Infinity) * 0.12;
    const unlike = lookDistance(track.look, look);
    if (spatial > reach || unlike > 0.75) return null;
    return spatial + 1.5 * (unlike ?? 0.3);
  }

  #update(track, box, look) {
    if (track.box && track.lost === 0) {
      track.velocity.x = 0.6 * track.velocity.x + 0.4 * (box.cx - track.box.cx);
      track.velocity.y = 0.6 * track.velocity.y + 0.4 * (box.cy - track.box.cy);
    } else {
      track.velocity.x = track.velocity.y = 0;
    }
    // follow slow changes of light without drifting onto someone else
    if (!track.look || (track.lost === 0 && lookDistance(track.look, look) < 0.35)) track.look = blend(track.look, look, 0.05);
    track.box = box;
    // quick to grow (standing up from a crouch), slow to shrink
    track.size = track.size ? track.size + (box.h - track.size) * (box.h > track.size ? 0.3 : 0.03) : box.h;
    track.lost = 0;
  }

  /**
   * @param people landmarks of everyone in the frame
   * @param looks optional lookOf() of each of them
   * @returns index of the actor among `people`, or -1 if not present.
   */
  pick(people, looks = null) {
    const boxes = people.map(boxOf);
    this.several ||= boxes.length > 1;
    const owner = new Array(boxes.length).fill(null);
    let index = -1;

    if (!this.box) {
      this.size = 0;
      if (boxes.length) {
        index = this.#initial(boxes);
        owner[index] = this;
      }
    } else {
      const pairs = [];
      for (const track of [this, ...this.others]) {
        boxes.forEach((box, i) => {
          const cost = this.#cost(track, box, looks?.[i]);
          if (cost === null) return;
          // whoever was seen a moment ago has the better claim; ties go to the actor
          const stale = Math.min(track.lost, 10) * 0.05;
          pairs.push({ cost: cost + stale + (track === this ? 0 : 0.05), track, i });
        });
      }
      const taken = new Set();
      for (const { track, i } of pairs.sort((a, b) => a.cost - b.cost)) {
        if (owner[i] || taken.has(track)) continue;
        owner[i] = track;
        taken.add(track);
        if (track === this) index = i;
      }
      // The actor may reappear anywhere: at once if unmistakably dressed the
      // same; after a long absence, if it isn't one of the tracked bystanders
      // and is not dressed very differently.
      if (index < 0 && this.lost > 0) {
        const long = this.lost > 30;
        let best = long ? 0.7 : 0.2;
        boxes.forEach((box, i) => {
          const unlike = lookDistance(this.look, looks?.[i]);
          const fits = this.#plausible(this, box) || (long && box.h > this.size / 3 && box.h < this.size * 2);
          if (!owner[i] && unlike !== null && unlike < best && fits) { best = unlike; index = i; }
        });
        if (index >= 0) owner[index] = this;
      }
    }

    for (const track of this.others) {
      if (!owner.includes(track)) track.lost++;
    }
    boxes.forEach((box, i) => {
      if (owner[i]) this.#update(owner[i], box, looks?.[i]);
      else if (this.several) {
        this.others.push({ box, size: box.h, velocity: { x: 0, y: 0 }, lost: 0, look: looks?.[i] ?? null });
      }
    });
    this.others = this.others.filter((track) => track.lost <= 45);
    if (index < 0) this.lost++;
    return index;
  }
}

/**
 * Square region (pixels, clipped to the image) around a normalised box, used to
 * zoom in on a small actor.
 */
export function cropAround(box, width, height, padding = 1.5) {
  const size = Math.max(box.w * width, box.h * height) * padding;
  const side = Math.min(Math.max(size, 96), Math.max(width, height));
  const w = Math.min(side, width);
  const h = Math.min(side, height);
  const x = Math.min(Math.max(box.cx * width - w / 2, 0), width - w);
  const y = Math.min(Math.max(box.cy * height - h / 2, 0), height - h);
  return { x: Math.floor(x), y: Math.floor(y), w: Math.floor(w), h: Math.floor(h) };
}
