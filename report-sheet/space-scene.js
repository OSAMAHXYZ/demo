/**
 * Space scene for the Report Sheet: every region is a planet.
 * Plain WebGL, no library. Surfaces are painted once into textures, so a frame only draws a few quads.
 *
 *   const scene = SpaceScene.create(canvas, { onFrame });
 *   scene.setBodies([{ id, city }]);  scene.moveTo({ x, y, z, sx, sy }, ms);  scene.project(id);
 *   SpaceScene.still(canvas2d, { bodies, camera });   // one painted frame, nothing keeps running
 */
(function (global) {
  "use strict";

  const reduced = () => !!(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const mix = (a, b, t) => a + (b - a) * t;
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

  /* ---------- planets ---------- */

  /** sea level, bands (0 = land and sea, 1 = cloud bands), colours: deep, shallow, low land, high land, cloud; air = atmosphere. */
  const WORLDS = {
    coast: { sea: 0.5, bands: 0, freq: 1.55, clouds: 0.62, lights: 0.55, ring: 0, colors: ["#052531", "#2b8f92", "#c7996b", "#7f4a37", "#fff4e6"], air: "#86c5d6" },
    gulf: { sea: 0.55, bands: 0, freq: 2.3, clouds: 0.34, lights: 1, ring: 0.9, colors: ["#0a1430", "#2c5590", "#6a6b7c", "#2b2c3a", "#dbe6ff"], air: "#7f9fe0" },
    dunes: { sea: 0.1, bands: 0.85, freq: 1.2, clouds: 0.12, lights: 0.25, ring: 0, colors: ["#7a4a1f", "#c98b3e", "#e8bd72", "#a8622c", "#fff1d2"], air: "#ffcf87" },
    pearl: { sea: 0.42, bands: 0.55, freq: 1.7, clouds: 0.7, lights: 0.3, ring: 0, colors: ["#3b5c74", "#8fb9c4", "#e4d9d2", "#b59aa6", "#ffffff"], air: "#cfeaf2" },
    violet: { sea: 0.3, bands: 0.7, freq: 1.4, clouds: 0.25, lights: 0.35, ring: 0.7, colors: ["#3a2230", "#8a5566", "#d3a090", "#5a3440", "#ffe9e3"], air: "#e8b3ad" },
    moss: { sea: 0.46, bands: 0, freq: 1.9, clouds: 0.5, lights: 0.5, ring: 0, colors: ["#10302f", "#3f8a74", "#8a9455", "#4c4f31", "#f2f7ea"], air: "#9fe0b8" },
  };
  const NAMED = [[/jeddah|جدة/i, "coast"], [/jubail|الجبيل/i, "gulf"], [/riyadh|الرياض/i, "dunes"], [/dammam|الدمام|khobar|الخبر/i, "pearl"]];

  function hash(text) {
    let h = 2166136261;
    for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
    return h >>> 0;
  }
  /** The same region always gets the same planet. */
  function worldFor(id, city) {
    const named = NAMED.find(([re]) => re.test(city || "") || re.test(id || ""));
    const keys = ["moss", "violet", "pearl", "dunes"];
    const key = id === "esal" ? "coast" : named ? named[1] : keys[hash(id) % keys.length];
    return Object.assign({ key, seed: (hash(id) % 997) / 31 }, WORLDS[key]);
  }

  /* ---------- shaders ---------- */

  const QUAD = "attribute vec2 a;varying vec2 v;void main(){v=a;gl_Position=vec4(a,0.,1.);}";
  const NOISE = `precision highp float;
    float h3(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.x+p.y)*p.z);}
    float n3(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*f*(f*(f*6.-15.)+10.);
      return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
                 mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z);}
    float fbm(vec3 p){float s=0.,a=.5;for(int i=0;i<6;i++){s+=a*n3(p);p=p*2.03+vec3(17.1,9.2,4.7);a*=.5;}return s;}`;

  const BAKE = `${NOISE}
    varying vec2 v;uniform float seed,sea,bands,freq,clouds,lights,layer;uniform vec3 c0,c1,c2,c3;
    void main(){
      float lon=v.x*3.14159265,lat=v.y*1.57079633;
      vec3 p=vec3(cos(lat)*cos(lon),sin(lat),cos(lat)*sin(lon));
      vec3 q=p*freq+seed;
      vec3 w=vec3(fbm(q*1.3),fbm(q*1.3+5.2),fbm(q*1.3+9.7))-.5;
      float h=fbm(q+w*1.5)*1.25-.12;
      if(layer<.5){
        float land=smoothstep(sea-.006,sea+.012,h);
        float detail=fbm(q*6.+w*3.);
        vec3 water=mix(c0,c1,pow(smoothstep(sea-.13,sea+.01,h),2.2)*.9);
        water*=.86+.3*detail;
        vec3 ground=mix(c2,c3,smoothstep(.25,.75,detail+(h-sea)*1.6));
        ground*=.72+.56*detail;
        vec3 surf=mix(water,ground,land);
        float y=p.y*3.4+w.x*1.5+fbm(vec3(p.y*9.,q.x*.6,q.z*.6))*.8;
        float b=.5+.5*sin(y*3.1+seed),b2=.5+.5*sin(y*7.3+2.+seed);
        vec3 gas=mix(mix(c0,c1,b),mix(c2,c3,b2),.35+.45*fbm(q*vec3(2.,9.,2.)+w*2.));
        surf=mix(surf,gas,bands);
        float town=pow(n3(q*9.+3.),3.)*2.4;
        float lamp=smoothstep(.66,.9,n3(p*150.+seed))*smoothstep(.18,.6,town);
        float road=smoothstep(.93,.995,1.-abs(n3(p*34.+seed)-.5)*2.)*smoothstep(.2,.7,town)*.5;
        float coast=smoothstep(.09,.0,abs(h-sea-.02))*.6+.4;
        gl_FragColor=vec4(surf,clamp((lamp+road)*coast*lights,0.,1.)*mix(land,.35,bands));
      }else{
        float c=fbm(q*2.1+w*4.+vec3(31.));
        c=smoothstep(.62-clouds*.28,.92-clouds*.16,c+.12*fbm(q*9.));
        gl_FragColor=vec4(c*clouds*1.25,h,1.-smoothstep(sea-.006,sea+.012,h),1.);
      }
    }`;

  const SKY = `${NOISE}
    varying vec2 v;uniform float aspect;
    void main(){
      vec2 p=v*vec2(aspect,1.);
      vec3 q=vec3(p*1.05,3.7);
      vec3 w=vec3(fbm(q*1.2+1.),fbm(q*1.2+7.),0.)-.5;
      float lane=p.y*.86+p.x*.42+.12+w.x*.9;
      float band=exp(-lane*lane*3.2);
      float gas=fbm(q*1.7+w*2.2),dust=fbm(q*3.6+w*3.+11.);
      vec3 col=vec3(.010,.013,.022);
      col+=vec3(.15,.12,.20)*pow(gas,2.2)*band*1.25;
      col+=vec3(.40,.20,.16)*pow(fbm(q*2.3-w*2.+21.),3.6)*band*2.5;
      col+=vec3(.03,.13,.17)*pow(fbm(q*1.5+w+40.),3.)*(1.-band*.5)*1.4;
      col*=1.-smoothstep(.42,.72,dust)*band*.72;
      float s=h3(vec3(floor(gl_FragCoord.xy),2.));
      col+=vec3(.8,.82,.9)*step(.9972-band*.0035,s)*(.15+.5*h3(vec3(floor(gl_FragCoord.yx),5.)));
      col+=(h3(vec3(gl_FragCoord.xy,9.))-.5)/255.;
      gl_FragColor=vec4(col,1.);
    }`;
  const SHOW = "precision mediump float;varying vec2 v;uniform sampler2D t;uniform vec2 off;uniform float zoom,dim,wide;void main(){gl_FragColor=vec4(texture2D(t,(v*vec2(min(1.,wide),min(1.,1./wide))*zoom+off)*.5+.5).rgb*dim,1.);}";

  const PLANET_V = "attribute vec2 a;uniform vec2 at,size;varying vec2 v;uniform float ext;void main(){v=a*ext;gl_Position=vec4(at+a*size*ext,0.,1.);}";
  const PLANET_F = `precision highp float;
    varying vec2 v;uniform sampler2D surf,sky2;uniform vec3 sun,air,ringC;uniform float spin,drift,ring,glow,px,fade,dim;
    const float PI=3.14159265;
    vec2 uv(vec3 n,float a){float c=cos(a),s=sin(a);vec3 m=vec3(c*n.x+s*n.z,n.y,-s*n.x+c*n.z);return vec2(atan(m.z,m.x)/(2.*PI)+.5,asin(clamp(m.y,-1.,1.))/PI+.5);}
    vec3 lean(vec3 n){float c=cos(.41),s=sin(.41);return vec3(c*n.x+s*n.y,-s*n.x+c*n.y,n.z);}
    float n1(float x){float i=floor(x),f=fract(x);f=f*f*(3.-2.*f);return mix(fract(sin(i*127.1)*43758.5),fract(sin((i+1.)*127.1)*43758.5),f);}
    void main(){
      float r=length(v);vec4 outc=vec4(0.);
      if(r<1.){
        float z=sqrt(1.-r*r);vec3 n=vec3(v,z);vec3 m=lean(n);
        vec2 u=uv(m,spin),k=uv(m,spin+drift);
        vec4 g=texture2D(surf,u);vec4 e=texture2D(sky2,u);
        float d=1./512.;
        float hx=texture2D(sky2,u+vec2(d,0.)).g-e.g,hy=texture2D(sky2,u+vec2(0.,d*2.)).g-e.g;
        vec3 nn=normalize(n-vec3(hx,hy,0.)*2.6*(1.-e.b));
        float l=dot(nn,sun),l0=dot(n,sun);
        float day=smoothstep(-.10,.34,l);
        float cl=texture2D(sky2,k).r;
        float sh=texture2D(sky2,k+vec2(.006,.004)).r;
        vec3 col=g.rgb*day*(1.32-.5*sh);
        vec3 hv=normalize(sun+vec3(0.,0.,1.));
        col+=e.b*pow(max(dot(n,hv),0.),20.)*.30*vec3(1.,.90,.76)*day*(1.-cl);
        col=mix(col,vec3(1.,.97,.93)*(day*1.02+.012),clamp(cl,0.,1.)*.92);
        col+=g.a*vec3(1.,.74,.40)*1.7*smoothstep(.12,-.16,l0)*(1.-cl*.7);
        col+=vec3(.75,.24,.10)*exp(-pow((l0-.04)*9.,2.))*.16;
        float rim=pow(1.-z,2.6);
        col=mix(col,air*1.15,rim*smoothstep(-.35,.5,l0)*.85);
        col+=air*pow(1.-z,1.4)*.05*smoothstep(-.4,.2,l0);
        float g0=dot(col,vec3(.3,.59,.11));col=mix(vec3(g0),col,.84);col=pow(1.-exp(-col*1.95),vec3(1.16));
        outc=vec4(col,smoothstep(1.,1.-2.5*px,r));
      }
      if(r>=1.-2.5*px){
        float lit=smoothstep(-.55,.75,dot(normalize(vec3(v,.12)),sun));
        float a=(exp(-(r-1.)*26.)*.52+exp(-(r-1.)*7.)*.16)*lit+exp(-max(r-1.,0.)*3.2)*.12*glow*smoothstep(1.7,1.2,r);
        vec4 halo=vec4(air*a,a*.35);
        outc=vec4(outc.rgb*outc.a+halo.rgb*(1.-outc.a),outc.a+halo.a*(1.-outc.a));
      }else outc.rgb*=outc.a;
      if(ring>0.){
        vec3 nr=normalize(vec3(-.30,.93,.23));
        vec3 P=vec3(v,-(nr.x*v.x+nr.y*v.y)/nr.z);float q=length(P);
        if(q>1.38&&q<2.22&&(r>1.||P.z>0.)){
          float t=(q-1.38)/.84;
          float dn=(.35+.65*n1(q*46.))*(.5+.5*n1(q*13.+4.))*smoothstep(0.,.07,t)*smoothstep(1.,.86,t);
          dn*=1.-.85*smoothstep(.02,.0,abs(t-.56)-.018);
          float b=dot(P,sun);float shade=(b<0.&&length(P-sun*b)<1.)?.12:1.;
          float al=dn*ring*.72;vec3 rc=ringC*(.35+.9*shade)*shade;
          outc=vec4(rc*al+outc.rgb*(1.-al),al+outc.a*(1.-al));
        }
      }
      outc.rgb*=dim;gl_FragColor=outc*fade;
    }`;

  const STAR_V = `attribute vec4 a;attribute float end;uniform vec3 cam;uniform vec2 shift,persp;uniform float travel,streak,dpr;varying float b;varying float tint;
    void main(){vec3 p=a.xyz;float z=mod(p.z+travel,60.)+.6;z+=end*streak*(1.+a.w*2.);
      vec2 s=(p.xy-cam.xy*.35)/z*persp+shift*.25;gl_Position=vec4(s,0.,1.);
      b=(.25+.75*a.w)*smoothstep(60.,34.,z)*smoothstep(.4,3.,z)*(1.-end);tint=fract(a.w*7.);
      gl_PointSize=(1.+2.4*a.w*a.w*a.w)*dpr*(1.+4./z);}`;
  const STAR_F = "precision mediump float;varying float b,tint;uniform float line;void main(){float d=length(gl_PointCoord-.5);float k=line>.5?b*.8:b*smoothstep(.5,.08,d);vec3 c=mix(vec3(1.,.86,.72),vec3(.74,.84,1.),tint);gl_FragColor=vec4(c*k,0.);}";

  const SUN_F = `precision highp float;varying vec2 v;uniform float power;
    void main(){float r=length(v);float g=exp(-r*30.)*1.7+exp(-r*5.5)*.24+exp(-abs(v.y)*70.)*exp(-abs(v.x)*2.2)*.32;
      g*=smoothstep(1.,.55,r);gl_FragColor=vec4(vec3(1.,.90,.78)*g*power,0.);}`;

  const LINK_F = `precision highp float;varying vec2 v;uniform float power,time;uniform vec3 ca,cb;
    void main(){float y=v.y*3.2;float wob=sin(v.x*7.+time*1.3)*.10+sin(v.x*13.-time*1.9)*.05;
      float w=.16+.34*v.x*v.x;float g=exp(-pow((y-wob)/w,2.)*2.2)*(1.-pow(abs(v.x),6.));
      float f=exp(-pow((y+wob*1.6)/(w*.35),2.));
      gl_FragColor=vec4(mix(ca,cb,v.x*.5+.5)*(g*.34+f*.4*g)*power,0.);}`;

  function program(gl, vs, fs) {
    const p = gl.createProgram();
    [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(([type, src]) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
      gl.attachShader(p, s);
    });
    gl.bindAttribLocation(p, 0, "a");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "link");
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i += 1) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  const FOCAL = 2.1;

  function create(canvas, options) {
    const opts = options || {};
    let gl = null;
    try {
      gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, powerPreference: "high-performance", preserveDrawingBuffer: !!opts.still });
    } catch { gl = null; }
    if (!gl) return null;

    let P;
    try {
      P = {
        bake: program(gl, QUAD, BAKE), sky: program(gl, QUAD, SKY), show: program(gl, QUAD, SHOW),
        planet: program(gl, PLANET_V, PLANET_F), star: program(gl, STAR_V, STAR_F),
        sun: program(gl, PLANET_V, SUN_F),
        link: program(gl, "attribute vec2 a;uniform vec2 at,size,rot;varying vec2 v;uniform float aspect;void main(){v=a;vec2 q=a*size;q=vec2(q.x*rot.x-q.y*rot.y,q.x*rot.y+q.y*rot.x);gl_Position=vec4(at+q*vec2(1./aspect,1.),0.,1.);}", LINK_F),
      };
    } catch (err) {
      if (global.console) console.warn("[space]", err.message);
      return null;
    }

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const STARS = opts.still ? 700 : 1100;
    const starData = new Float32Array(STARS * 2 * 5);
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < STARS; i += 1) {
      const s = [(rnd() - 0.5) * 70, (rnd() - 0.5) * 44, rnd() * 60, Math.pow(rnd(), 2.4)];
      starData.set([...s, 0, ...s, 1], i * 10);
    }
    const starBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, starBuf);
    gl.bufferData(gl.ARRAY_BUFFER, starData, gl.STATIC_DRAW);

    function texture(w, h, wrap) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    }
    const fbo = gl.createFramebuffer();
    function useQuad() {
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    }
    function paintInto(tex, w, h, prog, set) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.BLEND);
      gl.useProgram(prog.p);
      set(prog.u);
      useQuad();
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    const skyW = 1600; const skyH = 1000;
    const skyTex = texture(skyW, skyH, false);
    paintInto(skyTex, skyW, skyH, P.sky, (u) => gl.uniform1f(u.aspect, 1.6));

    const cache = new Map();
    function bake(world, id) {
      if (cache.has(id)) return cache.get(id);
      const W = opts.small ? 512 : (gl.getParameter(gl.MAX_TEXTURE_SIZE) >= 2048 ? 2048 : 1024);
      const c = world.colors.map(rgb);
      const out = [0, 1].map((layer) => {
        const t = texture(W, W / 2, true);
        paintInto(t, W, W / 2, P.bake, (u) => {
          ["seed", "sea", "bands", "freq", "clouds", "lights"].forEach((k) => gl.uniform1f(u[k], world[k]));
          gl.uniform1f(u.layer, layer);
          [0, 1, 2, 3].forEach((i) => gl.uniform3fv(u["c" + i], c[i]));
        });
        return t;
      });
      cache.set(id, out);
      return out;
    }

    let bodies = [];
    let links = [];              // [{ a, b, power }]
    const cam = { x: 0, y: 0, z: 9, sx: 0, sy: 0 };
    const sun = { x: -3.4, y: 6.9, z: -8 };
    const light = { x: -9, y: 6.5, z: 5 };   // a little further left than the star, for a longer night side
    const fx = { warp: 0, dim: 1 };
    const tweens = new Set();
    let cssW = 1; let cssH = 1; let dpr = 1; let scale = 1;
    let raf = 0; let running = false; let last = 0; let time = 0; let travel = 0; let slow = 0; let destroyed = false;

    function resize() {
      const r = canvas.getBoundingClientRect();
      cssW = Math.max(1, opts.width || r.width || global.innerWidth);
      cssH = Math.max(1, opts.height || r.height || global.innerHeight);
      dpr = Math.min(global.devicePixelRatio || 1, 1.5) * scale;
      const w = Math.round(cssW * dpr); const h = Math.round(cssH * dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    }

    /** World point to clip space. The short side of the screen sets the scale, so phones see the same framing. */
    function toClip(p) {
      const depth = Math.max(0.05, cam.z - p.z);
      const unit = Math.min(1, (cssW / cssH) / 1.15);
      const k = (FOCAL * unit) / depth;
      return { x: ((p.x - cam.x) * k) / (cssW / cssH) + cam.sx, y: (p.y - cam.y) * k + cam.sy, k, depth };
    }

    function drawPlanet(b) {
      const c = toClip(b);
      const r = b.r * c.k * (b.grow == null ? 1 : b.grow);
      if (c.depth < 0.06 || r <= 0 || b.fade <= 0) return;
      const ext = b.world.ring ? 2.35 : 1.7;
      const aspect = cssW / cssH;
      if (Math.abs(c.x) - (r * ext) / aspect > 1 || Math.abs(c.y) - r * ext > 1) return;
      const [t0, t1] = bake(b.world, b.id);
      const { p, u } = P.planet;
      gl.useProgram(p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t0); gl.uniform1i(u.surf, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, t1); gl.uniform1i(u.sky2, 1);
      gl.activeTexture(gl.TEXTURE0);
      const d = [light.x - b.x, light.y - b.y, light.z - b.z];
      const len = Math.hypot(d[0], d[1], d[2]);
      gl.uniform3f(u.sun, d[0] / len, d[1] / len, d[2] / len);
      gl.uniform3fv(u.air, rgb(b.world.air));
      gl.uniform3f(u.ringC, 0.86, 0.82, 0.86);
      gl.uniform1f(u.ring, b.world.ring);
      gl.uniform1f(u.spin, b.spin);
      gl.uniform1f(u.drift, b.spin * 0.35);
      gl.uniform1f(u.glow, b.hot || 0);
      gl.uniform1f(u.fade, b.fade);
      gl.uniform1f(u.dim, fx.dim);
      gl.uniform1f(u.px, 1 / Math.max(1, (r * cssH * dpr) / 2));
      gl.uniform1f(u.ext, ext);
      gl.uniform2f(u.at, c.x, c.y);
      gl.uniform2f(u.size, r / aspect, r);
      useQuad();
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function draw() {
      const aspect = cssW / cssH;
      bodies.forEach((b) => bake(b.world, b.id));   // painting a texture changes the GL state, so it comes first
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.BLEND);
      gl.useProgram(P.show.p);
      gl.bindTexture(gl.TEXTURE_2D, skyTex);
      gl.uniform1i(P.show.u.t, 0);
      const zoom = 0.9 - clamp((9 - cam.z) * 0.012, -0.05, 0.12);
      gl.uniform1f(P.show.u.zoom, zoom);
      gl.uniform1f(P.show.u.wide, aspect / 1.6);
      gl.uniform2f(P.show.u.off, clamp(cam.x * 0.012 - cam.sx * 0.03, -0.08, 0.08), clamp(cam.y * 0.012 - cam.sy * 0.03, -0.08, 0.08));
      gl.uniform1f(P.show.u.dim, fx.dim * (1 - fx.warp * 0.55));
      useQuad();
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const S = P.star;
      gl.useProgram(S.p);
      gl.bindBuffer(gl.ARRAY_BUFFER, starBuf);
      const endLoc = gl.getAttribLocation(S.p, "end");
      gl.enableVertexAttribArray(0);
      gl.enableVertexAttribArray(endLoc);
      gl.uniform3f(S.u.cam, cam.x, cam.y, cam.z);
      gl.uniform2f(S.u.shift, cam.sx, cam.sy);
      gl.uniform2f(S.u.persp, 2 / aspect, 2);
      gl.uniform1f(S.u.travel, 60 - (travel % 60));
      gl.uniform1f(S.u.dpr, dpr);
      gl.uniform1f(S.u.line, 0);
      gl.uniform1f(S.u.streak, 0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 40, 0);
      gl.vertexAttribPointer(endLoc, 1, gl.FLOAT, false, 40, 16);
      gl.drawArrays(gl.POINTS, 0, STARS);
      if (fx.warp > 0.01) {
        gl.uniform1f(S.u.line, 1);
        gl.uniform1f(S.u.streak, fx.warp * 9);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 20, 0);
        gl.vertexAttribPointer(endLoc, 1, gl.FLOAT, false, 20, 16);
        gl.drawArrays(gl.LINES, 0, STARS * 2);
      }
      gl.disableVertexAttribArray(endLoc);

      const s = toClip(sun);
      gl.useProgram(P.sun.p);
      gl.uniform2f(P.sun.u.at, s.x, s.y);
      gl.uniform2f(P.sun.u.size, 1.1 / aspect, 1.1);
      gl.uniform1f(P.sun.u.ext, 1);
      gl.uniform1f(P.sun.u.power, fx.dim);
      useQuad();
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      links.forEach((link) => {
        if (!(link.power > 0.01)) return;
        const a = bodies.find((b) => b.id === link.a); const b = bodies.find((x) => x.id === link.b);
        if (a && b) {
          const ca = toClip(a); const cb = toClip(b);
          const dx = (cb.x - ca.x) * aspect; const dy = cb.y - ca.y; const len = Math.hypot(dx, dy) || 1;
          gl.useProgram(P.link.p);
          gl.uniform2f(P.link.u.at, (ca.x + cb.x) / 2, (ca.y + cb.y) / 2);
          gl.uniform2f(P.link.u.size, len / 2, Math.min(a.r * ca.k, b.r * cb.k) * 1.5);
          gl.uniform2f(P.link.u.rot, dx / len, dy / len);
          gl.uniform1f(P.link.u.aspect, aspect);
          gl.uniform1f(P.link.u.power, link.power);
          gl.uniform1f(P.link.u.time, time);
          gl.uniform3fv(P.link.u.ca, rgb(a.world.air));
          gl.uniform3fv(P.link.u.cb, rgb(b.world.air));
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      });
      bodies.slice().sort((p, q) => p.z - q.z).forEach(drawPlanet);
    }

    function step(dt) {
      tweens.forEach((t) => {
        t.at += dt * 1000;
        const k = t.ms <= 0 ? 1 : clamp(t.at / t.ms, 0, 1);
        const e = (t.ease || ease)(k);
        Object.keys(t.to).forEach((key) => { t.target[key] = mix(t.from[key], t.to[key], e); });
        if (k >= 1) { tweens.delete(t); t.done(); }
      });
      travel += dt * (0.12 + fx.warp * 46);
      bodies.forEach((b) => {
        b.spin += dt * b.speed;
        b.hot = mix(b.hot || 0, b.focus ? 1 : 0, 1 - Math.exp(-dt * 7));
      });
      if (opts.onStep) opts.onStep(dt, time);
    }

    function frame(now) {
      raf = 0;
      if (!running || destroyed) return;
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
      // Slow graphics: draw fewer pixels instead of dropping frames.
      if (last && now - last > 34 && now - last < 400) slow += 1; else slow = Math.max(0, slow - 0.5);
      if (slow > 24 && scale > 0.5) { scale = Math.max(0.5, scale * 0.75); slow = 0; resize(); }
      last = now;
      time += dt;
      step(dt);
      draw();
      if (opts.onFrame) opts.onFrame();
      raf = global.requestAnimationFrame(frame);
    }

    const api = {
      cam, fx, sun,
      get bodies() { return bodies; },
      body: (id) => bodies.find((b) => b.id === id) || null,
      setBodies(list) {
        const before = bodies;
        bodies = list.map((row) => {
          const old = before.find((b) => b.id === row.id);
          return Object.assign({ x: 0, y: 0, z: 0, r: 1, spin: (hash(row.id) % 628) / 100, speed: 0.035, fade: 1, focus: false },
            old || {}, row, { world: worldFor(row.id, row.city) });
        });
        if (!running) api.paint();
      },
      /** One link, several, or null. */
      setLink(value) { links = Array.isArray(value) ? value : value ? [value] : []; return value; },
      /** Animate any numbers of an object. Resolves when it arrives. */
      tween(target, to, ms, easing) {
        tweens.forEach((t) => {
          if (t.target !== target) return;
          Object.keys(to).forEach((k) => { delete t.to[k]; delete t.from[k]; });
        });
        return new Promise((done) => {
          const time0 = !running || reduced() ? 0 : ms;
          const from = {};
          Object.keys(to).forEach((k) => { from[k] = Number(target[k]) || 0; });
          if (!time0) { Object.assign(target, to); if (!running) api.paint(); done(); return; }
          tweens.add({ target, to: Object.assign({}, to), from, ms: time0, at: 0, ease: easing, done });
        });
      },
      moveTo(to, ms) { return api.tween(cam, to, ms == null ? 1400 : ms); },
      /** Centre and radius of a planet in CSS pixels of the canvas. */
      project(id) {
        const b = typeof id === "string" ? api.body(id) : id;
        if (!b) return null;
        const c = toClip(b);
        return { x: ((c.x + 1) / 2) * cssW, y: ((1 - c.y) / 2) * cssH, r: (b.r * c.k * (b.grow == null ? 1 : b.grow) * cssH) / 2, k: (c.k * cssH) / 2 };
      },
      paint() { if (destroyed) return; resize(); draw(); if (opts.onFrame) opts.onFrame(); },
      start() {
        if (destroyed || running) return;
        resize();
        if (reduced()) { api.paint(); return; }
        running = true; last = 0;
        raf = global.requestAnimationFrame(frame);
      },
      stop() { running = false; if (raf) global.cancelAnimationFrame(raf); raf = 0; },
      destroy() {
        api.stop();
        destroyed = true;
        global.removeEventListener("resize", onResize);
        document.removeEventListener("visibilitychange", onVisible);
        const lose = gl.getExtension("WEBGL_lose_context");
        if (lose) lose.loseContext();
      },
    };
    let resume = false;
    function onResize() { resize(); if (!running) api.paint(); }
    function onVisible() {
      if (document.hidden) { resume = running; api.stop(); } else if (resume) { resume = false; api.start(); }
    }
    if (!opts.still) {
      global.addEventListener("resize", onResize);
      document.addEventListener("visibilitychange", onVisible);
    }
    resize();
    return api;
  }

  /** Paint one frame onto a normal 2D canvas and free the graphics context. */
  function still(target, conf) {
    const w = conf.width || target.clientWidth || global.innerWidth;
    const h = conf.height || target.clientHeight || global.innerHeight;
    const work = document.createElement("canvas");
    const scene = create(work, { still: true, width: w, height: h, small: !!conf.small });
    if (!scene) return false;
    Object.assign(scene.cam, conf.camera || {});
    Object.assign(scene.fx, conf.fx || {});
    if (conf.sun) Object.assign(scene.sun, conf.sun);
    scene.setBodies(conf.bodies);
    target.width = work.width;
    target.height = work.height;
    target.getContext("2d").drawImage(work, 0, 0);
    scene.destroy();
    return true;
  }

  global.SpaceScene = { create, still, worldFor, reduced };
})(typeof window !== "undefined" ? window : globalThis);
