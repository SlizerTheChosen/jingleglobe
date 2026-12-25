import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { MODELS, SKIES } from './catalog.js';
import { rng, clamp, lerp, asset, bytes } from './util.js';

const V = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const mat = (color, o = {}) => new T.MeshStandardMaterial({ color, roughness: .75, ...o });
const mesh = (g, m, x = 0, y = 0, z = 0) => { const o = new T.Mesh(g, m); o.position.set(x, y, z); o.castShadow = o.receiveShadow = true; return o; };
const ease = t => 1 - Math.pow(1 - t, 3);
const back = t => 1 + 2.7 * Math.pow(t - 1, 3) + 1.7 * Math.pow(t - 1, 2);

function canvasTex(w, h, draw) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
  const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace; return t;
}
const glowTex = canvasTex(128, 128, (g) => { const r = g.createRadialGradient(64, 64, 0, 64, 64, 64); r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(.25, 'rgba(255,255,255,.45)'); r.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = r; g.fillRect(0, 0, 128, 128); });
const flakeTex = {
  snow: glowTex,
  glitter: canvasTex(64, 64, g => { g.fillStyle = '#fff'; g.translate(32, 32); g.rotate(.6); g.fillRect(-13, -13, 26, 26); }),
  stars: canvasTex(64, 64, g => { g.fillStyle = '#fff'; g.translate(32, 32); g.beginPath(); for (let i = 0; i < 10; i++) { const r = i % 2 ? 11 : 28, a = i * Math.PI / 5 - Math.PI / 2; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); } g.fill(); }),
  biscuit: canvasTex(64, 64, g => { g.fillStyle = '#fff'; g.beginPath(); g.arc(32, 15, 10, 0, 7); g.fill(); g.lineWidth = 11; g.lineCap = 'round'; g.strokeStyle = '#fff'; g.beginPath(); g.moveTo(12, 30); g.lineTo(52, 30); g.moveTo(32, 26); g.lineTo(32, 42); g.moveTo(32, 40); g.lineTo(21, 56); g.moveTo(32, 40); g.lineTo(43, 56); g.stroke(); }),
};
const FLAKES = { snow: ['#ffffff', 1, 1], glitter: ['#ffd277', .75, .8], stars: ['#ffe9a8', 1.1, .75], biscuit: ['#d08a4c', 2.1, .9] };

const ROOM = `uniform sampler2D pa,pb;uniform float pk,oa,ob,ra,rb;
vec3 room1(sampler2D m,vec3 d,float o,float g,float b){float u=atan(-d.x,d.z)/3.14159265+o;float v=(asin(clamp(d.y,-1.,1.))+.44)/.785;vec3 c=textureLod(m,vec2(u,clamp(v,.012,.988)),b).rgb*g;return c*mix(1.,.22,smoothstep(.95,1.9,v))*mix(1.,.3,smoothstep(.05,-.7,v));}
vec3 room(vec3 d,float b){return mix(room1(pa,d,oa,ra,b),room1(pb,d,ob,rb,b),pk);}`;
export class World {
  constructor(canvas, { lite }) {
    this.lite = lite; this.canvas = canvas; this.t = 0; this.tweens = []; this.things = new Map(); this.G = 5.2; this.R = 7; this.busy = false;
    const r = this.r = new T.WebGLRenderer({ canvas, antialias: !lite, powerPreference: 'high-performance' });
    r.toneMapping = T.ACESFilmicToneMapping; r.toneMappingExposure = 1.05; r.shadowMap.enabled = true; r.shadowMap.type = T.PCFSoftShadowMap; r.shadowMap.autoUpdate = false;
    this.cam = new T.PerspectiveCamera(32, 1, .5, 400);
    this.inner = new T.Scene(); this.outer = new T.Scene();
    
    this.rt = new T.WebGLRenderTarget(4, 4, { type: T.HalfFloatType, samples: lite ? 2 : 4 });
    this.orbit = { yaw: .5, pitch: .2, dist: 24, target: V(0, .4, 0), vy: 0, vp: 0 }; this.goal = null;
    this.loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder); this.loader.register(p => { p.loadImageSource = async i => { const d = p.json.images[i], b = await p.getDependency('bufferView', d.bufferView), t = new T.Texture(await createImageBitmap(new Blob([b], { type: d.mimeType }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })); t.needsUpdate = true; return t; }; return { name: 'inline_images' }; }); this.cache = {};
    this.#sky(); this.#ground(); this.#glass(); this.#snow(); this.#base();
    this.composer = new EffectComposer(r, new T.WebGLRenderTarget(4, 4, { type: T.HalfFloatType, samples: lite ? 0 : 2 }));
    this.composer.addPass(new RenderPass(this.outer, this.cam));
    // one bad pixel would be smeared by the glow into big black blocks, so bad pixels are swapped for a good neighbour first
    this.composer.addPass(new ShaderPass({ uniforms: { tDiffuse: { value: null } }, vertexShader: 'varying vec2 u;void main(){u=uv;gl_Position=vec4(position,1.);}', fragmentShader: `uniform sampler2D tDiffuse;varying vec2 u;
      bool ok(vec3 c){return !any(isnan(c))&&!any(isinf(c))&&c.r>=0.&&c.g>=0.&&c.b>=0.&&c.r<=100.&&c.g<=100.&&c.b<=100.;}
      void main(){vec3 c=texture2D(tDiffuse,u).rgb;if(!ok(c)){vec2 p=1./vec2(textureSize(tDiffuse,0));vec3 g=vec3(.18,.12,.09);for(int i=1;i<5;i++){float d=float(i)*2.;vec3 a=texture2D(tDiffuse,u+p*vec2(d,0.)).rgb,b=texture2D(tDiffuse,u-p*vec2(d,0.)).rgb,e=texture2D(tDiffuse,u+p*vec2(0.,d)).rgb;if(ok(a)){g=a;break;}if(ok(b)){g=b;break;}if(ok(e)){g=e;break;}}c=g;}gl_FragColor=vec4(min(c,vec3(12.)),1.);}` }));
    this.bloom = new UnrealBloomPass(new T.Vector2(4, 4), .16, .55, 1); this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.village = new T.Group(); this.inner.add(this.village);
    this.strings = new T.Group(); this.inner.add(this.strings);
    this.resize(); canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; this.want = 1; this.onlost?.(true); }); canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this.stale = true; this.dirty(); const id = this.place; this.place = null; this.setSky(id, true); this.onlost?.(false); }); addEventListener('resize', () => this.stale = true);
  }
  resize() {
    const w = innerWidth, h = innerHeight; this.maxDpr = this.lite ? 1.5 : 2; this.want ??= Math.min(devicePixelRatio, this.maxDpr); this.dpr = Math.max(.75, Math.min(this.want, Math.sqrt((this.lite ? 1.6e6 : 3e6) / Math.max(1, w * h))));
    this.r.setPixelRatio(this.dpr); this.r.setSize(w, h, false); this.composer.setPixelRatio(this.dpr); this.composer.setSize(w, h);
    this.rt.setSize(w * this.dpr, h * this.dpr); this.glassMat.uniforms.res.value.set(w * this.dpr, h * this.dpr);
    this.cam.aspect = w / h; const s = this.shift || [0, 0]; if (s[0] || s[1]) this.cam.setViewOffset(w, h, -s[0] * w, -s[1] * h, w, h); else this.cam.clearViewOffset(); this.cam.updateProjectionMatrix();
  }
  shiftTo(x, y) { const a = [...this.shift]; this.tween(900, k => { this.shift = [lerp(a[0], x, k), lerp(a[1], y, k)]; this.resize2(); }); }
  resize2() { const w = innerWidth, h = innerHeight, s = this.shift; if (Math.abs(s[0]) + Math.abs(s[1]) > .001) this.cam.setViewOffset(w, h, -s[0] * w, -s[1] * h, w, h); else this.cam.clearViewOffset(); this.cam.updateProjectionMatrix(); }
  fit() { const a = Math.min(1, this.cam.aspect * 1.12); return this.R * 1.33 / Math.sin(T.MathUtils.degToRad(16)) / Math.max(.5, a); }

  #sky() {
    const blank = canvasTex(2, 2, c => { c.fillStyle = '#1a100c'; c.fillRect(0, 0, 2, 2); }); this.places = {};
    this.P = { pa: { value: blank }, pb: { value: blank }, pk: { value: 0 }, oa: { value: 0 }, ob: { value: 0 }, ra: { value: 1 }, rb: { value: 1 } };
    const mk = (dim, blur) => { const s = new T.Mesh(new T.SphereGeometry(180, 48, 32), new T.ShaderMaterial({ side: T.BackSide, depthWrite: false, uniforms: { ...this.P, dim: { value: dim }, blur: { value: blur } }, vertexShader: 'varying vec3 d;void main(){d=(modelMatrix*vec4(position,0.)).xyz;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}', fragmentShader: ROOM + 'uniform float dim,blur;varying vec3 d;void main(){gl_FragColor=vec4(room(normalize(d),blur)*dim,1.);}' })); s.frustumCulled = false; s.renderOrder = -10; return s; };
    this.inner.add(this.skyIn = mk(.8, .6)); this.outer.add(this.skyOut = mk(1, 0)); this.pm = new T.PMREMGenerator(this.r); this.envS = new T.Scene(); this.envS.add(mk(1.6, 3));
    this.hemi = new T.HemisphereLight(0xffcf9e, 0x4a3c55, .8); this.inner.add(this.hemi);
    const k = this.moon = new T.DirectionalLight(0xbcd0ff, 2); k.position.set(-7, 12, 7); k.castShadow = true; k.shadow.mapSize.setScalar(this.lite ? 1024 : 2048); k.shadow.bias = -.0006; k.shadow.normalBias = .03; this.inner.add(k);
    this.fire = new T.PointLight(0xffa64d, 15, 16, 1.8); this.fire.position.set(0, 2.6, 0); this.inner.add(this.fire);
    this.lampO = new T.DirectionalLight(0xffd7a8, 1.3); this.lampO.position.set(5, 7, 8); this.outer.add(this.lampO);
  }
  async setSky(id, now) {
    const s = SKIES[id] ? id : 'fireside', q = SKIES[s]; if (this.place === s) return; this.place = s; const P = this.P;
    const tx = await (this.places[s] ??= new T.TextureLoader().loadAsync(asset(`places/${s}.webp`)).then(t => { t.colorSpace = T.SRGBColorSpace; t.wrapS = T.MirroredRepeatWrapping; t.generateMipmaps = true; t.minFilter = T.LinearMipmapLinearFilter; return t; }).catch(() => null)); if (!tx || this.place !== s) return;
    P.pb.value = tx; P.ob.value = q.off; P.rb.value = q.room; const c = [this.moon.color.clone(), this.hemi.color.clone(), this.hemi.groundColor.clone()], t = [q.moon, q.sky, q.ground].map(x => new T.Color(x)), mi = this.moon.intensity, hi = this.hemi.intensity;
    P.pk.value = 1; const env = this.pm.fromScene(this.envS, 0, .1, 400).texture; P.pk.value = 0; this.env?.dispose(); this.env = this.inner.environment = this.outer.environment = env; this.inner.environmentIntensity = q.env; this.outer.environmentIntensity = 1;
    this.tween(now ? 1 : 1300, k => { P.pk.value = k; this.moon.color.lerpColors(c[0], t[0], k); this.hemi.color.lerpColors(c[1], t[1], k); this.hemi.groundColor.lerpColors(c[2], t[2], k); this.moon.intensity = lerp(mi, q.key, k); this.hemi.intensity = lerp(hi, q.fill, k); }, ease, () => { P.pa.value = tx; P.oa.value = q.off; P.ra.value = q.room; P.pk.value = 0; });
  }
  height(x, z) { const d = Math.hypot(x, z) / this.G; return .16 * Math.sin(x * .9 + 1) * Math.cos(z * .8) * clamp(d * 1.6 - .3, 0, 1) - Math.pow(clamp(d, 0, 1.2), 5) * .3; }
  #ground() {
    this.snowMat = mat('#e9eefb', { roughness: .92 });
    this.snowMat.onBeforeCompile = s => { s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 wp;').replace('#include <begin_vertex>', '#include <begin_vertex>\nwp=position;');
      s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 wp;float hh(vec2 p){return fract(sin(dot(p,vec2(41.,289.)))*45758.);}').replace('#include <emissivemap_fragment>', 'vec2 sq=wp.xz*46.;float sp=step(.992,hh(floor(sq)))*smoothstep(.5,.1,length(fract(sq)-.5))*smoothstep(9.,4.,length(vViewPosition));totalEmissiveRadiance+=sp*vec3(.14,.16,.22);'); };
    this.land = new T.Group(); this.inner.add(this.land);
  }
  #buildLand() {
    this.land.traverse(o => o.geometry?.dispose()); this.land.clear();
    const g = new T.CircleGeometry(1, 96, 0, 6.2832), rings = 44, seg = 96, pos = [], idx = []; g.dispose();
    for (let i = 0; i <= rings; i++) for (let j = 0; j <= seg; j++) { const r = i / rings * this.G * 1.13, a = j / seg * 6.28318, x = Math.cos(a) * r, z = Math.sin(a) * r; pos.push(x, this.height(x, z), z); if (i < rings && j < seg) { const p = i * (seg + 1) + j; idx.push(p, p + 1, p + seg + 1, p + 1, p + seg + 2, p + seg + 1); } }
    const b = new T.BufferGeometry(); b.setAttribute('position', new T.Float32BufferAttribute(pos, 3)); b.setIndex(idx); b.computeVertexNormals();
    this.floor = new T.Mesh(b, this.snowMat); this.floor.receiveShadow = true; this.land.add(this.floor);
    const cy = this.R * .42, th = Math.acos(clamp(-(cy + this.G * .1) / (this.R * .985), -1, 1)); const bowl = new T.Mesh(new T.SphereGeometry(this.R * .985, 64, 24, 0, 6.2832, th, Math.PI - th), mat('#ffffff', { roughness: .95, emissive: '#b4bfe2', emissiveIntensity: .62 })); bowl.position.y = cy; bowl.receiveShadow = true; this.land.add(bowl);
    const rail = mat('#8c5630', { roughness: .6 }), R = this.railR; const y = a => this.height(Math.cos(a) * R, Math.sin(a) * R);
    for (const d of [-.13, .13]) { const p = []; for (let i = 0; i < 90; i++) { const a = i / 90 * 6.28318; p.push(V(Math.cos(a) * (R + d), y(a) + .07, Math.sin(a) * (R + d))); } this.land.add(mesh(new T.TubeGeometry(new T.CatmullRomCurve3(p, true), 180, .022, 6, true), mat('#d9a441', { roughness: .35, metalness: .4 }))); }
    const n = Math.floor(R * 26), im = new T.InstancedMesh(new T.BoxGeometry(.46, .035, .1), rail, n), o = new T.Object3D(); for (let i = 0; i < n; i++) { const a = i / n * 6.28318; o.position.set(Math.cos(a) * R, y(a) + .035, Math.sin(a) * R); o.rotation.y = -a; o.updateMatrix(); im.setMatrixAt(i, o.matrix); } im.receiveShadow = true; this.land.add(im);
    const s = this.moon.shadow.camera, e = this.G * 1.15; s.left = s.bottom = -e; s.right = s.top = e; s.near = 1; s.far = 40; s.updateProjectionMatrix(); this.dirty();
  }
  dirty() { this.r.shadowMap.needsUpdate = true; }
  setSize(rings) { const G = [5, 5, 6.5, 8.1, 9.7, 11.3][clamp(rings, 0, 5)]; if (this.G === G && this.floor) return; this.G = G; this.railR = G - .72; this.R = G * 1.24; this.globe.scale.setScalar(this.R); this.snowU.R.value = this.R; this.globeY = this.R * .42; this.globe.position.y = this.snow.position.y = this.globeY; this.baseG.scale.setScalar(G / 5); this.baseG.position.y = -G * .16; this.table.scale.setScalar(G / 5); this.table.position.y = -G * .16 - 2.1 * G / 5; this.#buildLand(); if (!this.goal) this.home(true); }
  #glass() {
    this.frostC = document.createElement('canvas'); this.frostC.width = this.lite ? 1024 : 2048; this.frostC.height = this.frostC.width / 2; this.frostG = this.frostC.getContext('2d'); this.frostT = new T.CanvasTexture(this.frostC);
    this.glassMat = new T.ShaderMaterial({ transparent: false, uniforms: { ...this.P, map: { value: this.rt.texture }, res: { value: new T.Vector2() }, frost: { value: 0 }, k: { value: 1 }, marks: { value: this.frostT }, t: { value: 0 } },
      vertexShader: 'varying vec3 n,v,w;varying vec2 u;void main(){u=uv;w=normal;vec4 p=modelViewMatrix*vec4(position,1.);n=normalize(normalMatrix*normal);v=normalize(-p.xyz);gl_Position=projectionMatrix*p;}',
      fragmentShader: ROOM + `
vec3 inverseTransformDirection(vec3 d,mat4 m){return normalize((vec4(d,0.)*m).xyz);}
uniform sampler2D map,marks;uniform vec2 res;uniform float frost,t,k;varying vec3 n,v,w;varying vec2 u;
      float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5);}
      float ns(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
      float fb(vec2 p){float a=0.,s=.5;for(int i=0;i<5;i++){a+=s*ns(p);p=p*2.1+3.;s*=.5;}return a;}
      void main(){vec3 N=normalize(n),E=normalize(v);float ne=clamp(1.-dot(N,E),0.,1.);float f=ne*ne;vec2 q=gl_FragCoord.xy/res;
      float bend=min(pow(f+1e-6,1.8),.55)*k;vec2 o=N.xy*bend*vec2(res.y/res.x,1.);
      float mk=texture2D(marks,u).r*k;float fz=fb(w.xy*7.+w.z*4.);float fr=clamp(k*frost*(.72+.35*fz)*(1.-mk*.96),0.,1.);
      vec2 j=(vec2(h(gl_FragCoord.xy),h(gl_FragCoord.yx+7.))-.5)*.05*fr;vec3 c;
      c.r=texture2D(map,q-o*.24+j).r;c.g=texture2D(map,q-o*.247+j).g;c.b=texture2D(map,q-o*.254+j).b;
      vec3 ice=mix(vec3(.42,.52,.72),vec3(.8,.88,1.),fz);c=mix(c,c*.35+ice*.42,fr);
      c+=mk*(1.-frost)*vec3(.62,.75,1.)*.55;
            vec2 nd=N.xy/max(length(N.xy),1e-4);float arc=(1.-smoothstep(.0,.028,abs(length(N.xy)-.9)))*smoothstep(.25,1.,dot(nd,normalize(vec2(-.75,.66))));float arc2=(1.-smoothstep(.0,.016,abs(length(N.xy)-.93)))*smoothstep(.7,1.,dot(nd,normalize(vec2(.8,-.6))));
      float hot=1.-smoothstep(.0,.055,length(N.xy-vec2(-.5,.62))-.028);
      vec3 rf=inverseTransformDirection(reflect(-E,N),viewMatrix);float fr2=k*(.035+.75*pow(ne+1e-5,3.2));c=c*(1.-fr2*.55)+room(rf,1.5)*fr2*1.5;c+=k*(arc*vec3(1.,.93,.84)*.28+arc2*vec3(1.,.78,.55)*.22);gl_FragColor=vec4(c,1.);}` });
    this.globe = new T.Mesh(new T.SphereGeometry(1, 96, 64), this.glassMat); this.outer.add(this.globe); this.drawFrost([]);
  }
  drawFrost(strokes) { const g = this.frostG, w = this.frostC.width, h = this.frostC.height; g.fillStyle = '#000'; g.fillRect(0, 0, w, h); g.strokeStyle = '#fff'; g.lineCap = g.lineJoin = 'round'; g.shadowColor = '#fff'; for (const s of strokes) { g.lineWidth = w * .0052 * (s.w || 1); g.shadowBlur = w * .002; g.beginPath(); s.p.forEach(([x, y], i) => i ? g.lineTo(x * w, (1 - y) * h) : g.moveTo(x * w, (1 - y) * h)); if (s.p.length === 1) g.lineTo(s.p[0][0] * w + .1, (1 - s.p[0][1]) * h); g.stroke(); } g.shadowBlur = 0; this.frostT.needsUpdate = true; }
  setFrost(on) { const a = this.glassMat.uniforms.frost.value; this.tween(900, k => this.glassMat.uniforms.frost.value = lerp(a, on ? 1 : 0, k)); }
  #snow() {
    const n = this.lite ? 1300 : 3200, p = new Float32Array(n * 3), s = new Float32Array(n * 4), r = rng(4); for (let i = 0; i < n; i++) { p.set([r() * 2 - 1, r() * 2 - 1, r() * 2 - 1], i * 3); s.set([r(), r(), r(), r()], i * 4); }
    const g = new T.BufferGeometry(); g.setAttribute('position', new T.BufferAttribute(p, 3)); g.setAttribute('s', new T.BufferAttribute(s, 4));
    this.snowU = { t: { value: 0 }, sh: { value: 0 }, sw: { value: 0 }, R: { value: 7 }, px: { value: 1 }, col: { value: new T.Color('#fff') }, sz: { value: 1 }, map: { value: flakeTex.snow }, op: { value: 1 } };
    this.snow = new T.Points(g, new T.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: this.snowU, vertexShader: `attribute vec4 s;uniform float t,sh,sw,R,px,sz;varying float a,ro;
      void main(){vec3 p=position;float sp=.05+.06*s.x;p.y=mod(p.y+1.-t*sp,2.)-1.;p.x+=sin(t*.5+s.y*40.)*.04;p.z+=cos(t*.4+s.z*40.)*.04;
      float an=sw*(1.4+s.x)*(1.3-length(p.xz));float c=cos(an),q=sin(an);p.xz=mat2(c,-q,q,c)*p.xz;p.y+=sh*sin(t*3.+s.w*30.)*.35;
      float d=length(p);p*=min(1.,.97/max(d,.001));a=(.35+.65*step(s.w,.28+sh*.9))*step(s.w,.28+sh*.9);ro=t*(s.x-.5)*3.+s.y*6.;
      vec4 m=modelViewMatrix*vec4(p*R,1.);gl_Position=projectionMatrix*m;gl_PointSize=min(px*sz*(.07+.09*s.z)*R*.14/-m.z,px*.03);a*=smoothstep(.7,2.4,-m.z);}`,
      fragmentShader: 'uniform sampler2D map;uniform vec3 col;uniform float op;varying float a,ro;void main(){vec2 p=gl_PointCoord-.5;float c=cos(ro),s=sin(ro);p=mat2(c,-s,s,c)*p*1.35+.5;if(p.x<0.||p.y<0.||p.x>1.||p.y>1.)discard;float m=texture2D(map,p).a*a*op;if(m<.02)discard;gl_FragColor=vec4(col,m);}' }));
    this.snow.frustumCulled = false; this.inner.add(this.snow);
  }
  setFlakes(k) { const f = FLAKES[k] || FLAKES.snow; this.snowU.map.value = flakeTex[k] || glowTex; this.snowU.col.value.set(f[0]); this.snowU.sz.value = f[1]; this.snowU.op.value = f[2]; }
  shake(p = 1) { this.shakeE = Math.min(1.3, (this.shakeE || 0) + p); }
  #base() { this.baseG = new T.Group(); this.outer.add(this.baseG);
    const wood = new T.TextureLoader().load(asset('places/table.webp')); wood.colorSpace = T.SRGBColorSpace; wood.wrapS = wood.wrapT = T.MirroredRepeatWrapping; wood.anisotropy = 8;
    const m = new T.ShaderMaterial({ transparent: true, uniforms: { ...this.P, wood: { value: wood }, warm: { value: 1 } }, vertexShader: 'varying vec2 p;varying vec3 w;void main(){p=position.xy;vec4 q=modelMatrix*vec4(position,1.);w=q.xyz;gl_Position=projectionMatrix*viewMatrix*q;}',
      fragmentShader: ROOM + `uniform sampler2D wood;varying vec2 p;varying vec3 w;void main(){float d=length(p);vec3 V=normalize(w-cameraPosition);float far=distance(w,cameraPosition);float b=clamp(abs(far-26.)*.16-.6,0.,4.5);vec3 a=texture2D(wood,p/15.,b).rgb;
      vec3 up=room(normalize(vec3(V.x,.32,V.z)),5.);vec3 c=a*(.16+up*1.35);c+=a*vec3(1.,.62,.32)*exp(-max(d-4.7,0.)*.42)*1.15;float F=.05+.6*pow(clamp(1.+V.y,1e-5,1.),4.);c+=room(reflect(V,vec3(0.,1.,0.)),3.2)*F*(.5+a.r);
      c*=mix(.1,1.,smoothstep(4.3,6.6,d));float al=1.-smoothstep(11.4,13.2,d);gl_FragColor=vec4(c,al);}` });
    this.table = new T.Mesh(new T.CircleGeometry(13.4, 96), m); this.table.rotation.x = -Math.PI / 2; this.outer.add(this.table); this.shift = [0, 0]; }
  setBase(kind = 'wood', name = '') {
    const G = this.baseG; G.clear();
    const looks = { wood: { color: '#6b3a22', roughness: .5 }, brass: { color: '#c79a45', roughness: .28, metalness: .9 }, marble: { color: '#e6e2dc', roughness: .25 }, biscuit: { color: '#a8672f', roughness: .9 } };
    const pts = [[0, -2.1], [4.7, -2.1], [4.95, -1.95], [4.95, -1.6], [4.55, -1.42], [4.35, -.95], [4.5, -.4], [4.78, -.2], [4.78, .12], [4.4, .3], [0, .3]].map(p => new T.Vector2(...p));
    const g = new T.LatheGeometry(pts, 96); const m = mat('#fff', looks[kind] || looks.wood);
    m.map = canvasTex(512, 256, (c, w, h) => { const r = rng(9); c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); c.globalAlpha = kind === 'marble' ? .22 : kind === 'brass' ? .05 : .16; for (let i = 0; i < (kind === 'marble' ? 16 : 90); i++) { c.strokeStyle = kind === 'marble' ? '#667' : '#1c0c04'; c.lineWidth = .5 + r() * 2.5; let y = r() * h; c.beginPath(); c.moveTo(0, y); for (let x = 0; x <= w; x += 32) c.lineTo(x, y += (r() - .5) * (kind === 'marble' ? 34 : 5)); c.stroke(); } }); m.map.wrapS = m.map.wrapT = T.RepeatWrapping; m.map.repeat.set(3, 1);
    G.add(new T.Mesh(g, m));
    if (kind === 'biscuit') for (let i = 0; i < 40; i++) { const a = i / 40 * 6.283; const b = mesh(new T.SphereGeometry(.17, 12, 8), mat('#fff8ee'), Math.cos(a) * 4.86, -.05, Math.sin(a) * 4.86); G.add(b); }
    if (name) { const tx = canvasTex(1024, 192, (c, w, h) => { c.font = '110px "Bagel Fat One",sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillStyle = kind === 'marble' ? '#4a3324' : kind === 'brass' ? '#3a2008' : '#fff0d2'; let s = 110; while (c.measureText(name).width > w * .92 && s > 30) c.font = `${s -= 6}px "Bagel Fat One",sans-serif`; c.fillText(name, w / 2, h / 2 + 6); });
      const L = 1.5, p = new T.Mesh(new T.CylinderGeometry(4.45, 4.62, .56, 48, 1, true, -L / 2, L), new T.MeshStandardMaterial({ map: tx, transparent: true, roughness: .5, emissive: '#fff', emissiveMap: tx, emissiveIntensity: kind === 'brass' || kind === 'marble' ? 0 : .3 })); p.position.y = -1.2; this.plate = p; G.add(p); } else this.plate = null;
  }
  tween(ms, fn, e = ease, done) { this.tweens.push({ s: performance.now(), ms, fn, e, done }); }

  /* ---------- models ---------- */
  load(kind) {
    return this.cache[kind] ??= (async () => {
      const d = MODELS[kind] || {}; let o;
      for (let n = 0; !o && n < 3; n++) try { o = (await this.loader.parseAsync(await bytes(`models/${kind}.glb`), '')).scene; } catch (e) { console.warn(kind, e); await wait(400 * (n + 1)); } if (!o) { this.onfail?.(kind); delete this.cache[kind]; o = new T.Group(); const m = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ visible: false })); o.add(m); }
      const g = new T.Group(); g.add(o); o.rotation.y = d.yaw ?? 0; o.updateMatrixWorld(true);
      let b = new T.Box3().setFromObject(g); const s = (d.h || 1.4) / (b.max.y - b.min.y); o.scale.multiplyScalar(s); o.updateMatrixWorld(true);
      b = new T.Box3().setFromObject(g); o.position.x -= (b.min.x + b.max.x) / 2; o.position.z -= (b.min.z + b.max.z) / 2; o.position.y -= b.min.y + (d.sink || 0); g.userData.box = new T.Box3().setFromObject(g); return g;
    })();
  }
  async make(kind, look = {}) {
    if (CODE[kind]) { const g = CODE[kind](look); g.traverse(o => { if (o.isMesh) o.castShadow = o.receiveShadow = true; }); return g; }
    const src = await this.load(kind), g = src.clone(true), d = MODELS[kind] || {}, u = g.userData.u = { wall: { value: new T.Color(look.wall || '#fff') }, wallA: { value: look.wall ? 1 : 0 }, roof: { value: new T.Color(look.roof || '#fff') }, roofA: { value: look.roof ? 1 : 0 }, split: { value: (d.split ?? .55) * (d.h || 1.4) }, glow: { value: new T.Color(look.glow || '#ffb45a') }, lit: { value: look.dark ? 0 : 1 }, win: { value: Array.from({ length: 20 }, (_, i) => { const w = d.win?.[i]; return w ? new T.Vector4(...w.slice(1).map(v => v * d.h)) : new T.Vector4(9, 9, 9, 9); }) }, side: { value: Array.from({ length: 20 }, (_, i) => d.win?.[i]?.[0] ?? -1) }, pat: { value: ['none', 'stripe', 'dots', 'check', 'waves', 'stars'].indexOf(look.pattern || 'none') } };
    g.userData.box = src.userData.box;
    g.traverse(o => { if (!o.isMesh) return; o.castShadow = o.receiveShadow = true; const m = o.material = o.material.clone(); m.metalness = Math.min(m.metalness, .25); m.envMapIntensity = .9;
      m.onBeforeCompile = s => { Object.assign(s.uniforms, { uWall: u.wall, uWallA: u.wallA, uRoof: u.roof, uRoofA: u.roofA, uSplit: u.split, uGlow: u.glow, uLit: u.lit, uPat: u.pat, uWin: u.win, uSide: u.side, uInv: { value: g.userData.inv ??= new T.Matrix4() } });
        s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 lp,ln;uniform mat4 uInv;').replace('#include <begin_vertex>', '#include <begin_vertex>\nlp=(uInv*modelMatrix*vec4(position,1.)).xyz;ln=(uInv*modelMatrix*vec4(normal,0.)).xyz;');
        s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 lp,ln;uniform vec4 uWin[20];uniform int uSide[20];uniform vec3 uWall,uRoof,uGlow;uniform float uWallA,uRoofA,uSplit,uLit;uniform int uPat;float paneM;vec3 paneC;`)
          .replace('#include <map_fragment>', `#include <map_fragment>
          {vec3 c=pow(diffuseColor.rgb,vec3(.4545));float mx=max(c.r,max(c.g,c.b)),mn=min(c.r,min(c.g,c.b)),sa=(mx-mn)/max(mx,.001);float hu=(c.g-c.b)/max(mx-mn,.001);
          float bis=smoothstep(.28,.42,sa)*step(c.b,c.g+.02)*step(c.g,c.r)*smoothstep(.16,.32,hu)*(1.-smoothstep(.72,.8,hu));
          paneM=0.;vec3 nn=normalize(ln);for(int i=0;i<20;i++){int k=uSide[i];if(k<0)break;bool rd=k>3;if(rd)k-=4;vec2 p=k==0?vec2(lp.x,nn.z):k==1?vec2(-lp.z,nn.x):k==2?vec2(-lp.x,-nn.z):vec2(lp.z,-nn.x);vec4 w=uWin[i];if(p.y>-.15&&p.x>w.x&&p.x<w.z&&lp.y>w.y&&lp.y<w.w&&(!rd||length((vec2(p.x,lp.y)-(w.xy+w.zw)*.5)/((w.zw-w.xy)*.5))<1.))paneM=1.;}
          paneM*=1.-smoothstep(.5,.68,mn);paneC=mix(vec3(1.),c/max(mx,.25),.5)*(.75+mx*.9);
          float up=smoothstep(uSplit-.03,uSplit+.03,lp.y);float l=dot(c,vec3(.3,.55,.15));
          float pt=1.;vec2 q=vec2(lp.x+lp.z,lp.y)*7.;if(uPat==1)pt=step(.5,fract(q.x*.7));else if(uPat==2)pt=smoothstep(.3,.26,length(fract(q)-.5));else if(uPat==3)pt=mod(floor(q.x)+floor(q.y),2.);else if(uPat==4)pt=step(.5,fract(q.y*.8+sin(q.x*2.)*.18));else if(uPat==5){vec2 r=abs(fract(q*.8)-.5);pt=step(r.x+r.y+4.*r.x*r.y,.3);}
          vec3 w=pow(uWall,vec3(.4545))*(l*1.75),r=pow(uRoof,vec3(.4545))*(l*1.6);vec3 w2=mix(w,c,uPat>0?(1.-pt)*.85:0.);
          c=mix(c,w2,bis*uWallA*(1.-up)*(1.-paneM));c=mix(c,r,bis*uRoofA*up*(1.-paneM));if(uPat>0&&uWallA<.5)c=mix(c,vec3(.97,.94,.88)*mix(.8,1.,l),bis*pt*(1.-up)*.8*(1.-paneM));
          diffuseColor.rgb=pow(max(c,0.),vec3(2.2));}`)
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance+=paneM*uGlow*paneC*.8*uLit;diffuseColor.rgb*=1.-paneM*.6;'); }; m.customProgramCacheKey = () => 'biscuit'; });
    return g;
  }
  async put(id, kind, look, x, z, rot = 0, scale = 1, drop = false, extra = {}) {
    const tok = Symbol(); this.pending ??= new Map(); this.pending.set(id, tok); const g = await this.make(kind, look); if (this.pending.get(id) !== tok) return null; this.pending.delete(id); this.remove(id);
    const w = new T.Group(); w.add(g); w.userData = { id, kind, look, ...extra }; const y = this.height(x, z); w.position.set(x, y, z); w.rotation.y = rot; w.scale.setScalar(scale); w.model = g; this.village.add(w); this.things.set(id, w);
    if (MODELS[kind]?.group === 'house') { const c = look.glow || '#ffb45a', b = g.userData.box, s = w.glow = new T.Sprite(new T.SpriteMaterial({ map: glowTex, color: c, transparent: true, opacity: .13, depthWrite: false, blending: T.AdditiveBlending })); s.position.set(0, .45, (b?.max.z || .7) + .1); s.scale.set(2.3, 1.7, 1); w.add(s);
      const p = w.pool = new T.Mesh(new T.PlaneGeometry(2.6, 2), new T.MeshBasicMaterial({ map: glowTex, color: c, transparent: true, opacity: .24, depthWrite: false, blending: T.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 })); p.rotation.x = -Math.PI / 2; p.position.set(0, .07, (b?.max.z || .7) + .3); w.add(p); this.#dress(w, look); }
    this.#inv(w); if (drop) { const y1 = y; this.tween(900, k => { w.position.y = y1 + (1 - k) * 5; w.rotation.z = (1 - k) * .25; }, t => { const n = 7.56, d = 2.75; return t < 1 / d ? n * t * t : t < 2 / d ? n * (t -= 1.5 / d) * t + .75 : t < 2.5 / d ? n * (t -= 2.25 / d) * t + .9375 : n * (t -= 2.625 / d) * t + .984; }, () => { this.#inv(w); this.dirty(); this.onland?.(w); }); setTimeout(() => this.puff(x, y, z), 330); }
    this.dirty(); return w;
  }
  #inv(w) { w.updateMatrixWorld(true); if (w.model.userData.inv) w.model.userData.inv.copy(w.matrixWorld).invert(); else w.model.userData.inv = w.matrixWorld.clone().invert(); }
  settle(w) { w.position.y = this.height(w.position.x, w.position.z); this.#inv(w); this.dirty(); }
  relook(w, look) { const u = w.model.userData.u; w.userData.look = look; if (!u) return; u.wallA.value = look.wall ? 1 : 0; if (look.wall) u.wall.value.set(look.wall); u.roofA.value = look.roof ? 1 : 0; if (look.roof) u.roof.value.set(look.roof); u.glow.value.set(look.glow || '#ffb45a'); u.pat.value = Math.max(0, ['none', 'stripe', 'dots', 'check', 'waves', 'stars'].indexOf(look.pattern || 'none')); w.glow?.material.color.set(look.glow || '#ffb45a'); w.pool?.material.color.set(look.glow || '#ffb45a'); this.#dress(w, look); this.dirty(); }
  #dress(w, look) {
    w.dress && w.remove(w.dress); const d = w.dress = new T.Group(), b = w.model.userData.box || new T.Box3(V(-.7, 0, -.6), V(.7, 1.4, .6)), hw = (b.max.x - b.min.x) / 2, f = b.max.z; w.add(d);
    const ex = look.extras || [], M = MODELS[w.userData.kind] || {}, H = M.h || 1.8, rc = new T.Raycaster(), inv = w.matrixWorld.clone(); const surf = (x, y) => { rc.set(w.localToWorld(V(x, y, 6)), V(0, 0, -1).transformDirection(w.matrixWorld)); const t = rc.intersectObject(w.model, true)[0]; return t && w.worldToLocal(t.point.clone()).z; }; w.updateMatrixWorld(true); const fw = (M.fw || .84) * hw, ly = (M.ly || .5) * H;
    if (ex.includes('lights')) { const n = 13, cols = look.bulbs === 'warm' ? ['#ffc36b'] : ['#ff5a4f', '#ffb52e', '#3fbf78', '#4f9dff'], pts = []; for (let i = 0; i < n; i++) { const t = i / (n - 1), x = lerp(-fw, fw, t), y = ly - Math.abs(Math.sin(t * Math.PI * 3)) * .1, z = surf(x, y); if (z == null || z < f * .1) continue; const c = cols[i % 4 % cols.length]; pts.push(V(x, y + .04, z + .05)); d.add(mesh(new T.SphereGeometry(.042, 10, 8), mat(c, { emissive: c, emissiveIntensity: .75 }), x, y, z + .055)); } if (pts.length > 2) d.add(mesh(new T.TubeGeometry(new T.CatmullRomCurve3(pts), 40, .009, 4), mat('#2a1a18'))); }
    if (ex.includes('wreath')) { const [x, y] = (M.wr || [0, .56]).map(v => v * H), z = surf(x, y) ?? f * .8, g = new T.Group(); g.add(mesh(new T.TorusGeometry(.13, .05, 8, 18), mat('#2f7048'))); for (let i = 0; i < 6; i++) g.add(mesh(new T.SphereGeometry(.024, 8, 6), mat('#d5383e'), Math.cos(i * 1.05) * .13, Math.sin(i * 1.05) * .13, .045)); g.position.set(x, y, z + .05); d.add(g); }
    if (ex.includes('icicles')) for (let i = 0; i < 11; i++) { const l = .12 + (i * 37 % 7) * .025, x = lerp(-fw, fw, i / 10), y = ly + .06, z = surf(x, y); if (z == null) continue; const c = mesh(new T.ConeGeometry(.028, l, 7), mat('#dcecff', { roughness: .12, transparent: true, opacity: .88 }), x, y - l / 2, z + .03); c.rotation.x = Math.PI; d.add(c); }
    if (ex.includes('canes')) for (const s of [-1, 1]) { const g = CODE.cane({}); g.position.set(s * hw * .82, 0, f * .98); g.scale.setScalar(.75); g.rotation.y = s < 0 ? 0 : Math.PI; d.add(g); }
    if (ex.includes('sign')) { const g = CODE.sign({ text: look.sign || '' }); g.position.set(-hw * 1.05, 0, f * 1.12); g.scale.setScalar(.7); d.add(g); }
    if (look.icing) for (const s of look.icing) { const p = s.p.map(a => V(...a)); if (p.length < 2) continue; d.add(mesh(new T.TubeGeometry(new T.CatmullRomCurve3(p), Math.min(120, p.length * 4), .02, 7), mat(s.c || '#fffaf0', { roughness: .55 }))); }
    w.smoke = ex.includes('smoke') ? (look.smoke || '#dfe5f5') : null; d.traverse(o => { if (o.isMesh) o.castShadow = false; });
  }
  remove(id) { this.pending?.delete(id); const w = this.things.get(id); if (!w) return; this.village.remove(w); this.things.delete(id); this.dirty(); }

  /* ---------- strings of light between friends ---------- */
  link(list) {
    this.strings.traverse(o => o.geometry?.dispose()); this.strings.clear(); if (list.length < 2) return; const cols = ['#ffc36b', '#ff6a5a', '#ffe2a8', '#7fc7ff', '#7be0a0'], bulbs = [], wire = mat('#3b2a22');
    for (let i = 0; i < list.length - 1; i++) { const a = list[i], b = list[i + 1], top = w => V(w.position.x * 1.04, w.position.y + 1.75 * w.scale.y, w.position.z * 1.04), p = top(a), q = top(b), ang = Math.atan2(p.z, p.x); let d = Math.atan2(q.z, q.x) - ang; d = Math.atan2(Math.sin(d), Math.cos(d)); const r0 = Math.hypot(p.x, p.z), r1 = Math.hypot(q.x, q.z), pts = []; const n = 12; for (let k = 0; k <= n; k++) { const t = k / n, A = ang + d * t, r = lerp(r0, r1, t); pts.push(V(Math.cos(A) * r, lerp(p.y, q.y, t) - Math.sin(t * Math.PI) * .32, Math.sin(A) * r)); }
      const c = new T.CatmullRomCurve3(pts); this.strings.add(new T.Mesh(new T.TubeGeometry(c, 28, .009, 4), wire)); const m = Math.max(5, Math.round(c.getLength() / .24)); for (let k = 0; k < m; k++) bulbs.push(c.getPoint((k + .5) / m)); }
    const im = this.bulbs = new T.InstancedMesh(new T.SphereGeometry(.05, 10, 8), new T.MeshBasicMaterial({ toneMapped: false }), bulbs.length), o = new T.Object3D(); bulbs.forEach((p, i) => { o.position.copy(p); o.position.y -= .035; o.updateMatrix(); im.setMatrixAt(i, o.matrix); im.setColorAt(i, new T.Color(cols[i % cols.length]).multiplyScalar(1.05)); }); this.strings.add(im);
  }

  /* ---------- effects ---------- */
  steam(x, y, z) { const s = new T.Sprite(new T.SpriteMaterial({ map: glowTex, color: '#cfd3de', transparent: true, opacity: 0, depthWrite: false })), dx = Math.random() * .2 - .1; s.position.set(x, y, z); s.scale.setScalar(.14); this.inner.add(s); this.tween(2200, k => { s.position.set(x + dx * k, y + k * .8, z + dx * k); s.scale.setScalar(.14 + k * .5); s.material.opacity = Math.pow(Math.sin(k * 3.1416), 1.2) * .3; }, t => t, () => { this.inner.remove(s); s.material.dispose(); }); }
  puff(x, y, z, c = '#fff', n = 16, sp = 1) { for (let i = 0; i < n; i++) { const s = new T.Sprite(new T.SpriteMaterial({ map: glowTex, color: c, transparent: true, opacity: 0, depthWrite: false })), a = Math.random() * 6.28, v = (.5 + Math.random()) * sp; s.position.set(x, y + .1, z); this.inner.add(s); this.tween(700 + Math.random() * 400, k => { s.position.set(x + Math.cos(a) * v * k, y + .1 + Math.sin(k * 3.14) * .5 * sp, z + Math.sin(a) * v * k); s.scale.setScalar(.12 + k * .3); s.material.opacity = Math.min(1, k * 8) * (1 - k) * .8; }, ease, () => { this.inner.remove(s); s.material.dispose(); }); } }
  snowball(w, done) { const b = mesh(new T.SphereGeometry(.13, 14, 10), mat('#fff')), d = this.cam.position.clone().sub(w.position).setY(0).normalize(), a = w.position.clone().addScaledVector(d, 4).add(V(0, 1.6, 0)), e = w.position.clone().add(V(0, .75, 0)).addScaledVector(d, .5); this.inner.add(b); this.tween(520, k => { b.position.lerpVectors(a, e, k); b.position.y += Math.sin(k * Math.PI) * 1.1; }, t => t, () => { this.inner.remove(b); this.puff(e.x, e.y, e.z, '#fff', 20, .8); this.wobble(w); this.splat(w, w.worldToLocal(e.clone())); done?.(); }); }
  splat(w, p) { const s = mesh(new T.SphereGeometry(.15, 12, 8), mat('#f4f7ff')); s.position.copy(p); s.scale.set(1, .85, .4); s.lookAt(this.cam.position); w.add(s); }
  wobble(w, a = .1) { const r = w.rotation.z; this.tween(700, k => w.rotation.z = r + Math.sin(k * 20) * a * (1 - k), t => t, () => w.rotation.z = r); }
  hop(w, turns = 0) { const y = w.position.y, r = w.rotation.y; this.tween(800, k => { w.position.y = y + Math.sin(k * Math.PI) * .45; w.rotation.y = r + k * turns * 6.283; }, t => t, () => { w.position.y = y; w.rotation.y = r; }); }
  firework(x, z, c) { const y0 = 1, y1 = this.R * (.75 + Math.random() * .3), n = 130, sp = this.R * .42, p = new Float32Array(n * 3), v = []; for (let i = 0; i < n; i++) { const d = V(Math.random() - .5, Math.random() - .5, Math.random() - .5).normalize().multiplyScalar(.75 + Math.random() * .35); v.push(d); } const g = new T.BufferGeometry(); g.setAttribute('position', new T.BufferAttribute(p, 3)); const m = new T.PointsMaterial({ map: glowTex, color: new T.Color(c).multiplyScalar(5), size: this.R * .15, transparent: true, depthWrite: false, blending: T.AdditiveBlending, toneMapped: false }), o = new T.Points(g, m); o.frustumCulled = false; this.inner.add(o);
    this.tween(2100, k => { const a = Math.min(1, k / .3), b = clamp((k - .3) / .7, 0, 1), e = ease(b); for (let i = 0; i < n; i++) { p[i * 3] = x + v[i].x * e * sp; p[i * 3 + 1] = lerp(y0, y1, ease(a)) + v[i].y * e * sp - b * b * 1.1 - (a < 1 ? i * .006 : 0); p[i * 3 + 2] = z + v[i].z * e * sp; } g.attributes.position.needsUpdate = true; m.opacity = a < 1 ? .6 : 1 - b * b * b; }, t => t, () => { this.inner.remove(o); g.dispose(); m.dispose(); }); }
  async lightUp(onBeat) {
    if (this.busy) return; this.busy = true; const hs = [...this.things.values()].filter(w => MODELS[w.userData.kind]?.group === 'house'), base = [this.moon.intensity, this.hemi.intensity, this.fire.intensity]; this.home();
    const set = (w, v) => { const u = w.model.userData.u; if (u) u.lit.value = v; if (w.glow) w.glow.material.opacity = .13 * v; if (w.pool) w.pool.material.opacity = .24 * v; };
    this.tween(900, k => { hs.forEach(w => set(w, 1 - k)); this.strings.visible = k < .8; this.moon.intensity = lerp(base[0], base[0] * .45, k); this.hemi.intensity = lerp(base[1], base[1] * .5, k); this.fire.intensity = lerp(base[2], 0, k); });
    await wait(1200); const gap = clamp(2600 / Math.max(1, hs.length), 120, 520); for (const w of hs) { this.tween(420, k => set(w, k * 1.0 + Math.sin(k * 3.14) * .9)); onBeat?.('house'); await wait(gap); }
    this.strings.visible = true; onBeat?.('string'); await wait(450); onBeat?.('tree'); this.tween(1400, k => { this.moon.intensity = lerp(base[0] * .45, base[0], k); this.hemi.intensity = lerp(base[1] * .5, base[1], k); this.fire.intensity = base[2] * (k + Math.sin(k * 3.14) * 1.6); }); this.star && this.tween(1400, k => this.star.scale.setScalar(1 + Math.sin(k * 3.14) * .8)); this.shake(.7); this.trainBoost = 1;
    for (let i = 0; i < 9; i++) { const a = Math.random() * 6.28, r = this.G * .55 * Math.random(); this.firework(Math.cos(a) * r, Math.sin(a) * r, ['#ffb45a', '#ff6a6a', '#8fd0ff', '#ffe6a6', '#9be8b5'][i % 5]); await wait(430); } this.busy = false; this.trainBoost = 0;
  }

  /* ---------- camera ---------- */
  home(now) { const g = { yaw: this.orbit.yaw, pitch: .19, dist: this.fit(), target: V(0, this.R * .26, 0) }; if (now) Object.assign(this.orbit, { ...g }); this.focused = null; this.goal = now ? null : g; }
  focus(w, d = 5.4, up = .7) { const a = Math.atan2(w.position.x, w.position.z), f = w.rotation.y, yaw = MODELS[w.userData.kind]?.group === 'house' || w.userData.kind === 'me' ? f : a; let y = yaw; while (y - this.orbit.yaw > Math.PI) y -= 6.28318; while (y - this.orbit.yaw < -Math.PI) y += 6.28318; this.nearD = d / Math.min(1, this.cam.aspect * 1.25); this.goal = { yaw: y, pitch: .16, dist: this.nearD, target: w.position.clone().add(V(0, up, 0)) }; this.focused = w; }
  pick(ev, what = 'things') {
    const n = new T.Vector2(ev.clientX / innerWidth * 2 - 1, 1 - ev.clientY / innerHeight * 2), rc = new T.Raycaster(); rc.setFromCamera(n, this.cam);
    if (what === 'glass') { const h = rc.intersectObject(this.globe)[0]; return h && h.uv; }
    if (what === 'ground') { const h = rc.intersectObject(this.floor)[0]; return h && Math.hypot(h.point.x, h.point.z) < this.G * .98 ? h.point : null; }
    if (what?.isObject3D) return rc.intersectObject(what, true).filter(h => !h.object.isSprite)[0];
    const h = rc.intersectObjects([this.village, ...(this.movers || [])], true).find(h => !h.object.isSprite); if (!h) return null; let o = h.object; while (o && !o.userData.id) o = o.parent; return o && { w: o, point: h.point };
  }
  screen(p) { const v = p.clone().project(this.cam); return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight, v.z]; }

  frame(now) {
    if (this.lost) return;
    if (this.stale) { this.stale = false; this.resize(); }
    const dt = Math.min(.05, (now - (this.last || now)) / 1000); this.last = now; this.t += dt; const t = this.t, o = this.orbit;
    for (const w of [...this.tweens]) { const k = clamp((performance.now() - w.s) / w.ms, 0, 1); w.fn(w.e(k)); if (k >= 1) { this.tweens.splice(this.tweens.indexOf(w), 1); w.done?.(); } }
    if (this.goal) { const g = this.goal, k = 1 - Math.exp(-dt * 3.6); o.yaw = lerp(o.yaw, g.yaw, k); o.pitch = lerp(o.pitch, g.pitch, k); o.dist = lerp(o.dist, g.dist, k); o.target.lerp(g.target, k); if (Math.abs(o.dist - g.dist) < .02 && o.target.distanceTo(g.target) < .01) this.goal = null; }
    else { o.yaw += o.vy * dt; o.pitch = clamp(o.pitch + o.vp * dt, .02, 1.25); const f = Math.exp(-dt * 3.2); o.vy *= f; o.vp *= f; if (this.idle && !this.focused) o.yaw += dt * .05; }
    const c = Math.cos(o.pitch), jx = (this.shakeE || 0) * .16 * this.R / 7; this.cam.position.set(o.target.x + Math.sin(o.yaw) * c * o.dist, o.target.y + Math.sin(o.pitch) * o.dist, o.target.z + Math.cos(o.yaw) * c * o.dist); this.cam.lookAt(o.target); if (jx > .01) this.cam.position.x += Math.sin(t * 34) * jx;
    this.shakeE = Math.max(0, (this.shakeE || 0) - dt * .22); this.snowU.sh.value = lerp(this.snowU.sh.value, Math.min(1, this.shakeE), 1 - Math.exp(-dt * 4)); this.snowU.sw.value += this.snowU.sh.value * dt * 1.6; this.snowU.t.value = this.glassMat.uniforms.t.value = t; this.snowU.px.value = this.r.domElement.height * 1.75;
    if (this.shakeE > .55) for (const w of this.things.values()) w.model.rotation.z = Math.sin(t * 26 + w.position.x * 3) * .035 * this.shakeE; else if (this.wasShaken) for (const w of this.things.values()) w.model.rotation.z = 0; this.wasShaken = this.shakeE > .55;
    this.fire.intensity += (this.busy ? 0 : (15 + Math.sin(t * 1.3) * .5 - this.fire.intensity) * .1);
    this.ontick?.(t, dt); if (this.plate) this.plate.parent.rotation.y = o.yaw; this.#clear();
    this.puffT = (this.puffT || 0) + dt; if (this.puffT > .45) { this.puffT = 0; for (const w of this.things.values()) if (w.smoke) this.#chim(w); }
    const gd = this.cam.position.distanceTo(this.globe.position) / this.R, inside = gd < 1.2; this.glassMat.uniforms.k.value = T.MathUtils.smoothstep(gd, 1.24, 1.95); this.r.setRenderTarget(this.rt); this.r.clear(); const tm = this.r.toneMapping; this.r.toneMapping = T.NoToneMapping; this.r.render(this.inner, this.cam); this.r.toneMapping = tm; this.r.setRenderTarget(null);
    if (inside !== this.wasIn) { this.wasIn = inside; this.composer.passes[0].scene = inside ? this.inner : this.outer; } this.composer.render(dt); this.#perf(dt);
  }
  #clear() { const f = this.focused; this.near = !!f && f !== 1 && this.orbit.dist < (this.nearD || 9) * 1.4; }
  #chim(w) { const b = w.model.userData.box, d = MODELS[w.userData.kind]?.chim || [.35, .98, 0], s = new T.Sprite(new T.SpriteMaterial({ map: glowTex, color: w.smoke, transparent: true, opacity: 0, depthWrite: false })), p = w.localToWorld(V(d[0] * (b?.max.x || .6), d[1] * (b?.max.y || 1.4), d[2])); this.inner.add(s); this.tween(3200, k => { s.position.set(p.x + Math.sin(k * 4) * .14 + k * .25, p.y + k * 1.3, p.z); s.scale.setScalar(.16 + k * .55); s.material.opacity = Math.sin(k * 3.14) * .3; }, t => t, () => { this.inner.remove(s); s.material.dispose(); }); }
#perf(dt) { if (this.t < 4) return; const p = this.pf ||= { n: 0, s: 0, cuts: 0 }; p.n++; p.s += dt; if (p.n < 120) return; const fps = p.n / p.s; this.fps = fps; p.n = p.s = 0; if (fps < 38 && this.dpr > 1 && p.cuts < 3 && !window.__still) { p.cuts++; this.want = Math.max(1, this.dpr * .8); this.stale = true; } }
}
export const wait = ms => new Promise(r => setTimeout(r, ms));

/* ---------- things built in code ---------- */
const stripe = (a, b) => { const t = canvasTex(64, 64, g => { g.fillStyle = a; g.fillRect(0, 0, 64, 64); g.fillStyle = b; g.beginPath(); g.moveTo(0, 0); g.lineTo(32, 0); g.lineTo(64, 32); g.lineTo(64, 64); g.lineTo(0, 0); g.moveTo(0, 32); g.lineTo(32, 64); g.lineTo(0, 64); g.fill(); }); t.wrapS = t.wrapT = T.RepeatWrapping; return t; };
export const FACES = ['smile', 'grin', 'wink', 'sleepy', 'wow', 'cheeky', 'cool', 'blush'];
function faceTex(f, skin) {
  return canvasTex(512, 256, (g) => { g.fillStyle = skin; g.fillRect(0, 0, 512, 256); g.translate(128, 132); g.fillStyle = g.strokeStyle = '#2a1712'; g.lineWidth = 6; g.lineCap = 'round'; const e = (x, k) => { g.beginPath(); if (k === 'o') { g.arc(x, 0, 7.5, 0, 7); g.fill(); } else if (k === 'O') { g.arc(x, 0, 10, 0, 7); g.fill(); g.fillStyle = '#fff'; g.beginPath(); g.arc(x + 3, -3, 3.4, 0, 7); g.fill(); g.fillStyle = '#2a1712'; } else if (k === 'n') { g.arc(x, 5, 9, 3.4, 6.05); g.stroke(); } else if (k === 'u') { g.arc(x, -4, 9, .3, 2.85); g.stroke(); } };
    const E = { smile: 'oo', grin: 'nn', wink: 'on', sleepy: 'uu', wow: 'OO', cheeky: 'oo', cool: '--', blush: 'nn' }[f] || 'oo'; e(-26, E[0]); e(26, E[1]); g.fillStyle = 'rgba(232,96,84,.4)'; for (const x of [-46, 46]) { g.beginPath(); g.ellipse(x, 20, f === 'blush' ? 15 : 10, f === 'blush' ? 10 : 7, 0, 0, 7); g.fill(); }
    if (f === 'cool') { g.fillStyle = '#1b1420'; for (const x of [-26, 26]) { g.beginPath(); g.roundRect(x - 19, -13, 38, 24, 9); g.fill(); } g.fillRect(-12, -9, 24, 6); } g.fillStyle = '#2a1712'; g.beginPath(); if (f === 'wow') { g.ellipse(0, 32, 8, 11, 0, 0, 7); g.fill(); } else if (f === 'grin' || f === 'cheeky') { g.arc(0, 22, 16, 0, 3.1416); g.closePath(); g.fill(); if (f === 'cheeky') { g.fillStyle = '#e8605a'; g.beginPath(); g.ellipse(4, 37, 8, 9, 0, 0, 7); g.fill(); } } else { g.arc(0, 18, 13, .35, 2.8); g.stroke(); } });
}
export const CODE = {
  me(l) { const g = new T.Group(), skin = l.skin || '#d99a6c', top = l.top || '#b3263f', hat = l.hatc || '#2f5fa8', sc = l.scarf || '#f0b23e'; const body = mesh(new T.CapsuleGeometry(.17, .2, 8, 20), mat(top), 0, .33, 0); g.add(body);
    if (l.knit !== 'plain') for (let i = 0; i < 14; i++) { const a = i / 14 * 6.283; g.add(mesh(new T.SphereGeometry(.021, 6, 5), mat('#fff6e8'), Math.cos(a) * .172, l.knit === 'zig' ? .34 + (i % 2) * .05 : .36, Math.sin(a) * .172)); if (l.knit === 'band') g.add(mesh(new T.SphereGeometry(.015, 6, 5), mat('#fff6e8'), Math.cos(a) * .172, .29, Math.sin(a) * .172)); }
    for (const s of [-1, 1]) { g.add(mesh(new T.CapsuleGeometry(.052, .06, 6, 10), mat('#4a2a1c'), s * .085, .07, .02)); const a = g.userData[s < 0 ? 'armL' : 'armR'] = new T.Group(); a.position.set(s * .17, .43, 0); a.add(mesh(new T.CapsuleGeometry(.05, .13, 6, 10), mat(top), 0, -.09, 0), mesh(new T.SphereGeometry(.057, 12, 8), mat(sc), 0, -.19, 0)); a.rotation.z = s * .5; g.add(a); }
    const h = new T.Group(); h.position.y = .7; const hd = mesh(new T.SphereGeometry(.23, 28, 20), new T.MeshStandardMaterial({ map: faceTex(l.face, skin), roughness: .7 })); hd.rotation.y = 0; h.add(hd); g.add(h); g.userData.head = h;
    const hair = l.hair || '#3a2018', cut = l.cut || 'short', HT = l.hat || 'bobble', under = HT === 'bobble' || HT === 'santa', topped = HT === 'crown' || HT === 'antlers', hm = mat(hair);
    if (cut !== 'none') { // under a hat only the hair below the brim shows; on a bare head you get the full style
      if (under) h.add(mesh(new T.SphereGeometry(.24, 30, 10, 3.0, 3.44, 1.2, cut === 'short' ? .5 : cut === 'long' ? 1.15 : .75), hm)); else h.add(mesh(new T.SphereGeometry(.242, 28, 16, 0, 6.283, 0, 1.22), hm, 0, .012, -.012), mesh(new T.SphereGeometry(.241, 28, 10, 3.0, 3.44, 1.1, cut === 'long' ? 1.25 : .65), hm, 0, .004, -.006));
      if (cut === 'long') { const b = mesh(new T.CapsuleGeometry(.2, .14, 10, 22), hm, 0, -.11, -.1); b.scale.z = .72; h.add(b); for (const s of [-1, 1]) { const c = mesh(new T.CapsuleGeometry(.05, .17, 6, 12), hm, s * .208, -.1, .0); c.rotation.z = s * .08; h.add(c); } }
      if (cut === 'buns') for (const s of [-1, 1]) h.add(under ? mesh(new T.SphereGeometry(.082, 16, 12), hm, s * .215, -.085, -.075) : topped ? mesh(new T.SphereGeometry(.088, 16, 12), hm, s * .232, .055, -.07) : mesh(new T.SphereGeometry(.095, 16, 12), hm, s * .17, .2, -.03));
      if (cut === 'curly') { const ball = (a, y, r, R) => h.add(mesh(new T.SphereGeometry(r, 12, 9), hm, Math.sin(a) * R, y, Math.cos(a) * R)); for (let i = 0; i < 9; i++) { const a = 1.45 + i / 8 * 3.383; ball(a, under ? .0 : .03, .058, .222); ball(a + .17 * (i < 8), -.085, .055, .205); } if (!under) for (let i = 0; i < 13; i++) { const a = i / 13 * 6.283; ball(a, .135, .062, .19); if (!topped && i % 2) ball(a, .215, .07, .1); } if (!under && !topped) ball(0, .25, .07, 0); }
    }
    g.add(mesh(new T.TorusGeometry(.145, .052, 10, 24).rotateX(Math.PI / 2), mat(sc), 0, .515, 0)); const tail = mesh(new T.CapsuleGeometry(.04, .14, 5, 10), mat(sc), .09, .42, .16); tail.rotation.z = -.15; g.add(tail);
    const H = l.hat || 'bobble'; if (H === 'bobble') h.add(mesh(new T.SphereGeometry(.25, 24, 12, 0, 6.283, 0, 1.3), mat(hat), 0, .035, -.01), mesh(new T.TorusGeometry(.232, .042, 8, 26).rotateX(Math.PI / 2), mat('#fff6e8'), 0, .1, -.01), mesh(new T.SphereGeometry(.07, 12, 10), mat('#fff6e8'), 0, .32, -.01)); if (H === 'santa') { const c = mesh(new T.ConeGeometry(.215, .38, 22), mat(hat), .03, .28, 0); c.rotation.z = -.22; h.add(c, mesh(new T.TorusGeometry(.21, .05, 8, 26).rotateX(Math.PI / 2), mat('#fff6e8'), 0, .115, 0), mesh(new T.SphereGeometry(.06, 12, 10), mat('#fff6e8'), .08, .47, 0)); } if (H === 'antlers') for (const s of [-1, 1]) { const a = mesh(new T.CapsuleGeometry(.021, .19, 5, 8), mat('#8a5a32'), s * .11, .3, 0); a.rotation.z = -s * .35; const b = mesh(new T.CapsuleGeometry(.018, .08, 5, 8), mat('#8a5a32'), s * .185, .32, 0); b.rotation.z = -s * 1.1; h.add(a, b); } if (H === 'muffs') { h.add(mesh(new T.TorusGeometry(cut === 'curly' ? .3 : .262, .017, 8, 30, Math.PI), mat(hat), 0, 0, 0)); for (const s of [-1, 1]) h.add(mesh(new T.SphereGeometry(.078, 14, 10), mat(hat), s * (cut === 'curly' ? .285 : .25), 0, 0)); } if (H === 'crown') { const c = hat === '#2f5fa8' ? '#e8b64c' : hat, m = mat(c, { metalness: .4, roughness: .3 }), y = cut === 'curly' ? .215 : .185; for (let i = 0; i < 7; i++) { const a = i / 7 * 6.283; h.add(mesh(new T.ConeGeometry(.045, .13, 8), m, Math.cos(a) * .172, y + .07, Math.sin(a) * .172)); } h.add(mesh(new T.TorusGeometry(.172, .032, 8, 26).rotateX(Math.PI / 2), m, 0, y, 0)); } return g; },
  cane() { const g = new T.Group(), p = [V(0, 0, 0), V(0, .3, 0), V(0, .56, 0), V(.05, .69, 0), V(.16, .72, 0), V(.25, .64, 0), V(.26, .55, 0)], t = stripe('#fff6ee', '#cf2f3c'); t.repeat.set(9, 1); g.add(mesh(new T.TubeGeometry(new T.CatmullRomCurve3(p), 40, .05, 10), new T.MeshStandardMaterial({ map: t, roughness: .3 }))); return g; },
  lamp(l) { const g = new T.Group(), m = mat('#3a2a2e', { roughness: .4 }), c = l.color || '#ffc36b'; g.add(mesh(new T.CylinderGeometry(.1, .13, .1, 10), m, 0, .05, 0), mesh(new T.CylinderGeometry(.03, .045, .95, 10), m, 0, .55, 0), mesh(new T.CylinderGeometry(.13, .09, .24, 6), mat(c, { emissive: c, emissiveIntensity: 1.6 }), 0, 1.13, 0), mesh(new T.ConeGeometry(.18, .13, 6), m, 0, 1.31, 0), mesh(new T.SphereGeometry(.1, 12, 6, 0, 6.3, 0, 1.4), mat('#fff'), 0, 1.32, 0)); const s = new T.Sprite(new T.SpriteMaterial({ map: glowTex, color: c, transparent: true, opacity: .5, depthWrite: false, blending: T.AdditiveBlending })); s.position.y = 1.13; s.scale.setScalar(1.3); g.add(s); return g; },
  pine(l) { const g = new T.Group(), c = l.color || '#2f6f55'; const frill = (r, H, n, d, droop) => { const G = new T.ConeGeometry(r, H, n * 6, 5, true), p = G.attributes.position; for (let i = 0; i < p.count; i++) { const x = p.getX(i), y = p.getY(i), z = p.getZ(i), q = Math.hypot(x, z) / r, a = Math.atan2(z, x), k = 1 + Math.cos(a * n) * d * q; p.setXYZ(i, x * k, y - Math.pow(q, 3) * droop * (1 + Math.cos(a * n)) * .5, z * k); } G.computeVertexNormals(); return G; };
    const G = mat(c, { side: T.DoubleSide, roughness: .6 }), S = mat('#fbfcff', { side: T.DoubleSide, roughness: .85 }); g.add(mesh(new T.CylinderGeometry(.08, .11, .28, 10), mat('#4b2a1a'), 0, .13, 0)); for (let i = 0; i < 4; i++) { const r = .52 - i * .11, y = .46 + i * .26; g.add(mesh(frill(r, .44, 9, .14, .09), G, 0, y, 0)); g.add(mesh(frill(r * .72, .3, 9, .2, .07), S, 0, y + .085, 0)); } return g; },
  present(l) { const g = new T.Group(), c = l.color || '#b3263f', w = l.trim || '#f3d9a0'; g.add(mesh(new T.BoxGeometry(.36, .3, .36), mat(c), 0, .15, 0), mesh(new T.BoxGeometry(.075, .306, .366), mat(w), 0, .152, 0), mesh(new T.BoxGeometry(.366, .306, .075), mat(w), 0, .152, 0)); for (const s of [-1, 1]) { const b = mesh(new T.TorusGeometry(.075, .024, 8, 16), mat(w), s * .07, .35, 0); b.rotation.y = s * .4; g.add(b); } return g; },
  fence(l) { const g = new T.Group(), m = mat(l.color || '#fff4e4'); for (let i = -2; i <= 2; i++) g.add(mesh(new T.BoxGeometry(.09, .36, .05), m, i * .19, .18, 0), mesh(new T.ConeGeometry(.064, .08, 4).rotateY(Math.PI / 4), m, i * .19, .4, 0)); g.add(mesh(new T.BoxGeometry(.95, .05, .03), m, 0, .15, -.03), mesh(new T.BoxGeometry(.95, .05, .03), m, 0, .28, -.03)); return g; },
  pond() { const g = new T.Group(); const o = mesh(new T.CylinderGeometry(.95, .95, .03, 40), new T.MeshPhysicalMaterial({ color: '#9fc6ea', roughness: .08, clearcoat: 1 }), 0, .06, 0); o.scale.z = .75; g.add(o); for (let i = 0; i < 22; i++) { const a = i / 22 * 6.283, b = mesh(new T.SphereGeometry(.13 + (i * 7 % 5) * .012, 10, 8), mat('#eef3ff'), Math.cos(a) * .98, .05, Math.sin(a) * .74); b.scale.y = .6; g.add(b); } return g; },
  igloo() { const g = new T.Group(), t = canvasTex(256, 128, c => { c.fillStyle = '#f2f7ff'; c.fillRect(0, 0, 256, 128); c.strokeStyle = '#b9cdea'; c.lineWidth = 3; for (let y = 0; y < 6; y++) { c.beginPath(); c.moveTo(0, y * 21); c.lineTo(256, y * 21); c.stroke(); for (let x = 0; x < 9; x++) { c.beginPath(); c.moveTo(x * 30 + (y % 2) * 15, y * 21); c.lineTo(x * 30 + (y % 2) * 15, y * 21 + 21); c.stroke(); } } }); g.add(mesh(new T.SphereGeometry(.62, 30, 16, 0, 6.283, 0, 1.57), new T.MeshStandardMaterial({ map: t, roughness: .6 })), mesh(new T.CylinderGeometry(.27, .27, .42, 20, 1, false, 0, 3.1416).rotateX(Math.PI / 2).rotateZ(Math.PI / 2), mat('#e6effd'), 0, 0, .62), mesh(new T.CircleGeometry(.19, 20, 0, 3.1416), mat('#ffb45a', { emissive: '#ff9c3a', emissiveIntensity: 1.2 }), 0, .005, .835)); return g; },
  sign(l) { const g = new T.Group(); g.add(mesh(new T.CylinderGeometry(.035, .04, .5, 8), mat('#6b3f24'), 0, .25, 0)); const t = canvasTex(256, 128, (c) => { c.fillStyle = '#b9773d'; c.fillRect(0, 0, 256, 128); c.fillStyle = '#fff6e6'; let s = 60; const x = (l.text || 'home').slice(0, 14); do c.font = `${s -= 3}px "Bagel Fat One",sans-serif`; while (c.measureText(x).width > 226 && s > 16); c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(x, 128, 68); }), b = mat('#b9773d'), f = new T.MeshStandardMaterial({ map: t, roughness: .8 }); const m = mesh(new T.BoxGeometry(.66, .33, .06), [b, b, b, b, f, f], 0, .56, .03); g.add(m); return g; },
  logs() { const g = new T.Group(); [[0, .08], [.17, .08], [-.17, .08], [.085, .22], [-.085, .22], [0, .36]].forEach(([x, y]) => { const c = mesh(new T.CylinderGeometry(.083, .083, .5, 12).rotateX(Math.PI / 2), [mat('#6d4124'), mat('#e0ae74'), mat('#e0ae74')], x, y, 0); g.add(c); }); return g; },
  bonfire() { const g = CODE.logs(); g.scale.y = .6; const f = new T.Group(); f.add(mesh(new T.ConeGeometry(.15, .42, 9), mat('#ff8a2b', { emissive: '#ff6a10', emissiveIntensity: 2 }), 0, .55, 0), mesh(new T.ConeGeometry(.08, .28, 8), mat('#ffe08a', { emissive: '#ffd060', emissiveIntensity: 2 }), 0, .52, .07)); g.add(f); g.userData.flame = f; const o = new T.Group(); o.add(g); o.userData.flame = f; return o; },
  lolly(l) { const g = new T.Group(), c = l.color || '#d4516b', t = canvasTex(128, 128, x => { x.fillStyle = '#fff6ee'; x.fillRect(0, 0, 128, 128); x.translate(64, 64); x.strokeStyle = c; x.lineWidth = 9; x.beginPath(); for (let a = 0; a < 19; a += .1) x.lineTo(Math.cos(a) * a * 3.3, Math.sin(a) * a * 3.3); x.stroke(); }), m = new T.MeshStandardMaterial({ map: t, roughness: .25 }); g.add(mesh(new T.CylinderGeometry(.028, .028, .75, 8), mat('#fff'), 0, .37, 0), mesh(new T.CylinderGeometry(.27, .27, .09, 30).rotateX(Math.PI / 2), [mat(c), m, m], 0, .92, 0)); return g; },
  bench(l) { const g = new T.Group(), m = mat(l.color || '#8a5230'); g.add(mesh(new T.BoxGeometry(.8, .06, .28), m, 0, .25, 0), mesh(new T.BoxGeometry(.8, .22, .05), m, 0, .46, -.13)); for (const x of [-.32, .32]) g.add(mesh(new T.BoxGeometry(.06, .25, .25), m, x, .12, 0)); g.add(mesh(new T.CapsuleGeometry(.05, .5, 5, 10).rotateZ(Math.PI / 2), mat('#fff'), -.05, .59, -.13)); return g; },
  gummy(l) { const g = new T.Group(), m = new T.MeshPhysicalMaterial({ color: l.color || '#58b86b', roughness: .18, clearcoat: 1, transparent: true, opacity: .9 }); const h = mesh(new T.SphereGeometry(.3, 24, 14, 0, 6.283, 0, 1.6), m, 0, 0, 0); h.scale.y = 1.15; g.add(h); return g; },
  star(l) { const s = new T.Shape(); for (let i = 0; i < 10; i++) { const r = i % 2 ? .17 : .38, a = i * Math.PI / 5 + Math.PI / 2; i ? s.lineTo(Math.cos(a) * r, Math.sin(a) * r) : s.moveTo(Math.cos(a) * r, Math.sin(a) * r); } const g = new T.Group(), c = l.color || '#ffcf6b'; g.add(mesh(new T.ExtrudeGeometry(s, { depth: .1, bevelSize: .05, bevelThickness: .05, bevelSegments: 4 }), mat(c, { emissive: c, emissiveIntensity: .3, roughness: .32, metalness: .25 }), 0, 0, -.05)); return g; },
  ornament(l) { const g = new T.Group(), c = l.color || '#c9364a', t = l.trim || '#fff3dc', m = mat(c, { roughness: .22, metalness: .2 }), k = l.shape || 'ball'; if (k === 'ball') { g.add(mesh(new T.SphereGeometry(.17, 24, 18), m)); g.add(mesh(new T.TorusGeometry(.17, .017, 8, 28).rotateX(Math.PI / 2), mat(t))); } if (k === 'drop') g.add(mesh(new T.LatheGeometry([[0, -.27], [.06, -.18], [.15, -.03], [.14, .07], [.06, .15], [0, .17]].map(p => new T.Vector2(...p)), 24), m)); if (k === 'star') { const s = CODE.star({ color: c }); s.scale.setScalar(.5); g.add(s); } if (k === 'heart') { const s = new T.Shape(); s.moveTo(0, -.18); s.bezierCurveTo(-.3, .03, -.17, .24, 0, .1); s.bezierCurveTo(.17, .24, .3, .03, 0, -.18); g.add(mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelSize: .025, bevelThickness: .03, bevelSegments: 4 }), m, 0, 0, -.03)); } if (k === 'bell') { g.add(mesh(new T.LatheGeometry([[0, .16], [.07, .14], [.1, 0], [.17, -.13], [.17, -.16], [0, -.13]].map(p => new T.Vector2(...p)), 24), m), mesh(new T.SphereGeometry(.045, 10, 8), mat(t), 0, -.17, 0)); } g.add(mesh(new T.CylinderGeometry(.035, .035, .05, 10), mat('#e8c06a', { metalness: .6, roughness: .3 }), 0, .19, 0)); return g; },
  snowman(l) { const g = new T.Group(), p = l.parts || []; const S = mat('#f5f8ff', { roughness: .9 }), has = k => p.find(q => q.part === k); const n = 1 + Math.min(4, Math.floor(p.length / 5)); let y = 0, r = .36; const bs = []; for (let i = 0; i <= n; i++) { const R = r * (1 - i / (n + 2.1)); y += R * (i ? .82 : .92); g.add(mesh(new T.SphereGeometry(R, 24, 18), S, 0, y, 0)); bs.push([y, R]); y += R * .82; } const [hy, hr] = bs.at(-1);
    const put = (m, a, yy, rr) => { m.position.set(Math.sin(a) * rr, yy, Math.cos(a) * rr); m.rotation.y = a; g.add(m); }; for (const s of [-1, 1]) g.add(mesh(new T.SphereGeometry(.026, 8, 6), mat('#201418'), s * hr * .36, hy + hr * .22, hr * .9)); let seen = {}; p.forEach((q) => { const i = seen[q.part] = (seen[q.part] || 0) + 1, c = q.color || '#d8742c'; if (q.part === 'nose') { const m = mesh(new T.ConeGeometry(.045, .26, 9).rotateX(Math.PI / 2), mat(c)); put(m, (i - 1) * .5, hy + (i - 1) * .05, hr + .1); } if (q.part === 'hat') g.add(mesh(new T.CylinderGeometry(.17, .17, .19, 20), mat(c), 0, hy + hr + .06 + (i - 1) * .22, 0), mesh(new T.CylinderGeometry(.27, .27, .03, 22), mat(c), 0, hy + hr - .03 + (i - 1) * .22, 0)); if (q.part === 'scarf') { const [by] = bs.at(-2); g.add(mesh(new T.TorusGeometry(hr * .85, .058, 10, 24).rotateX(Math.PI / 2), mat(c), 0, hy - hr * .82 + (i - 1) * .1, 0)); } if (q.part === 'arms') for (const s of [-1, 1]) { const m = mesh(new T.CapsuleGeometry(.021, .42, 4, 6), mat('#5a3721'), s * .42, bs[Math.max(0, bs.length - 2)][0] + .08 - (i - 1) * .12, 0); m.rotation.z = -s * 1.05; g.add(m); } if (q.part === 'buttons') bs.slice(0, -1).forEach(([by, br]) => { const m = mesh(new T.SphereGeometry(.032, 8, 6), mat(c)); put(m, (i - 1) * .25, by + br * .1, br * .99); }); if (q.part === 'glasses') { for (const s of [-1, 1]) g.add(mesh(new T.TorusGeometry(.062, .013, 8, 18), mat(c), s * hr * .36, hy + hr * .22, hr * .97 + i * .02)); } if (q.part === 'moustache') for (const s of [-1, 1]) { const m = mesh(new T.CapsuleGeometry(.03, .07, 5, 8), mat(c), s * .055, hy - .055 - (i - 1) * .05, hr * .98); m.rotation.z = s * 1.2; g.add(m); } if (q.part === 'wings') for (const s of [-1, 1]) { const m = mesh(new T.SphereGeometry(.22, 16, 10), mat(c), s * .33, bs[0][0] + .45, -.22); m.scale.set(1, 1.35, .16); m.rotation.z = s * -.6; g.add(m); } }); g.userData.head = null; return g; },
};
