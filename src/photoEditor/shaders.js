import { Shaders, GLSL } from 'gl-react';
import { colourGLSL, tonalGLSL } from './adjustmentFunctions';

// Functions are composed into one pass: geometry, linear-light detail and tone,
// colour, vignette and grain. No intermediate 8-bit framebuffer clips exposure.
const colour = `
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 linearise(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c)); }
vec3 encode(vec3 c) { c = max(c, 0.0); return mix(12.92*c, 1.055*pow(c, vec3(1.0/2.4))-0.055, step(vec3(0.0031308), c)); }
// Perceptual RGB S-curve. Endpoints and middle grey stay fixed, with a much
// stronger maximum than the old 1.3x log-luminance slope and no hard threshold.
vec3 photographicContrast(vec3 c, float amount) {
  if (abs(amount) < 0.00001) return c;
  c = clamp(c, 0.0, 1.0);
  float power = exp2(amount * 1.5);
  vec3 dark = pow(c, vec3(power));
  vec3 light = pow(1.0-c, vec3(power));
  return dark / max(dark+light, vec3(0.000001));
}
`;
const geometry = `
vec2 sourceUV(vec2 p) {
  p = vec2(crop.x + p.x*crop.z, 1.0-crop.y-(1.0-p.y)*crop.w);
  vec2 size = mod(turn,2.0) > 0.5 ? fullSize.yx : fullSize;
  float c = cos(angle), s = sin(angle);
  float inset = max(c + abs(s)*size.y/size.x, c + abs(s)*size.x/size.y);
  vec2 xy = (p-0.5)*size/inset;
  p = vec2(c*xy.x-s*xy.y, s*xy.x+c*xy.y)/size+0.5;
  p = mix(p,1.0-p,flips);
  if (turn > 2.5) p=vec2(p.y,1.0-p.x);
  else if (turn > 1.5) p=1.0-p;
  else if (turn > 0.5) p=vec2(1.0-p.y,p.x);
  return p;
}
`;
export const shaders = Shaders.create({ edit: { frag: GLSL`
precision highp float;
varying vec2 uv;
uniform sampler2D image;
uniform vec2 fullSize, textureSize, flips, outputSize;
uniform vec4 crop, tile, sourceRect;
uniform float turn, angle, exposure, brightness, contrast, highlights, shadows, whites, blacks;
uniform float warmth, tint, saturation, vibrance, sharpness, vignette, grain, seed;
${colour}
${colourGLSL}
${tonalGLSL}
${geometry}
vec4 sampleImage(vec2 p) {
  return texture2D(image,vec2((p.x-sourceRect.x)/sourceRect.z,(p.y-(1.0-sourceRect.y-sourceRect.w))/sourceRect.w));
}
void main() {
  vec2 globalUV=vec2(tile.x+uv.x*tile.z,1.0-tile.y-(1.0-uv.y)*tile.w);
  vec2 p=sourceUV(globalUV);
  vec4 original=sampleImage(p);
  vec3 c=linearise(original.rgb);
  if (sharpness > 0.0) {
    vec2 d=1.0/textureSize;
    vec3 blur=vec3(0.0);
    for (int x=-1; x<=1; x++) for (int y=-1; y<=1; y++) {
      float weight=(x==0?2.0:1.0)*(y==0?2.0:1.0)/16.0;
      blur+=weight*linearise(sampleImage(p+vec2(float(x),float(y))*d).rgb);
    }
    float detail=lum(c)-lum(blur);
    float amount=sign(detail)*max(abs(detail)-0.002,0.0)*sharpness;
    c=max(vec3(0.0),c+clamp(amount,-0.12,0.12));
  }
  c*=exp2(exposure);
  if (abs(warmth)+abs(tint)>0.0001) c=adapt(c,warmth,tint);
  float y=max(lum(c),0.0);
  // Existing midtone brightness and saturation retain their original mapping.
  float zone=y/(y+0.18);
  float stops=brightness*1.5*4.0*zone*(1.0-zone);
  c*=exp2(stops);
  y=lum(c);
  float sat=1.0+saturation;
  c=mix(vec3(y),c,max(sat,0.0));
  vec2 radial=(globalUV-0.5)*vec2(outputSize.x/max(outputSize.x,outputSize.y),outputSize.y/max(outputSize.x,outputSize.y));
  c*=exp2(-vignette*2.5*smoothstep(0.1,0.55,length(radial)));
  // Compress only out-of-gamut channels toward luminance before final clipping.
  float low=min(c.r,min(c.g,c.b));
  if(low<0.0) c=mix(vec3(max(lum(c),0.0)),c,clamp(lum(c)/(lum(c)-low+0.000001),0.0,1.0));
  float high=max(c.r,max(c.g,c.b));
  vec3 inputLinear=linearise(original.rgb);
  float shoulder=max(0.8,max(inputLinear.r,max(inputLinear.g,inputLinear.b)));
  if(high>shoulder) {
    float room=max(1.0-shoulder,0.00001);
    float mapped=shoulder+room*(1.0-exp(-(high-shoulder)/room));
    c*=mapped/max(high,0.000001);
  }
  // These operate on the bounded SDR result so endpoint and gamut decisions
  // are not undone by the existing highlight shoulder. All-zero is identity.
  c=adjustVibrance(c,vibrance);
  c=adjustTones(c,shadows,highlights,blacks,whites);
  c=encode(c);
  c=photographicContrast(c,contrast);
  vec2 pixel=floor(p*fullSize);
  float noise=fract(sin(dot(pixel+seed,vec2(12.9898,78.233)))*43758.5453)-0.5;
  c+=noise*grain*0.12*sqrt(max(lum(c),0.02));
  gl_FragColor=vec4(clamp(c,0.0,1.0),original.a);
}` } });

export function uniforms(source, state, size, before = false) {
  const result = { image: source.url, fullSize: [source.width, source.height], textureSize: [source.textureWidth, source.textureHeight],
    outputSize: [size.width, size.height], crop: [state.crop.x, state.crop.y, state.crop.width, state.crop.height],
    flips: [Number(state.flipX), Number(state.flipY)], turn: state.turn, angle: state.angle*Math.PI/180, seed: state.seed };
  result.tile=source.tile || [0,0,1,1];
  result.sourceRect=source.rect || [0,0,1,1];
  if(source.outputSize) result.outputSize=[source.outputSize.width,source.outputSize.height];
  for (const key of ['exposure','brightness','contrast','highlights','shadows','whites','blacks','warmth','tint','saturation','vibrance','sharpness','vignette','grain']) {
    result[key] = before ? 0 : state[key] / (key === 'exposure' ? 1 : 100);
  }
  return result;
}
