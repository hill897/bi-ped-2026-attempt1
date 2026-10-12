// Renderer, Z-up camera, orbit controls, inch grid, labels, and the transform gizmo.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1); // Newton's world is Z-up

export function createViewport(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  container.appendChild(renderer.domElement);

  const labelRenderer = new CSS2DRenderer();
  Object.assign(labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  container.appendChild(labelRenderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#2a2e35');

  const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 5000);
  camera.position.set(30, -40, 28);

  scene.add(new THREE.HemisphereLight('#dfe8f5', '#3a3530', 1.6));
  const sun = new THREE.DirectionalLight('#ffffff', 1.8);
  sun.position.set(0.5, -0.8, 1.2);
  scene.add(sun);
  const fill = new THREE.DirectionalLight('#ffffff', 0.5);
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
    new THREE.MeshBasicMaterial({ color: '#3b4048', transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }),
  );
  ground.renderOrder = -1;
  scene.add(ground);

  function setUnits(info) {
    gridRoot.clear();
    const ext = info.extent;
    const minor = new THREE.GridHelper(ext, Math.round(ext / info.grid), '#3a4049', '#3a4049');
    const major = new THREE.GridHelper(ext, Math.round(ext / info.major), '#55606e', '#55606e');
    for (const g of [minor, major]) {
      g.rotation.x = Math.PI / 2;
      g.material.transparent = true;
      g.material.opacity = g === minor ? 0.5 : 0.9;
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
