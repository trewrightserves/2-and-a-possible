/*
 * scene.js: the real 3D room and table, matched to Blender v2.
 *
 * Parts: room shell, bookshelf and lamp, round table, pendant and lights,
 * 2.5D cast cutouts, animated trick cards, and the render loop.
 * How to test: open the table at phone size and compare with the v2 render.
 *
 * Module purpose: give the game depth a flat picture cannot, while staying
 * honest that the cast are cutout planes from Blender v2, not rigged people.
 * Flow: build once, then app.js hands over trick state and this module eases
 * cards from their seats to their slots.
 * Invariants: Blender meters carry over. Blender x right, y away, z up becomes
 * Three.js x right, y up, z toward the camera. Table radius 1.02, top 0.78,
 * camera over the Host shoulder. No CDN: Three.js is vendored in public/vendor.
 * Test location: screenshots in the prototype folder, inspected by eye.
 */

import * as THREE from '../vendor/three.module.min.js';
import { cardCanvas } from './cards.js';

const TABLE_RADIUS = 1.02;
const TABLE_TOP = 0.78;
const FELT_RADIUS = 0.92;
const TRICK_CARD_W = 0.375; // V5: a quarter larger again, Blender v2 scale.
const TRICK_CARD_H = 0.525;
const MAX_PIXEL_RATIO = 1.75; // Phone GPU budget; retina 3 buys heat, not ranks.
const MAX_ANISOTROPY = 4;
// Asset manifest seam: every texture the room and cast load, in one place.
// A generated GLB room can later replace buildRoom behind this boundary
// without touching seats, cards, or game state. No GLB exists yet.
const ASSET_MANIFEST = {
  room: { kind: 'procedural', glb: null },
  textures: {
    wall: 'wall-v5.webp', floor: 'floor-v5.webp', rug: 'rug-v5.webp',
    felt: 'felt-v5.webp', wood: 'wood-v5.webp', art1: 'wall-art-1-v5.webp',
    art2: 'wall-art-2-v5.webp', art3: 'wall-art-3-v5.webp',
    // V5 heads pass: whole hat, curls, and braids on the v5 card free
    // bodies. tools/make-v5-heads.py builds these and prints HEAD_RECTS.
    // Bertha is v5c: tools/make-v5-bertha-crown.py re-masked her real
    // curls after the v5h polygons shaved her screen right side.
    // V6 bodies, then v7 review fixes in tools/make-v7-review-fixes.py:
    // Bertha Boston forearms whole, Peaches sleeve curve, June Bug cut
    // shoulder canvas, Host hoodie anchored. Heads untouched.
    bertha: 'cast-bertha-v6.webp', junebug: 'cast-junebug-v6.webp',
    peaches: 'cast-peaches-v7.webp', host: 'cast-host-v7.webp',
    cardBack: 'card-back-v5.webp', berthaCut: 'reaction-bertha-cut-v6.webp',
    junebugCut: 'reaction-junebug-cut-v7.webp',
    berthaBoston: 'reaction-bertha-boston-v7.webp',
    peachesCut: 'reaction-peaches-cut-v6.webp',
  },
};
const CARD_EASE_MS = 420;
// Readable hold after the fourth card lands, by pace. The old single 760ms
// delay started the rake only 340ms after the card arrived, so the finished
// trick was gone before it could be read. Server trick pauses cover the
// poll, this hold, and the collect; keep the two in step.
const TRICK_READ_MS = Object.freeze({ relaxed: 1000, table: 800, fast: 500 });
const COLLECT_MS = 460;
// V6 motion budget: lift plus breath plus focus used to stack to about
// 6 cm, enough to pull a cutout bottom off the rail and read as mass
// disappearing. The whole stack now stays under 3 cm.
const TURN_LIFT_M = 0.010;
const BREATH_M = 0.004;
const FOCUS_LIFT_M = 0.016;

/* Purpose: when the winner starts raking a finished trick in, for one pace.
 * Card ease plus the readable hold. App.js times the collect sound with it. */
export function collectDelayMs(pace) {
  return CARD_EASE_MS + (TRICK_READ_MS[pace] ?? TRICK_READ_MS.table);
}
// V7 review fix: compact mini fans. Full size fans were bisected by the
// rail plates, red triangles below and white teeth above. Smaller cards,
// a tighter step, and pivots raised clear of the plates keep one counted
// set per player, whole, beside the hands it belongs to.
const HELD_CARD_W = 0.092;
const HELD_CARD_H = 0.129;
const HELD_FAN_STEP = 0.105; // Radians per card; thirteen still fit a hand.
// V5: painted fans are gone from the cutouts, so the counted fan can stand
// upright at each player's hands. It is the only set: one card shows one,
// zero shows none. Pivot sits at the hands, cards fan above it.
const HELD_FANS = {
  1: { x: -0.38, y: 1.01, z: 0.10, yaw: 0.30 }, // v7: above and inboard of the plate
  2: { x: 0.25, y: 0.96, z: -0.88, yaw: 0 }, // v7: clear of her rail plate
  3: { x: 0.41, y: 1.01, z: 0.10, yaw: -0.30 },
};
// Seat geometry of record. June Bug and Peaches sit at the sides of the
// table, well in front of Bertha across it, turned a little toward center.
// Sizes are physical plane sizes: the nearer seats need smaller planes than
// v3 used, or the phone edge trims their bodies all over again.
const CAST_SEATS = {
  // V5 recompose around Blender v2: side seats wide toward nine and three
  // o'clock, near and large; Bertha smaller across. That size and overlap
  // gap is the depth v4 collapsed into one back plane.
  // V6: Tre read trimmed, disappearing mass. The torsos were in the
  // assets; side arms ran off the portrait glass, Bertha sat small and
  // low behind the far rail, and chest plates hid what was left. Sides
  // step in and back a touch so whole arms are on the glass, Bertha
  // grows from the same seat line so her torso clears the rail, and
  // every plane bottom stays at or below the rail line in motion.
  1: { w: 0.86, h: 0.97, x: -0.60, y: 1.29, z: -0.10, yaw: 0.36, order: 2 },
  2: { w: 0.90, h: 1.18, x: 0, y: 1.36, z: -1.14, yaw: 0, order: 1 },
  3: { w: 0.76, h: 0.97, x: 0.63, y: 1.29, z: -0.10, yaw: -0.36, order: 2 },
  // Host anchored low right, shoulder running off the frame edge. The v5
  // asset drops the painted table wedge and fades its bottom, so no hard
  // rectangular crop floats over the rug.
  // V7: the hoodie asset runs 980 rows where v6 ran 720, so the plane
  // grows by that ratio and the center drops to keep cap and head in
  // the exact v6 place. The bust now reaches the bottom of the glass
  // and fades, instead of floating as a flat cut rectangle over the rug.
  0: { w: 0.60, h: 1.73, x: 0.43, y: 0.18, z: 1.08, yaw: 0, order: 5 },
};
// Trick slots toward each seat: Host near, June Bug left, Bertha far, Peaches right.
// Hat or hair to chin per pose, as asset fractions [left, top, right,
// bottom], printed by tools/make-v5-heads.py from the real silhouettes.
// Diagnostics projects these so a test can prove no head touches the glass
// or a seat plate, instead of trusting a screenshot glance.
const HEAD_RECTS = Object.freeze({
  junebug: [0.2902, 0.0348, 0.7878, 0.4543],
  bertha: [0.2947, 0.0187, 0.7509, 0.4627],
  peaches: [0.2150, 0.0316, 0.7183, 0.4368],
  host: [0.5408, 0.0059, 1.0000, 0.3773], // v7 taller canvas, same head
  junebugCut: [0.1760, 0.0397, 0.8215, 0.5096], // v7 wider canvas, same head
  berthaCut: [0.3242, 0.0458, 0.7121, 0.4889],
  peachesCut: [0.2088, 0.0245, 1.0000, 0.4413],
  berthaBoston: [0.3536, 0.1692, 0.6571, 0.6308],
});
// Landscape width pays for true nine and three o'clock seats. Portrait
// cannot afford them, so the side seats, their reactions, shadows, and
// held fans spread by this much only on a phone on its side, which also
// stops June Bug and Peaches crowding Bertha across the table.
const LANDSCAPE_SIDE_SPREAD = 0.22;
const FAN_SPREAD_SHARE = 0.8; // Hands reach in, so fans spread a little less.
const TRICK_SLOTS = [
  // Cluster nudged a touch away from the camera, cards kept at v5 size.
  // Projected at 390 by 844 the four cards land at y 419 to 530: below the
  // chest height plates and held fans, above the turn banner, and clear of
  // each other, so every trick card reads whole in portrait.
  { x: 0, z: 0.40, spin: 0.03 }, { x: -0.43, z: 0.10, spin: -0.08 },
  { x: 0, z: -0.18, spin: -0.03 }, { x: 0.43, z: 0.10, spin: 0.08 },
];
const SEAT_ORIGINS = [
  { x: 0, z: 0.85 }, { x: -0.82, z: -0.06 }, { x: 0, z: -0.85 }, { x: 0.82, z: -0.06 },
];

/* Purpose: load one local texture with color space set so warm art stays warm. */
function texture(loader, name, repeat) {
  const tex = loader.load(`assets/${name}`);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = MAX_ANISOTROPY;
  if (repeat) { tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.repeat.set(repeat, repeat); }
  return tex;
}

/* Purpose: make a matte material, textured or plain, for room furniture. */
function matte(mapOrColor, roughness = 0.9) {
  return typeof mapOrColor === 'string'
    ? new THREE.MeshStandardMaterial({ color: mapOrColor, roughness })
    : new THREE.MeshStandardMaterial({ map: mapOrColor, roughness });
}

/* Purpose: paint one soft radial disc, reused for light pools and shadows.
 * Stops are [offset, color] pairs, center first, so callers say how soft. */
function radialTexture(stops) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(128, 128, 8, 128, 128, 128);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(canvas);
}

/* Purpose: add one soft flat disc, a shadow or a pool of light, lying on a surface. */
function softDisc(parent, textureMap, radius, x, y, z, squash = 1, opacity = 1) {
  const disc = new THREE.Mesh(new THREE.CircleGeometry(radius, 40),
    new THREE.MeshBasicMaterial({ map: textureMap, transparent: true, opacity, depthWrite: false }));
  disc.rotation.x = -Math.PI / 2;
  disc.position.set(x, y, z);
  disc.scale.set(1, squash, 1); // local y is world z once the disc lies flat
  parent.add(disc);
  return disc;
}

/* Purpose: add one box to a parent and return it, the workhorse for furniture. */
function box(parent, material, w, h, d, x, y, z) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  mesh.castShadow = true; mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

/* Purpose: build walls, floor, rug, art, bookshelf, sideboard, and lamp. */
function buildRoom(scene, tex) {
  const room = new THREE.Group();
  const back = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 3.15), matte(tex.wall));
  back.position.set(0, 1.575, -2.75); back.receiveShadow = true; room.add(back);
  for (const side of [-1, 1]) {
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 3.15), matte(tex.wall));
    wall.position.set(side * 3.2, 1.575, 0);
    wall.rotation.y = -side * Math.PI / 2;
    room.add(wall);
  }
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 6), matte(tex.floor, 0.75));
  floor.rotation.x = -Math.PI / 2; floor.position.z = -0.2; floor.receiveShadow = true; room.add(floor);
  const rug = new THREE.Mesh(new THREE.CircleGeometry(1.85, 48), matte(tex.rug, 1));
  rug.rotation.x = -Math.PI / 2; rug.position.set(0, 0.012, 0.05); rug.receiveShadow = true; room.add(rug);
  // Framed art across the back wall, same family as the v2 room.
  const art = [[-0.78, 2.02, 0.46, tex.art1], [0.05, 2.12, 0.58, tex.art2],
    [0.86, 2.02, 0.44, tex.art3], [-0.42, 1.62, 0.34, tex.art1]];
  for (const [x, y, w, map] of art) {
    box(room, matte('#2c1c12', 0.6), w + 0.05, w * 1.25 + 0.05, 0.035, x, y, -2.72);
    const print = new THREE.Mesh(new THREE.PlaneGeometry(w, w * 1.25), matte(map, 0.95));
    print.position.set(x, y, -2.70); room.add(print);
  }
  // Bookshelf on the left with plain book spines, no fake titles.
  const shelf = new THREE.Group(); shelf.position.set(-1.42, 0, -2.45); room.add(shelf);
  const wood = matte(tex.wood, 0.7);
  box(shelf, wood, 0.06, 2.3, 0.34, -0.42, 1.15, 0);
  box(shelf, wood, 0.06, 2.3, 0.34, 0.42, 1.15, 0);
  const spineColors = ['#6e3b2a', '#31473a', '#8a6a35', '#4a3348', '#75543a', '#2e4053', '#7a2f28'];
  let seed = 7;
  /* Purpose: small repeatable random for book heights, so the shelf never shuffles. */
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let level = 0; level < 5; level++) {
    const y = 0.18 + level * 0.5;
    box(shelf, wood, 0.9, 0.05, 0.34, 0, y, 0);
    let x = -0.36;
    while (x < 0.3) {
      const w = 0.035 + rand() * 0.035;
      const h = 0.3 + rand() * 0.1;
      box(shelf, matte(spineColors[Math.floor(rand() * spineColors.length)]),
        w, h, 0.24, x + w / 2, y + 0.025 + h / 2, 0.02);
      x += w + 0.008 + (rand() > 0.86 ? 0.07 : 0);
    }
  }
  box(room, wood, 1.5, 0.72, 0.4, 0.55, 0.36, -2.5); // sideboard behind Bertha
  // Floor lamp on the right, the warm practical in the v2 frame.
  const lamp = new THREE.Group(); lamp.position.set(1.32, 0, -2.2); room.add(lamp);
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 1.55, 10), matte('#3a2a1a', 0.5));
  pole.position.y = 0.78; lamp.add(pole);
  const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.23, 0.3, 24, 1, true),
    new THREE.MeshStandardMaterial({ color: '#f3dfba', emissive: '#c98f45', emissiveIntensity: 0.55, side: THREE.DoubleSide }));
  shade.position.y = 1.68; lamp.add(shade);
  // Trim, sideboard doors, a plant, and curtains: the room a family lives in.
  const trim = matte('#e3d3b4', 0.85);
  box(room, trim, 6.4, 0.14, 0.04, 0, 0.07, -2.72); // baseboard
  box(room, trim, 6.4, 0.1, 0.05, 0, 3.08, -2.72); // crown molding
  box(room, trim, 6.4, 0.045, 0.03, 0, 1.02, -2.72); // chair rail
  for (const x of [0.18, 0.55, 0.92]) box(room, matte('#3d2616', 0.65), 0.3, 0.56, 0.025, x, 0.36, -2.29);
  // No plant here: at the gameplay camera it read as a hat on Peaches.
  const curtain = matte('#8a6a52', 1);
  for (const x of [1.78, 2.42]) {
    for (let i = 0; i < 5; i++) {
      const fold = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 2.3, 8), curtain);
      fold.position.set(x + i * 0.075, 1.65, -2.66); room.add(fold);
    }
  }
  const windowGlow = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 1.9),
    new THREE.MeshBasicMaterial({ color: '#4a4238' }));
  windowGlow.position.set(2.18, 1.7, -2.73); room.add(windowGlow);
  scene.add(room);
}

/* Purpose: build the round table, felt, rail, pedestal, and four chairs. */
function buildTable(scene, tex) {
  const group = new THREE.Group();
  const wood = matte(tex.wood, 0.55);
  const body = new THREE.Mesh(new THREE.CylinderGeometry(TABLE_RADIUS, TABLE_RADIUS * 0.97, 0.11, 64), wood);
  body.position.y = TABLE_TOP - 0.055; body.castShadow = true; body.receiveShadow = true; group.add(body);
  const feltMat = matte(tex.felt, 1);
  feltMat.color.set('#a9bdb0'); // deeper felt under the pendant, closer to Blender
  const felt = new THREE.Mesh(new THREE.CylinderGeometry(FELT_RADIUS, FELT_RADIUS, 0.02, 64), feltMat);
  felt.position.y = TABLE_TOP + 0.004; felt.receiveShadow = true; group.add(felt);
  const rail = new THREE.Mesh(new THREE.TorusGeometry(0.975, 0.045, 14, 72), wood);
  rail.rotation.x = Math.PI / 2; rail.position.y = TABLE_TOP + 0.012; rail.castShadow = true; group.add(rail);
  const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.19, 0.68, 24), wood);
  pedestal.position.y = 0.38; group.add(pedestal);
  const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.44, 0.48, 0.06, 36), wood);
  foot.position.y = 0.03; group.add(foot);
  // Pendant pool and contact shadows, painted soft so the table sits in
  // the room. V4 deepens the pool and grounds each seat: a shadow under
  // every chair, and a faint one spilling outward on the felt where each
  // player leans in. Real shadow maps alone leave cutout planes floating,
  // because a basic material plane casts nothing useful.
  const poolTexture = radialTexture([[0, 'rgba(255,202,116,0.42)'],
    [0.55, 'rgba(255,182,92,0.16)'], [1, 'rgba(255,182,92,0)']]);
  softDisc(group, poolTexture, 0.9, 0, TABLE_TOP + 0.016, 0);
  const shadowTexture = radialTexture([[0, 'rgba(0,0,0,0.55)'],
    [0.65, 'rgba(0,0,0,0.28)'], [1, 'rgba(0,0,0,0)']]);
  softDisc(group, shadowTexture, 1.3, 0, 0.018, 0.04, 1, 0.8);
  // Chairs at the same seats the cast use: sides pulled up to the table and
  // turned to face center, Bertha across. Turn is the chair yaw, and the
  // seat shadows below reuse these spots so furniture and people agree.
  const chairSpots = [[-0.96, -0.24, 0.98], [0, -1.26, 0], [0.96, -0.24, -0.98]];
  for (const [x, z] of chairSpots) softDisc(group, shadowTexture, 0.46, x, 0.02, z, 0.82, 0.75);
  for (const seat of [1, 2, 3]) {
    const spot = CAST_SEATS[seat];
    softDisc(group, shadowTexture, 0.34, spot.x * 0.94, TABLE_TOP + 0.017,
      Math.max(spot.z, -0.78), 0.55, 0.34);
  }
  // Simple chairs sell the seats without stealing attention from the cast.
  // Posts and slats instead of one slab back, so a chair reads at a glance
  // in the gap between a side player and the wall.
  const chairMat = matte('#4b3220', 0.8);
  for (const [x, z, turn] of chairSpots) {
    const chair = new THREE.Group(); chair.position.set(x, 0, z); chair.rotation.y = turn;
    box(chair, chairMat, 0.52, 0.06, 0.48, 0, 0.47, 0);
    box(chair, matte('#5d3b2a', 1), 0.46, 0.05, 0.42, 0, 0.52, 0); // cushion
    for (const px of [-0.235, 0.235]) box(chair, chairMat, 0.05, 0.66, 0.05, px, 0.83, -0.235);
    box(chair, chairMat, 0.52, 0.11, 0.045, 0, 1.12, -0.235); // top rail
    box(chair, chairMat, 0.44, 0.07, 0.035, 0, 0.88, -0.235); // mid slat
    for (const [lx, lz] of [[-0.22, -0.2], [0.22, -0.2], [-0.22, 0.2], [0.22, 0.2]]) {
      box(chair, chairMat, 0.045, 0.47, 0.045, lx, 0.235, lz);
    }
    group.add(chair);
  }
  scene.add(group);
}

/* Purpose: hang the pendant and light the room warm, pool on the felt. */
function buildLights(scene) {
  scene.add(new THREE.HemisphereLight('#ffe2bd', '#2b1a10', 0.32));
  const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.8, 8), matte('#191410', 0.6));
  cord.position.set(0, 2.85, -0.08); scene.add(cord);
  const shade = new THREE.Mesh(new THREE.ConeGeometry(0.36, 0.26, 40, 1, true),
    new THREE.MeshStandardMaterial({ color: '#211a15', roughness: 0.45, metalness: 0.25, side: THREE.DoubleSide }));
  shade.position.set(0, 2.58, -0.08); scene.add(shade);
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 14),
    new THREE.MeshBasicMaterial({ color: '#fff1d2' }));
  bulb.position.set(0, 2.46, -0.08); scene.add(bulb);
  const pool = new THREE.SpotLight('#ffc27d', 30, 6, 0.78, 0.62, 1.6);
  pool.position.set(0, 2.28, -0.08);
  pool.target.position.set(0, TABLE_TOP, 0);
  pool.castShadow = true;
  pool.shadow.mapSize.set(1024, 1024);
  scene.add(pool, pool.target);
  const fill = new THREE.PointLight('#ffd9ae', 3.6, 7, 1.7);
  fill.position.set(0, 2.0, 2.4); scene.add(fill);
  const lampGlow = new THREE.PointLight('#ffb96e', 4, 4, 1.8);
  lampGlow.position.set(1.32, 1.68, -2.1); scene.add(lampGlow);
}

/* Purpose: place one cast cutout plane. Alpha tested so edges stay clean. */
function castPlane(scene, map, w, h, x, y, z, order, yaw = 0) {
  const material = new THREE.MeshBasicMaterial({
    map, transparent: true, alphaTest: 0.08, side: THREE.DoubleSide,
  });
  // Basic material keeps the painted faces true; scene lights would gray them.
  material.color.set('#f2e4d2');
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  mesh.position.set(x, y, z);
  mesh.rotation.y = yaw;
  mesh.renderOrder = order;
  scene.add(mesh);
  return mesh;
}

/* Purpose: seat fuller bodies with real depth, Host shoulder in front. */
function buildCast(scene, tex) {
  // V3 raised the bodies clear of the rail, but June Bug and Peaches sat
  // almost as far back as Bertha, so all three read as one far row. V4
  // brings the side seats forward to the sides of the table and turns them
  // a little toward center. Their heads land lower and larger than
  // Bertha's, and they overlap her and the rail, which is the depth cue.
  // Plane sizes came down as the seats came forward, and the portrait lens
  // widened a touch, so no body is trimmed at 390 by 844. A small yaw is
  // clean; a big one would show these are flat cutouts, so it stays small.
  const maps = { 0: tex.host, 1: tex.junebug, 2: tex.bertha, 3: tex.peaches };
  // Soft wall shadows behind the three seated cutouts, so planes sit in
  // the room light instead of pasted over it.
  const wallShadow = radialTexture([[0, 'rgba(20,10,5,0.42)'],
    [0.65, 'rgba(20,10,5,0.18)'], [1, 'rgba(20,10,5,0)']]);
  const shadows = {};
  for (const seat of [1, 2, 3]) {
    const spot = CAST_SEATS[seat];
    const shade = new THREE.Mesh(new THREE.PlaneGeometry(spot.w * 1.25, spot.h * 1.1),
      new THREE.MeshBasicMaterial({ map: wallShadow, transparent: true, depthWrite: false }));
    shade.position.set(spot.x + 0.06, spot.y - 0.04, spot.z - 0.22);
    shade.rotation.y = spot.yaw;
    shade.userData.baseX = shade.position.x; // travels with a spread seat
    scene.add(shade);
    shadows[seat] = shade;
  }
  const cast = {};
  for (const [seat, spot] of Object.entries(CAST_SEATS)) {
    cast[seat] = castPlane(scene, maps[seat], spot.w, spot.h, spot.x, spot.y,
      spot.z, spot.order, spot.yaw);
    if (shadows[seat]) cast[seat].userData.wallShadow = shadows[seat];
  }
  return cast;
}

/* Purpose: create the whole table view and return the small controls app.js needs. */
export function createTableView(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // The room, light, and furniture never move, and cutouts cast nothing.
  // Only trick cards cast a moving shadow, so the shadow map re-renders
  // when cards change or move, not every frame. Redrawing a 1024 shadow
  // map per frame starved slow GPUs and the state poll behind them.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#241610');
  scene.fog = new THREE.Fog('#241610', 5.5, 10);
  const camera = new THREE.PerspectiveCamera(56, 1, 0.05, 30);
  // Camera serves the game first: higher and closer than v3, aimed down
  // at the felt, so the table and trick cards gain about a third more
  // height on a phone and the room and lamp give that space back.
  const cameraHome = new THREE.Vector3(0, 2.52, 2.92);
  const cameraTarget = new THREE.Vector3(0, 0.87, -0.25);
  camera.position.copy(cameraHome);

  const loader = new THREE.TextureLoader();
  const tex = {};
  for (const [key, name] of Object.entries(ASSET_MANIFEST.textures)) {
    tex[key] = texture(loader, name, key === 'wall' ? 2 : key === 'floor' ? 3 : 0);
  }
  buildRoom(scene, tex);
  buildTable(scene, tex);
  buildLights(scene);
  const cast = buildCast(scene, tex);
  for (const [seat, mesh] of Object.entries(cast)) {
    mesh.userData = { ...mesh.userData, seat: Number(seat), baseY: mesh.position.y,
      baseX: mesh.position.x, lift: 0 };
  }
  // Reaction planes from Frames 4 and 5. Hidden until the table earns them.
  const reactions = {
    berthaCut: castPlane(scene, tex.berthaCut, 0.96, 1.05, 0, 1.34, -1.12, 3),
    // June Bug's cut pose follows him to his side seat, same turn included.
    // In a touch from his seat: the cut hat projected off the portrait
    // glass at the seat line, and a reaction may lean in.
    // V7: canvas grew 56 of 464 columns left for his shoulder, so the
    // plane widens by 520/464 and the center steps left half the growth.
    // His head stays in the v6 place; only the shoulder is new.
    junebugCut: castPlane(scene, tex.junebugCut, 0.67, 0.93, CAST_SEATS[1].x + 0.005, 1.27,
      CAST_SEATS[1].z, 3, CAST_SEATS[1].yaw),
    berthaBoston: castPlane(scene, tex.berthaBoston, 1.22, 0.95, 0, 1.36, -1.12, 3),
    // Frame 4 Peaches, leaning in and card free in the source. The v5h
    // asset carries 35 more source rows so her braid crown is whole; the
    // plane is a little smaller and in from the seat, because her braids
    // run to the source frame edge and projected past the portrait glass.
    peachesCut: castPlane(scene, tex.peachesCut, 0.59, 1.01, CAST_SEATS[3].x - 0.07, 1.28,
      CAST_SEATS[3].z, 3, CAST_SEATS[3].yaw),
  };
  for (const [mesh, seat] of [[reactions.berthaCut, 2], [reactions.junebugCut, 1],
    [reactions.berthaBoston, 2], [reactions.peachesCut, 3]]) {
    mesh.userData = { seat, baseY: mesh.position.y, baseX: mesh.position.x, lift: 0 };
  }
  Object.values(reactions).forEach((mesh) => { mesh.visible = false; });
  // Peaches cut pose above comes from Frame 4. The warm pool stays as her
  // focus light; no local frame holds a frown, and none is faked.
  const peachesGlow = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 1.2),
    new THREE.MeshBasicMaterial({
      map: radialTexture([[0, 'rgba(255,196,96,0.85)'],
        [0.55, 'rgba(255,170,70,0.34)'], [1, 'rgba(255,170,70,0)']]),
      transparent: true, opacity: 0, depthWrite: false,
    }));
  peachesGlow.position.set(CAST_SEATS[3].x, 1.3, CAST_SEATS[3].z - 0.09);
  peachesGlow.rotation.y = CAST_SEATS[3].yaw;
  peachesGlow.renderOrder = 1; // behind her plane, in front of the room
  peachesGlow.visible = false;
  scene.add(peachesGlow);
  let reactionUntil = 0;
  let peachesUntil = 0;
  let peachesMs = 1;
  let activeSeat = null;
  let focusSeat = null;
  let focusUntil = 0;
  let focusMs = 1300;
  const heldGroups = {};
  let heldKey = '';
  for (const seat of [1, 2, 3]) { heldGroups[seat] = new THREE.Group(); scene.add(heldGroups[seat]); }
  let sideSpread = 0;
  /* Purpose: move the side seats and everything attached to them in or
   * out together. One offset owns cast, reactions, wall shadows, the
   * Peaches light, and held fans, so nothing can drift off its body. */
  function applySideSpread(spread) {
    sideSpread = spread;
    const shift = (seat) => (seat === 1 ? -spread : seat === 3 ? spread : 0);
    for (const mesh of [...Object.values(cast), ...Object.values(reactions)]) {
      mesh.position.x = mesh.userData.baseX + shift(mesh.userData.seat);
      const shade = mesh.userData.wallShadow;
      if (shade) shade.position.x = shade.userData.baseX + shift(mesh.userData.seat);
    }
    peachesGlow.position.x = CAST_SEATS[3].x + spread;
    for (const seat of [1, 2, 3]) {
      const spot = HELD_FANS[seat];
      heldGroups[seat].position.set(
        spot.x + shift(seat) * FAN_SPREAD_SHARE, spot.y, spot.z);
    }
  }

  const heldGeometry = new THREE.PlaneGeometry(HELD_CARD_W, HELD_CARD_H);
  heldGeometry.translate(0, HELD_CARD_H / 2, 0); // pivot at the hands
  const heldMaterial = new THREE.MeshBasicMaterial({
    map: tex.cardBack, transparent: true, alphaTest: 0.05, side: THREE.DoubleSide });
  heldMaterial.color.set('#f0e2cc');

  /* Purpose: rebuild each upright fan from its count only. Backs only, one
   * plane per real card, so one card and zero cards tell the truth and no
   * hidden face ever shows. Shared geometry and material keep it cheap. */
  function setHeldCounts(players) {
    const counts = [1, 2, 3].map((seat) => players[seat] ? players[seat].cardCount : 0);
    const key = counts.join(',');
    if (key === heldKey) return;
    heldKey = key;
    [1, 2, 3].forEach((seat, seatIndex) => {
      const group = heldGroups[seat];
      group.clear();
      const count = counts[seatIndex];
      if (!count) return; // zero cards, no fan anywhere on the table
      const spot = HELD_FANS[seat];
      const fanShift = (seat === 1 ? -sideSpread : seat === 3 ? sideSpread : 0)
        * FAN_SPREAD_SHARE;
      group.position.set(spot.x + fanShift, spot.y, spot.z);
      group.rotation.set(-0.12, spot.yaw, 0); // tipped back a touch, held not pasted
      for (let i = 0; i < count; i++) {
        const card = new THREE.Mesh(heldGeometry, heldMaterial);
        card.rotation.z = (i - (count - 1) / 2) * HELD_FAN_STEP;
        card.position.z = i * 0.0016; // later cards sit in front, no flicker
        card.renderOrder = 4;
        group.add(card);
      }
    });
  }

  /* Purpose: show a cast reaction for a moment, then give the seat back.
   * Kinds: cut, boston, and peaches. An unknown kind is a safe no-op, so
   * app.js can call react('peaches', ms) before any art exists for it. */
  function react(kind, durationMs = 1600) {
    if (kind === 'peaches') {
      // Frame 4 lean in, warm light, and lift together.
      peachesMs = Math.max(1, durationMs);
      peachesUntil = performance.now() + peachesMs;
      peachesGlow.visible = true;
      reactions.peachesCut.visible = true;
      cast[3].visible = false;
      focus(3, peachesMs);
      return;
    }
    if (kind !== 'cut' && kind !== 'boston') return;
    Object.values(reactions).forEach((mesh) => { mesh.visible = false; });
    cast[1].visible = true; cast[2].visible = true; cast[3].visible = true;
    if (kind === 'cut') {
      reactions.berthaCut.visible = true; reactions.junebugCut.visible = true;
      reactions.peachesCut.visible = true;
      cast[1].visible = false; cast[2].visible = false; cast[3].visible = false;
    } else {
      // Boston: Bertha up, the losing side dimmed and settled. No local
      // frame holds a Peaches frown, so light says it, not fake anatomy.
      reactions.berthaBoston.visible = true; cast[2].visible = false;
      cast[1].material.color.set('#9a8874'); cast[3].material.color.set('#9a8874');
    }
    reactionUntil = performance.now() + durationMs;
  }

  /* Purpose: lift one seat briefly so a book or cut has a face on it. */
  function focus(seat, durationMs = 1300) {
    focusSeat = seat;
    focusMs = Math.max(1, durationMs);
    focusUntil = performance.now() + focusMs;
  }

  const trickGroup = new THREE.Group();
  scene.add(trickGroup);
  let shownKey = '';
  let animations = [];
  let pulses = [];
  let trickMarks = []; // LED and BOOK labels plus the winner ring
  let marksHideAt = 0; // when the rake starts, so no label orphans on felt
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const faceTextures = new Map();
  const SUIT_MARKS = { S: '♠', H: '♥', D: '♦', C: '♣', J: '♠' };

  /* Purpose: one flat felt label, LED suit or BOOK, drawn in code so the
   * trick reads without color alone. Side effect: none beyond its canvas. */
  function feltLabel(text, background) {
    const canvas = document.createElement('canvas');
    canvas.width = 256; canvas.height = 80;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = background;
    ctx.beginPath(); ctx.roundRect(4, 4, 248, 72, 36); ctx.fill();
    ctx.strokeStyle = '#e9b84f'; ctx.lineWidth = 5; ctx.stroke();
    ctx.fillStyle = '#fff3da'; ctx.font = '700 42px Georgia, serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, 128, 42);
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = MAX_ANISOTROPY;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.31, 0.097),
      new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = 6;
    return mesh;
  }

  /* Purpose: make one physical trick card with a code drawn face. */
  function trickCard(card) {
    const faceKey = `${card.id}|${card.trump ? 't' : ''}`;
    let face = faceTextures.get(faceKey);
    if (!face) { // Cache: a long match must not mint a texture per trick.
      face = new THREE.CanvasTexture(cardCanvas(card));
      face.colorSpace = THREE.SRGBColorSpace;
      face.anisotropy = MAX_ANISOTROPY;
      faceTextures.set(faceKey, face);
    }
    const edge = matte('#e8dfca', 0.8);
    const materials = [edge, edge,
      new THREE.MeshBasicMaterial({ map: face, color: '#e9dcc6' }),
      new THREE.MeshBasicMaterial({ map: tex.cardBack }), edge, edge];
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(TRICK_CARD_W, 0.004, TRICK_CARD_H), materials);
    mesh.castShadow = true; mesh.receiveShadow = true;
    return mesh;
  }

  /* Purpose: sync trick cards to game state, easing new cards in from their seats. */
  function setTrick(plays, winnerSeat, cut = false, pace = 'table') {
    const key = plays.map((p) => `${p.seat}:${p.card.id}`).join('|') + `|w${winnerSeat}|c${cut}`;
    if (key === shownKey) return;
    const before = new Set(shownKey.split('|'));
    shownKey = key;
    trickGroup.clear();
    animations = [];
    pulses = [];
    trickMarks = [];
    marksHideAt = 0;
    renderer.shadowMap.needsUpdate = true; // cards arrived or left
    plays.forEach((play, index) => {
      const mesh = trickCard(play.card);
      const slot = TRICK_SLOTS[play.seat];
      const end = new THREE.Vector3(slot.x, TABLE_TOP + 0.022 + index * 0.004, slot.z);
      mesh.rotation.y = slot.spin;
      const isNew = !before.has(`${play.seat}:${play.card.id}`) && !reduced;
      if (isNew) {
        const from = SEAT_ORIGINS[play.seat];
        mesh.position.set(from.x, TABLE_TOP + 0.22, from.z);
        animations.push({ mesh, from: mesh.position.clone(), end, start: performance.now() });
      } else {
        mesh.position.copy(end);
      }
      if (index === 0) {
        // Led suit named on the felt at the lead card, not color alone.
        const led = feltLabel(`LED ${SUIT_MARKS[play.card.suit] || ''}`, '#173f3a');
        led.position.set(slot.x, TABLE_TOP + 0.02, slot.z + TRICK_CARD_H / 2 + 0.055);
        trickGroup.add(led); trickMarks.push(led);
      }
      if (winnerSeat === play.seat) {
        const book = feltLabel(cut ? 'CUT BOOK' : 'BOOK', '#5d3a08');
        book.position.set(slot.x, TABLE_TOP + 0.021, slot.z - TRICK_CARD_H / 2 - 0.055);
        trickGroup.add(book); trickMarks.push(book);
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.245, 0.278, 44),
          new THREE.MeshBasicMaterial({ color: cut ? '#ffd166' : '#e9b84f', transparent: true, opacity: 0.95, side: THREE.DoubleSide }));
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(slot.x, TABLE_TOP + 0.018, slot.z);
        trickGroup.add(ring); trickMarks.push(ring);
        if (!reduced) pulses.push({ mesh: ring, start: performance.now(), big: cut });
      }
      trickGroup.add(mesh);
      if (winnerSeat !== null && winnerSeat !== undefined && !reduced) {
        // The winner rakes the whole book in after the table has seen it.
        // Marks leave with the cards instead of orphaning on the felt.
        const home = SEAT_ORIGINS[winnerSeat];
        marksHideAt = performance.now() + collectDelayMs(pace);
        animations.push({
          mesh, from: end.clone(),
          end: new THREE.Vector3(home.x * 0.92, TABLE_TOP + 0.05 + index * 0.005, home.z * 0.92),
          start: marksHideAt, duration: COLLECT_MS, arc: 0.03,
        });
      }
    });
  }

  /* Purpose: lift the active cast member a touch so the turn reads in the room too. */
  function setActiveSeat(seat) {
    activeSeat = seat;
    for (const [key, mesh] of Object.entries(cast)) {
      mesh.userData.lift = Number(key) === seat && seat !== 0 ? TURN_LIFT_M : 0;
      mesh.material.color.set(Number(key) === seat ? '#ffffff' : '#e6d6c2');
    }
  }

  /* Purpose: fit the canvas to its box and widen the lens in portrait. */
  function resize() {
    const w = canvas.clientWidth; const h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // Portrait gets the high gameplay camera. Landscape is short, so the
    // same height would push the cast under the top bar; it keeps a lower,
    // longer view closer to v3. One camera cannot serve both shapes.
    if (camera.aspect < 0.7) {
      // Portrait, Blender v2 over the shoulder: closer and lower than v4,
      // table filling the width, carpet nearly gone, cast at real depth.
      // Pulled back from 2.90 in the heads pass: whole hats and braids
      // need glass on both sides, and the trick gives up only a few pixels.
      camera.fov = 68; cameraHome.set(0, 2.42, 3.10); cameraTarget.set(0, 0.90, -0.20);
    } else if (camera.aspect < 1.1) {
      camera.fov = 54; cameraHome.set(0, 2.25, 2.85); cameraTarget.set(0, 0.92, -0.22);
    } else {
      // Landscape 844 by 390 gets its own shot, not a squeezed portrait.
      // Pulled back a touch from the first v5 shot: the whole trick now
      // projects to y 204 to 288, above the hand, with heads still in frame.
      // Aimed a touch lower in the heads pass, which lifts heads, plates,
      // and the near trick card clear of the hand in a 390 pixel frame.
      camera.fov = 58; cameraHome.set(0, 2.18, 2.30); cameraTarget.set(0, 0.88, -0.30);
    }
    applySideSpread(camera.aspect > 1.1 ? LANDSCAPE_SIDE_SPREAD : 0);
    camera.position.z = cameraHome.z;
    camera.updateProjectionMatrix();
  }

  /* Purpose: one frame: card eases, a breath of camera drift, then render. */
  function frame(now) {
    // A card moving this frame is the one reason to redraw shadows. Read
    // it before the filter drops animations that finish right now.
    if (animations.some((a) => now >= a.start)) renderer.shadowMap.needsUpdate = true;
    if (marksHideAt && now >= marksHideAt) {
      trickMarks.forEach((mark) => { mark.visible = false; });
      marksHideAt = 0;
    }
    animations = animations.filter((a) => {
      if (now < a.start) return true; // a collect waiting its turn
      const t = Math.min(1, (now - a.start) / (a.duration || CARD_EASE_MS));
      const ease = 1 - Math.pow(1 - t, 3);
      a.mesh.position.lerpVectors(a.from, a.end, ease);
      a.mesh.position.y += Math.sin(ease * Math.PI) * (a.arc ?? 0.05);
      return t < 1;
    });
    pulses = pulses.filter((pulse) => {
      const t = Math.min(1, (now - pulse.start) / (pulse.big ? 900 : 650));
      const scale = 1 + Math.sin(t * Math.PI) * (pulse.big ? 0.85 : 0.3);
      pulse.mesh.scale.set(scale, scale, 1);
      pulse.mesh.material.opacity = 0.95 - t * 0.35;
      return t < 1;
    });
    if (reactionUntil && now > reactionUntil) {
      reactionUntil = 0;
      Object.values(reactions).forEach((mesh) => { mesh.visible = false; });
      cast[1].visible = true; cast[2].visible = true; cast[3].visible = true;
      setActiveSeat(activeSeat); // undim the losing side
    }
    // Quiet life: breath, a sway, turn lift, and a brief focus lift. No bounce.
    for (const mesh of [...Object.values(cast), ...Object.values(reactions)]) {
      if (!mesh.visible) continue;
      const seat = mesh.userData.seat;
      const breath = reduced ? 0 : Math.sin(now / 1600 + seat * 1.7) * BREATH_M;
      const focused = focusSeat === seat && now < focusUntil
        ? Math.sin(Math.min(1, (focusUntil - now) / focusMs) * Math.PI) * FOCUS_LIFT_M : 0;
      mesh.position.y = mesh.userData.baseY + mesh.userData.lift + breath + focused;
      mesh.rotation.z = reduced ? 0 : Math.sin(now / 2400 + seat * 2.1) * 0.006;
    }
    // Peaches light: warm pool swells and settles once, her plane brightens
    // with it, then both hand the seat back to the normal turn colors.
    if (peachesGlow.visible) {
      const left = peachesUntil - now;
      if (left <= 0) {
        peachesGlow.visible = false;
        peachesGlow.material.opacity = 0;
        if (!reactionUntil) { reactions.peachesCut.visible = false; cast[3].visible = true; }
        cast[3].material.color.set(activeSeat === 3 ? '#ffffff' : '#e6d6c2');
      } else {
        const swell = Math.sin(Math.min(1, left / peachesMs) * Math.PI);
        peachesGlow.material.opacity = reduced ? 0.55 : 0.25 + swell * 0.65;
        const scale = reduced ? 1 : 0.92 + swell * 0.16;
        peachesGlow.scale.set(scale, scale, 1);
        cast[3].material.color.set('#ffffff');
      }
    }
    if (!reduced) {
      camera.position.x = cameraHome.x + Math.sin(now / 5200) * 0.012;
      camera.position.y = cameraHome.y + Math.sin(now / 6800) * 0.01;
    }
    camera.lookAt(cameraTarget);
    renderer.render(scene, camera);
    frameId = requestAnimationFrame(frame);
  }

  let frameId = 0;
  let contextLost = false;

  /* Purpose: run the loop only while visible and holding a GPU context.
   * A hidden phone tab should cost no battery and lose no state. */
  function syncLoop() {
    const shouldRun = !document.hidden && !contextLost;
    if (shouldRun && !frameId) frameId = requestAnimationFrame(frame);
    if (!shouldRun && frameId) { cancelAnimationFrame(frameId); frameId = 0; }
  }

  /* Purpose: measured scene budget and projected seat and trick anchors,
   * as frame percentages, so DOM plates can sit on seats and clear cards.
   * Headless numbers only; this claims no phone frame rate. */
  function diagnostics() {
    camera.position.copy(cameraHome); // no breath drift in a measurement
    camera.lookAt(cameraTarget);
    camera.updateMatrixWorld();
    /* Purpose: project one world point to frame percentages. */
    const at = (x, y, z) => {
      const v = new THREE.Vector3(x, y, z).project(camera);
      return { x: Math.round((v.x + 1) * 500) / 10, y: Math.round((1 - v.y) * 500) / 10 };
    };
    /* Purpose: project every pose head rectangle to glass pixels. Plane
     * yaw and the live spread are in the mesh, breath is not, so the
     * numbers are stable enough for a test to assert margins on. */
    const headBounds = () => {
      const meshes = { junebug: cast[1], bertha: cast[2], peaches: cast[3],
        host: cast[0], junebugCut: reactions.junebugCut,
        berthaCut: reactions.berthaCut, peachesCut: reactions.peachesCut,
        berthaBoston: reactions.berthaBoston };
      const bounds = {};
      for (const [name, mesh] of Object.entries(meshes)) {
        const [u0, v0, u1, v1] = HEAD_RECTS[name];
        const { width: w, height: h } = mesh.geometry.parameters;
        const points = [];
        for (const u of [u0, u1]) for (const v of [v0, v1]) {
          const localX = (u - 0.5) * w;
          const pct = at(mesh.position.x + localX * Math.cos(mesh.rotation.y),
            mesh.userData.baseY + (0.5 - v) * h,
            mesh.position.z - localX * Math.sin(mesh.rotation.y));
          points.push({ x: pct.x * canvas.clientWidth / 100,
            y: pct.y * canvas.clientHeight / 100 });
        }
        const round = (value) => Math.round(value * 10) / 10;
        bounds[name] = {
          left: round(Math.min(...points.map((p) => p.x))),
          top: round(Math.min(...points.map((p) => p.y))),
          right: round(Math.max(...points.map((p) => p.x))),
          bottom: round(Math.max(...points.map((p) => p.y))),
          visible: mesh.visible,
        };
      }
      return bounds;
    };
    let objects = 0; let triangles = 0;
    scene.traverse((node) => {
      objects++;
      const geo = node.geometry;
      if (geo) triangles += (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
    });
    return {
      objects, triangles: Math.round(triangles),
      drawCalls: renderer.info.render.calls,
      textures: renderer.info.memory.textures,
      pixelRatio: renderer.getPixelRatio(),
      seats: [0, 1, 2, 3].map((seat) => at(CAST_SEATS[seat].x, 1.02, CAST_SEATS[seat].z)),
      trickSlots: TRICK_SLOTS.map((slot) => at(slot.x, TABLE_TOP, slot.z)),
      berthaCardTop: at(TRICK_SLOTS[2].x, TABLE_TOP, TRICK_SLOTS[2].z - TRICK_CARD_H / 2),
      heads: headBounds(),
    };
  }

  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault(); // Required, or the browser never restores it.
    contextLost = true; syncLoop();
    window.dispatchEvent(new CustomEvent('table-webgl-lost'));
  });
  canvas.addEventListener('webglcontextrestored', () => {
    contextLost = false;
    scene.traverse((node) => { // GPU copies died; reupload from CPU sources.
      if (node.material) (Array.isArray(node.material) ? node.material : [node.material])
        .forEach((m) => { m.needsUpdate = true; if (m.map) m.map.needsUpdate = true; });
    });
    resize(); syncLoop();
    window.dispatchEvent(new CustomEvent('table-webgl-restored'));
  });
  document.addEventListener('visibilitychange', syncLoop);
  canvas.tableDiagnostics = diagnostics; // read only proof for tests
  resize();
  window.addEventListener('resize', resize);
  syncLoop();
  /* Purpose: show or hide the Host whole. A score or settings modal owns
   * the lower screen, and a cap sliver peeking from behind it read as a
   * defect in review, so the Host steps out cleanly for modals. */
  function setHostVisible(visible) { cast[0].visible = Boolean(visible); }

  return { setTrick, setActiveSeat, resize, setHeldCounts, react, focus,
    setHostVisible, diagnostics };
}
