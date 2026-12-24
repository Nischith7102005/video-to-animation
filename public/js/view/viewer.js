// The 3D preview.
import * as THREE from '../../vendor/three/core/three.module.js';
import { OrbitControls } from '../../vendor/three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from '../../vendor/three/addons/environments/RoomEnvironment.js';
import { applyRestPose } from '../rig/skeleton.js';

const HEIGHT = 1.7; // every model is displayed as if it were this tall

export class Viewer {
  constructor(container) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.canvas = this.renderer.domElement;
    container.append(this.canvas);
    this.container = container;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x161a22);
    this.scene.fog = new THREE.Fog(0x161a22, 14, 40);
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.05, 200);
    this.camera.position.set(0, 1.2, 4.2);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.target.set(0, 0.9, 0);
    this.controls.enableDamping = true;
    // Only redraw when something changed: idle drawing would steal time from
    // tracking on computers without a fast GPU.
    this.dirty = true;
    this.time = -1;
    this.controls.addEventListener('change', () => { this.dirty = true; });

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.5;
    this.scene.add(new THREE.HemisphereLight(0xdfe6ff, 0x3a3f4b, 1.1));
    this.sun = new THREE.DirectionalLight(0xffffff, 1.8);
    this.sun.position.set(2, 5, 3);
    Object.assign(this.sun.shadow.camera, { left: -3, right: 3, top: 3, bottom: -3, far: 20 });
    this.sun.shadow.bias = -0.0005;
    this.scene.add(this.sun, this.sun.target);

    const grid = new THREE.GridHelper(60, 120, 0x39415a, 0x272d3c);
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShadowMaterial({ opacity: 0.35 }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.floor.position.y = -0.001;
    this.scene.add(grid, this.floor);

    this.stage = new THREE.Group();
    this.scene.add(this.stage);
    this.follow = true;
    this.lift = 0; // how far the view has risen to keep a jump in the picture
    this.capturing = false;
    this.quality = { pixelRatio: 1, shadows: false, shadowMap: 1024 };
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  setQuality(quality) {
    this.quality = quality;
    this.renderer.shadowMap.enabled = quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.sun.castShadow = quality.shadows;
    this.sun.shadow.mapSize.setScalar(quality.shadowMap);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
    this.dirty = true;
    this.scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => { m.needsUpdate = true; }); });
    this.resize();
  }

  resize() {
    if (this.capturing) return;
    const width = this.container.clientWidth || 640;
    const height = this.container.clientHeight || 360;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.quality.pixelRatio));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  /** Temporarily renders at an exact size for video export. */
  beginCapture(width, height) {
    this.capturing = true;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    return () => { this.capturing = false; this.resize(); };
  }

  setModel(model) {
    this.clearAnimation();
    this.stage.clear();
    this.skeletonHelper?.dispose();
    this.model = model;
    const root = model.root;
    applyRestPose(model.skeleton.nodes);

    // Present every model upright, facing the camera, 1.7 m tall on the floor.
    const turn = new THREE.Group();
    const size = new THREE.Group();
    turn.add(root);
    size.add(turn);
    if (model.rig) {
      const forward = model.rig.forward.clone().setY(0).normalize();
      turn.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-forward.x, forward.z));
    }
    size.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(turn, true);
    const extent = box.getSize(new THREE.Vector3());
    const scale = HEIGHT / Math.max(extent.y, extent.x * 0.5, extent.z * 0.5, 1e-6);
    const center = box.getCenter(new THREE.Vector3());
    size.scale.setScalar(scale);
    size.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
    this.stage.add(size);
    this.stage.updateMatrixWorld(true);

    this.hips = model.rig ? model.skeleton.nodes[model.rig.map.hips].object : null;
    this.hipsHome = this.hips?.getWorldPosition(new THREE.Vector3()) ?? null;
    this.skeletonHelper = new THREE.SkeletonHelper(root);
    this.skeletonHelper.visible = this.showBones ?? false;
    this.stage.add(this.skeletonHelper);
    this.resetCamera();
  }

  resetCamera() {
    this.lift = 0;
    this.controls.target.set(0, 0.92, 0);
    this.camera.position.set(0.6, 1.25, 4.3);
    this.sun.position.set(2, 5, 3);
    this.sun.target.position.set(0, 0, 0);
    this.controls.update();
    this.dirty = true;
  }

  /** Puts the model back into its rest pose (after live tracking, for example). */
  resetPose() {
    if (!this.model) return;
    applyRestPose(this.model.skeleton.nodes);
    this.dirty = true;
  }

  setSkeletonVisible(visible) {
    this.showBones = visible;
    this.dirty = true;
    if (this.skeletonHelper) this.skeletonHelper.visible = visible;
  }

  setAnimation(clip) {
    this.clearAnimation();
    this.mixer = new THREE.AnimationMixer(this.model.root);
    this.mixer.clipAction(clip).play();
    this.duration = clip.duration;
    this.time = -1;
    this.dirty = true;
  }

  clearAnimation() {
    if (!this.mixer) return;
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.mixer.getRoot());
    this.mixer = null;
    if (this.model) applyRestPose(this.model.skeleton.nodes);
    this.dirty = true;
  }

  setTime(time) {
    if (!this.mixer) return;
    // stay just short of the end so the looping action doesn't wrap to frame 0
    const clamped = Math.min(Math.max(time, 0), Math.max(this.duration - 1e-5, 0));
    if (clamped === this.time) return;
    this.time = clamped;
    this.mixer.setTime(clamped);
    this.dirty = true;
  }

  render() {
    if (this.follow && this.hips) {
      this.stage.updateMatrixWorld(true);
      const now = this.hips.getWorldPosition(new THREE.Vector3());
      const dx = now.x - this.hipsHome.x - this.controls.target.x;
      const dz = now.z - this.hipsHome.z - this.controls.target.z;
      if (Math.abs(dx) + Math.abs(dz) > 0.002) {
        this.controls.target.x += dx * 0.12;
        this.controls.target.z += dz * 0.12;
        this.camera.position.x += dx * 0.12;
        this.camera.position.z += dz * 0.12;
        this.sun.position.x = this.controls.target.x + 2;
        this.sun.position.z = this.controls.target.z + 3;
        this.sun.target.position.set(this.controls.target.x, 0, this.controls.target.z);
        this.dirty = true;
      }
      const rise = Math.max(0, now.y - this.hipsHome.y - 0.35) - this.lift;
      if (Math.abs(rise) > 0.002) {
        this.lift += rise * 0.12;
        this.controls.target.y += rise * 0.12;
        this.camera.position.y += rise * 0.12;
        this.dirty = true;
      }
    }
    this.controls.update();
    if (!this.dirty && !this.capturing) return;
    this.dirty = false;
    this.renderer.render(this.scene, this.camera);
  }
}
