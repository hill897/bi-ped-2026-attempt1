// Renderer, Z-up camera, orbit controls, inch grid, labels, and the transform gizmo.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1); // Newton's world is Z-up

// Sky colors (tropical dusk): darker looking down, lighter looking up,
// a faint coral glow along the horizon. Kept dim for comfortable long sessions.
export const SKY = { top: '#3b8590', horizon: '#18424b', bottom: '#071216', glow: '#ff7b5c' };

/** A dome that always surrounds the camera; its color depends only on view direction. */
function makeSky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false, toneMapped: false,
    uniforms: {
      top: { value: new THREE.Color(SKY.top) },
      horizon: { value: new THREE.Color(SKY.horizon) },
      bottom: { value: new THREE.Color(SKY.bottom) },
      glow: { value: new THREE.Color(SKY.glow) },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);            // the dome is never rotated: this is the world direction
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 top, horizon, bottom, glow;
      varying vec3 vDir;
      void main() {
        float h = normalize(vDir).z;             // Z is up: +1 straight up, -1 straight down
        vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.7)) : mix(horizon, bottom, pow(-h, 0.4));
        c += glow * exp(-abs(h) * 16.0) * 0.22; // thin warm band at the horizon
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), mat);
  sky.frustumCulled = false;
  sky.renderOrder = -1000; // drawn first, behind everything
  return sky;
}

export function createViewport(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setClearColor(SKY.bottom);
  renderer.toneMapping = THREE.NeutralToneMapping; // keeps the link colors' hue
  renderer.toneMappingExposure = 0.9;
  renderer.setPixelRatio(window.devicePixelRatio);
  container.appendChild(renderer.domElement);

  const labelRenderer = new CSS2DRenderer();
  Object.assign(labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  container.appendChild(labelRenderer.domElement);

  const scene = new THREE.Scene();
  // soft studio reflections so the prims look friendly rather than flat
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.3;

  const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 5000);
  camera.position.set(30, -40, 28);
  const sky = makeSky();
  scene.add(sky);

  scene.add(new THREE.HemisphereLight('#dcfff6', '#2a2f3a', 0.75));
  const sun = new THREE.DirectionalLight('#fff1de', 1.6);
  sun.position.set(0.5, -0.8, 1.2);
  scene.add(sun);
  const fill = new THREE.DirectionalLight('#c8f4ff', 0.45);
  fill.position.set(-1, 0.6, -0.4);
  scene.add(fill);

  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.15;
  orbit.target.set(0, 0, 4);
  // middle = pan, right = pan too: CAD-ish; left orbits
  orbit.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };

  // Grid in the XY plane (GridHelper is drawn in XZ, so tip it up).
  const gridRoot = new THREE.Group();
  scene.add(gridRoot);
  const axes = new THREE.AxesHelper(1);
  scene.add(axes);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ color: '#2f6f78', transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide }),
  );
  ground.renderOrder = -1;
  scene.add(ground);

  function setUnits(info) {
    gridRoot.clear();
    const ext = info.extent;
    const minor = new THREE.GridHelper(ext, Math.round(ext / info.grid), '#2c5862', '#2c5862');
    const major = new THREE.GridHelper(ext, Math.round(ext / info.major), '#3f8590', '#3f8590');
    for (const g of [minor, major]) {
      g.rotation.x = Math.PI / 2;
      g.material.transparent = true;
      g.material.opacity = g === minor ? 0.35 : 0.7;
      g.material.depthWrite = false;
      gridRoot.add(g);
    }
    axes.scale.setScalar(info.inch * 3);
    ground.scale.set(ext, ext, 1);
    camera.near = info.inch * 0.02;
    camera.far = ext * 20;
    camera.updateProjectionMatrix();
  }

  // Everything built from the doc goes in here; rebuilt on every change.
  const content = new THREE.Group();
  scene.add(content);
  const labels = new THREE.Group();
  scene.add(labels);

  // The gizmo drives an invisible proxy, never the meshes themselves (they are rebuilt).
  const proxy = new THREE.Object3D();
  scene.add(proxy);
  const gizmo = new TransformControls(camera, renderer.domElement);
  gizmo.setSize(0.85);
  scene.add(gizmo.getHelper());
  gizmo.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; });

  function resize() {
    const w = container.clientWidth, h = container.clientHeight;
    renderer.setSize(w, h);
    labelRenderer.setSize(w, h);
    camera.aspect = w / Math.max(h, 1);
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(container);
  resize();

  renderer.setAnimationLoop(() => {
    // keep the sky dome centered on the camera, inside the far plane
    sky.position.copy(camera.position);
    sky.scale.setScalar(camera.far * 0.5);
    // belt and braces: panels changing height don't always reach the ResizeObserver
    const s = renderer.getSize(new THREE.Vector2());
    if (s.x !== container.clientWidth || s.y !== container.clientHeight) resize();
    orbit.update();
    renderer.render(scene, camera);
    labelRenderer.render(scene, camera);
  });

  /** Point the camera at a world box, keeping the viewing direction. */
  function frame(box) {
    if (!box || box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.5);
    const dir = camera.position.clone().sub(orbit.target).normalize();
    const dist = r / Math.sin((camera.fov * Math.PI) / 360) * 1.35;
    orbit.target.copy(c);
    camera.position.copy(c).addScaledVector(dir, dist);
  }

  return { renderer, scene, camera, orbit, content, labels, proxy, gizmo, ground, setUnits, frame };
}
