# video-to-animation

Animate a 3D character from a video of an actor, entirely on your own computer.

Drop in a model and a video. The app follows the actor's body (and optionally
fingers and face), moves your character the same way, and lets you download the
result as an animated `.glb`, a `.bvh` motion file or a video. Nothing is
uploaded anywhere.

This is a working first version. To carry on developing it, see
[Where to continue from](#where-to-continue-from).

## Start it

You need [Node.js](https://nodejs.org) 18 or newer, or Python 3. There is nothing
to install and no internet connection is needed: the 3D library and the tracking
models are part of the repository (about 74 MB).

```sh
git clone https://github.com/Nischith7102005/video-to-animation.git
cd video-to-animation
./start.sh        # macOS / Linux (on macOS you can also double-click start.command)
start.bat         # Windows (or double-click it)
```

Your browser opens at <http://localhost:8080> (the next free port is used if that
one is taken). Options: `--port 9000`, `--no-open`, and `--host 0.0.0.0` to
reach it from other devices on your network.

Use a current Chrome or Edge. It has been tested in Chromium; Firefox and Safari
have not been tried.

## Use it

**From video** follows an actor in a clip you already have. **Live camera** does
the same with your webcam, in real time: press *Start camera* and the character
on the right copies you as you move (no recording, nothing to download). The
camera only works on `http://localhost` or `https://`, and the browser asks for
permission the first time.

1. **3D model** – `.glb`, `.gltf`, `.vrm`, `.fbx`, `.obj`, `.stl`, or a `.zip`
   with the model and its textures. Or start with the built-in mannequin.
   - Rigged humanoids give the best results. Bones are matched automatically;
     fix any mistakes under *Bone mapping*.
   - A model without a skeleton gets one generated (best in a T or A pose). Use
     the *Turn* buttons if it stands the wrong way.
   - A head with facial blendshapes (ARKit names) is animated as a head.
   - The model can be swapped at any time, including while the camera is
     running.
2. **Video** – one person, whole body in view, steady camera and even light work
   best. If several people are in it, click the one to follow. *Start here* and
   *End here* trim it.
3. **Animate** – the quality is chosen for your computer. Tick *Fingers* or
   *Face* to capture those too. Head orientation is tracked separately, so
   turning and neck motion work even when *Face* expressions are off.
4. **Adjust** – smoothing, turning, mirroring, moving across the floor, keeping
   feet on the ground, stopping foot sliding, and correcting camera tilt.
   *Stabilize head turning* removes isolated neck flips without flattening a
   sustained turn. *Anatomical limits & prevent body clipping* limits impossible
   elbow/knee bending and keeps hands and feet outside the torso. These apply
   instantly, without tracking again.
5. **Download**
   - *Animated model (.glb)* – your model with the animation, for Blender, Unity,
     Unreal, Godot, three.js and others.
   - *Motion capture (.bvh)* – just the movement.
   - *Preview video* – MP4 or WebM, depending on the browser.

In live mode the character stays where it is (it does not walk across the
floor), so *Move across the floor*, *Keep feet on the ground* and *Stop feet from
sliding* do not apply. *Smoothing*, *Turn*, *Mirror* and *Correct camera tilt*
do. The status line under *Start camera* says whether a person is being
followed, so a still character is never a guess.

## Speed and quality

The app looks at your graphics card, processor and memory and picks a tier. You
can choose another one before pressing *Animate*.

| Quality | Body model | Video processed at | Fingers | Face | Picked automatically when |
|---|---|---|---|---|---|
| Fast | lite | 640 px, 20 fps | off | off | no graphics acceleration, or a weak machine |
| Balanced | full | 960 px, 30 fps | with a GPU | off | integrated graphics, small graphics cards (under 3 GB), or 8+ cores without a GPU |
| High | heavy | 1280 px, 30 fps | on | on | dedicated graphics card, Apple silicon |
| Ultra | heavy | 1920 px, 60 fps | on | on | 8 GB+ graphics card, or Apple silicon with 10+ cores |

The face landmarker also supplies head orientation when a face is visible, even
when the *Face* expression option is off. This improves turning accuracy but adds
some processing time on CPU-only machines. Cropped/small-actor tracking keeps
MediaPipe's temporal video mode enabled rather than detecting each crop alone.

For scale: on a 2-core machine with no GPU, a 13-second full-body clip took about
20 seconds on Fast and about a minute on High. GPU speed has not been measured.

If your computer has a dedicated graphics card but the browser is not using it,
the app says so; switch the browser to *High performance* in your system's
graphics settings.

## What to expect

- Motion is estimated from a single camera. Movement towards or away from the
  camera, and limbs hidden behind the body, are the least accurate.
- One actor is followed. Other people are ignored, even while the actor is out of
  sight.
- A small, fast or upside-down actor (a backflip, for example) can be lost for a
  while. Those gaps are filled in, or the character relaxes until the actor is
  found again.
- Legs that are out of the frame stay standing.
- Fingers need the hands to be visible and reasonably large in the video.
- Head tracking is most reliable when the face is visible; if it is turned away,
  the app falls back to the body landmarks and relaxes uncertain neck motion.
- Anatomical limits are a safety net for noisy single-camera depth, not a
  substitute for a clear, full-body recording.
- Generated skeletons are estimates and only make sense for person-like shapes.
- Hair and cloth physics (VRM spring bones) are not simulated.

## Privacy

Everything runs in your browser. The small local server only serves the app's
files and tells it what hardware you have. It also sends a Content Security
Policy that stops the page from connecting anywhere else (this includes the usage
statistics the MediaPipe library would otherwise send to Google).

## Development

```sh
npm test                           # unit tests (Node.js, no packages needed)
node scripts/vendor.mjs --verify   # check the bundled third-party files
node scripts/vendor.mjs            # download them again (needs internet)
```

| Folder | Contents |
|---|---|
| `public/js/tracking` | video decoding, pose / hand / face detection, following the actor |
| `public/js/motion` | cleaning up the detections into smooth motion |
| `public/js/rig` | bone matching, anatomical limits, collision handling and retargeting onto the model |
| `public/js/model` | loading models, generating skeletons, facial expressions |
| `public/js/export` | `.glb`, `.bvh` and video export |
| `public/vendor` | third-party code and models (generated by `scripts/vendor.mjs`) |
| `server` | the local web server (Node.js and Python versions) |

## Where to continue from

**Where it stands (24 December 2026).** The whole path works: load a model and a
video, track, adjust and download, and the live camera drives the same model in
real time. It has been exercised in headless Chromium on a 2-core Linux machine
without a GPU, using rigged, VRM, FBX and unrigged test models, and with a
recorded clip played back as a fake webcam. `npm test` covers retargeting, motion
cleanup, actor picking, skeleton generation, live posing and export. The browser
checks were throwaway scripts with test videos that are not in the repository.

**Not yet tried**

- A real webcam (the live mode was checked with a fake camera device), and a
  real GPU. That code path only ran on software emulation, so timings and the
  High / Ultra tiers need checking on real hardware, as does how smooth the
  exported preview video is.
- `start.bat` on Windows, the launchers on macOS, and Firefox or Safari.
- The model files against Google's download server (see the note in
  `scripts/vendor.mjs`). The official address has the form
  `https://storage.googleapis.com/mediapipe-models/<task>/<name>/float16/1/<name>.task`.

**Next steps, most useful first**

1. Small, fast or airborne actors (`public/js/tracking/actor.js`, `worker.js`).
   On a clip of a backflip with a second person walking past, *Balanced* loses
   the flipping actor and only briefly finds him again, and *High* never does.
   *High* also gets the first two frames wrong.
2. On the VRM test model, the arms looked a little lower than the actor's. This
   needs a side-by-side check of arm retargeting (`public/js/rig/retarget.js`).
3. If a model decoder crashes, the app can stay on "Loading the model…" forever.
   It should time out with an error (`public/js/app.js`,
   `public/js/model/loader.js`).
4. Matching bones by skeleton shape, used when names are meaningless, fails on
   unusual rigs such as three.js's RobotExpressive with its names removed
   (`public/js/rig/mapping.js`).
5. Simulate VRM spring bones so that hair and clothes move.
6. Add browser end-to-end tests (for example with Playwright) to the repository.

## Third-party software

- [three.js](https://github.com/mrdoob/three.js) (MIT), including the fflate and
  meshoptimizer (MIT), Draco and Basis Universal (Apache-2.0) decoders
- [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)
  (Apache-2.0) and Google's pose, hand and face models, taken from the npm
  packages listed in `scripts/vendor.mjs`
