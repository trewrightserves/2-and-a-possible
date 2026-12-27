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
    bertha: 'cast-bertha-v8.webp', junebug: 'cast-junebug-v6.webp',
    peaches: 'cast-peaches-v7.webp', host: 'cast-host-v7.webp',
    cardBack: 'card-back-v5.webp', berthaCut: 'reaction-bertha-cut-v8.webp',
    junebugCut: 'reaction-junebug-cut-v7.webp',
    berthaBoston: 'reaction-bertha-boston-v8.webp',
    peachesCut: 'reaction-peaches-cut-v6.webp',
  },
};
const CARD_EASE_MS = 420;
// Readable hold after the fourth card lands, by pace. The old single 760ms
// delay started the rake only 340ms after the card arrived, so the finished
// trick was gone before it could be read. Server trick pauses cover the
// poll, this hold, and the collect; keep the two in step.
const TRICK_READ_MS = Object.freeze({ relaxed: 1000, table: 800, fast: 500,
  // Multiplayer server pause is 1100ms. The solo table hold started the
  // rake at 1220ms, after the server had already cleared the trick, so
  // multiplayer reads for 240ms after the ease and rakes inside the pause.
  multiplayer: 240 });
const COLLECT_MS = 460;
const MULTIPLAYER_COLLECT_MS = 330;
const COLLECT_STAGGER_MS = 25; // cards leave in play order, not as one sheet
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
// Avatar manifest: seat poses, not one front reused everywhere.
//
// Tre, Dec 12 2026: characters should be slightly turned like solo, and
// multiplayer should carry the same view. Camera and CAST_SEATS were
// already the solo ones, yaw included. The flat read came from the art:
// a body painted square to camera stays square on a yawed plane. So each
// look now owns left, across, and right body poses plus its self back,
// and cut and Boston poses per seat. Solo art keeps its true seat:
// June Bug v6 is the left pose, Bertha v8 across, Peaches v7 right, and
// the Host v8 front across. No anatomy is ever flipped to fake a turn;
// hats, braids, glasses, cap, shirt pattern, and hands are identity.
//
// Install rule, chosen over probing for missing files: a pending slot
// names its exact file and canvas but installed stays false, so the
// loader never asks the server for art that does not exist and no 404
// reaches a phone console. To install a finished file, copy it into
// public/table/assets/ under the exact name, flip that one installed to
// true, and correct headRect only if the delivered head moved. No seat
// code changes. Until then the seat falls back to fallbackPose art, and
// diagnostics say poseMatched false instead of pretending.
// Canvas sizes follow the seat planes: left 640 by 720, across 550 by
// 720, right 565 by 720, cut 640 by 800, Boston 864 by 800. Existing
// proven files keep their real canvas and plane aspect. Head rectangles
// on pending slots are the briefed target: full head, hair or hat, and
// shoulder tops inside the canvas, torso running to the bottom edge,
// body turned toward table center, eyes on the trick, no painted cards.
// Portrait crops are [left, top, width] fractions of the animated
// portrait. Portraits serve medallions only, never 3D bodies.
const SEAT_POSES = Object.freeze({ 1: 'left', 2: 'across', 3: 'right' });
export const AVATAR_MANIFEST = Object.freeze({
  host: {
    back: 'cast-host-v7.webp', fallbackPose: 'across',
    poses: {
      left: { file: 'cast-host-left-v9.webp', installed: true, canvas: [640, 720], headRect: [0.333, 0.01, 0.666, 0.386], fit: { scale: 1.16, x: -0.02, y: -0.05 } },
      across: { file: 'cast-host-front-v8.webp', installed: true, canvas: [640, 820], aspect: 640 / 820, headRect: [0.331, 0.015, 0.692, 0.348], fit: { scale: 1.10, x: 0, y: -0.06 } },
      right: { file: 'cast-host-right-v9.webp', installed: true, canvas: [565, 720], headRect: [0.327, 0.008, 0.705, 0.378], fit: { scale: 1.14, x: 0.02, y: -0.05 } },
    },
    reactions: {
      cut: {
        left: { file: 'reaction-host-cut-left-v9.webp', installed: false, canvas: [640, 800], headRect: [0.32, 0.02, 0.74, 0.36] },
        across: { file: 'reaction-host-cut-across-v9.webp', installed: true, canvas: [640, 800], headRect: [0.326, 0.009, 0.673, 0.374] },
        right: { file: 'reaction-host-cut-right-v9.webp', installed: false, canvas: [640, 800], headRect: [0.26, 0.02, 0.68, 0.36] },
      },
      boston: {
        left: { file: 'reaction-host-boston-left-v9.webp', installed: false, canvas: [864, 800], headRect: [0.36, 0.10, 0.66, 0.42] },
        across: { file: 'reaction-host-boston-across-v9.webp', installed: true, canvas: [864, 800], headRect: [0.382, 0.070, 0.618, 0.432] },
        right: { file: 'reaction-host-boston-right-v9.webp', installed: false, canvas: [864, 800], headRect: [0.34, 0.10, 0.64, 0.42] },
      },
    },
    portrait: '/characters/char-host-final.webp', portraitCrop: [0, 0.08, 0.68],
    backPlane: null, // null keeps CAST_SEATS[0] exact
  },
  junebug: {
    back: 'cast-junebug-back-v8.webp', fallbackPose: 'left',
    backHeadRect: [0.360, 0.099, 0.921, 0.360],
    poses: {
      // The proven solo plane ratio, not raw padding. Painted turned
      // toward center from the left seat, so this is his left pose.
      left: { file: 'cast-junebug-v6.webp', installed: true, canvas: [642, 720], aspect: 0.86 / 0.97, headRect: HEAD_RECTS.junebug },
      across: { file: 'cast-junebug-across-v9.webp', installed: true, canvas: [550, 720], headRect: [0.262, 0.01, 0.734, 0.386], fit: { scale: 1.05, x: 0, y: -0.04 } },
      right: { file: 'cast-junebug-right-v9.webp', installed: true, canvas: [565, 720], headRect: [0.205, 0.01, 0.722, 0.416], fit: { scale: 1.08, x: 0.02, y: -0.04 } },
    },
    reactions: {
      cut: {
        left: { file: 'reaction-junebug-cut-v7.webp', installed: true, canvas: [520, 720] },
        across: { file: 'reaction-junebug-cut-across-v9.webp', installed: false, canvas: [640, 800], headRect: [0.25, 0.03, 0.75, 0.42] },
        right: { file: 'reaction-junebug-cut-right-v9.webp', installed: false, canvas: [640, 800], headRect: [0.22, 0.03, 0.68, 0.42] },
      },
      boston: {
        left: { file: 'reaction-junebug-boston-left-v9.webp', installed: false, canvas: [864, 800], headRect: [0.34, 0.10, 0.68, 0.44] },
        across: { file: 'reaction-junebug-boston-across-v9.webp', installed: true, canvas: [864, 800], headRect: [0.327, 0.008, 0.673, 0.401] },
        right: { file: 'reaction-junebug-boston-right-v9.webp', installed: false, canvas: [864, 800], headRect: [0.32, 0.10, 0.66, 0.44] },
      },
    },
    portrait: '/characters/char-junebug-final.webp', portraitCrop: [0.08, 0, 0.84],
    backPlane: { w: 0.94, h: 1.30, x: 0.46, y: 0.48 }, // foreground scale judged Dec 12
  },
  bertha: {
    back: 'cast-bertha-back-v8.webp', fallbackPose: 'across',
    backHeadRect: [0.485, 0.127, 0.904, 0.380],
    poses: {
      left: { file: 'cast-bertha-left-v9.webp', installed: true, canvas: [640, 720], headRect: [0.29, 0.012, 0.709, 0.487], fit: { scale: 1.10, x: -0.02, y: -0.05 } },
      across: { file: 'cast-bertha-v8.webp', installed: true, canvas: [547, 720], aspect: 0.90 / 1.18, headRect: HEAD_RECTS.bertha },
      right: { file: 'cast-bertha-right-v9.webp', installed: true, canvas: [565, 720], headRect: [0.308, 0.013, 0.756, 0.472], fit: { scale: 1.10, x: 0.02, y: -0.05 } },
    },
    reactions: {
      cut: {
        left: { file: 'reaction-bertha-cut-left-v9.webp', installed: false, canvas: [640, 800], headRect: [0.30, 0.02, 0.76, 0.43] },
        across: { file: 'reaction-bertha-cut-v8.webp', installed: true, canvas: [660, 720] },
        right: { file: 'reaction-bertha-cut-right-v9.webp', installed: false, canvas: [640, 800], headRect: [0.24, 0.02, 0.70, 0.43] },
      },
      boston: {
        left: { file: 'reaction-bertha-boston-left-v9.webp', installed: false, canvas: [864, 800], headRect: [0.36, 0.12, 0.67, 0.46] },
        across: { file: 'reaction-bertha-boston-v8.webp', installed: true, canvas: [720, 557] },
        right: { file: 'reaction-bertha-boston-right-v9.webp', installed: false, canvas: [864, 800], headRect: [0.33, 0.12, 0.64, 0.46] },
      },
    },
    portrait: '/characters/char-bertha-final.webp', portraitCrop: [0.12, 0.08, 0.68],
    backPlane: { w: 1.08, h: 1.50, x: 0.47, y: 0.42 }, // solo mass pass
  },
  peaches: {
    back: 'cast-peaches-back-v8.webp', fallbackPose: 'right',
    backHeadRect: [0.424, 0.150, 0.825, 0.420],
    poses: {
      left: { file: 'cast-peaches-left-v9.webp', installed: true, canvas: [640, 720], headRect: [0.306, 0.010, 0.694, 0.425], fit: { scale: 1.18, x: -0.02, y: -0.06 } },
      across: { file: 'cast-peaches-across-v9.webp', installed: true, canvas: [550, 720], headRect: [0.295, 0.008, 0.705, 0.379], fit: { scale: 1.10, x: 0, y: -0.06 } },
      // Painted turned toward center from the right seat in solo.
      right: { file: 'cast-peaches-v7.webp', installed: true, canvas: [568, 720], aspect: 0.76 / 0.97, headRect: HEAD_RECTS.peaches },
    },
    reactions: {
      cut: {
        left: { file: 'reaction-peaches-cut-left-v9.webp', installed: false, canvas: [640, 800], headRect: [0.28, 0.03, 0.76, 0.41] },
        across: { file: 'reaction-peaches-cut-across-v9.webp', installed: false, canvas: [640, 800], headRect: [0.25, 0.03, 0.73, 0.41] },
        right: { file: 'reaction-peaches-cut-v6.webp', installed: true, canvas: [423, 720] },
      },
      boston: {
        left: { file: 'reaction-peaches-boston-left-v9.webp', installed: false, canvas: [864, 800], headRect: [0.35, 0.10, 0.67, 0.43] },
        across: { file: 'reaction-peaches-boston-across-v9.webp', installed: true, canvas: [864, 800], headRect: [0.304, 0.006, 0.697, 0.431] },
        right: { file: 'reaction-peaches-boston-right-v9.webp', installed: false, canvas: [864, 800], headRect: [0.33, 0.10, 0.65, 0.43] },
      },
    },
    portrait: '/characters/char-peaches-final.webp', portraitCrop: [0.26, 0.05, 0.68],
    backPlane: { w: 1.02, h: 1.42, x: 0.47, y: 0.44 }, // solo mass pass
  },
});
const SOLO_AVATARS = Object.freeze(['host', 'junebug', 'bertha', 'peaches']);
// Reaction size travels as a share of the seat body height, taken from
// the proven solo planes. Aspect is the proven plane ratio. Peaches cut
// leans in at the right seat because her braids reach the source edge.
// Boston arms are wide, so a side seat caps width instead of losing hands
// off the glass; the whole pose scales, nothing is cropped.
const AVATAR_REACTIONS = Object.freeze({
  host: { cut: { heightShare: 0.96, aspect: 0.80, yOffset: -0.01 },
    boston: { heightShare: 0.86, aspect: 1.08, yOffset: 0, maxSideWidth: 0.88 } },
  junebug: { cut: { heightShare: 0.93 / 0.97, aspect: 0.67 / 0.93, yOffset: -0.02,
      headRect: HEAD_RECTS.junebugCut },
    boston: { heightShare: 0.86, aspect: 1.08, yOffset: 0, maxSideWidth: 0.88 } },
  bertha: { cut: { heightShare: 1.05 / 1.18, aspect: 0.96 / 1.05, yOffset: -0.02,
      headRect: HEAD_RECTS.berthaCut },
    // Side Boston leans in instead of shrinking to a doll: the cap and
    // offsets were judged on the right seat phone frame, hands whole.
    boston: { heightShare: 0.95 / 1.18, aspect: 1.22 / 0.95, yOffset: 0.03,
      maxSideWidth: 0.94, xOffsets: { 1: 0.10, 3: -0.10 },
      headRect: HEAD_RECTS.berthaBoston } },
  peaches: { cut: { heightShare: 1.01 / 0.97, aspect: 0.59 / 1.01, yOffset: -0.01,
      xOffsets: { 3: -0.07 }, headRect: HEAD_RECTS.peachesCut },
    boston: { heightShare: 0.86, aspect: 1.08, yOffset: 0, maxSideWidth: 0.88 } },
});
// A missing front becomes a seated portrait token in the real chair.
// This size reads across a phone table without pretending to be a body.
const MEDALLION_SIZE = Object.freeze({ 1: 0.52, 2: 0.62, 3: 0.52 });
const MEDALLION_Y = Object.freeze({ 1: 1.36, 2: 1.44, 3: 1.36 });
const MEDALLION_HEAD_RECT = Object.freeze([0.07, 0.05, 0.93, 0.91]);

// Landscape width pays for true nine and three o'clock seats. Portrait
// cannot afford them, so the side seats, their reactions, shadows, and
// held fans spread by this much only on a phone on its side, which also
// stops June Bug and Peaches crowding Bertha across the table.
const LANDSCAPE_SIDE_SPREAD = 0.22;
const FAN_SPREAD_SHARE = 0.8; // Hands reach in, so fans spread a little less.
// Share of the frame height the portrait camera lifts the whole scene by
// (view offset), so the table plays in the upper-middle band of a tall
// phone instead of crowding the hand. See the portrait branch of resize.
const PORTRAIT_FRAME_LIFT_SHARE = 0.09;
// Short portrait phones (iPhone SE class, 720px and under) get a smaller
// lift and a longer lens position, because their chrome and hand are the
// same height as a tall phone's while the middle band is not.
const SHORT_PORTRAIT_MAX_HEIGHT_PX = 720;
const SHORT_PORTRAIT_FRAME_LIFT_SHARE = 0.055;
const SHORT_PORTRAIT_CAMERA_Z = 3.55;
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
function texture(loader, name, repeat, assetBase = 'assets/') {
  const tex = loader.load(`${assetBase}${name}`);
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
  // Seat contact shadows on the felt are dynamic in createTableView:
  // they must follow the landscape spread and leave with an empty chair,
  // which a shadow baked into the table could never do.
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
export function createTableView(canvas, assetBase = 'assets/') {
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
  // Reduced motion is read live, not once: a player who turns it on
  // mid game gets still cards, bodies, and camera from the next frame.
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduced = motionQuery.matches;
  if (motionQuery.addEventListener) {
    motionQuery.addEventListener('change', (event) => { reduced = event.matches; });
  }
  const cameraHome = new THREE.Vector3(0, 2.52, 2.92);
  const cameraTarget = new THREE.Vector3(0, 0.87, -0.25);
  camera.position.copy(cameraHome);

  const loader = new THREE.TextureLoader();
  const tex = {};
  for (const [key, name] of Object.entries(ASSET_MANIFEST.textures)) {
    tex[key] = texture(loader, name, key === 'wall' ? 2 : key === 'floor' ? 3 : 0, assetBase);
  }
  // Avatar files reuse the room manifest loads when the filename matches,
  // so solo fetches no duplicate cast. A future drop-in file loads here
  // from its one manifest line.
  const texturesByFile = {};
  for (const [key, name] of Object.entries(ASSET_MANIFEST.textures)) {
    texturesByFile[name] = tex[key];
  }
  /* Purpose: one texture by filename, shared when two slots name one file. */
  const textureByFile = (file) => file
    ? (texturesByFile[file] || (texturesByFile[file] = texture(loader, file, 0, assetBase)))
    : null;
  /* Purpose: a pose texture only when its slot says installed. Pending
   * Gemini slots are never fetched, so missing art costs no 404. */
  const poseTexture = (pose) => pose && pose.installed ? textureByFile(pose.file) : null;
  const avatarTextures = {};
  for (const [avatar, art] of Object.entries(AVATAR_MANIFEST)) {
    avatarTextures[avatar] = {
      back: textureByFile(art.back),
      poses: Object.fromEntries(Object.entries(art.poses)
        .map(([pose, slot]) => [pose, poseTexture(slot)])),
      reactions: Object.fromEntries(Object.entries(art.reactions).map(([kind, poses]) =>
        [kind, Object.fromEntries(Object.entries(poses)
          .map(([pose, slot]) => [pose, poseTexture(slot)]))])),
    };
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
  // Multiplayer avatar state. Solo starts and stays on SOLO_AVATARS; only
  // setAvatars moves a look. One dynamic reaction plane is enough because
  // a multiplayer cut or Boston names one person, never the whole cast.
  let seatAvatars = [...SOLO_AVATARS];
  let seatBodyModes = ['back', 'front', 'front', 'front'];
  let presentSeats = new Set([0, 1, 2, 3]);
  let foregroundVisible = true;
  let avatarReaction = null; // { kind, seat, avatar, until, mode, dimSeats }
  SOLO_AVATARS.forEach((avatar, seat) => { cast[seat].userData.headRect = HEAD_RECTS[avatar]; });
  const medallionTextures = {};
  const avatarReactionMesh = castPlane(scene, tex.berthaCut, 0.8, 0.9, 0, 1.3, -1.12, 3);
  avatarReactionMesh.visible = false;
  avatarReactionMesh.userData = { seat: 2, baseY: 1.3, baseX: 0, lift: 0, headRect: null };
  // Which painted pose each seat truly wears right now. Solo starts
  // matched at every seat, which is the composition multiplayer owes.
  let seatPoseArt = ['back', 'left', 'across', 'right'];
  let seatPoseFiles = SOLO_AVATARS.map((avatar, seat) => seat === 0
    ? AVATAR_MANIFEST[avatar].back
    : AVATAR_MANIFEST[avatar].poses[SEAT_POSES[seat]].file);
  // Contact shadows: cheap soft blobs, no extra shadow map. Bodies get
  // one on the felt where they lean in, over the chair floor shadow and
  // wall shadow they already had. Trick cards get one that tracks the
  // card on the felt, because the real shadow map alone read faint at
  // phone size and a card in the air must still ground itself.
  const contactTexture = radialTexture([[0, 'rgba(0,0,0,0.78)'],
    [0.68, 'rgba(0,0,0,0.52)'], [1, 'rgba(0,0,0,0)']]);
  const bodyContacts = {};
  for (const seat of [1, 2, 3]) {
    const spot = CAST_SEATS[seat];
    const disc = softDisc(scene, contactTexture, 0.37, spot.x * 0.92,
      TABLE_TOP + 0.018, Math.max(spot.z + 0.10, -0.76), 0.52, 0.92);
    disc.userData = { seat, baseX: spot.x * 0.92 };
    disc.renderOrder = 1;
    bodyContacts[seat] = disc;
  }
  // Turn glow: a warm halo behind the active body, big enough to read
  // across a phone without washing the face. The DOM plate carries the
  // word TURN too, so the turn is never color or light alone.
  const turnGlow = new THREE.Mesh(new THREE.PlaneGeometry(1.32, 1.42),
    new THREE.MeshBasicMaterial({
      map: radialTexture([[0, 'rgba(255,218,128,1)'],
        [0.45, 'rgba(255,184,74,0.68)'], [1, 'rgba(255,178,72,0)']]),
      transparent: true, opacity: 0.95, depthWrite: false,
    }));
  // A gold ring on the felt at the active seat too. The halo alone
  // blended into the warm wall in the first level up frames; the ring
  // sits on green felt and cannot hide there.
  const turnRing = new THREE.Mesh(new THREE.RingGeometry(0.155, 0.195, 44),
    new THREE.MeshBasicMaterial({ color: '#ffd166', transparent: true,
      opacity: 0.98, side: THREE.DoubleSide, depthWrite: false }));
  turnRing.rotation.x = -Math.PI / 2;
  turnRing.renderOrder = 6;
  turnRing.visible = false;
  scene.add(turnRing);
  turnGlow.renderOrder = 1;
  turnGlow.visible = false;
  turnGlow.userData = { seat: null, baseX: 0 };
  scene.add(turnGlow);
  // Reaction fallback mark: ring plus word on the felt at the seat, for
  // a cut or Boston whose painted pose does not exist yet. Rebuilt per
  // reaction because the word changes; two meshes is a fair price.
  const reactionMark = new THREE.Group();
  reactionMark.visible = false;
  scene.add(reactionMark);

  /* Purpose: draw one circular portrait token for a missing front. The
   * animated portrait stays plainly a medallion in a gold ring, with a
   * short dark stem to the chair. It is never dressed up as a body.
   * Side effect: the canvas redraws once when the portrait arrives. */
  function medallionTexture(avatar) {
    if (medallionTextures[avatar]) return medallionTextures[avatar];
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = MAX_ANISOTROPY;
    medallionTextures[avatar] = map;
    /* Purpose: paint the token, with the portrait when it has loaded and
     * a plain initial before then or if the portrait cannot load. */
    const paint = (image) => {
      ctx.clearRect(0, 0, 512, 512);
      ctx.fillStyle = 'rgba(24,15,9,0.94)';
      ctx.beginPath(); ctx.roundRect(238, 392, 36, 82, 18); ctx.fill();
      ctx.beginPath(); ctx.ellipse(256, 478, 92, 18, 0, 0, Math.PI * 2); ctx.fill();
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 10;
      ctx.fillStyle = '#10251d';
      ctx.beginPath(); ctx.arc(256, 238, 202, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.beginPath(); ctx.arc(256, 238, 188, 0, Math.PI * 2); ctx.clip();
      if (image) {
        const [left, top, width] = AVATAR_MANIFEST[avatar].portraitCrop;
        ctx.drawImage(image, left * image.naturalWidth, top * image.naturalHeight,
          width * image.naturalWidth, width * image.naturalWidth, 68, 50, 376, 376);
      } else {
        ctx.fillStyle = '#ffd968'; ctx.font = '700 180px Georgia, serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(avatar.charAt(0).toUpperCase(), 256, 246);
      }
      ctx.restore();
      ctx.strokeStyle = '#e9b84f'; ctx.lineWidth = 16;
      ctx.beginPath(); ctx.arc(256, 238, 196, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,243,218,0.75)'; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(256, 238, 184, 0, Math.PI * 2); ctx.stroke();
      map.needsUpdate = true;
    };
    paint(null);
    const image = new Image();
    image.onload = () => paint(image);
    image.src = AVATAR_MANIFEST[avatar].portrait;
    return map;
  }

  /* Purpose: the one visibility rule for cast planes and wall shadows.
   * Presence, body mode, the modal foreground rule, and a covering
   * multiplayer reaction all have to agree before a plane shows. */
  function refreshCastVisibility() {
    for (const seat of [0, 1, 2, 3]) {
      // Solo reaction planes count too: app.js asks about the Host on
      // every render, and that must never unhide a body mid reaction.
      const covered = (avatarReaction && avatarReaction.mode === 'art'
        && avatarReaction.seat === seat)
        || Object.values(reactions).some((mesh) => mesh.visible && mesh.userData.seat === seat);
      cast[seat].visible = presentSeats.has(seat) && seatBodyModes[seat] !== 'none'
        && !covered && (seat !== 0 || foregroundVisible);
      const shade = cast[seat].userData.wallShadow;
      if (shade) shade.visible = presentSeats.has(seat) && seatBodyModes[seat] === 'front';
      const contact = bodyContacts[seat];
      if (contact) contact.visible = presentSeats.has(seat) && seatBodyModes[seat] === 'front';
    }
  }

  /* Purpose: put one avatar on one relative seat. Non-self real fronts
   * keep the seat height, depth, and turn, with width from the look. A
   * missing front gets the medallion token. Self gets a real back or no
   * plane at all; the DOM plate carries that medallion instead. */
  function dressSeat(seat, avatar) {
    const mesh = cast[seat];
    const spot = CAST_SEATS[seat];
    seatAvatars[seat] = avatar;
    if (!avatar) {
      seatBodyModes[seat] = 'none'; seatPoseArt[seat] = 'none';
      seatPoseFiles[seat] = null; mesh.userData.headRect = null; return;
    }
    const art = AVATAR_MANIFEST[avatar];
    let mode = 'none'; let map = null; let plane = null; let headRect = null;
    if (seat === 0) {
      if (avatarTextures[avatar].back) {
        mode = 'back'; map = avatarTextures[avatar].back;
        plane = art.backPlane || spot;
        headRect = art.backHeadRect || HEAD_RECTS.host;
        seatPoseArt[seat] = 'back'; seatPoseFiles[seat] = art.back;
      }
    } else if (avatarTextures[avatar].poses[SEAT_POSES[seat]]
      || avatarTextures[avatar].poses[art.fallbackPose]) {
      // The seat pose when its art has landed, the look's one proven
      // body until then. Same solo seat geometry either way; only the
      // painting changes, and diagnostics name which one is on.
      const wanted = SEAT_POSES[seat];
      const worn = avatarTextures[avatar].poses[wanted] ? wanted : art.fallbackPose;
      const slot = art.poses[worn];
      mode = 'front'; map = avatarTextures[avatar].poses[worn];
      const aspect = slot.aspect || slot.canvas[0] / slot.canvas[1];
      // Solo mass pass, Tre Dec 12: Gemini subjects sat smaller inside
      // their canvases than proven solo art. Per pose fit restores head
      // and torso mass and rail overlap without moving camera or seats.
      const fit = slot.fit || { scale: 1, x: 0, y: 0 };
      plane = { w: spot.h * aspect * fit.scale, h: spot.h * fit.scale,
        x: spot.x + fit.x, y: spot.y + fit.y };
      headRect = slot.headRect;
      seatPoseArt[seat] = worn; seatPoseFiles[seat] = slot.file;
    } else {
      mode = 'medallion'; map = medallionTexture(avatar);
      plane = { w: MEDALLION_SIZE[seat], h: MEDALLION_SIZE[seat],
        x: spot.x, y: MEDALLION_Y[seat] };
      headRect = MEDALLION_HEAD_RECT;
      seatPoseArt[seat] = 'medallion'; seatPoseFiles[seat] = null;
    }
    seatBodyModes[seat] = mode;
    mesh.userData.headRect = headRect;
    if (!plane) return;
    mesh.geometry.dispose();
    mesh.geometry = new THREE.PlaneGeometry(plane.w, plane.h);
    mesh.material.map = map;
    mesh.material.alphaTest = mode === 'medallion' ? 0.02 : 0.08;
    mesh.material.needsUpdate = true;
    mesh.userData.baseX = plane.x;
    mesh.userData.baseY = plane.y;
    mesh.position.set(plane.x, plane.y, spot.z);
    mesh.rotation.y = spot.yaw;
    mesh.renderOrder = spot.order;
  }

  /* Purpose: dress every relative seat from players or avatar ids.
   * Entries may be player objects, id strings, or empty seats. Unknown
   * ids read as empty rather than inventing a person. Same looks are a
   * no-op, so a state broadcast cannot restart a reaction or a breath. */
  function setAvatars(byRelative) {
    const next = [0, 1, 2, 3].map((seat) => {
      const entry = (byRelative || [])[seat];
      const id = typeof entry === 'string' ? entry : entry && entry.avatar;
      return AVATAR_MANIFEST[id] ? id : null;
    });
    if (next.every((id, seat) => id === seatAvatars[seat])) return;
    avatarReaction = null;
    avatarReactionMesh.visible = false;
    reactionMark.visible = false;
    next.forEach((id, seat) => dressSeat(seat, id));
    applySideSpread(sideSpread);
    refreshCastVisibility();
    setActiveSeat(activeSeat);
  }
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
    for (const mesh of [...Object.values(cast), ...Object.values(reactions), avatarReactionMesh]) {
      mesh.position.x = mesh.userData.baseX + shift(mesh.userData.seat);
      const shade = mesh.userData.wallShadow;
      if (shade) shade.position.x = shade.userData.baseX + shift(mesh.userData.seat);
    }
    peachesGlow.position.x = CAST_SEATS[3].x + spread;
    for (const disc of Object.values(bodyContacts)) {
      disc.position.x = disc.userData.baseX + shift(disc.userData.seat);
    }
    if (turnGlow.userData.seat != null) {
      turnGlow.position.x = turnGlow.userData.baseX + shift(turnGlow.userData.seat);
    }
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

  /* Purpose: ring and word on the felt at one seat, the honest
   * fallback when no painted cut or Boston pose exists for a person.
   * Light and lift alone were easy to miss on a phone; the word is not. */
  function showReactionMark(kind, seat) {
    reactionMark.clear();
    const home = SEAT_ORIGINS[seat];
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.185, 0.225, 44),
      new THREE.MeshBasicMaterial({ color: kind === 'cut' ? '#ffd166' : '#e9b84f',
        transparent: true, opacity: 0.98, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(home.x * 0.94, TABLE_TOP + 0.024, home.z * 0.94);
    ring.renderOrder = 6;
    const label = feltLabel(kind === 'cut' ? 'CUT' : 'BOSTON', '#5d3a08');
    label.position.set(home.x * 0.94, TABLE_TOP + 0.026, home.z * 0.94);
    reactionMark.add(ring, label);
    reactionMark.visible = true;
  }

  /* Purpose: one multiplayer reaction for the named person only. The
   * seat pose shows when its art has landed, then the look's proven
   * reaction at that seat, then focus with a ring and word on the felt.
   * Self never gets a face turned back at the camera. Returns art,
   * focus, or none so tests can name what truly happened. */
  function reactAvatar(kind, relativeSeat, avatar, durationMs = 1600, options = {}) {
    if (!['cut', 'boston'].includes(kind) || ![0, 1, 2, 3].includes(relativeSeat)
      || !AVATAR_MANIFEST[avatar]) return 'none';
    const art = AVATAR_MANIFEST[avatar];
    const wanted = SEAT_POSES[relativeSeat] || null;
    const textures = avatarTextures[avatar].reactions[kind];
    // Seat pose first, then any proven pose for this person and kind.
    const worn = relativeSeat === 0 ? null
      : textures[wanted] ? wanted
        : Object.keys(textures).find((pose) => textures[pose]) || null;
    const map = worn ? textures[worn] : null;
    avatarReaction = { kind, seat: relativeSeat, avatar,
      until: performance.now() + durationMs, mode: map ? 'art' : 'focus',
      poseArt: worn, poseMatched: Boolean(worn && worn === wanted),
      poseFile: worn ? art.reactions[kind][worn].file : null,
      dimSeats: (options.dimSeats || []).filter((seat) => seat !== relativeSeat) };
    reactionMark.visible = false;
    if (map) {
      const spot = CAST_SEATS[relativeSeat];
      const shape = AVATAR_REACTIONS[avatar][kind];
      const slot = art.reactions[kind][worn];
      // A landed seat pose carries its own canvas and head target. The
      // proven older files keep the shape judged on the phone in v7.
      const aspect = slot.headRect ? slot.canvas[0] / slot.canvas[1] : shape.aspect;
      let h = spot.h * shape.heightShare;
      let w = h * aspect;
      const maxSideWidth = shape.maxSideWidth || 0.88;
      if (relativeSeat !== 2 && w > maxSideWidth) {
        h *= maxSideWidth / w; w = maxSideWidth;
      }
      avatarReactionMesh.geometry.dispose();
      avatarReactionMesh.geometry = new THREE.PlaneGeometry(w, h);
      avatarReactionMesh.material.map = map;
      avatarReactionMesh.material.alphaTest = 0.08;
      avatarReactionMesh.material.needsUpdate = true;
      avatarReactionMesh.userData = { ...avatarReactionMesh.userData,
        seat: relativeSeat, baseY: spot.y + shape.yOffset,
        baseX: spot.x + ((shape.xOffsets || {})[relativeSeat] || 0),
        lift: 0, headRect: slot.headRect || shape.headRect || null };
      avatarReactionMesh.position.set(avatarReactionMesh.userData.baseX,
        avatarReactionMesh.userData.baseY, spot.z);
      avatarReactionMesh.rotation.y = spot.yaw;
      avatarReactionMesh.visible = true;
      applySideSpread(sideSpread);
    } else {
      avatarReactionMesh.visible = false;
      showReactionMark(kind, relativeSeat);
    }
    refreshCastVisibility();
    focus(relativeSeat, durationMs);
    setActiveSeat(activeSeat); // paints the dim seats over turn colors
    return avatarReaction.mode;
  }

  const trickGroup = new THREE.Group();
  scene.add(trickGroup);
  let shownKey = '';
  let animations = [];
  let pulses = [];
  let trickMarks = []; // LED and BOOK labels plus the winner ring
  let marksHideAt = 0; // when the rake starts, so no label orphans on felt
  let cardShadows = []; // { mesh, shadow } blobs tracked on the felt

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
    reduced = motionQuery.matches;
    const key = plays.map((p) => `${p.seat}:${p.card.id}`).join('|') + `|w${winnerSeat}|c${cut}`;
    if (key === shownKey) return;
    const before = new Set(shownKey.split('|'));
    shownKey = key;
    trickGroup.clear();
    animations = [];
    pulses = [];
    trickMarks = [];
    cardShadows = [];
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
      // Blob contact shadow, a little larger than the card. The frame
      // loop keeps it on the felt under the card, softer and wider
      // while the card is in the air, tight once it lands.
      const shadow = new THREE.Mesh(
        new THREE.PlaneGeometry(TRICK_CARD_W * 1.34, TRICK_CARD_H * 1.24),
        new THREE.MeshBasicMaterial({ map: contactTexture, transparent: true,
          opacity: 0.85, depthWrite: false }));
      shadow.rotation.x = -Math.PI / 2;
      shadow.position.set(mesh.position.x, TABLE_TOP + 0.019, mesh.position.z);
      shadow.renderOrder = 2;
      trickGroup.add(shadow);
      cardShadows.push({ mesh, shadow });
      trickGroup.add(mesh);
      if (winnerSeat !== null && winnerSeat !== undefined && !reduced) {
        // The winner rakes the whole book in after the table has seen it.
        // Marks leave with the cards instead of orphaning on the felt.
        const home = SEAT_ORIGINS[winnerSeat];
        marksHideAt = performance.now() + collectDelayMs(pace);
        animations.push({
          mesh, from: end.clone(),
          end: new THREE.Vector3(home.x * 0.92, TABLE_TOP + 0.05 + index * 0.005, home.z * 0.92),
          // Play order stagger and a turn to face the winner, so the
          // rake reads as a hand gathering cards, not four sliding tiles.
          start: marksHideAt + index * COLLECT_STAGGER_MS,
          duration: pace === 'multiplayer' ? MULTIPLAYER_COLLECT_MS : COLLECT_MS,
          arc: 0.035, spinFrom: slot.spin,
          spinTo: CAST_SEATS[winnerSeat] ? CAST_SEATS[winnerSeat].yaw : 0,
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
    avatarReactionMesh.material.color.set('#ffffff');
    // Halo behind a non-self active body. Self gets the banner and the
    // TURN plate instead; a halo in the foreground would veil the felt.
    if (seat != null && seat !== 0 && presentSeats.has(seat)) {
      const spot = CAST_SEATS[seat];
      turnGlow.userData = { seat, baseX: spot.x };
      turnGlow.position.set(spot.x, spot.y + 0.04, spot.z - 0.10);
      turnGlow.rotation.y = spot.yaw;
      turnGlow.visible = true;
      applySideSpread(sideSpread);
    } else {
      turnGlow.visible = false;
      turnGlow.userData.seat = null;
    }
    if (seat != null && presentSeats.has(seat)) {
      const home = SEAT_ORIGINS[seat];
      turnRing.position.set(home.x * 0.94, TABLE_TOP + 0.023, home.z * 0.94);
      turnRing.visible = true;
    } else turnRing.visible = false;
    // A live multiplayer reaction keeps its dim seats through broadcasts.
    if (avatarReaction) {
      for (const dim of avatarReaction.dimSeats) {
        if (cast[dim]) cast[dim].material.color.set('#9a8874');
      }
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
      // Layout pass (Dec 27): pulled back a touch more and the whole frame
      // shifted up by a view offset, because the table used to sit in the
      // lower half: its near rim crowded the hand while the wall above
      // sat empty, and the turn banner stack landed on the trick. Now the
      // full table (rail to body bottom) projects into the band between
      // the top chrome and the hand, the trick owns the felt center, and
      // the DOM stack above the hand clears every card. The offset is a
      // share of height so tall phones shift the same, proportionally.
      camera.fov = 68; cameraHome.set(0, 2.50, 3.30); cameraTarget.set(0, 0.92, -0.18);
      camera.setViewOffset(w, h, 0, Math.round(h * PORTRAIT_FRAME_LIFT_SHARE), w, h);
      // A short portrait phone (iPhone SE class) has no spare band: the
      // chrome and the hand take the same pixels as on a tall phone, so
      // the room steps back and lifts less, or heads meet the status pill
      // and the rim meets the hand at once.
      if (h <= SHORT_PORTRAIT_MAX_HEIGHT_PX) {
        cameraHome.set(0, 2.50, SHORT_PORTRAIT_CAMERA_Z);
        camera.setViewOffset(w, h, 0, Math.round(h * SHORT_PORTRAIT_FRAME_LIFT_SHARE), w, h);
      }
    } else if (camera.aspect < 1.1) {
      camera.clearViewOffset();
      camera.fov = 54; cameraHome.set(0, 2.25, 2.85); cameraTarget.set(0, 0.92, -0.22);
    } else {
      camera.clearViewOffset();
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
      if (a.spinTo != null) a.mesh.rotation.y = a.spinFrom + (a.spinTo - a.spinFrom) * ease;
      return t < 1;
    });
    // Card blobs stay on the felt under their card. Height above the
    // felt widens and fades the blob, the way a real shadow behaves.
    for (const { mesh, shadow } of cardShadows) {
      const lift = Math.max(0, mesh.position.y - (TABLE_TOP + 0.03));
      shadow.position.x = mesh.position.x + 0.018;
      shadow.position.z = mesh.position.z + 0.022;
      shadow.rotation.z = -mesh.rotation.y;
      const spread = 1 + lift * 1.5;
      shadow.scale.set(spread, spread, 1);
      shadow.material.opacity = Math.max(0.30, 0.88 - lift * 1.4);
    }
    if (turnGlow.visible) {
      turnGlow.material.opacity = reduced ? 0.95
        : 0.86 + Math.sin(now / 620) * 0.12;
    }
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
    if (avatarReaction && now > avatarReaction.until) {
      avatarReaction = null;
      avatarReactionMesh.visible = false;
      reactionMark.visible = false;
      refreshCastVisibility();
      setActiveSeat(activeSeat); // undim whoever the reaction dimmed
    }
    // Quiet life: breath, a sway, turn lift, and a brief focus lift. No bounce.
    for (const mesh of [...Object.values(cast), ...Object.values(reactions), avatarReactionMesh]) {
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
    /* Purpose: project one head rectangle to glass pixels. Plane yaw
     * and the live spread are in the mesh, breath is not, so the numbers
     * are stable enough for a test to assert margins on. */
    const projectRect = (mesh, rect) => {
      if (!rect) return null;
      const [u0, v0, u1, v1] = rect;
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
      return {
        left: round(Math.min(...points.map((point) => point.x))),
        top: round(Math.min(...points.map((point) => point.y))),
        right: round(Math.max(...points.map((point) => point.x))),
        bottom: round(Math.max(...points.map((point) => point.y))),
        visible: mesh.visible,
      };
    };
    /* Purpose: named pose heads for the solo proofs, following whichever
     * relative seat truly wears each look. A medallion or missing back
     * has no body head here; avatars below names that mode plainly. */
    const headBounds = () => {
      const bounds = {};
      seatAvatars.forEach((avatar, seat) => {
        if (avatar && ['front', 'back'].includes(seatBodyModes[seat])
          && cast[seat].userData.headRect) {
          bounds[avatar] = projectRect(cast[seat], cast[seat].userData.headRect);
        }
      });
      for (const [name, mesh] of Object.entries(reactions)) {
        bounds[name] = projectRect(mesh, HEAD_RECTS[name]);
      }
      return bounds;
    };
    /* Purpose: avatar and body mode by relative seat, with the live
     * plane and projected head or token, so a test can prove a person
     * moved seats and no head left the glass. */
    const avatarBounds = () => [0, 1, 2, 3].map((seat) => ({
      relativeSeat: seat,
      avatar: seatAvatars[seat],
      bodyMode: presentSeats.has(seat) ? seatBodyModes[seat] : 'none',
      pose: seat === 0 ? 'back' : SEAT_POSES[seat],
      poseArt: seatPoseArt[seat],
      poseMatched: seatPoseArt[seat] === (seat === 0 ? 'back' : SEAT_POSES[seat]),
      poseFile: seatPoseFiles[seat],
      present: presentSeats.has(seat),
      visible: cast[seat].visible,
      plane: { w: cast[seat].geometry.parameters.width,
        h: cast[seat].geometry.parameters.height,
        x: cast[seat].position.x, y: cast[seat].userData.baseY,
        z: cast[seat].position.z, yaw: cast[seat].rotation.y },
      head: presentSeats.has(seat) ? projectRect(cast[seat], cast[seat].userData.headRect) : null,
    }));
    /* Purpose: project world points to one glass pixel rect, so a test can
     * assert whole shapes (a trick card, the felt, the table silhouette)
     * against the DOM overlays instead of single anchor points. */
    const pxRect = (points) => {
      const px = points.map(([x, y, z]) => {
        const pct = at(x, y, z);
        return { x: pct.x * canvas.clientWidth / 100, y: pct.y * canvas.clientHeight / 100 };
      });
      const round = (value) => Math.round(value * 10) / 10;
      return {
        left: round(Math.min(...px.map((point) => point.x))),
        top: round(Math.min(...px.map((point) => point.y))),
        right: round(Math.max(...px.map((point) => point.x))),
        bottom: round(Math.max(...px.map((point) => point.y))),
      };
    };
    /* Purpose: the glass rect of one flat footprint on the felt. */
    const flatRect = (cx, y, cz, halfW, halfD) => pxRect([
      [cx - halfW, y, cz - halfD], [cx + halfW, y, cz - halfD],
      [cx - halfW, y, cz + halfD], [cx + halfW, y, cz + halfD],
    ]);
    /* Purpose: the glass rect of a whole ring at one height: the felt edge
     * or one edge of the table body, sampled so perspective cannot hide a
     * bulge between the cardinal points. */
    const ringRect = (radius, y) => pxRect(Array.from({ length: 24 }, (_, i) => {
      const angle = (i / 24) * Math.PI * 2;
      return [Math.cos(angle) * radius, y, Math.sin(angle) * radius];
    }));
    /* Purpose: union of glass rects, for shapes built from several edges. */
    const unionRect = (rects) => ({
      left: Math.min(...rects.map((rect) => rect.left)),
      top: Math.min(...rects.map((rect) => rect.top)),
      right: Math.max(...rects.map((rect) => rect.right)),
      bottom: Math.max(...rects.map((rect) => rect.bottom)),
    });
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
      reducedMotion: reduced,
      loopRunning: Boolean(frameId),
      activeSeat,
      turnGlowVisible: turnGlow.visible,
      turnRingVisible: turnRing.visible,
      bodyContacts: Object.values(bodyContacts).filter((d) => d.visible).length,
      cardShadows: cardShadows.length,
      reactionMarkVisible: reactionMark.visible,
      seats: [0, 1, 2, 3].map((seat) => at(CAST_SEATS[seat].x, 1.02, CAST_SEATS[seat].z)),
      trickSlots: TRICK_SLOTS.map((slot) => at(slot.x, TABLE_TOP, slot.z)),
      berthaCardTop: at(TRICK_SLOTS[2].x, TABLE_TOP, TRICK_SLOTS[2].z - TRICK_CARD_H / 2),
      // Whole shapes in glass pixels: the four trick cards as one zone no
      // overlay may enter, the felt ellipse, and the full table silhouette
      // from rail top to body bottom (the rim that must stay in view).
      trickZone: unionRect(TRICK_SLOTS.map((slot) => flatRect(slot.x, TABLE_TOP + 0.02,
        slot.z, TRICK_CARD_W / 2, TRICK_CARD_H / 2))),
      trickCards: TRICK_SLOTS.map((slot) => flatRect(slot.x, TABLE_TOP + 0.02,
        slot.z, TRICK_CARD_W / 2, TRICK_CARD_H / 2)),
      feltZone: ringRect(FELT_RADIUS, TABLE_TOP + 0.014),
      // Held fans as glass rects, measured off the real card meshes (a
      // hand formula missed the fan's true place by a card height), so a
      // plate can be proven clear of the cards a player is holding, not
      // just the trick. An empty hand reports null.
      heldFans: Object.fromEntries([1, 2, 3].map((seat) => {
        const points = [];
        const group = heldGroups[seat];
        if (group) group.children.forEach((card) => {
          card.updateWorldMatrix(true, false);
          const halfW = HELD_CARD_W / 2;
          for (const [lx, ly] of [[-halfW, 0], [halfW, 0], [-halfW, HELD_CARD_H], [halfW, HELD_CARD_H]]) {
            const v = new THREE.Vector3(lx, ly, 0).applyMatrix4(card.matrixWorld);
            points.push([v.x, v.y, v.z]);
          }
        });
        return [seat, points.length ? pxRect(points) : null];
      })),
      tableZone: unionRect([ringRect(TABLE_RADIUS, TABLE_TOP + 0.035),
        ringRect(TABLE_RADIUS * 0.97, TABLE_TOP - 0.11)]),
      heads: headBounds(),
      avatars: avatarBounds(),
      avatarReaction: avatarReaction ? { kind: avatarReaction.kind,
        relativeSeat: avatarReaction.seat, avatar: avatarReaction.avatar,
        mode: avatarReaction.mode, poseArt: avatarReaction.poseArt,
        poseMatched: avatarReaction.poseMatched, poseFile: avatarReaction.poseFile,
        dimSeats: [...avatarReaction.dimSeats],
        head: projectRect(avatarReactionMesh, avatarReactionMesh.userData.headRect) } : null,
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
  function setHostVisible(visible) {
    foregroundVisible = Boolean(visible);
    refreshCastVisibility();
  }

  /* Purpose: show only seats that exist in a multiplayer lobby. Empty
   * chairs stay empty instead of inventing people before bots are seated. */
  function setSeatsVisible(seats) {
    presentSeats = new Set(seats || []);
    refreshCastVisibility();
  }

  return { setTrick, setActiveSeat, resize, setHeldCounts, react, focus,
    setHostVisible, setSeatsVisible, setAvatars, reactAvatar, diagnostics };
}
