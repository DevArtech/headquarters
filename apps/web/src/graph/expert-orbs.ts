import * as THREE from "three";

/**
 * The Experts' orbs in the 3D graph: each a small cousin of G.A.R.T.H.'s (Orb3D.tsx), in the same family but far
 * simpler. A plasma core with a fresnel rim (a gentle wobble instead of simplex noise), a soft glow, one tilted ring
 * and a few dozen motes swirling round it. Four small draws each, in the graph's own scene and context, with shared
 * geometry; only the colour and a few numbers are its own. A gentle heartbeat while a task is using it; its glow
 * grows with its note count. Placed and sized by the layout (space.ts, kind "expert").
 */

export interface ExpertOrbLook {
  /** Its point's index in the view's arrays. */
  i: number;
  id: string;
  colour: THREE.Color;
}

const TAU = Math.PI * 2;

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

export function createExpertOrbs(scene: THREE.Scene, uScale: { value: number }, motes: number) {
  const additive = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending } as const;
  // shared by every orb
  const coreGeo = new THREE.IcosahedronGeometry(0.62, 3);
  const ringGeo = new THREE.BufferGeometry().setFromPoints(Array.from({ length: 73 }, (_, k) => new THREE.Vector3(Math.cos((k / 72) * TAU) * 1.5, Math.sin((k / 72) * TAU) * 1.5, 0)));
  const moteGeo = new THREE.BufferGeometry();
  {
    const aR = new Float32Array(motes), aT = new Float32Array(motes), aY = new Float32Array(motes), aPh = new Float32Array(motes);
    for (let k = 0; k < motes; k++) {
      const r = hash(`mote${k}`), t = hash(`t${k}`), y = hash(`y${k}`);
      aR[k] = 1.05 + Math.pow(r, 0.8) * 0.85;
      aT[k] = t * TAU;
      aY[k] = (y - 0.5) * 0.45;
      aPh[k] = hash(`p${k}`) * 100;
    }
    moteGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(motes * 3), 3));
    moteGeo.setAttribute("aR", new THREE.BufferAttribute(aR, 1));
    moteGeo.setAttribute("aT", new THREE.BufferAttribute(aT, 1));
    moteGeo.setAttribute("aY", new THREE.BufferAttribute(aY, 1));
    moteGeo.setAttribute("aPh", new THREE.BufferAttribute(aPh, 1));
  }
  const glowTex = new THREE.CanvasTexture(
    (() => {
      const c = document.createElement("canvas");
      c.width = c.height = 64;
      const g = c.getContext("2d")!;
      const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, "rgba(255,255,255,1)");
      gr.addColorStop(0.3, "rgba(255,255,255,0.35)");
      gr.addColorStop(0.7, "rgba(255,255,255,0.05)");
      gr.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = gr;
      g.fillRect(0, 0, 64, 64);
      return c;
    })(),
  );

  type Orb = {
    i: number;
    group: THREE.Group;
    ringPivot: THREE.Group;
    coreMat: THREE.ShaderMaterial;
    glowMat: THREE.SpriteMaterial;
    glow: THREE.Sprite;
    ringMat: THREE.LineBasicMaterial;
    moteMat: THREE.ShaderMaterial;
    phase: number;
    beat: number;
  };
  let orbs: Orb[] = [];

  const clear = () => {
    for (const o of orbs) {
      scene.remove(o.group);
      o.coreMat.dispose();
      o.glowMat.dispose();
      o.ringMat.dispose();
      o.moteMat.dispose();
    }
    orbs = [];
  };

  const set = (looks: ExpertOrbLook[]) => {
    clear();
    for (const look of looks) {
      const c = look.colour;
      const group = new THREE.Group();
      group.renderOrder = 1;
      const coreMat = new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uColor: { value: c.clone() }, uLight: { value: 1 } },
        ...additive,
        vertexShader: /* glsl */ `
          uniform float uTime;
          varying vec3 vN; varying vec3 vV; varying float vW;
          void main(){
            // a slow wobble, two sines: plasma enough at this size
            vW = sin(position.y * 7. + uTime * 1.7) * sin(position.x * 5. - uTime * 1.3);
            vec3 p = position * (1. + .06 * vW);
            vec4 mv = modelViewMatrix * vec4(p, 1.);
            vN = normalize(normalMatrix * normal); vV = -mv.xyz;
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor; uniform float uLight;
          varying vec3 vN; varying vec3 vV; varying float vW;
          void main(){
            float fres = pow(1. - abs(dot(normalize(vN), normalize(vV))), 2.2);
            vec3 hot = mix(vec3(1.), uColor, .55);
            vec3 col = hot * (.28 + .12 * vW) + uColor * fres * 1.5;
            gl_FragColor = vec4(col * uLight, (.35 + .65 * fres) * uLight);
          }`,
      });
      group.add(new THREE.Mesh(coreGeo, coreMat));
      const glowMat = new THREE.SpriteMaterial({ map: glowTex, color: c.clone(), ...additive, opacity: 0.4 });
      const glow = new THREE.Sprite(glowMat);
      glow.scale.setScalar(3.2);
      group.add(glow);
      // one ring, tilted its own way (from its id), turning slowly
      const ringPivot = new THREE.Group();
      ringPivot.rotation.set(0.9 + hash(look.id + "a") * 0.9, hash(look.id + "b") * TAU, hash(look.id + "c") * 0.6);
      const ringMat = new THREE.LineBasicMaterial({ color: c.clone(), ...additive, opacity: 0.35 });
      ringPivot.add(new THREE.Line(ringGeo, ringMat));
      group.add(ringPivot);
      const moteMat = new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uColor: { value: c.clone() }, uScale, uWorld: { value: 1 }, uLight: { value: 1 } },
        ...additive,
        vertexShader: /* glsl */ `
          uniform float uTime, uScale, uWorld; attribute float aR, aT, aY, aPh; varying float vA;
          void main(){
            float a = aT + uTime * .5 / pow(aR, 1.5);
            vec4 mv = modelViewMatrix * vec4(cos(a) * aR, aY, sin(a) * aR, 1.);
            vA = .45 + .55 * sin(uTime * 2. + aPh);
            gl_PointSize = clamp(.09 * uWorld * uScale / -mv.z, 1.2, 6.);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor; uniform float uLight; varying float vA;
          void main(){ float d = length(gl_PointCoord - .5); gl_FragColor = vec4(mix(uColor, vec3(1.), .25), smoothstep(.5, .05, d) * vA * .8 * uLight); }`,
      });
      const motesObj = new THREE.Points(moteGeo, moteMat);
      motesObj.frustumCulled = false;
      motesObj.rotation.x = ringPivot.rotation.x * 0.6;
      group.add(motesObj);
      scene.add(group);
      orbs.push({ i: look.i, group, ringPivot, coreMat, glowMat, glow, ringMat, moteMat, phase: hash(look.id) * TAU, beat: 0 });
    }
  };

  /**
   * Each frame: follow its point (live positions), its size (the point's radius), dim with focus, a heartbeat while a
   * task uses it (`busy`), and a glow that grows with its notes (`notes`: 0 to 1). `motion` 0 to 1 (reduced motion).
   */
  const frame = (t: number, dt: number, live: Float32Array, radius: (i: number) => number, light: (i: number) => number, busy: (i: number) => boolean, notes: (i: number) => number, motion: number) => {
    for (const o of orbs) {
      const i = o.i;
      o.group.position.set(live[i * 3], live[i * 3 + 1], live[i * 3 + 2]);
      const on = busy(i);
      o.beat += ((on ? 1 : 0) - o.beat) * Math.min(1, dt * 2);
      const heart = motion < 0.5 ? 0.5 : 0.5 + 0.5 * Math.sin((t * TAU) / 1.8 + o.phase);
      const pulse = o.beat * heart;
      const r = radius(i);
      o.group.scale.setScalar(r * (1 + 0.025 * motion * Math.sin(t * 0.9 + o.phase) + 0.09 * pulse));
      const l = light(i);
      const k = notes(i);
      o.coreMat.uniforms.uTime.value = t * (0.4 + 0.6 * motion) * (1 + o.beat);
      o.coreMat.uniforms.uLight.value = l * (0.8 + 0.5 * pulse);
      o.glowMat.opacity = l * (0.18 + 0.32 * k + 0.3 * pulse);
      o.glow.scale.setScalar(2.6 + 1.6 * k + 0.6 * pulse);
      o.ringMat.opacity = l * (0.26 + 0.2 * o.beat);
      o.ringPivot.rotation.z += dt * (0.25 + 0.6 * o.beat) * motion;
      o.moteMat.uniforms.uTime.value = t * (0.5 + 0.5 * motion) * (1 + 0.8 * o.beat);
      o.moteMat.uniforms.uWorld.value = r;
      o.moteMat.uniforms.uLight.value = l * (0.6 + 0.4 * k + 0.4 * o.beat);
    }
  };

  const dispose = () => {
    clear();
    coreGeo.dispose();
    ringGeo.dispose();
    moteGeo.dispose();
    glowTex.dispose();
  };
  return { set, frame, dispose, count: () => orbs.length };
}
