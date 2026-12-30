export function sea(root, motion) {
	const c = document.getElementById('ocean');

	const gl = c.getContext('webgl', {
		alpha: false,
		antialias: false,
		depth: false,
		powerPreference: 'low-power',
	});
	if (!gl) {
		motion.hidden = true;
		return;
	}
	const vertex = `
precision highp float;
attribute vec2 coord;
uniform float t,aspect,waterline;
uniform vec3 touch;
varying vec3 surface;
void main(){
  if(coord.y<0.){
    surface=vec3(0.);
    gl_Position=vec4(coord.x,coord.y+2.,0.,1.);
    return;
  }
  float depth=.006+coord.y*.515;
  float z=1.25/depth;
  vec2 p=vec2(coord.x*z*aspect*.56,z);
  float height=0.;
  vec2 slope=vec2(0.);
  float k=1.63;
  float amp=.099;
  vec2 dir=vec2(.58,.8146);
  vec2 drift=.20*vec2(sin(p.y*.74+p.x*.68+t*.29),cos(p.x*.87-p.y*.66-t*.22));
  for(int i=0;i<12;i++){
    float phase=dot(p+drift,dir)*k+t*sqrt(3.1*k)*.44+float(i)*36.273;
    float s=sin(phase),q=cos(phase);
    float fade=1.-smoothstep(18.,116.,k*z*.24);
    float a=amp*fade;
    height+=a*(s-.23*(q*q-s*s));
    slope+=a*k*q*(1.+.92*s)*dir;
    drift+=dir*(a*q*2.55);
    dir=(i==1||i==4||i==6)?mat2(.246,-.9693,.9693,.246)*dir:mat2(-.78382,.62099,-.62099,-.78382)*dir;
    k*=(i==2||i==5)?1.24:1.521;
    amp*=.59;
  }
  float age=t-touch.z;
  if(age>=0.&&age<4.){
    vec2 delta=p-touch.xy;
    float r=length(delta);
    float u=r-age*1.34;
    float b=.072*exp(-6.*u*u-1.22*age)*smoothstep(0.,.15,age);
    height+=b*sin(18.*u);
    slope+=b*(18.*cos(18.*u)-12.*u*sin(18.*u))*delta/max(.001,r);
  }
  surface=vec3(slope,depth);
  gl_Position=vec4(coord.x,1.-2.*(waterline-.006+depth*(1.-height*.71)),0.,1.);
}`;
	const fragment = `
precision highp float;
uniform vec2 size;
uniform float t,day,waterline,aspect,seed;
varying vec3 surface;
float random(vec2 p){
  vec3 p3=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
  p3+=dot(p3,p3.yzx+33.33);
  return fract((p3.x+p3.y)*p3.z);
}
float stars(vec2 p,float scale,float key){
  vec2 a=p/scale,b=floor(a);
  vec2 center=vec2(random(b+key),random(b+key+34.));
  vec2 dp=(fract(a)-(.05+.9*center))*scale;
  float h=random(b+key+120.);
  return (.28+.72*h*h)*exp(-dot(dp,dp)*1.26)*(.83+.17*sin(t*.62+120.*h));
}
void main(){
  vec2 uv=gl_FragCoord.xy/size;
  float x=uv.x-.5,y=1.-uv.y;
  float dy=y-waterline;
  float luma;
  if(surface.z<.001){
    float sky=.178+.056*pow(max(0.,y/waterline),2.);
    float haze=exp(min(0.,dy)*12.);
    float spark=stars(gl_FragCoord.xy,34.,2.)+stars(gl_FragCoord.xy,53.,6.);
    float night=sky+.122*haze+spark*.67*(1.-smoothstep(.38,waterline,y));
    float light=.84+.11*smoothstep(0.,waterline,y);
    luma=mix(night,light,day);
  }else{
    vec2 g=surface.xy;
    float dist=surface.z;
    vec3 n=normalize(vec3(-g.x,1.,-g.y));
    vec3 view=normalize(vec3(-x*aspect*1.12,dist*1.12,-1.));
    float cosine=dot(n,view);
    float sheen=exp(-7.5*abs(cosine-.018));
    float fleck=smoothstep(.992,1.,random(floor(gl_FragCoord.xy*.8)))*smoothstep(.65,1.,sheen);
    float base=.178+.035*exp(-dist*7.)+.008*g.x;
    float water=base+.098*sheen+.42*fleck;
    float mist=exp(-dist*21.);
    float night=mix(water,.345,mist);
    float light=mix(.812+.118*sheen+.11*fleck,.895,mist);
    luma=mix(night,light,day);
  }
  float edge=(x*x+.42*(y-.54)*(y-.54));
  float grain=random(gl_FragCoord.xy+seed)+random(gl_FragCoord.yx*.81+seed)-1.;
  luma+=grain*mix(.033,.027,day)-.055*edge;
  gl_FragColor=vec4(vec3(luma),1.);
}`;
	function compile(type, src) {
		const s = gl.createShader(type);
		gl.shaderSource(s, src);
		gl.compileShader(s);
		if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s));
		return s;
	}
	let prog = gl.createProgram();
	try {
		gl.attachShader(prog, compile(gl.VERTEX_SHADER, vertex));
		gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragment));
		gl.linkProgram(prog);
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(prog));
	} catch (e) {
		motion.hidden = true;
		console.warn(e);
		return;
	}
	gl.useProgram(prog);
	const u = Object.fromEntries(
		['t', 'aspect', 'size', 'day', 'waterline', 'seed', 'touch'].map((k) => [
			k,
			gl.getUniformLocation(prog, k),
		]),
	);
	const pos = gl.getAttribLocation(prog, 'coord');
	const grid = gl.createBuffer(),
		tri = gl.createBuffer();
	let total,
		ratio,
		t = 0,
		day = Number(root.classList.contains('day')),
		last = 0,
		request = 0,
		level = 0.607,
		press = [0, 0, -10],
		target = day;
	function size() {
		let w = innerWidth,
			h = innerHeight;
		const scale = Math.min(devicePixelRatio, 1.45, Math.sqrt(2100000 / (w * h)));
		c.width = Math.round(w * scale);
		c.height = Math.round(h * scale);
		ratio = w / h;
		level = ratio < 0.9 ? 0.617 : 0.607;
		gl.viewport(0, 0, c.width, c.height);
		gl.uniform2f(u.size, c.width, c.height);
		gl.uniform1f(u.aspect, ratio);
		gl.uniform1f(u.waterline, level);
		let points = [-1, -3, 1, -3, -1, -1, 1, -1],
			idx = [0, 1, 2, 1, 3, 2];
		const cols = Math.min(390, Math.round(c.width / 4)),
			rows = 158;
		for (let y = 0; y <= rows; y++) {
			for (let x = 0; x <= cols; x++) {
				points.push((2 * x) / cols - 1, y / rows);
				if (x === cols || y === rows) continue;
				let i = 4 + x + y * (cols + 1),
					j = i + cols + 1;
				idx.push(i, j, i + 1, i + 1, j, j + 1);
			}
		}
		total = idx.length;
		gl.bindBuffer(gl.ARRAY_BUFFER, grid);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(pos);
		gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, tri);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
		draw();
	}
	function draw() {
		gl.uniform1f(u.t, t);
		gl.uniform1f(u.day, day);
		gl.uniform1f(u.seed, Math.floor(t * 12) % 1000);
		gl.uniform3fv(u.touch, press);
		gl.drawElements(gl.TRIANGLES, total, gl.UNSIGNED_SHORT, 0);
	}
	function start() {
		cancelAnimationFrame(request);
		last = 0;
		if (!document.hidden) request = requestAnimationFrame(frame);
	}
	function frame(now) {
		const dt = Math.min(0.08, (now - last) * 0.001);
		if (dt >= 0.032 || !last) {
			if (!root.classList.contains('still')) t += dt;
			day = root.classList.contains('still')
				? target
				: day + Math.sign(target - day) * Math.min(dt * 1.18, Math.abs(target - day));
			draw();
			last = now;
		}
		if (!root.classList.contains('still') || day !== target) request = requestAnimationFrame(frame);
	}
	addEventListener('pointerdown', (e) => {
		if (
			root.classList.contains('still') ||
			e.target.closest('a,button,nav') ||
			document.body.classList.contains('open')
		)
			return;
		const d = e.clientY / innerHeight - level;
		if (d > 0.018) {
			const z = 1.25 / d;
			press = [(e.clientX / innerWidth - 0.5) * z * ratio * 1.12, z, t];
		}
	});
	addEventListener('lightchange', () => {
		target = document.documentElement.classList.contains('day') ? 1 : 0;
		start();
	});
	addEventListener('motionchange', start);
	document.addEventListener('visibilitychange', start);
	addEventListener('resize', size);
	c.addEventListener(
		'webglcontextlost',
		() => {
			cancelAnimationFrame(request);
			document.documentElement.classList.remove('live');
			motion.hidden = true;
		},
		{ once: true },
	);
	size();
	document.documentElement.classList.add('live');
	start();
}
