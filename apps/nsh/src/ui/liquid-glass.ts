const uniformsWith = (shape: string) => `
struct Uniforms {
  tint: vec4f,
${shape}
  frost: f32,
  bend: f32,
  band: f32,
  rich: f32,
  gleam: f32,
}

`;

const LIGHT = `
const LUMA = vec3f(0.2126, 0.7152, 0.0722);

struct Edge { depth: f32, out: vec2f }
`;

const BOX_EDGE = `
fn edge_at(p: vec2f) -> Edge {
  let half = nsh.size * 0.5;
  let r = min(uniforms.corner, min(half.x, half.y));
  let q = p - half;
  let k = abs(q) - (half - r);
  let away = select(vec2f(1.0), vec2f(-1.0), q < vec2f(0.0));
  if (k.x > 0.0 && k.y > 0.0) {
    let far = length(k);
    return Edge(r - far, k / max(far, 1e-3) * away);
  }
  if (k.x > k.y) { return Edge(r - k.x, vec2f(away.x, 0.0)); }
  return Edge(r - k.y, vec2f(0.0, away.y));
}
`;

const GLASS = `
fn behind(p: vec2f) -> vec3f {
  let inset = vec2f(1.0);
  let c = sample_backdrop(clamp(p, inset, nsh.size - inset) / nsh.size);
  return mix(uniforms.tint.rgb, c.rgb, c.a);
}

fn frosted(p: vec2f, taps: i32) -> vec3f {
  var sum = vec3f(0.0);
  var weights = 0.0;
  for (var i = 0; i < taps; i++) {
    let far = sqrt((f32(i) + 0.5) / f32(taps)) * 2.1;
    let turn = f32(i) * 2.3999632;
    let w = exp(-0.5 * far * far);
    sum += behind(p + vec2f(cos(turn), sin(turn)) * far * uniforms.frost) * w;
    weights += w;
  }
  return sum / weights;
}

fn glass_at(p: vec2f, e: Edge, taps: i32) -> vec3f {
  let lip = 1.0 - clamp(e.depth / uniforms.band, 0.0, 1.0);
  let pull = uniforms.bend * lip * lip * lip;
  var c = frosted(p - e.out * pull, taps);
  let gray = dot(c, LUMA);
  c = clamp(mix(vec3f(gray), c, uniforms.rich), vec3f(0.0), vec3f(1.0));
  let clash = smoothstep(0.3, 0.85, abs(gray - dot(uniforms.tint.rgb, LUMA)));
  c = mix(c, uniforms.tint.rgb, mix(uniforms.tint.a, 0.82, clash * 0.6));

  let lit = abs(dot(e.out, normalize(vec2f(-0.45, -1.0))));
  let line = 1.0 - smoothstep(0.35, 1.35, e.depth);
  let halo = 1.0 - smoothstep(0.0, 6.0, e.depth);
  let glow = uniforms.gleam * (line * (0.18 + 0.82 * lit * lit) + 0.16 * halo * lit * lit);
  c = c + (vec3f(1.0) - c) * clamp(glow, 0.0, 1.0);
  return c;
}
`;

export const LIQUID_GLASS = `${uniformsWith("  corner: f32,")}${LIGHT}${BOX_EDGE}${GLASS}
fn shade(uv: vec2f) -> vec4f {
  let p = uv * nsh.size;
  let e = edge_at(p);
  return vec4f(glass_at(p, e, 96), clamp(e.depth * nsh.scale + 0.5, 0.0, 1.0));
}
`;

export const GROWING_GLASS = `${uniformsWith("  button: vec4f,\n  menu: vec4f,\n  corner: f32,\n  shadow: f32,\n  grown: f32,")}${LIGHT}
fn box(p: vec2f, r: vec4f, corner: f32) -> f32 {
  let half = r.zw * 0.5;
  let k = abs(p - r.xy - half) - half + corner;
  return length(max(k, vec2f(0.0))) + min(max(k.x, k.y), 0.0) - corner;
}

fn outline(p: vec2f) -> f32 {
  let t = clamp(uniforms.grown, 0.0, 1.0);
  let from_corner = min(uniforms.button.z, uniforms.button.w) * 0.5;
  let now = mix(uniforms.button, uniforms.menu, uniforms.grown);
  let round = min(now.z, now.w) * 0.5;
  let body = box(p, now, min(round, mix(max(from_corner, round), uniforms.corner, smoothstep(0.35, 0.95, t))));
  let left = 1.0 - smoothstep(0.1, 0.6, t);
  if (left <= 0.0) { return body; }
  let center = uniforms.button.xy + uniforms.button.zw * 0.5;
  let size = uniforms.button.zw * left;
  let drop = box(p, vec4f(center - size * 0.5, size), min(size.x, size.y) * 0.5);
  let soft = 26.0 * left + 0.01;
  let h = clamp(0.5 + 0.5 * (drop - body) / soft, 0.0, 1.0);
  return mix(drop, body, h) - soft * h * (1.0 - h);
}
${GLASS}
fn shade(uv: vec2f) -> vec4f {
  let p = uv * nsh.size;
  let d = outline(p);
  let cover = clamp(0.5 - d * nsh.scale, 0.0, 1.0);
  let fall = max(outline(p - vec2f(0.0, 12.0)), 0.0) / 20.0;
  let rim = max(d, 0.0) / 1.2;
  let dark = uniforms.shadow * max(exp(-fall * fall), 1.1 * exp(-rim * rim));
  if (cover <= 0.0) { return vec4f(0.0, 0.0, 0.0, dark); }
  let nudge = vec2f(0.5, 0.0);
  let slope = vec2f(outline(p + nudge.xy) - outline(p - nudge.xy), outline(p + nudge.yx) - outline(p - nudge.yx));
  let e = Edge(-d, slope / max(length(slope), 1e-3));
  let alpha = cover + dark * (1.0 - cover);
  return vec4f(glass_at(p, e, select(40, 128, uniforms.grown == 1.0)) * cover / alpha, alpha);
}
`;
