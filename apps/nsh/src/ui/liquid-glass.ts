export const LIQUID_GLASS = `
struct Uniforms {
  tint: vec4f,
  corner: f32,
  frost: f32,
  bend: f32,
  band: f32,
  rich: f32,
  gleam: f32,
}

const LUMA = vec3f(0.2126, 0.7152, 0.0722);
const TAPS = 96;

struct Edge { depth: f32, out: vec2f }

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

fn behind(p: vec2f) -> vec3f {
  let inset = vec2f(1.0);
  let c = sample_backdrop(clamp(p, inset, nsh.size - inset) / nsh.size);
  return mix(uniforms.tint.rgb, c.rgb, c.a);
}

fn frosted(p: vec2f) -> vec3f {
  var sum = vec3f(0.0);
  var weights = 0.0;
  for (var i = 0; i < TAPS; i++) {
    let far = sqrt((f32(i) + 0.5) / f32(TAPS)) * 2.1;
    let turn = f32(i) * 2.3999632;
    let w = exp(-0.5 * far * far);
    sum += behind(p + vec2f(cos(turn), sin(turn)) * far * uniforms.frost) * w;
    weights += w;
  }
  return sum / weights;
}

fn shade(uv: vec2f) -> vec4f {
  let p = uv * nsh.size;
  let e = edge_at(p);
  let lip = 1.0 - clamp(e.depth / uniforms.band, 0.0, 1.0);
  let pull = uniforms.bend * lip * lip * lip;
  var c = frosted(p - e.out * pull);
  let gray = dot(c, LUMA);
  c = clamp(mix(vec3f(gray), c, uniforms.rich), vec3f(0.0), vec3f(1.0));
  let clash = smoothstep(0.3, 0.85, abs(gray - dot(uniforms.tint.rgb, LUMA)));
  c = mix(c, uniforms.tint.rgb, mix(uniforms.tint.a, 0.82, clash * 0.6));

  let lit = abs(dot(e.out, normalize(vec2f(-0.45, -1.0))));
  let line = 1.0 - smoothstep(0.35, 1.35, e.depth);
  let halo = 1.0 - smoothstep(0.0, 6.0, e.depth);
  let glow = uniforms.gleam * (line * (0.18 + 0.82 * lit * lit) + 0.16 * halo * lit * lit);
  c = c + (vec3f(1.0) - c) * clamp(glow, 0.0, 1.0);
  return vec4f(c, clamp(e.depth * nsh.scale + 0.5, 0.0, 1.0));
}
`;
