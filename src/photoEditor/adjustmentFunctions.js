// Pure GLSL shared by preview and tiled export. No extra textures or passes.
export const colourGLSL = `
// Fine control near zero, with useful reach at the slider endpoints.
float adjustmentResponse(float value) { return value*(0.5+0.5*abs(value)); }

// Relative cone-response adaptation of the rendered SDR image, not RAW Kelvin.
vec3 adapt(vec3 c, float warmth, float tint) {
  mat3 toLMS = mat3(0.390405, 0.070842, 0.023109, 0.549941, 0.963172, 0.128021, 0.008926, 0.001358, 0.936245);
  mat3 toRGB = mat3(2.85847, -0.21018, -0.04181, -1.62879, 1.15820, -0.11817, -0.02489, 0.00032, 1.06867);
  float w=adjustmentResponse(warmth), t=adjustmentResponse(tint);
  vec3 gains=exp(vec3(w*0.45+t*0.12, -t*0.24, -w*0.45+t*0.12));
  vec3 result=toRGB*((toLMS*c)*gains);
  return result*(lum(c)+0.000001)/(lum(result)+0.000001);
}

// Oklab matrices: Bjorn Ottosson's public-domain reference,
// https://bottosson.github.io/posts/oklab/ (2021 sRGB matrices).
vec3 toOklab(vec3 c) {
  vec3 cone=vec3(dot(c,vec3(0.4122214708,0.5363325363,0.0514459929)),
                 dot(c,vec3(0.2119034982,0.6806995451,0.1073969566)),
                 dot(c,vec3(0.0883024619,0.2817188376,0.6299787005)));
  cone=pow(max(cone,vec3(0.0)),vec3(1.0/3.0));
  return vec3(dot(cone,vec3(0.2104542553,0.7936177850,-0.0040720468)),
              dot(cone,vec3(1.9779984951,-2.4285922050,0.4505937099)),
              dot(cone,vec3(0.0259040371,0.7827717662,-0.8086757660)));
}
vec3 fromOklab(vec3 lab) {
  vec3 cone=vec3(lab.x+0.3963377774*lab.y+0.2158037573*lab.z,
                 lab.x-0.1055613458*lab.y-0.0638541728*lab.z,
                 lab.x-0.0894841775*lab.y-1.2914855480*lab.z);
  cone=cone*cone*cone;
  return vec3(dot(cone,vec3(4.0767416621,-3.3077115913,0.2309699292)),
              dot(cone,vec3(-1.2684380046,2.6097574011,-0.3413193965)),
              dot(cone,vec3(-0.0041960863,-0.7034186147,1.7076147010)));
}
bool inGamut(vec3 c) { return min(c.r,min(c.g,c.b))>=0.0 && max(c.r,max(c.g,c.b))<=1.0; }
vec3 adjustVibrance(vec3 c, float amount) {
  if(abs(amount)<0.00001) return c;
  vec3 lab=toOklab(max(c,vec3(0.0)));
  float chroma=length(lab.yz);
  if(chroma<0.00001) return c; // Exact neutral identity; do not colour noise.
  float weight=1.0-smoothstep(0.08,0.38,chroma/max(lab.x,0.05));
  // Gentle protection for warm skin-like hues, without any face detection.
  float warmHue=smoothstep(0.7,0.95,dot(lab.yz/chroma,vec2(0.6,0.8)));
  weight*=1.0-0.35*warmHue*smoothstep(0.2,0.45,lab.x);
  if(weight<0.00001) return c;
  float gain=exp2(adjustmentResponse(amount)*1.4*weight);
  vec3 result=fromOklab(vec3(lab.x,lab.yz*gain));
  if(inGamut(result)) return result;
  // Only out-of-gamut pixels need this bounded search. Reduce chroma at fixed
  // Oklab lightness/hue instead of clipping individual RGB channels.
  float low=gain>1.0?1.0:0.0, high=gain;
  for(int i=0;i<8;i++) {
    float middle=(low+high)*0.5;
    if(inGamut(fromOklab(vec3(lab.x,lab.yz*middle)))) low=middle;
    else high=middle;
  }
  return fromOklab(vec3(lab.x,lab.yz*low));
}
`;

export const tonalGLSL = `
// Local cubic with fixed black/upper anchor and a continuous slope at the join.
// Coefficients [-0.95,2.4] keep its derivative positive throughout the range.
float shadowCurve(float p, float amount) {
  if(p>=0.6) return p;
  float coefficient=amount*(amount>0.0?2.4:0.95);
  float tail=1.0-p/0.6;
  return p+coefficient*p*tail*tail;
}
vec3 adjustTones(vec3 c, float shadows, float highlights, float blacks, float whites) {
  if(abs(shadows)+abs(highlights)+abs(blacks)+abs(whites)<0.00001) return c;
  float y=max(lum(c),0.0);
  float p=clamp(encode(vec3(y)).x,0.0,1.0);
  p=shadowCurve(p,adjustmentResponse(shadows));
  p=1.0-shadowCurve(1.0-p,-adjustmentResponse(highlights));
  // Endpoint cubics leave the midtones mostly alone. Clipping is deliberate
  // only when the user deepens the black point or raises the white point.
  float tail=1.0-p;
  p=max(0.0,p+adjustmentResponse(blacks)*0.18*tail*tail*tail);
  p=min(1.0,p+adjustmentResponse(whites)*0.25*p*p*p);
  float target=linearise(vec3(p)).x;
  if(y<0.0000001) return vec3(target);
  vec3 result=c*(target/y);
  // Preserve linear RGB ratios where possible; compress only excess chroma
  // toward the target grey when lifting would exceed the SDR gamut.
  float peak=max(result.r,max(result.g,result.b));
  if(peak>1.0) result=mix(vec3(target),result,max(0.0,1.0-target)/max(peak-target,0.000001));
  return result;
}
`;
